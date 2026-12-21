import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from './model.mjs';
import { calendarPublicState, prepareCalendarAction, commitCalendarAction, calendarFeedRoom } from './worker/calendar-service.mjs';
import { buildCalendarFeed, calendarFeedSubscriber } from './worker/calendar-feed.mjs';

const key = 'ab'.repeat(32);
const email = 'person@example.com';
const password = 'aaaa-bbbb-cccc-dddd';
const home = 'https://p42-caldav.icloud.com/123/calendars/';
const calendar = home + 'shared/';

function multistatus(href, properties) {
  const response = href ? '<D:response><D:href>' + href + '</D:href><D:propstat><D:prop>' + properties
    + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>' : '';
  return new Response('<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' + response + '</D:multistatus>', { status: 207 });
}

test('iCloud sharing is opt-in, private, idempotent and respects disconnect and deletion', async () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const partner = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  let remoteTitle = '아이폰 일정';
  let failSync = false;
  let empty = false;
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date()).replaceAll('-', '');
  const fetcher = async (url, init) => {
    assert.equal(init.headers.Authorization, 'Basic ' + btoa(email + ':' + password));
    if (url === 'https://caldav.icloud.com/') return multistatus('/', '<D:current-user-principal><D:href>/123/principal/</D:href></D:current-user-principal>');
    if (url.endsWith('/principal/')) return multistatus('/123/principal/', '<C:calendar-home-set><D:href>' + home + '</D:href></C:calendar-home-set>');
    if (url === home) return multistatus(calendar, '<D:displayname>공유 일정</D:displayname><D:resourcetype><C:calendar/></D:resourcetype>');
    if (failSync) return new Response(null, { status: 503 });
    assert.equal(init.method, 'REPORT');
    if (empty) return multistatus();
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:external', 'DTSTART;VALUE=DATE:' + date, 'SUMMARY:' + remoteTitle, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    return multistatus(calendar + 'example.ics', '<C:calendar-data><![CDATA[' + ics + ']]></C:calendar-data>');
  };
  async function run(route, body, token = owner.token) {
    return commitCalendarAction(rooms, await prepareCalendarAction(rooms, route, body, token, key, fetcher), token).result;
  }
  await run('calendar-connect', { email, password: '  aaaa bbbb–cccc-dddd  ' });
  assert.ok(!JSON.stringify(rooms).includes(email));
  assert.ok(!JSON.stringify(rooms).includes(password));
  assert.equal(calendarPublicState(rooms, owner.token, key).connected, true);
  assert.equal(calendarPublicState(rooms, owner.token, key).accountHint, 'p***@example.com');
  assert.equal(calendarPublicState(rooms, partner.token, key).accountHint, null);
  assert.equal(calendarPublicState(rooms, partner.token, key).calendars.length, 0);
  assert.equal(calendarPublicState(rooms, partner.token, key).roomConnected, false);
  assert.equal((await run('calendar-sync', { force: true })).skipped, true);
  assert.equal(rooms[0].items.length, 0);
  await run('calendar-select', { ids: [calendar] });
  // The other member's foreground refresh is sufficient to update the shared calendar.
  await run('calendar-sync', { automatic: true }, partner.token);
  const [first] = apply(rooms, 'state', {}, partner.token).items;
  assert.equal(first.title, remoteTitle);
  assert.equal(first.source, 'icloud');
  assert.ok(!first.externalKey && !first.sourceCalendar);
  assert.throws(() => apply(rooms, 'update', { id: first.id, action: 'remove' }, partner.token), { status: 409 });
  assert.equal((await run('calendar-sync', { automatic: true }, partner.token)).skipped, true);
  const connection = rooms[0].members[0].calendarConnection;
  connection.lastAttemptAt = '2000-01-01T00:00:00Z';
  remoteTitle = '수정된 일정';
  await run('calendar-sync', { force: true });
  assert.equal(rooms[0].items[0].id, first.id);
  assert.equal(rooms[0].items[0].title, remoteTitle);
  connection.lastAttemptAt = '2000-01-01T00:00:00Z';
  failSync = true;
  assert.equal((await run('calendar-sync', { force: true })).ok, false);
  assert.equal(rooms[0].items.length, 1);
  failSync = false;
  connection.lastAttemptAt = '2000-01-01T00:00:00Z';
  empty = true;
  await run('calendar-sync', { force: true });
  assert.equal(rooms[0].items.length, 0);
  connection.lastAttemptAt = '2000-01-01T00:00:00Z';
  empty = false;
  const pending = await prepareCalendarAction(rooms, 'calendar-sync', { force: true }, owner.token, key, fetcher);
  await run('calendar-disconnect', {});
  assert.equal(commitCalendarAction(rooms, pending, owner.token).result.skipped, true);
  assert.equal(rooms[0].items.length, 0);
  assert.equal(calendarPublicState(rooms, owner.token, key).connected, false);

  apply(rooms, 'add', { kind: 'event', title: '나란히 일정', date: date.slice(0,4) + '-' + date.slice(4,6) + '-' + date.slice(6) }, owner.token);
  const enabled = await run('calendar-feed', { action: 'enable' });
  const feedRoom = calendarFeedRoom(rooms, enabled.urlPath);
  assert.ok(buildCalendarFeed(feedRoom, calendarFeedSubscriber(feedRoom, enabled.urlPath)).includes('나란히 일정'));
  assert.equal((await run('calendar-feed', { action: 'show' }, partner.token)).urlPath, null);
  const rotated = await run('calendar-feed', { action: 'rotate' });
  assert.notEqual(enabled.urlPath, rotated.urlPath);
  assert.equal(calendarFeedRoom(rooms, enabled.urlPath), undefined);
  await run('calendar-feed', { action: 'disable' });
  assert.equal(calendarFeedRoom(rooms, rotated.urlPath), undefined);
});

