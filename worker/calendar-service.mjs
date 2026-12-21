import { fail, itemFields, nextTimestamp, validatedEventOwner, calendarWritableFor, publicRoomItem } from '../model.mjs';
import { discoverICloudCalendars, fetchICloudEvents } from './caldav.mjs';
import { normalizeICloudPublicURL, fetchICloudPublishedCalendar } from './public-ical.mjs';
import { createICloudEvent, updateICloudEvent, deleteICloudEvent, readICloudEvent } from './caldav-write.mjs';

export const calendarRoutes = new Set(['calendar-connect', 'calendar-link', 'calendar-select', 'calendar-sync', 'calendar-disconnect', 'calendar-feed', 'calendar-write', 'calendar-publish', 'calendar-write-target']);
const calendarSyncInterval = 5 * 60 * 1000;
const calendarManualInterval = 15 * 1000;
const calendarMaxSelected = 5;
const calendarPermissionsInterval = 24 * 60 * 60 * 1000;
const calendarMaxEvents = 600;
const calendarTimeZone = 'Asia/Seoul';

function calendarAccount(rooms, token) {
  const room = token && rooms.find(entry => entry.members.some(member => member.token === token));
  if (!room) throw fail(401, '공유 공간에 먼저 연결하세요.');
  return { room, member: room.members.find(member => member.token === token) };
}

export function calendarKeyAvailable(key) {
  return typeof key === 'string' && /^[0-9a-f]{64}$/i.test(key);
}

function calendarRandomToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function calendarCryptoKey(key) {
  if (!calendarKeyAvailable(key)) throw fail(503, '캘린더 연동을 준비 중이에요.');
  const bytes = Uint8Array.from(key.match(/../g), part => parseInt(part, 16));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function calendarBytesToBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

async function encryptCalendarCredentials(key, memberId, credentials) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(memberId) },
    await calendarCryptoKey(key), new TextEncoder().encode(JSON.stringify(credentials)));
  return { iv: calendarBytesToBase64(iv), ciphertext: calendarBytesToBase64(new Uint8Array(cipher)) };
}

async function decryptCalendarCredentials(key, memberId, encrypted) {
  try {
    const bytes = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes(encrypted.iv), additionalData: new TextEncoder().encode(memberId) },
      await calendarCryptoKey(key), bytes(encrypted.ciphertext));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw fail(503, '연결 정보를 읽을 수 없어요. iCloud 계정을 다시 연결해 주세요.');
  }
}

function calendarAccountHint(email) {
  if (typeof email !== 'string') return null;
  const match = /^([^@])[^@]*@([^@]+)$/.exec(email);
  return match ? match[1] + '***@' + match[2] : null;
}

export function calendarPublicState(rooms, token, key) {
  const { room, member } = calendarAccount(rooms, token);
  const connection = member.calendarConnection;
  const selectedIds = connection?.selectedIds || [];
  const writeTargetConfigured = calendarWriteTargetConfigured(connection);
  const suggestedWriteCalendarId = !writeTargetConfigured && connection?.method !== 'link'
    ? connection?.calendars.find(calendar => selectedIds.includes(calendar.id) && calendar.writable === true)?.id || null
    : null;
  return {
    connected: Boolean(connection),
    method: connection ? connection.method || 'account' : null,
    accountHint: connection?.method !== 'link' ? connection?.accountHint || null : null,
    importedCount: connection?.lastSyncAt ? room.items.filter(item => item.source === 'icloud' && item.importedBy === member.id).length : null,
    available: calendarKeyAvailable(key),
    roomConnected: room.members.some(account => account.calendarConnection?.selectedIds.length),
    calendars: (connection?.calendars || []).map(({ id, name, writable }) => ({
      id, name, writable, selected: selectedIds.includes(id)
    })),
    selectedIds,
    defaultWriteCalendarId: writeTargetConfigured ? connection.defaultWriteCalendarId : null,
    writeTargetConfigured,
    suggestedWriteCalendarId,
    lastSyncAt: connection?.lastSyncAt || null,
    status: connection?.lastError ? 'error' : connection?.lastSyncAt ? 'synced' : 'ready',
    error: connection?.lastError || '',
    feedEnabled: Boolean(member.calendarFeedToken),
    range: { pastDays: 30, futureDays: 330 }
  };
}

