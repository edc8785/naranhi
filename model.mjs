import { occurrence, lunarBirthday, isReminderDay } from './public/recurrence.mjs';

function repeatFields(kind, body, date) {
  if (!body.repeat) return {};
  if (kind === 'grocery' || !date || !['monthly', 'yearly', 'birthday', 'lunar', 'together', 'anniversary', 'countdown'].includes(body.repeat)
    || (kind === 'task' && !['monthly', 'yearly'].includes(body.repeat))) {
    throw fail(400, '반복할 날짜와 종류를 확인하세요.');
  }
  if (body.repeat !== 'lunar') return { repeat: body.repeat };
  const lunarYear = Number(body.lunarYear);
  const lunarMonth = Number(body.lunarMonth);
  const lunarDay = Number(body.lunarDay);
  const leap = body.leap === 'yes' || body.leap === true;
  const solar = lunarBirthday(lunarYear, lunarMonth, lunarDay, leap);
  if (!solar) throw fail(400, '음력 날짜를 확인하세요.');
  return { repeat: 'lunar', lunarYear, lunarMonth, lunarDay, leap, date: solar };
}

function findOccurrence(room, id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]+:(0|[1-9]\d{0,5})$/.test(id)) return null;
  const [seriesId, index] = id.split(':');
  const series = room.items.find(entry => entry.id === seriesId && entry.repeat);
  if (!series) return null;
  const item = occurrence(series, Number(index));
  return item && !item.skipped ? { series, item } : null;
}

function saveShifts(room, body) {
  const owner = room.members.find(entry => entry.id === body.memberId);
  if (!owner || !Array.isArray(body.types) || body.types.length > 24 || !body.days || !/^\d{4}-(0[1-9]|1[0-2])$/.test(body.month)) {
    throw fail(400, '근무표를 확인하세요.');
  }
  const current = owner.roster || { days: {}, revision: 0 };
  if (current.revision !== body.revision) throw fail(409, '근무표가 변경됐어요. 닫고 다시 열어 주세요.');
  const ids = new Set();
  const types = body.types.map(type => {
    const validTime = value => value === '' || typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (!type || typeof type.id !== 'string' || typeof type.color !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(type.id) || ids.has(type.id) ||
        !trimmed(type.name) || type.name.length > 8 || !/^#[0-9a-f]{6}$/i.test(type.color) ||
        !validTime(type.start) || !validTime(type.end) || Boolean(type.start) !== Boolean(type.end)) {
      throw fail(400, '근무 이름, 색상과 출퇴근 시간을 확인하세요.');
    }
    ids.add(type.id);
    return { id: type.id, name: type.name.trim(), color: type.color, start: type.start, end: type.end };
  });
  const days = Object.fromEntries(Object.entries(current.days).filter(([key]) => !key.startsWith(body.month + '-')));
  for (const [key, id] of Object.entries(body.days)) {
    if (key.slice(0, 7) !== body.month || !ids.has(id)) throw fail(400, '근무 날짜를 확인하세요.');
    itemFields('event', { title: '근무', date: key });
    days[key] = id;
  }
  if (Object.values(days).some(id => !ids.has(id))) throw fail(409, '다른 달에 사용 중인 근무는 삭제할 수 없어요.');
  owner.roster = { revision: current.revision + 1, types, days };
  return { ok: true };
}

const secret = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('');
const trimmed = value => typeof value === 'string' ? value.trim() : '';
const string = (value, max) => trimmed(value).slice(0, max);
export const fail = (status, message) => Object.assign(new Error(message), { status });