test('iCloud public link connects without account credentials, supports a second calendar and hides source URLs', async () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const partner = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  const urls = [
    'webcal://p42-caldav.icloud.com/published/2/opaque-link-one',
    'webcal://p43-caldav.icloud.com/published/2/opaque-link-two'
  ];
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date()).replaceAll('-', '');
  let title = '첫 번째 일정';
  let omitFirst = false;
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push(url);
    assert.equal(options.method || 'GET', 'GET');
    assert.equal(new URL(url).protocol, 'https:');
    const first = url.includes('one');
    const events = first && omitFirst ? [] : [
      'BEGIN:VEVENT', 'UID:event', 'DTSTART;VALUE=DATE:' + date,
      'SUMMARY:' + (first ? title : '두 번째 일정'), 'END:VEVENT'
    ];
    return new Response(['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:' + (first ? '가족' : '일상'), ...events, 'END:VCALENDAR'].join('\r\n'));
  };
  async function run(route, body, token = owner.token) {
    return commitCalendarAction(rooms, await prepareCalendarAction(rooms, route, body, token, key, fetcher), token).result;
  }
  await run('calendar-link', { url: urls[0] });
  await run('calendar-link', { url: urls[1] });
  assert.equal(rooms[0].items.length, 2);
  const connection = rooms[0].members[0].calendarConnection;
  const existing = rooms[0].items.find(item => item.title === title);
  assert.ok(!JSON.stringify(rooms).includes('opaque-link'));
  assert.equal(calendarPublicState(rooms, owner.token, key).method, 'link');
  assert.equal(calendarPublicState(rooms, owner.token, key).writeTargetConfigured, false);
  assert.equal(calendarPublicState(rooms, owner.token, key).suggestedWriteCalendarId, null);
  assert.equal(calendarPublicState(rooms, owner.token, key).calendars.length, 2);
  assert.equal(calendarPublicState(rooms, partner.token, key).calendars.length, 0);
  assert.ok(!JSON.stringify(calendarPublicState(rooms, owner.token, key)).includes('opaque-link'));
  assert.equal((await run('calendar-link', { url: urls[0] })).ok, true);
  assert.equal(rooms[0].items.length, 2);
  assert.equal(rooms[0].items.find(item => item.title === title).id, existing.id);
  title = '수정한 일정';
  rooms[0].members[0].calendarConnection.lastAttemptAt = '2000-01-01T00:00:00Z';
  await run('calendar-sync', { automatic: true }, partner.token);
  assert.equal(rooms[0].items.find(item => item.id === existing.id).title, title);
  omitFirst = true;
  rooms[0].members[0].calendarConnection.lastAttemptAt = '2000-01-01T00:00:00Z';
  await run('calendar-sync', { force: true });
  assert.equal(rooms[0].items.length, 1);
  assert.equal(rooms[0].items[0].title, '두 번째 일정');
  assert.ok(requests.length >= 5);
  assert.ok(connection.credentials.ciphertext);
});

