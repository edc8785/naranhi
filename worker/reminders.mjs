import { dayDifference, milestones, isReminderDay } from '../public/recurrence.mjs';
import { sendWebPush } from './web-push.mjs';

export function reminderMessage(items, member, today) {
  if (member.remindersEnabled === false) return '';
  const lines = [];
  for (const item of items) {
    if (!isReminderDay(item)) continue;
    const offsets = member.dayAlerts?.[item.id] ?? [7, 1, 0];
    if (!offsets.length) continue;
    // A hundred-day milestone and a yearly anniversary may fall in the same week.
    for (const date of milestones(item, today, 3)) {
      const left = dayDifference(today, date.date);
      if (!offsets.includes(left)) continue;
      const when = left === 0 ? '오늘' : left === 1 ? '내일' : '7일 후';
      const suffix = ['목표일', '기념일'].includes(date.label) || item.title.endsWith(date.label) ? '' : ' · ' + date.label;
      lines.push({ left, text: when + '  ' + item.title + suffix });
    }
  }
  lines.sort((a, b) => a.left - b.left);
  const visible = lines.slice(0, 3).map(line => line.text);
  if (lines.length > 3) visible.push('외 ' + (lines.length - 3) + '건');
  return visible.join('\n');
}

async function mutateSubscriptions(db, prepare) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const snapshot = await db.prepare('SELECT revision, rooms FROM shared_rooms WHERE id = 1').first();
    const rooms = JSON.parse(snapshot.rooms);
    const result = prepare(rooms);
    if (!result) return null;
    const saved = await db.prepare('UPDATE shared_rooms SET rooms = ?, revision = revision + 1 WHERE id = 1 AND revision = ?')
      .bind(JSON.stringify(rooms), snapshot.revision).run();
    if (saved.meta.changes === 1) return result;
  }
  throw new Error('Reminder state busy');
}

// Only server time and registered members' choices determine delivery.
// Reserve each device before sending so concurrent wake-ups cannot send twice.
export async function checkReminders(env, now = Date.now(), send = sendWebPush) {
  const local = new Date(now + 9 * 3600000);
  const today = local.toISOString().slice(0, 10);
  if (!env.WEB_PUSH_PUBLIC || !env.WEB_PUSH_PRIVATE) return { status: 'unavailable' };
  if (local.getUTCHours() < 9 || local.getUTCHours() >= 12) return { status: 'standby', today };
  const jobs = await mutateSubscriptions(env.DB, rooms => {
    const batch = [];
    for (const room of rooms) {
      for (const member of room.members) {
        const devices = (member.webSubscriptions || []).filter(device => device.reminder?.date !== today ||
          (device.reminder.retryAt && device.reminder.retryAt <= now && device.reminder.attempts < 3));
        if (!devices.length) continue;
        const message = reminderMessage(room.items, member, today);
        if (!message) continue;
        for (const device of devices) {
          const attempts = device.reminder?.date === today ? device.reminder.attempts + 1 : 1;
          device.reminder = { date: today, attempts };
          batch.push({ device, message });
          if (batch.length === 20) return batch;
        }
      }
    }
    return batch.length ? batch : null;
  });
  if (!jobs) return { status: 'ready', today };
  const failures = new Map();
  await Promise.all(jobs.map(async ({ device, message }) => {
    const status = await send(env, device, message, today);
    if (status < 200 || status >= 300) failures.set(device.endpoint, status);
  }));
  const retry = jobs.some(({ device }) => {
    const status = failures.get(device.endpoint);
    return (status === 429 || status >= 500) && device.reminder.attempts < 3;
  });
  if (failures.size) {
    await mutateSubscriptions(env.DB, rooms => {
      for (const room of rooms) {
        for (const member of room.members) {
          if (!member.webSubscriptions) continue;
          member.webSubscriptions = member.webSubscriptions.filter(device => {
            const status = failures.get(device.endpoint);
            if (!status || device.reminder?.date !== today) return true;
            if (status === 404 || status === 410) return false;
            if (status === 429 || status >= 500) device.reminder.retryAt = now + 60000;
            return true;
          });
        }
      }
      return true;
    });
  }
  return { status: retry ? 'retry' : jobs.length === 20 ? 'more' : 'ready', today };
}