function invitationRoom(rooms, input) {
  const text = trimmed(input);
  const code = (text.match(/#invite=([a-f0-9]{48})(?![a-z0-9])/i)?.[1] || text).toLowerCase();
  if (/^[a-f0-9]{48}$/.test(code)) {
    const room = rooms.find(entry => entry.invite === code);
    if (room?.members.length === 1) return room;
    if (room) throw fail(404, '이미 두 사람이 연결된 공간이에요. 다른 브라우저에서 참여했다면 그곳에서 본인 복구 코드를 확인한 뒤 ‘기존 계정 복구하기’를 눌러 주세요.');
    if (rooms.some(entry => entry.members.some(member => member.recoveryCode === code))) {
      throw fail(400, '개인 복구 코드예요. 이 코드는 공유하지 마세요. 초대하는 분이 공유 공간 상단에서 ‘초대 링크 공유’를 눌러야 해요.');
    }
  }
  throw fail(404, '초대 링크를 확인해 주세요. 공유 공간 상단에서 복사한 링크 전체를 붙여 넣어 주세요.');
}

export function apply(rooms, route, body, token) {
  if (route === 'invite-check') {
    invitationRoom(rooms, body.invite);
    return { available: true };
  }
  if (route === 'create' || route === 'join') {
    const name = string(body.name, 30);
    if (!name) throw fail(400, '이름을 입력하세요.');
    const member = { id: crypto.randomUUID(), name, token: secret() };
    const room = route === 'create' ? { invite: secret(), members: [], items: [] }
      : invitationRoom(rooms, body.invite);
    room.members.push(member);
    if (route === 'create') rooms.push(room);
    return { token: member.token, memberId: member.id, invite: room.members.length === 1 ? room.invite : null };
  }

  if (route === 'recover') {
    const code = body.code;
    if (typeof code !== 'string' || !/^[a-f0-9]{48}$/.test(code.trim())) {
      throw fail(401, '복구 코드를 확인하세요.');
    }
    for (const room of rooms) {
      const member = room.members.find(account => account.recoveryCode === code.trim());
      if (member) {
        return { token: member.token, memberId: member.id, invite: room.members.length === 1 ? room.invite : null };
      }
    }
    throw fail(401, '복구 코드를 확인하세요.');
  }

  const room = token && rooms.find(room => room.members.some(member => member.token === token));
  if (!room) throw fail(401, '공유 공간에 먼저 연결하세요.');
  const member = room.members.find(member => member.token === token);
  if (route === 'recovery-code') {
    if (!member.recoveryCode || body.rotate === true) member.recoveryCode = secret();
    return { code: member.recoveryCode };
  }
  if (route === 'web-push') {
    const subscription = validatedSubscription(body);
    const previous = member.webSubscriptions?.find(entry => entry.endpoint === subscription.endpoint);
    if (previous?.reminder) subscription.reminder = previous.reminder;
    for (const space of rooms) {
      for (const account of space.members) {
        account.webSubscriptions = (account.webSubscriptions || []).filter(entry => entry.endpoint !== subscription.endpoint);
      }
    }
    member.webSubscriptions = [...member.webSubscriptions.slice(-4), subscription];
    return { ok: true };
  }
  if (route === 'web-push-off') {
    member.webSubscriptions = (member.webSubscriptions || []).filter(entry => entry.endpoint !== body.endpoint);
    return { ok: true };
  }
  if (route === 'web-push-status') {
    return { registered: Boolean(member.webSubscriptions?.some(device => device.endpoint === body.endpoint)) };
  }
  if (route === 'web-test') {
    const subscription = member.webSubscriptions?.find(entry => entry.endpoint === body.endpoint);
    if (!subscription) throw fail(404, '이 기기에서 알림을 먼저 켜세요.');
    return subscription;
  }
  if (route === 'day-alerts') {
    if (typeof body.enabled === 'boolean') {
      member.remindersEnabled = body.enabled;
    } else {
      const item = room.items.find(entry => entry.id === body.id && isReminderDay(entry));
      if (!item) throw fail(409, '변경된 기념일을 다시 열어 주세요.');
      if (!Array.isArray(body.offsets) || body.offsets.some(value => ![0, 1, 7].includes(value))) {
        throw fail(400, '알림 날짜를 확인하세요.');
      }
      (member.dayAlerts ??= {})[item.id] = [...new Set(body.offsets)];
    }
    return { ok: true };
  }
  if (route === 'profile') {
    const name = string(body.name, 30);
    if (!name) throw fail(400, '이름을 입력하세요.');
    if (body.expectedName !== undefined && body.expectedName !== member.name && name !== member.name) {
      throw fail(409, '다른 기기에서 이 계정의 이름을 바꿨어요. 현재 계정을 확인한 뒤 다시 저장해 주세요.');
    }
    member.name = name;
    return { ok: true, name };
  }
  if (route === 'shifts') return saveShifts(room, body);
  if (route === 'state') {
    return {
      multiplePushDevices: (member.webSubscriptions?.length || 0) > 1,
      remindersEnabled: member.remindersEnabled !== false,
      dayAlerts: member.dayAlerts || {},
      items: room.items.map(item => publicRoomItem(member, item)),
      members: room.members.map(({ id, name, roster }) => ({ id, name, ...(roster ? { roster } : {}) })),
      memberId: member.id,
      invite: room.members.length === 1 ? room.invite : null
    };
  }
  if (route === 'add') {
    const { kind } = body;
    if (!['event', 'task', 'grocery'].includes(kind)) throw fail(400, '항목 종류를 확인하세요.');
    const requestId = body.requestId;
    if (requestId !== undefined) {
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(requestId)) {
        throw fail(400, '요청을 확인하세요.');
      }
      const previous = room.items.find(item => item.author === member.id && item.requestId === requestId);
      if (previous) return { ...publicRoomItem(member, previous), duplicate: true };
      const receipt = member.recentAdds?.find(entry => entry.requestId === requestId);
      if (receipt) return { id: receipt.itemId, duplicate: true };
    }
    const fields = itemFields(kind, body);
    const parent = validatedParent(room, kind, body.parent);
    const assignee = kind === 'task' ? validatedAssignee(room, body.assignee) : null;
    const eventOwner = kind === 'event' ? validatedEventOwner(room, body.eventOwner === undefined ? member.id : body.eventOwner) : undefined;
    const timestamp = new Date().toISOString();
    const item = { id: crypto.randomUUID(), kind, ...fields, ...repeatFields(kind, body, fields.date), parent, author: member.id, assignee,
      ...(kind === 'event' ? { eventOwner } : {}),
      done: false, createdAt: timestamp, updatedAt: timestamp, completedAt: null,
      ...(requestId === undefined ? {} : { requestId }) };
    room.items.push(item);
    if (requestId !== undefined) {
      member.recentAdds = [...(member.recentAdds || []).slice(-99), { requestId, itemId: item.id }];
    }
    return item;
  }
  if (route === 'clear-completed') {
    if (!['task', 'grocery'].includes(body.kind)) throw fail(400, '항목 종류를 확인하세요.');
    const before = room.items.length;
    for (const series of room.items.filter(entry => entry.kind === body.kind && entry.repeat)) {
      for (const [index, change] of Object.entries(series.exceptions || {})) {
        if (change.done) series.exceptions[index] = { skipped: true };
      }
    }
    room.items = room.items.filter(item => item.kind !== body.kind || !item.done);
    return { ok: true, removed: before - room.items.length };
  }
  if (route === 'update') {
    const match = findOccurrence(room, body.id);
    const item = match?.item || room.items.find(item => item.id === body.id && !item.repeat);
    const series = match?.series;
    const future = series && body.scope === 'future';
    if (series && ['remove', 'edit'].includes(body.action) && body.expectedUpdatedAt !== item.updatedAt) {
      throw fail(409, '다른 변경이 있어요. 다시 열어 주세요.');
    }
    if (!item) throw fail(404, '항목을 찾을 수 없어요.');
    if (item.source === 'icloud' || item.calendarPublishedBy) throw fail(409, 'iCloud와 연결된 일정은 캘린더 편집 기능에서 변경해 주세요.');
    if (body.action === 'remove') {
      if (future && isReminderDay(series)) {
        for (const account of room.members) delete account.dayAlerts?.[series.id];
      }
      if (future) series.stopIndex = item.index;
      else if (series) (series.exceptions ??= {})[item.index] = { skipped: true };
      else room.items = room.items.filter(candidate => candidate.id !== item.id);
      for (const candidate of room.items) {
        if (candidate.parent === item.id || (future && candidate.parent?.startsWith(series.id + ':') && Number(candidate.parent.split(':')[1]) >= item.index)) {
          candidate.parent = null;
          candidate.updatedAt = nextTimestamp(candidate.updatedAt);
        }
      }
      return { ok: true };
    }
    if (body.action === 'edit') {
      if (Object.hasOwn(body, 'expectedUpdatedAt') && body.expectedUpdatedAt !== (item.updatedAt ?? null)) {
        throw fail(409, '상대가 먼저 변경했어요. 이 창을 닫고 최신 항목을 다시 열어주세요.');
      }
      const fields = itemFields(item.kind, body, item);
      const parent = body.parent === undefined ? item.parent : validatedParent(room, item.kind, body.parent);
      const assignee = item.kind === 'task' && body.assignee !== undefined
        ? validatedAssignee(room, body.assignee) : item.assignee;
      if (item.kind === 'event' && body.eventOwner !== undefined) {
        fields.eventOwner = validatedEventOwner(room, body.eventOwner);
      }
      if (!series || future) {
        const rule = repeatFields(item.kind, body, fields.date);
        if (future) {
          if (rule.repeat === series.repeat && fields.date === item.date) {
            rule.anchorDay = series.anchorDay || Number(series.date.slice(-2));
          }
          const { repeat, exceptions, stopIndex, requestId, anchorDay, lunarYear, lunarMonth, lunarDay, leap, ...base } = series;
          const replacement = { ...base, ...fields, ...rule, parent, assignee, id: crypto.randomUUID(), updatedAt: nextTimestamp(item.updatedAt) };
          if (rule.repeat) {
            if (stopIndex != null) replacement.stopIndex = stopIndex - item.index;
            for (const [key, change] of Object.entries(exceptions || {})) {
              if (Number(key) > item.index) (replacement.exceptions ??= {})[Number(key) - item.index] = change;
            }
          }
          if (item.done && rule.repeat) {
            (replacement.exceptions ??= {})[0] = { done: true, completedAt: item.completedAt };
          } else if (!rule.repeat) {
            Object.assign(replacement, { done: item.done, completedAt: item.completedAt });
          }
          for (const account of room.members) {
            if (!account.dayAlerts?.[series.id]) continue;
            if (isReminderDay(replacement)) account.dayAlerts[replacement.id] = account.dayAlerts[series.id];
            delete account.dayAlerts[series.id];
          }
          series.stopIndex = item.index;
          room.items.push(replacement);
          for (const task of room.items) {
            if (!task.parent?.startsWith(series.id + ':')) continue;
            const offset = Number(task.parent.split(':')[1]) - item.index;
            if (offset >= 0) task.parent = rule.repeat ? replacement.id + ':' + offset : offset ? null : replacement.id;
          }
          return { ok: true, item: publicRoomItem(member, replacement) };
        }
        Object.assign(fields, rule);
        if (rule.repeat) {
          for (const task of room.items) if (task.parent === item.id) task.parent += ':0';
          if (item.done) {
            item.exceptions = { 0: { done: true, completedAt: item.completedAt } };
            item.done = false;
            item.completedAt = null;
          }
        }
      }
      Object.assign(item, fields, { parent, assignee });
    } else if (body.action === 'claim' && item.kind === 'task' && !item.done) {
      if (item.assignee && item.assignee !== member.id) throw fail(409, '이미 상대가 맡았어요.');
      item.assignee = item.assignee ? null : member.id;
    } else if (body.action === 'assign' && item.kind === 'task' && !item.done) {
      if (!Object.hasOwn(body, 'assignee')) throw fail(400, '담당자를 확인하세요.');
      item.assignee = validatedAssignee(room, body.assignee);
    } else if (body.action === 'done' && item.kind !== 'event' && typeof body.done === 'boolean') {
      if (item.done === body.done) return { ok: true };
      item.done = body.done;
      item.completedAt = body.done ? new Date().toISOString() : null;
    } else {
      throw fail(400, '변경할 수 없는 항목이에요.');
    }
    item.updatedAt = nextTimestamp(item.updatedAt);
    if (series) {
      const changes = { ...series.exceptions?.[item.index], updatedAt: item.updatedAt };
      if (body.action === 'edit') {
        for (const key of ['title','time','date','endTime','location','notes','priority','assignee','eventOwner','parent']) {
          if (key in item) changes[key] = item[key];
        }
      } else if (body.action === 'done') {
        Object.assign(changes, { done: item.done, completedAt: item.completedAt });
      } else changes.assignee = item.assignee;
      (series.exceptions ??= {})[item.index] = changes;
    }
    return { ok: true, item: publicRoomItem(member, item) };
  }
  throw fail(404, '페이지를 찾을 수 없어요.');
}

export function nextTimestamp(previous) {
  const time = Date.parse(previous);
  return new Date(Math.max(Date.now(), Number.isFinite(time) ? time + 1 : 0)).toISOString();
}

export function calendarWritableFor(member, item) {
  const connection = member.calendarConnection;
  const owner = item.source === 'icloud' ? item.importedBy : item.calendarPublishedBy;
  return Boolean(item.kind === 'event' && connection && connection.method !== 'link'
    && owner === member.id && item.remoteEditable === true && item.remoteResource && item.remoteEtag
    && connection.selectedIds.includes(item.sourceCalendar)
    && connection.calendars.some(calendar => calendar.id === item.sourceCalendar && calendar.writable));
}

export function publicRoomItem(member, item) {
  const { sourceCalendar, externalKey, remoteResource, remoteEtag, remoteEditable, remoteUid, calendarPublishedBy, ...publicItem } = item;
  if (item.kind === 'event' && (item.source === 'icloud' || calendarPublishedBy)) {
    publicItem.calendarEditable = calendarWritableFor(member, item);
    publicItem.calendarPublished = Boolean(calendarPublishedBy);
  }
  return publicItem;
}

const groceryCategories = ['produce', 'dairy', 'meat', 'pantry', 'frozen', 'household', 'other'];

function validatedParent(room, kind, value) {
  if (value === undefined || value === null || value === '') return null;
  if (kind !== 'task' || (!room.items.some(item => item.id === value && item.kind === 'event' && !item.repeat) && findOccurrence(room, value)?.item.kind !== 'event')) {
    throw fail(400, '연결할 일정을 확인하세요.');
  }
  return value;
}

function validatedAssignee(room, value) {
  if (value === undefined || value === null || value === '') return null;
  if (!room.members.some(member => member.id === value)) throw fail(400, '담당자를 확인하세요.');
  return value;
}

export function validatedEventOwner(room, value) {
  if (value === 'both' || room.members.some(member => member.id === value)) return value;
  throw fail(400, '일정의 주인공을 확인하세요.');
}

export function itemFields(kind, body, previous = {}) {
  const value = field => body[field] === undefined ? previous[field] : body[field];
  const title = string(value('title'), 120);
  const date = trimmed(value('date'));
  const time = trimmed(value('time'));
  if (!title) throw fail(400, '항목 이름을 입력하세요.');
  if (kind === 'event' || date) {
    const day = new Date(date + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(day.getTime())
        || day.toISOString().slice(0, 10) !== date) {
      throw fail(400, '날짜를 확인하세요.');
    }
  }
  const isTime = input => /^([01]\d|2[0-3]):[0-5]\d$/.test(input);
  if (time && !isTime(time)) throw fail(400, '시간을 확인하세요.');
  const fields = { title, date, time, notes: string(value('notes'), 400) };
  if (kind === 'event') {
    const endTime = !time && body.endTime === undefined ? '' : trimmed(value('endTime'));
    if (endTime && (!isTime(endTime) || !time || endTime <= time)) {
      throw fail(400, '종료 시간은 시작 시간보다 늦어야 해요.');
    }
    Object.assign(fields, { endTime, location: string(value('location'), 120) });
  }
  if (kind === 'task') {
    const priority = value('priority') || 'normal';
    if (!['normal', 'high', 'low'].includes(priority)) throw fail(400, '중요도를 확인하세요.');
    fields.priority = priority;
  }
  if (kind === 'grocery') {
    const category = value('category') || 'other';
    if (!groceryCategories.includes(category)) throw fail(400, '장보기 분류를 확인하세요.');
    Object.assign(fields, { category, quantity: string(value('quantity'), 40) });
  }
  return fields;
}

function validatedSubscription(body) {
  let endpoint;
  try { endpoint = new URL(body.endpoint); } catch { throw fail(400, '알림 주소를 확인하세요.'); }
  const allowed = ['web.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com'];
  if (endpoint.protocol !== 'https:' || !(allowed.includes(endpoint.hostname) || endpoint.hostname.endsWith('.push.apple.com')) || endpoint.port
      || endpoint.username || endpoint.password || endpoint.hash || endpoint.href.length > 2048) {
    throw fail(400, '지원하지 않는 알림 주소예요.');
  }
  const { p256dh, auth } = body.keys || {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string'
      || !/^[A-Za-z0-9_-]{87}$/.test(p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(auth)) {
    throw fail(400, '알림 키를 확인하세요.');
  }
  return { endpoint: endpoint.href, keys: { p256dh, auth } };
}

export function webPushRecipients(rooms, actorToken, item) {
  const room = rooms.find(space => space.members.some(member => member.token === actorToken && member.id === item.author));
  return room?.members.filter(member => member.id !== item.author).flatMap(member => member.webSubscriptions || []) || [];
}