function calendarDateRange(now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: calendarTimeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
  const day = offset => {
    const date = new Date(today + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  };
  return { from: day(-30), to: day(330) };
}

function calendarDue(connection, force, now) {
  if (!connection?.selectedIds.length) return false;
  const last = Date.parse(connection.lastAttemptAt || connection.lastSyncAt);
  return !Number.isFinite(last) || now - last >= (force ? calendarManualInterval : calendarSyncInterval);
}

async function prepareCalendarRefresh(member, room, key, now, fetcher) {
  const connection = member.calendarConnection;
  const attemptAt = new Date(now).toISOString();
  const update = { memberId: member.id, version: connection.version, previousAttempt: connection.lastAttemptAt || null, writeEpoch: connection.writeEpoch || null, attemptAt };
  try {
    const credentials = await decryptCalendarCredentials(key, member.id, connection.credentials);
    if (connection.method !== 'link') update.accountHint = calendarAccountHint(credentials.email);
    // Older connections may have cached incomplete DAV privilege metadata.
    // Refresh it at most daily without changing selected calendars or blocking
    // an otherwise successful sync when Apple metadata lookup is unavailable.
    const checked = Date.parse(connection.permissionsCheckedAt);
    if (connection.method !== 'link' && (!Number.isFinite(checked) || now - checked >= calendarPermissionsInterval)) {
      update.permissionsCheckedAt = attemptAt;
      try {
        update.calendars = await discoverICloudCalendars(credentials.email, credentials.password, fetcher);
      } catch {}
    }
    const range = calendarDateRange(new Date(now));
    const events = [];
    for (const calendar of connection.calendars.filter(entry => connection.selectedIds.includes(entry.id))) {
      let entries;
      if (connection.method === 'link') {
        const linked = credentials.links?.find(entry => entry.id === calendar.id);
        if (!linked) throw fail(503, '연결한 캘린더 주소를 확인할 수 없어요. 다시 연결해 주세요.');
        entries = (await fetchICloudPublishedCalendar(linked.url, range.from, range.to, fetcher)).events;
      } else {
        entries = await fetchICloudEvents(credentials.email, credentials.password, calendar.id, range.from, range.to, fetcher);
      }
      events.push(...entries.map(event => ({ ...event, sourceCalendar: calendar.id, calendarName: calendar.name })));
      if (events.length > calendarMaxEvents) throw fail(413, '가져올 일정이 너무 많아요. 연결할 캘린더 수를 줄여주세요.');
    }
    if (connection.method !== 'link') {
      const absent = room.items.filter(item => item.calendarPublishedBy === member.id
        && connection.selectedIds.includes(item.sourceCalendar) && item.remoteResource
        && item.date >= range.from && item.date < range.to
        && !events.some(event => event.sourceCalendar === item.sourceCalendar && event.remoteResource === item.remoteResource));
      update.confirmedDeletions = [];
      update.complexItems = [];
      // An empty date report cannot distinguish deletion from moving beyond its
      // range. Check individual resources before removing a native publication.
      // Bound extra reads and keep the local copy when a request fails.
      for (const item of absent.slice(0, 5)) {
        try {
          const remote = await readICloudEvent(credentials.email, credentials.password, item.sourceCalendar, item.remoteResource, fetcher);
          if (remote.deleted) {
            update.confirmedDeletions.push({ id: item.id, resource: item.remoteResource, etag: item.remoteEtag });
          } else if (remote.row) {
            events.push({ ...remote.row, sourceCalendar: item.sourceCalendar, calendarName: item.calendarName });
          } else {
            update.complexItems.push({ id: item.id, resource: item.remoteResource });
          }
        } catch {}
      }
    }
    return { ...update, events };
  } catch (error) {
    return { ...update, error: error.status ? error.message : 'iCloud 일정을 가져오지 못했어요. 다시 시도해 주세요.' };
  }
}

// Network requests happen before the database commit. Version and attempt guards
// prevent a delayed sync from restoring a disconnected account or stale selection.
export async function prepareCalendarAction(rooms, route, body, token, key, fetcher = fetch) {
  const { room, member } = calendarAccount(rooms, token);
  const connection = member.calendarConnection;
  if (route === 'calendar-feed') {
    const action = body.action;
    if (!['enable', 'rotate', 'disable', 'show'].includes(action)) throw fail(400, '구독 설정을 확인하세요.');
    return { route, action };
  }
  if (route === 'calendar-disconnect') return { route };
  if (!calendarKeyAvailable(key)) throw fail(503, '캘린더 연동을 준비 중이에요.');
  if (route === 'calendar-connect') {
    if (connection && body.replace !== true) throw fail(409, '현재 캘린더 연결을 변경하려면 다시 연결해 주세요.');
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const suppliedPassword = typeof body.password === 'string' ? body.password.trim() : '';
    const compactPassword = suppliedPassword.replace(/[\s\u2010-\u2015-]/g, '');
    const password = /^[A-Za-z]{16}$/.test(compactPassword) ? compactPassword.match(/.{4}/g).join('-') : suppliedPassword;
    if (!/^[^\s:@]+@[^\s:@]+\.[^\s:@]+$/.test(email) || email.length > 254 || !/^[A-Za-z]{4}(?:-[A-Za-z]{4}){3}$/.test(password)) {
      throw fail(400, 'Apple 계정 이메일과 앱 전용 암호를 확인하세요.');
    }
    const calendars = await discoverICloudCalendars(email, password, fetcher);
    if (!calendars.length) throw fail(400, '연결할 수 있는 iCloud 캘린더를 찾지 못했어요.');
    // A credential refresh for the same private account should preserve
    // selections and linked items for calendars that still exist. A failed
    // discovery never reaches commit, even when replacing another account.
    let sameAccount = false;
    if (connection && connection.method !== 'link') {
      try {
        const previous = await decryptCalendarCredentials(key, member.id, connection.credentials);
        sameAccount = previous.email?.toLowerCase() === email.toLowerCase();
      } catch {}
    }
    const credentials = await encryptCalendarCredentials(key, member.id, { email, password });
    return { route, previousVersion: connection?.version || null, sameAccount,
      connection: { version: crypto.randomUUID(), credentials, calendars, selectedIds: [], accountHint: calendarAccountHint(email),
        permissionsCheckedAt: new Date().toISOString(), lastSyncAt: null, lastAttemptAt: null } };
  }
  if (route === 'calendar-link') {
    const replacingAccount = Boolean(connection && connection.method !== 'link');
    if (replacingAccount && body.replace !== true) throw fail(409, '기존 Apple 계정 연결에서 공개 링크 방식으로 전환해 주세요.');
    const url = normalizeICloudPublicURL(body.url);
    const linkedConnection = replacingAccount ? null : connection;
    const previousLinks = linkedConnection ? (await decryptCalendarCredentials(key, member.id, linkedConnection.credentials)).links : [];
    const existing = previousLinks.find(link => link.url === url);
    if (!existing && previousLinks.length >= calendarMaxSelected) throw fail(400, '캘린더는 최대 5개까지 연결할 수 있어요.');
    const id = existing?.id || crypto.randomUUID();
    const range = calendarDateRange();
    const { name, events } = await fetchICloudPublishedCalendar(url, range.from, range.to, fetcher);
    const otherCount = replacingAccount ? 0 : room.items.filter(item => item.source === 'icloud' && item.importedBy === member.id && item.sourceCalendar !== id).length;
    if (otherCount + events.length > calendarMaxEvents) throw fail(413, '가져올 일정이 너무 많아요. 연결할 캘린더 수를 줄여주세요.');
    const calendar = { id, name: name.slice(0, 120), writable: false };
    const calendars = [...(linkedConnection?.calendars || []).filter(entry => entry.id !== id), calendar];
    const links = existing ? previousLinks : [...previousLinks, { id, url }];
    const selectedIds = [...new Set([...(linkedConnection?.selectedIds || []), id])];
    const credentials = await encryptCalendarCredentials(key, member.id, { links });
    const at = new Date().toISOString();
    return {
      route, previousVersion: connection?.version || null, id, replacingAccount,
      connection: { method: 'link', version: crypto.randomUUID(), credentials, calendars, selectedIds, lastSyncAt: at, lastAttemptAt: at },
      events: events.map(event => ({ ...event, sourceCalendar: id, calendarName: calendar.name })), at
    };
  }
  if (route === 'calendar-select') {
    if (!connection) throw fail(409, 'iCloud 계정을 먼저 연결하세요.');
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids)] : null;
    if (!ids || ids.length > calendarMaxSelected || ids.some(id => !connection.calendars.some(calendar => calendar.id === id))) {
      throw fail(400, '연결할 캘린더를 최대 5개까지 선택하세요.');
    }
    return { route, ids, version: connection.version };
  }
  if (route === 'calendar-write-target') {
    const id = body.calendarId;
    if (!connection || connection.method === 'link') throw fail(409, 'Apple 계정으로 먼저 연결하세요.');
    const onlyIfUnset = body.onlyIfUnset === true;
    if (!(onlyIfUnset && calendarWriteTargetConfigured(connection)) && id !== null && !writableCalendar(connection, id)) {
      throw fail(400, '공유 중인 편집 가능한 캘린더를 선택해 주세요.');
    }
    return { route, version: connection.version, id, onlyIfUnset };
  }
  if (route === 'calendar-write' || route === 'calendar-publish') {
    const item = room.items.find(entry => entry.id === body.id && entry.kind === 'event');
    if (!item) throw fail(404, '일정을 찾을 수 없어요. 새로고침해 주세요.');
    if (!connection || connection.method === 'link') throw fail(403, 'Apple 계정으로 연결한 일정만 아이폰 캘린더에서 직접 변경할 수 있어요.');
    if (!Object.hasOwn(body, 'expectedUpdatedAt') || body.expectedUpdatedAt !== (item.updatedAt ?? null)) {
      throw fail(409, '일정이 먼저 변경됐어요. 최신 내용을 다시 열어주세요.');
    }
    if (route === 'calendar-publish') {
      if (item.repeat || item.source === 'icloud' || item.calendarPublishedBy || item.author !== member.id) throw fail(403, '내가 직접 등록한 미연결 일정만 아이폰에 저장할 수 있어요.');
      const calendar = writableCalendar(connection, body.calendarId || connection.defaultWriteCalendarId);
      if (!calendar) throw fail(400, '공유 중인 편집 가능한 캘린더를 선택해 주세요.');
      const fields = itemFields('event', {}, item);
      const { email, password } = await decryptCalendarCredentials(key, member.id, connection.credentials);
      const remote = await createICloudEvent(email, password, calendar.id, item.id, fields, fetcher);
      return { route, version: connection.version, id: item.id, previousUpdatedAt: item.updatedAt ?? null, remote,
        calendar, at: new Date().toISOString() };
    }
    if (!calendarWritableFor(member, item)) throw fail(403, '내가 연결한 편집 가능한 단일 일정만 변경할 수 있어요.');
    const calendar = writableCalendar(connection, item.sourceCalendar);
    if (!['edit', 'remove'].includes(body.action)) throw fail(400, '일정 변경 방법을 확인하세요.');
    const fields = body.action === 'edit' ? itemFields('event', body, item) : null;
    const eventOwner = body.action === 'edit' && item.source !== 'icloud' && body.eventOwner !== undefined
      ? validatedEventOwner(room, body.eventOwner) : undefined;
    const { email, password } = await decryptCalendarCredentials(key, member.id, connection.credentials);
    const remote = body.action === 'edit'
      ? await updateICloudEvent(email, password, calendar.id, item.remoteResource, fields, item.remoteEtag, fetcher)
      : await deleteICloudEvent(email, password, calendar.id, item.remoteResource, item.remoteEtag, fetcher);
    return { route, action: body.action, version: connection.version, id: item.id,
      previousUpdatedAt: item.updatedAt ?? null, previousEtag: item.remoteEtag,
      previousResource: item.remoteResource, remote, calendar, eventOwner, at: new Date().toISOString() };
  }
  if (route === 'calendar-sync') {
    const now = Date.now();
    const candidates = body.automatic === true ? room.members : [member];
    const due = candidates.filter(account => calendarDue(account.calendarConnection, body.force === true && account.id === member.id, now));
    const updates = await Promise.all(due.map(account => prepareCalendarRefresh(account, room, key, now, fetcher)));
    return { route, updates };
  }
  throw fail(404, '페이지를 찾을 수 없어요.');
}

