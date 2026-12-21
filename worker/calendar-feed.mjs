// iCalendar publication follows RFC 5545. Timed events use Korea Standard
// Time (UTC+09:00), and all-day dates remain local calendar dates.
const calendarFeedEncoder = new TextEncoder();

function calendarFeedEscape(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function calendarFeedFold(line) {
  let folded = '';
  let bytes = 0;
  // Iterate Unicode code points so a fold never splits a UTF-8 character.
  for (const character of line) {
    const size = calendarFeedEncoder.encode(character).length;
    if (bytes + size > 75) {
      folded += '\r\n ';
      bytes = 1;
    }
    folded += character;
    bytes += size;
  }
  return folded;
}

function calendarFeedDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

function calendarFeedUTC(value) {
  return value.toISOString().replace(/[:-]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function calendarFeedStamp(item) {
  for (const value of [item.updatedAt, item.createdAt]) {
    if (!value) continue;
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return calendarFeedUTC(date);
  }
  // Earlier versions did not store creation times, so use a stable fallback.
  return '19700101T000000Z';
}

function calendarFeedEvent(item) {
  const day = calendarFeedDate(item.date);
  if (!day || typeof item.id !== 'string' || !item.id) return [];
  const lines = [
    'BEGIN:VEVENT',
    'UID:' + calendarFeedEscape(item.id) + '@naranhi',
    'DTSTAMP:' + calendarFeedStamp(item),
    'SUMMARY:' + calendarFeedEscape(item.title || '일정'),
  ];
  const isTime = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (isTime(item.time)) {
    const start = new Date(item.date + 'T' + item.time + ':00+09:00');
    lines.push('DTSTART:' + calendarFeedUTC(start));
    if (isTime(item.endTime) && item.endTime > item.time) {
      const end = new Date(item.date + 'T' + item.endTime + ':00+09:00');
      lines.push('DTEND:' + calendarFeedUTC(end));
    }
  } else {
    // All-day event end dates are exclusive, including the day after start.
    const nextDay = new Date(day.getTime() + 86400000);
    lines.push('DTSTART;VALUE=DATE:' + item.date.replaceAll('-', ''));
    lines.push('DTEND;VALUE=DATE:' + nextDay.toISOString().slice(0, 10).replaceAll('-', ''));
  }
  if (item.location) lines.push('LOCATION:' + calendarFeedEscape(item.location));
  if (item.notes) lines.push('DESCRIPTION:' + calendarFeedEscape(item.notes));
  lines.push('END:VEVENT');
  return lines;
}

export function calendarFeedSubscriber(room, path) {
  return room.members?.find(member => member.calendarFeedToken && path === '/calendar/' + member.calendarFeedToken + '.ics')?.id;
}

export function buildCalendarFeed(room, subscriberId = null) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Naranhi//Shared Calendar//KO',
    'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:나란히',
    'X-WR-TIMEZONE:Asia/Seoul',
  ];
  for (const item of room.items) {
    if (!subscriberId || item.author !== subscriberId) continue;
    if (item.kind === 'event' && !item.repeat && item.source !== 'icloud' && !item.externalKey
      && !item.calendarPublishedBy) {
      lines.push(...calendarFeedEvent(item));
    }
  }
  lines.push('END:VCALENDAR');
  return lines.map(calendarFeedFold).join('\r\n') + '\r\n';
}
