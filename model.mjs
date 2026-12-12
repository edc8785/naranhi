const secret = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('');
const string = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export const fail = (status, message) => Object.assign(new Error(message), { status });

export function apply(rooms, route, body, token) {
  if (route === 'create' || route === 'join') {
    const name = string(body.name, 30);
    if (!name) throw fail(400, '이름을 입력하세요.');
    const member = { id: crypto.randomUUID(), name, token: secret() };
    const room = route === 'create' ? { invite: secret(), members: [], items: [] }
      : rooms.find(room => room.invite === body.invite && room.members.length === 1);
    if (!room) throw fail(404, '사용할 수 없는 초대 링크예요.');
    room.members.push(member);
    if (route === 'create') rooms.push(room);
    return { token: member.token, memberId: member.id, invite: room.members.length === 1 ? room.invite : null };
  }

  const room = token && rooms.find(room => room.members.some(member => member.token === token));
  if (!room) throw fail(401, '공유 공간에 먼저 연결하세요.');
  const member = room.members.find(member => member.token === token);
  if (route === 'web-push') {
    const subscription = validatedSubscription(body);
    for (const space of rooms) {
      for (const account of space.members) {
        account.webSubscriptions = (account.webSubscriptions || []).filter(entry => entry.endpoint !== subscription.endpoint);
      }
    }
    member.webSubscriptions = [...member.webSubscriptions.slice(-4), subscription];
    return { ok: true };
  }
  if (route === 'web-test') {
    const subscription = member.webSubscriptions?.find(entry => entry.endpoint === body.endpoint);
    if (!subscription) throw fail(404, '이 기기에서 알림을 먼저 켜세요.');
    return subscription;
  }
  if (route === 'profile') {
    const name = string(body.name, 30);
    if (!name) throw fail(400, '이름을 입력하세요.');
    member.name = name;
    return { ok: true };
  }
  if (route === 'state') {
    return {
      items: room.items,
      members: room.members.map(({ id, name }) => ({ id, name })),
      memberId: member.id,
      invite: room.members.length === 1 ? room.invite : null
    };
  }
  if (route === 'add') {
    const { kind } = body;
    if (!['event', 'task', 'grocery'].includes(kind)) throw fail(400, '항목 종류를 확인하세요.');
    const fields = itemFields(kind, body);
    const parent = body.parent || null;
    if (parent && (kind !== 'task' || !room.items.some(item => item.id === parent && item.kind === 'event'))) {
      throw fail(400, '연결할 일정을 확인하세요.');
    }
    const item = { id: crypto.randomUUID(), kind, ...fields,
      parent, author: member.id, assignee: null, done: false };
    room.items.push(item);
    return item;
  }
  if (route === 'update') {
    const item = room.items.find(item => item.id === body.id);
    if (!item) throw fail(404, '항목을 찾을 수 없어요.');
    if (body.action === 'remove') {
      room.items = room.items.filter(candidate => candidate.id !== item.id);
      for (const candidate of room.items) {
        if (candidate.parent === item.id) candidate.parent = null;
      }
    } else if (body.action === 'edit') {
      Object.assign(item, itemFields(item.kind, body));
    } else if (body.action === 'claim' && item.kind === 'task' && !item.done) {
      if (item.assignee && item.assignee !== member.id) throw fail(409, '이미 상대가 맡았어요.');
      item.assignee = item.assignee ? null : member.id;
    } else if (body.action === 'done' && item.kind !== 'event' && typeof body.done === 'boolean') {
      item.done = body.done;
    } else {
      throw fail(400, '변경할 수 없는 항목이에요.');
    }
    return { ok: true };
  }
  throw fail(404, '페이지를 찾을 수 없어요.');
}

function itemFields(kind, body) {
  const title = string(body.title, 120);
  const date = string(body.date, 10);
  const time = string(body.time, 5);
  if (!title) throw fail(400, '항목 이름을 입력하세요.');
  if (kind === 'event' || date) {
    const value = new Date(date + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(value.getTime())
        || value.toISOString().slice(0, 10) !== date) {
      throw fail(400, '날짜를 확인하세요.');
    }
  }
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw fail(400, '시간을 확인하세요.');
  return { title, date, time, notes: string(body.notes, 400) };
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