function writableCalendar(connection, id) {
  if (connection?.method === 'link' || !connection?.selectedIds.includes(id)) return null;
  return connection.calendars.find(calendar => calendar.id === id && calendar.writable === true) || null;
}

function calendarWriteTargetConfigured(connection) {
  return Boolean(connection && connection.method !== 'link'
    && (connection.defaultWriteCalendarId === null || writableCalendar(connection, connection.defaultWriteCalendarId)));
}

function calendarRemoteFields(event, calendarId, calendarName) {
  return {
    title: event.title.slice(0, 120), date: event.date, time: event.time, endTime: event.endTime,
    location: event.location.slice(0, 120), notes: event.notes.slice(0, 400),
    calendarName, sourceCalendar: calendarId,
    remoteResource: event.remoteResource || null, remoteEtag: event.remoteEtag || null,
    remoteEditable: event.remoteEditable === true, remoteUid: event.remoteUid || null
  };
}

function detachPublishedCalendarItems(room, memberId, shouldDetach) {
  for (const item of room.items) {
    if (item.calendarPublishedBy !== memberId || !shouldDetach(item)) continue;
    for (const field of ['calendarPublishedBy', 'sourceCalendar', 'calendarName', 'remoteResource', 'remoteEtag', 'remoteEditable', 'remoteUid']) delete item[field];
    item.updatedAt = nextTimestamp(item.updatedAt);
  }
}