test('switching to a public link requires confirmation and preserves the existing connection when fetching fails', async () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const url = 'webcal://p42-caldav.icloud.com/published/2/switch-calendar';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date()).replaceAll('-', '');
  const accountFetch = async request => {
    if (request === 'https://caldav.icloud.com/') return multistatus('/', '<D:current-user-principal><D:href>/123/principal/</D:href></D:current-user-principal>');
    if (request.endsWith('/principal/')) return multistatus('/123/principal/', '<C:calendar-home-set><D:href>' + home + '</D:href></C:calendar-home-set>');
    if (request === home) return multistatus(calendar, '<D:displayname>기존 캘린더</D:displayname><D:resourcetype><C:calendar/></D:resourcetype>');
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:old', 'DTSTART;VALUE=DATE:' + date, 'SUMMARY:기존 일정', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    return multistatus(calendar + 'example.ics', '<C:calendar-data><![CDATA[' + ics + ']]></C:calendar-data>');
  };
  async function run(route, body, fetcher = accountFetch) {
    const prepared = await prepareCalendarAction(rooms, route, body, owner.token, key, fetcher);
    return commitCalendarAction(rooms, prepared, owner.token).result;
  }
  await run('calendar-connect', { email, password });
  await run('calendar-select', { ids: [calendar] });
  await run('calendar-sync', { force: true });
  assert.equal(rooms[0].items[0].title, '기존 일정');
  const previous = JSON.stringify(rooms);
  await assert.rejects(run('calendar-link', { url }), { status: 409 });
  await assert.rejects(run('calendar-link', { url, replace: true }, async () => new Response(null, { status: 404 })));
  assert.equal(JSON.stringify(rooms), previous);
  await run('calendar-link', { url, replace: true }, async () => new Response([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:새 일정', 'BEGIN:VEVENT', 'UID:new', 'DTSTART;VALUE=DATE:' + date,
    'SUMMARY:링크 일정', 'END:VEVENT', 'END:VCALENDAR'
  ].join('\r\n')));
  assert.equal(calendarPublicState(rooms, owner.token, key).method, 'link');
  assert.equal(calendarPublicState(rooms, owner.token, key).importedCount, 1);
  assert.equal(rooms[0].items.length, 1);
  assert.equal(rooms[0].items[0].title, '링크 일정');

  const linked = JSON.stringify(rooms);
  await assert.rejects(run('calendar-connect', { email, password }), { status: 409 });
  await assert.rejects(run('calendar-connect', { email, password, replace: true }, async () => new Response(null, { status: 401 })));
  assert.equal(JSON.stringify(rooms), linked);
  await run('calendar-connect', { email, password, replace: true });
  assert.equal(calendarPublicState(rooms, owner.token, key).method, 'account');
  assert.deepEqual(calendarPublicState(rooms, owner.token, key).selectedIds, []);
  assert.equal(rooms[0].items.length, 0);
});

