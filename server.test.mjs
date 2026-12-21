import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from './server.mjs';

test('two phones share items, claim tasks and retain changes after restart', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'together-'));
  const path = join(folder, 'data.json');
  let server;
  let url;
  async function start() {
    server = createServer(path);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + server.address().port;
  }
  async function request(route, data, token) {
    const res = await fetch(url + '/api/' + route, {
      method: data ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: data && JSON.stringify(data)
    });
    return { status: res.status, data: await res.json() };
  }
  try {
    await start();
    const owner = (await request('create', { name: '나' })).data;
    const guest = (await request('join', { name: '배우자', invite: owner.invite })).data;
    assert.equal((await request('join', { name: '제3자', invite: owner.invite })).status, 404);
    assert.equal((await request('state')).status, 401);
    const recovery = (await request('recovery-code', {}, owner.token)).data;
    const event = (await request('add', { kind: 'event', title: '가족 모임', date: '2026-12-19', time: '18:00', endTime: '20:00', location: '식당' }, owner.token)).data;
    const taskPayload = { kind: 'task', title: '케이크 주문', parent: event.id, priority: 'high', requestId: 'cake-order' };
    const task = (await request('add', taskPayload, guest.token)).data;
    assert.equal((await request('add', taskPayload, guest.token)).data.id, task.id);
    await request('update', { id: task.id, action: 'claim' }, guest.token);
    assert.equal((await request('update', { id: task.id, action: 'claim' }, owner.token)).status, 409);
    const grocery = (await request('add', { kind: 'grocery', title: '우유' }, owner.token)).data;
    await request('update', { id: grocery.id, action: 'done', done: true }, guest.token);
    await new Promise(resolve => server.close(resolve));
    await start();
    const restored = (await request('recover', { code: recovery.code })).data;
    assert.equal(restored.memberId, owner.memberId);
    const { items } = (await request('state', null, restored.token)).data;
    assert.equal(items.find(item => item.id === task.id).assignee, guest.memberId);
    assert.equal(items.find(item => item.id === task.id).parent, event.id);
    assert.equal(items.length, 3);
    assert.equal(items.find(item => item.id === grocery.id).done, true);
    assert.equal(items.find(item => item.id === event.id).location, '식당');
    assert.equal(items.find(item => item.id === task.id).priority, 'high');
    assert.equal((await request('clear-completed', { kind: 'grocery' }, guest.token)).data.removed, 1);
    const remaining = (await request('state', null, owner.token)).data.items;
    assert.equal(remaining.length, 2);
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  }
});

test('HTTP calendar routes persist authorized remote edits and publish without exposing iCloud metadata', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'naranhi-caldav-http-'));
  const path = join(folder, 'data.json');
  const home = 'https://p42-caldav.icloud.com/123/calendars/';
  const calendar = home + 'shared/';
  const original = calendar + 'one.ics';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const resources = new Map([[original, {
    etag: '"r1"',
    text: ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:one', 'DTSTART;VALUE=DATE:' + date.replaceAll('-', ''), 'SUMMARY:iPhone original', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
  }]]);
  let revision = 1;
  const dav = contents => new Response('<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' + contents + '</D:multistatus>', { status: 207 });
  const response = (href, props) => '<D:response><D:href>' + href + '</D:href><D:propstat><D:prop>' + props + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  async function calendarFetch(url, options) {
    assert.equal(options.headers.Authorization, 'Basic ' + btoa('example@icloud.com:aaaa-bbbb-cccc-dddd'));
    if (options.method === 'PROPFIND') {
      if (url === 'https://caldav.icloud.com/') return dav(response('/', '<D:current-user-principal><D:href>/123/principal/</D:href></D:current-user-principal>'));
      if (url.endsWith('/principal/')) return dav(response('/123/principal/', '<C:calendar-home-set><D:href>' + home + '</D:href></C:calendar-home-set>'));
      if (url === home) return dav(response(calendar, '<D:displayname>Our calendar</D:displayname><D:resourcetype><C:calendar/></D:resourcetype><D:current-user-privilege-set><D:privilege><D:write/></D:privilege></D:current-user-privilege-set>'));
    }
    if (url === calendar && options.method === 'REPORT') return dav([...resources].map(([href, data]) => response(href, '<D:getetag>' + data.etag + '</D:getetag><C:calendar-data><![CDATA[' + data.text + ']]></C:calendar-data>')).join(''));
    const resource = resources.get(url);
    if (options.method === 'GET') return resource ? new Response(resource.text, { headers: { ETag: resource.etag } }) : new Response(null, { status: 404 });
    if (options.method === 'PUT') {
      if (resource ? options.headers['If-Match'] !== resource.etag : options.headers['If-None-Match'] !== '*') return new Response(null, { status: 412 });
      const etag = '"r' + ++revision + '"';
      resources.set(url, { etag, text: options.body });
      return new Response(null, { status: resource ? 204 : 201, headers: { ETag: etag } });
    }
    if (options.method === 'DELETE' && resource && options.headers['If-Match'] === resource.etag) {
      resources.delete(url);
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected mocked CalDAV request');
  }

  let server, base;
  async function start() {
    server = createServer(path, { calendarKey: 'ab'.repeat(32), calendarFetch });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
  }
  async function request(route, body, token) {
    const result = await fetch(base + '/api/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: body && JSON.stringify(body)
    });
    return { status: result.status, data: await result.json() };
  }
  try {
    await start();
    const owner = (await request('create', { name: 'Owner' })).data;
    const partner = (await request('join', { name: 'Partner', invite: owner.invite })).data;
    assert.equal((await request('calendar-connect', { email: 'example@icloud.com', password: 'aaaa-bbbb-cccc-dddd' }, owner.token)).status, 200);
    assert.equal((await request('calendar-select', { ids: [calendar] }, owner.token)).status, 200);
    assert.equal((await request('calendar-sync', { force: true }, owner.token)).data.ok, true);
    const [imported] = (await request('state', null, owner.token)).data.items;
    assert.equal(imported.calendarEditable, true);
    assert.ok(!imported.remoteResource && !imported.remoteEtag);
    const [partnerView] = (await request('state', null, partner.token)).data.items;
    assert.equal(partnerView.calendarEditable, false);
    const edit = { id: imported.id, action: 'edit', expectedUpdatedAt: imported.updatedAt, title: 'Updated from Naranhi', date };
    assert.equal((await request('calendar-write', edit, partner.token)).status, 403);
    assert.equal((await request('calendar-write', edit, owner.token)).data.ok, true);
    assert.ok(resources.get(original).text.includes('SUMMARY:Updated from Naranhi'));

    const native = (await request('add', { kind: 'event', title: 'Published from Naranhi', date }, owner.token)).data;
    assert.equal((await request('calendar-publish', { id: native.id, calendarId: calendar, expectedUpdatedAt: native.updatedAt }, owner.token)).data.ok, true);
    assert.equal(resources.size, 2);
    await new Promise(resolve => server.close(resolve));
    await start();
    const state = (await request('state', null, owner.token)).data;
    const published = state.items.find(item => item.id === native.id);
    assert.equal(published.calendarPublished, true);
    assert.equal(published.calendarEditable, true);
    assert.equal((await request('calendar-write', { id: published.id, action: 'remove', expectedUpdatedAt: published.updatedAt }, owner.token)).data.ok, true);
    assert.equal(resources.size, 1);
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  }
});