function removeCalendarItem(room, id) {
  room.items = room.items.filter(item => item.id !== id);
  for (const item of room.items) {
    if (item.parent === id) {
      item.parent = null;
      item.updatedAt = nextTimestamp(item.updatedAt);
    }
  }
}

const calendarContentFields = ['title', 'date', 'time', 'endTime', 'location', 'notes'];

function purgeImportedCalendarItems(room, memberId, shouldRemove) {
  const removed = new Set(room.items.filter(item => item.source === 'icloud' && item.importedBy === memberId && shouldRemove(item)).map(item => item.id));
  if (!removed.size) return;
  room.items = room.items.filter(item => !removed.has(item.id));
  for (const item of room.items) {
    if (removed.has(item.parent)) {
      item.parent = null;
      item.updatedAt = new Date().toISOString();
    }
  }
}

function replaceImportedCalendarItems(room, member, incoming, updatedAt, calendarId = null) {
  const inScope = item => calendarId === null || item.sourceCalendar === calendarId;
  const imports = room.items.filter(item => item.source === 'icloud' && item.importedBy === member.id && inScope(item));
  const existing = new Map(imports.map(item => [item.externalKey, item]));
  const published = room.items.filter(item => item.calendarPublishedBy === member.id && inScope(item));
  const retainedKeys = new Set(), retainedItems = new Set();
  // Single editable events can move dates while preserving their local identity.
  // Never use a shared resource to identify recurring or multi-day occurrences.
  for (const event of incoming) {
    const externalKey = event.id;
    if (retainedKeys.has(externalKey)) continue;
    retainedKeys.add(externalKey);
    const fields = calendarRemoteFields(event, event.sourceCalendar, event.calendarName);
    const sameResource = item => event.remoteResource && item.remoteResource === event.remoteResource
      && item.sourceCalendar === event.sourceCalendar;
    const singleResource = event.remoteResource && incoming.filter(entry => entry.remoteResource === event.remoteResource && entry.sourceCalendar === event.sourceCalendar).length === 1;
    let previous = singleResource ? published.find(sameResource) : null;
    if (!previous && singleResource && event.remoteUid) previous = published.find(item => item.remoteUid === event.remoteUid && item.sourceCalendar === event.sourceCalendar);
    if (!previous && event.remoteEditable && event.remoteUid) {
      // Recover a successful deterministic publication if the local receipt was
      // lost. Match only our own native event and identical content.
      previous = room.items.find(item => item.id === event.remoteUid && item.kind === 'event'
        && !item.source && !item.calendarPublishedBy && item.author === member.id
        && calendarContentFields.every(field => item[field] === fields[field]));
      if (previous) previous.calendarPublishedBy = member.id;
    }
    if (!previous) previous = existing.get(externalKey)
      || (event.remoteEditable ? imports.find(item => item.remoteEditable && sameResource(item)) : null);
    if (previous) {
      retainedItems.add(previous.id);
      if (previous.source === 'icloud') fields.externalKey = externalKey;
      if (Object.keys(fields).some(key => previous[key] !== fields[key])) {
        Object.assign(previous, fields, { updatedAt: nextTimestamp(previous.updatedAt) });
      }
    } else {
      const item = {
        id: crypto.randomUUID(), kind: 'event', ...fields, source: 'icloud',
        externalKey, importedBy: member.id, author: member.id, parent: null, assignee: null,
        done: false, createdAt: updatedAt, updatedAt, completedAt: null
      };
      room.items.push(item);
      retainedItems.add(item.id);
    }
  }
  purgeImportedCalendarItems(room, member.id, item => inScope(item) && !retainedItems.has(item.id));
}