test('private calendar write-back checks ownership and ETags, reconciles publications, and confirms remote deletion', async () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const partner = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const next = new Date(Date.parse(today + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  const existingHref = calendar + 'original.ics';
  const remote = new Map([[existingHref, { text: [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:original', 'DTSTART;VALUE=DATE:' + today.replaceAll('-', ''),
    'SUMMARY:아이폰 일정', 'END:VEVENT', 'END:VCALENDAR'
  ].join('\r\n'), etag: '"0"' }]]);
  let revision = 0;
  let writes = 0;
  let acceptedPassword = password;
  const fetcher = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Basic ' + btoa(email + ':' + acceptedPassword));
    if (options.method === 'PROPFIND') {
      if (url === 'https://caldav.icloud.com/') return multistatus('/', '<D:current-user-principal><D:href>/123/principal/</D:href></D:current-user-principal>');
      if (url.endsWith('/principal/')) return multistatus('/123/principal/', '<C:calendar-home-set><D:href>' + home + '</D:href></C:calendar-home-set>');
      return multistatus(calendar, '<D:displayname>공유 일정</D:displayname><D:resourcetype><C:calendar/></D:resourcetype><D:current-user-privilege-set><D:privilege><D:write/></D:privilege></D:current-user-privilege-set>');
    }
    if (options.method === 'REPORT') {
      const responses = [...remote].map(([href, entry]) => '<D:response><D:href>' + href + '</D:href><D:propstat><D:prop><D:getetag>' + entry.etag
        + '</D:getetag><C:calendar-data><![CDATA[' + entry.text + ']]></C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>');
      return new Response('<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' + responses.join('') + '</D:multistatus>', { status: 207 });
    }
    const entry = remote.get(url);
    if (options.method === 'GET') return entry ? new Response(entry.text, { headers: { ETag: entry.etag } }) : new Response(null, { status: 404 });
    if (options.headers['If-None-Match'] === '*' && entry) return new Response(null, { status: 412 });
    if (options.headers['If-Match'] && options.headers['If-Match'] !== entry?.etag) return new Response(null, { status: 412 });
    writes++;
    if (options.method === 'DELETE') {
      remote.delete(url);
      return new Response(null, { status: 204 });
    }
    assert.equal(options.method, 'PUT');
    const etag = '"' + ++revision + '"';
    remote.set(url, { text: options.body, etag });
    return new Response(null, { status: entry ? 204 : 201, headers: { ETag: etag } });
  };
  async function run(route, body, token = owner.token) {
    return commitCalendarAction(rooms, await prepareCalendarAction(rooms, route, body, token, key, fetcher), token).result;
  }
  async function sync() {
    rooms[0].members[0].calendarConnection.lastAttemptAt = '2000-01-01T00:00:00Z';
    return run('calendar-sync', { force: true });
  }
  const visible = (id, token = owner.token) => apply(rooms, 'state', {}, token).items.find(item => item.id === id);
  await run('calendar-connect', { email, password });
  const settings = () => calendarPublicState(rooms, owner.token, key);
  assert.equal(settings().suggestedWriteCalendarId, null);
  await run('calendar-select', { ids: [calendar] });
  assert.equal(settings().defaultWriteCalendarId, null);
  assert.equal(settings().writeTargetConfigured, false);
  assert.equal(settings().suggestedWriteCalendarId, calendar);
  assert.equal(writes, 0);

  const pendingPreference = await prepareCalendarAction(rooms, 'calendar-write-target',
    { calendarId: calendar, onlyIfUnset: true }, owner.token, key, fetcher);
  assert.equal(commitCalendarAction(rooms, await prepareCalendarAction(rooms, 'calendar-write-target',
    { calendarId: null }, owner.token, key, fetcher), owner.token).changed, true);
  assert.equal(commitCalendarAction(rooms, pendingPreference, owner.token).changed, false);
  assert.equal(settings().writeTargetConfigured, true);
  assert.equal(settings().defaultWriteCalendarId, null);
  assert.equal(settings().suggestedWriteCalendarId, null);
  await run('calendar-select', { ids: [] });
  await run('calendar-select', { ids: [calendar] });
  const connection = rooms[0].members[0].calendarConnection;
  connection.permissionsCheckedAt = '2000-01-01T00:00:00Z';
  delete connection.accountHint;
  await sync();
  assert.equal(settings().writeTargetConfigured, true, 'permission refresh keeps explicit opt-out');
  assert.equal(settings().suggestedWriteCalendarId, null);
  assert.equal(settings().accountHint, 'p***@example.com');
  await run('calendar-write-target', { calendarId: calendar });
  assert.equal(settings().defaultWriteCalendarId, calendar);
  await sync();
  const imported = rooms[0].items[0];
  assert.equal(visible(imported.id).calendarEditable, true);
  assert.equal(visible(imported.id, partner.token).calendarEditable, false);
  for (const field of ['remoteEtag', 'remoteResource', 'remoteUid', 'sourceCalendar', 'externalKey']) assert.equal(visible(imported.id)[field], undefined);
  const edit = { id: imported.id, action: 'edit', expectedUpdatedAt: imported.updatedAt, title: '나란히에서 수정', date: next };
  await assert.rejects(run('calendar-write', edit, partner.token), { status: 403 });
  assert.equal(writes, 0);
  rooms[0].members[0].calendarConnection.lastAttemptAt = '2000-01-01T00:00:00Z';
  const staleReport = await prepareCalendarAction(rooms, 'calendar-sync', { force: true }, owner.token, key, fetcher);
  const preparedEdit = await prepareCalendarAction(rooms, 'calendar-write', edit, owner.token, key, fetcher);
  const receipt = commitCalendarAction(rooms, preparedEdit, owner.token).result;
  assert.equal(receipt.item.id, imported.id);
  assert.equal(writes, 1);
  assert.equal(visible(imported.id).title, '나란히에서 수정');
  assert.equal(visible(imported.id).date, next);
  assert.equal(commitCalendarAction(rooms, staleReport, owner.token).result.skipped, true);
  assert.equal(visible(imported.id).title, '나란히에서 수정');
  await assert.rejects(run('calendar-write', edit), { status: 409 });
  assert.equal(writes, 1);
  remote.get(existingHref).etag = '"iphone-changed"';
  remote.get(existingHref).text = remote.get(existingHref).text.replace('SUMMARY:나란히에서 수정', 'SUMMARY:아이폰 수정');
  await assert.rejects(run('calendar-write', { ...edit, expectedUpdatedAt: visible(imported.id).updatedAt }), { status: 409 });
  await sync();
  assert.equal(visible(imported.id).title, '아이폰 수정');

  const native = apply(rooms, 'add', { kind: 'event', title: '나란히 일정', date: today, time: '11:30' }, owner.token);
  assert.throws(() => apply(rooms, 'update', { id: imported.id, action: 'remove' }, owner.token), { status: 409 });
  await run('calendar-publish', { id: native.id, calendarId: calendar, expectedUpdatedAt: native.updatedAt });
  assert.equal(visible(native.id).calendarPublished, true);
  assert.equal(visible(native.id, partner.token).calendarEditable, false);
  assert.equal(remote.has(calendar + native.id + '.ics'), true);
  await sync();
  assert.equal(rooms[0].items.filter(item => item.title === '나란히 일정').length, 1);
  const taskBeforeReconnect = apply(rooms, 'add', { kind: 'task', title: '연결 유지', parent: imported.id }, owner.token);
  const savedBeforeReconnect = JSON.stringify(rooms);
  const writesBeforeReconnect = writes;
  await assert.rejects(run('calendar-connect', { email, password }), { status: 409 });
  await assert.rejects(prepareCalendarAction(rooms, 'calendar-connect', { email, password, replace: true }, owner.token, key,
    async () => new Response(null, { status: 401 })));
  assert.equal(JSON.stringify(rooms), savedBeforeReconnect);
  acceptedPassword = 'eeee-ffff-gggg-hhhh';
  const pendingReconnect = await prepareCalendarAction(rooms, 'calendar-connect',
    { email, password: acceptedPassword, replace: true }, owner.token, key, fetcher);
  await run('calendar-write-target', { calendarId: null });
  const reconnected = commitCalendarAction(rooms, pendingReconnect, owner.token).result;
  assert.deepEqual(reconnected.selectedIds, [calendar]);
  assert.equal(settings().writeTargetConfigured, true, 'latest explicit preference survives reconnect');
  assert.equal(settings().defaultWriteCalendarId, null);
  assert.equal(visible(imported.id).calendarEditable, true);
  assert.equal(visible(native.id).calendarPublished, true);
  assert.equal(visible(taskBeforeReconnect.id).parent, imported.id);
  assert.equal(writes, writesBeforeReconnect);
  await sync();
  await run('calendar-write-target', { calendarId: calendar });
  assert.equal(settings().defaultWriteCalendarId, calendar);
  const publishedHref = calendar + native.id + '.ics';
  remote.get(publishedHref).etag = '"external-edit"';
  remote.get(publishedHref).text = remote.get(publishedHref).text.replace('SUMMARY:나란히 일정', 'SUMMARY:아이폰에서 수정한 나란히 일정');
  await sync();
  assert.equal(visible(native.id).title, '아이폰에서 수정한 나란히 일정');
  assert.throws(() => apply(rooms, 'update', { id: native.id, action: 'remove' }, owner.token), { status: 409 });
  remote.delete(publishedHref);
  await sync();
  assert.equal(visible(native.id), undefined);
  const task = apply(rooms, 'add', { kind: 'task', title: '준비물', parent: imported.id }, owner.token);
  await run('calendar-write', { id: imported.id, action: 'remove', expectedUpdatedAt: visible(imported.id).updatedAt });
  assert.equal(remote.has(existingHref), false);
  assert.equal(visible(imported.id), undefined);
  assert.equal(visible(task.id).parent, null);
  await run('calendar-select', { ids: [] });
  assert.equal(calendarPublicState(rooms, owner.token, key).defaultWriteCalendarId, null);
});