export function commitCalendarAction(rooms, prepared, token) {
  const { room, member } = calendarAccount(rooms, token);
  const connection = member.calendarConnection;
  if (prepared.route === 'calendar-feed') {
    let changed = false;
    if (prepared.action === 'rotate' || (prepared.action === 'enable' && !member.calendarFeedToken)) {
      member.calendarFeedToken = calendarRandomToken();
      changed = true;
    } else if (prepared.action === 'disable' && member.calendarFeedToken) {
      delete member.calendarFeedToken;
      changed = true;
    }
    return { changed, result: { urlPath: member.calendarFeedToken ? '/calendar/' + member.calendarFeedToken + '.ics' : null } };
  }
  if (prepared.route === 'calendar-disconnect') {
    if (!connection) return { changed: false, result: { ok: true } };
    delete member.calendarConnection;
    detachPublishedCalendarItems(room, member.id, () => true);
    purgeImportedCalendarItems(room, member.id, () => true);
    return { changed: true, result: { ok: true } };
  }
  if (prepared.route === 'calendar-connect') {
    if ((connection?.version || null) !== prepared.previousVersion) throw fail(409, '연결 설정이 변경됐어요. 다시 열어주세요.');
    const discovered = prepared.connection.calendars;
    const selectedIds = prepared.sameAccount
      ? connection.selectedIds.filter(id => discovered.some(calendar => calendar.id === id))
      : [];
    // Keep previously selected calendars even if discovery order changes in
    // an unusually large account and a selection falls beyond the display cap.
    const keep = new Set(selectedIds);
    for (const calendar of discovered) {
      if (keep.size >= 100) break;
      keep.add(calendar.id);
    }
    const calendars = discovered.filter(calendar => keep.has(calendar.id));
    const next = { ...prepared.connection, calendars, selectedIds };
    if (prepared.sameAccount && (connection.defaultWriteCalendarId === null
      || writableCalendar(next, connection.defaultWriteCalendarId))) {
      next.defaultWriteCalendarId = connection.defaultWriteCalendarId;
    }
    detachPublishedCalendarItems(room, member.id, item => !selectedIds.includes(item.sourceCalendar));
    purgeImportedCalendarItems(room, member.id, item => !selectedIds.includes(item.sourceCalendar));
    member.calendarConnection = next;
    return { changed: true, result: { calendars, selectedIds } };
  }
  if (prepared.route === 'calendar-link') {
    if ((connection?.version || null) !== prepared.previousVersion) throw fail(409, '연결 설정이 변경됐어요. 다시 열어주세요.');
    const otherCount = prepared.replacingAccount ? 0 : room.items.filter(item => item.source === 'icloud' && item.importedBy === member.id && item.sourceCalendar !== prepared.id).length;
    if (otherCount + prepared.events.length > calendarMaxEvents) throw fail(413, '가져올 일정이 너무 많아요. 연결할 캘린더 수를 줄여주세요.');
    if (prepared.replacingAccount) {
      detachPublishedCalendarItems(room, member.id, () => true);
      purgeImportedCalendarItems(room, member.id, () => true);
    }
    member.calendarConnection = prepared.connection;
    replaceImportedCalendarItems(room, member, prepared.events, prepared.at, prepared.id);
    return { changed: true, result: { ok: true } };
  }
  if (prepared.route === 'calendar-select') {
    if (!connection || connection.version !== prepared.version) throw fail(409, '연결 설정이 변경됐어요. 다시 열어주세요.');
    if (JSON.stringify(connection.selectedIds) === JSON.stringify(prepared.ids)) return { changed: false, result: { ok: true } };
    connection.selectedIds = prepared.ids;
    connection.version = crypto.randomUUID();
    connection.lastSyncAt = connection.lastAttemptAt = null;
    delete connection.lastError;
    if (connection.defaultWriteCalendarId != null && !prepared.ids.includes(connection.defaultWriteCalendarId)) {
      delete connection.defaultWriteCalendarId;
    }
    detachPublishedCalendarItems(room, member.id, item => !prepared.ids.includes(item.sourceCalendar));
    purgeImportedCalendarItems(room, member.id, item => !prepared.ids.includes(item.sourceCalendar));
    return { changed: true, result: { ok: true } };
  }

  if (prepared.route === 'calendar-write-target') {
    if (!connection || connection.version !== prepared.version) throw fail(409, '연결 설정이 변경됐어요. 다시 열어주세요.');
    // The suggested destination is only remembered on the first explicit
    // choice. Another device may configure it while an event is being saved.
    if (prepared.onlyIfUnset && calendarWriteTargetConfigured(connection)) return { changed: false, result: { ok: true } };
    if (prepared.id !== null && !writableCalendar(connection, prepared.id)) {
      throw fail(400, '공유 중인 편집 가능한 캘린더를 선택해 주세요.');
    }
    if (Object.hasOwn(connection, 'defaultWriteCalendarId') && connection.defaultWriteCalendarId === prepared.id) {
      return { changed: false, result: { ok: true } };
    }
    connection.defaultWriteCalendarId = prepared.id;
    return { changed: true, result: { ok: true } };
  }
  if (prepared.route === 'calendar-write' || prepared.route === 'calendar-publish') {
    // The upstream request has already succeeded; do not repeat it during a
    // database CAS retry. A concurrent disconnect or local edit is surfaced to
    // the caller without overwriting a newer local state.
    if (!connection || connection.version !== prepared.version) {
      return { changed: false, result: { ok: false, remoteSaved: true, error: '아이폰에는 반영됐지만 연결 정보가 바뀌었어요. 최신 일정을 다시 확인해 주세요.' } };
    }
    // Invalidate reports fetched before any successful write. A separate
    // epoch allows writes to different events without a configuration conflict.
    connection.writeEpoch = crypto.randomUUID();
    connection.lastAttemptAt = null;
    delete connection.lastError;
    const item = room.items.find(candidate => candidate.id === prepared.id);
    if (!item && prepared.action === 'remove') return { changed: true, result: { ok: true } };
    const sameWrite = item && prepared.remote?.remoteResource && item.remoteResource === prepared.remote.remoteResource
      && prepared.remote.remoteEtag && item.remoteEtag === prepared.remote.remoteEtag
      && (prepared.route !== 'calendar-publish' || item.calendarPublishedBy === member.id);
    if (!item || ((item.updatedAt ?? null) !== prepared.previousUpdatedAt && !sameWrite)) {
      return { changed: true, result: { ok: false, remoteSaved: true, error: '아이폰에는 반영됐지만 나란히 일정이 먼저 변경됐어요. 새로고침해 주세요.' } };
    }
    if (prepared.action === 'remove') {
      removeCalendarItem(room, item.id);
    } else {
      const fields = calendarRemoteFields(prepared.remote, prepared.calendar.id, prepared.calendar.name);
      if (item.source === 'icloud') fields.externalKey = prepared.remote.id;
      if (prepared.route === 'calendar-publish') fields.calendarPublishedBy = member.id;
      if (prepared.eventOwner !== undefined) fields.eventOwner = prepared.eventOwner;
      Object.assign(item, fields, { updatedAt: nextTimestamp(item.updatedAt) });
    }
    return { changed: true, result: { ok: true, ...(prepared.action === 'remove' ? {} : { item: publicRoomItem(member, item) }) } };
  }

  let changed = false;
  let ownError = '';
  for (const update of prepared.updates) {
    const account = room.members.find(candidate => candidate.id === update.memberId);
    const active = account?.calendarConnection;
    if (!active || active.version !== update.version || (active.lastAttemptAt || null) !== update.previousAttempt
      || (active.writeEpoch || null) !== update.writeEpoch) continue;
    active.lastAttemptAt = update.attemptAt;
    if (update.accountHint) active.accountHint = update.accountHint;
    if (update.permissionsCheckedAt) active.permissionsCheckedAt = update.permissionsCheckedAt;
    if (update.calendars) {
      active.calendars = active.calendars.map(calendar => {
        const fresh = update.calendars.find(entry => entry.id === calendar.id);
        return fresh || calendar;
      });
      if (active.defaultWriteCalendarId != null && !writableCalendar(active, active.defaultWriteCalendarId)) {
        delete active.defaultWriteCalendarId;
      }
    }
    changed = true;
    if (update.error) {
      active.lastError = update.error;
      if (account.id === member.id) ownError = update.error;
      continue;
    }
    replaceImportedCalendarItems(room, account, update.events, update.attemptAt);
    for (const deletion of update.confirmedDeletions || []) {
      const item = room.items.find(entry => entry.id === deletion.id && entry.calendarPublishedBy === account.id
        && entry.remoteResource === deletion.resource && entry.remoteEtag === deletion.etag);
      if (item) removeCalendarItem(room, item.id);
    }
    for (const complex of update.complexItems || []) {
      const item = room.items.find(entry => entry.id === complex.id && entry.calendarPublishedBy === account.id
        && entry.remoteResource === complex.resource);
      if (item?.remoteEditable) {
        item.remoteEditable = false;
        item.updatedAt = nextTimestamp(item.updatedAt);
      }
    }
    active.lastSyncAt = update.attemptAt;
    delete active.lastError;
  }
  return { changed, result: { ok: !ownError, skipped: !changed, ...(ownError ? { error: ownError } : {}) } };
}

export function calendarFeedRoom(rooms, path) {
  const token = /^\/calendar\/([a-f0-9]{64})\.ics$/.exec(path)?.[1];
  return token && rooms.find(room => room.members.some(member => member.calendarFeedToken === token));
}
