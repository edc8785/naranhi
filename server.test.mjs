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
    const event = (await request('add', { kind: 'event', title: '가족 모임', date: '2026-12-19' }, owner.token)).data;
    const task = (await request('add', { kind: 'task', title: '케이크 주문', parent: event.id }, guest.token)).data;
    await request('update', { id: task.id, action: 'claim' }, guest.token);
    assert.equal((await request('update', { id: task.id, action: 'claim' }, owner.token)).status, 409);
    const grocery = (await request('add', { kind: 'grocery', title: '우유' }, owner.token)).data;
    await request('update', { id: grocery.id, action: 'done', done: true }, guest.token);
    await new Promise(resolve => server.close(resolve));
    await start();
    const { items } = (await request('state', null, owner.token)).data;
    assert.equal(items.find(item => item.id === task.id).assignee, guest.memberId);
    assert.equal(items.find(item => item.id === task.id).parent, event.id);
    assert.equal(items.find(item => item.id === grocery.id).done, true);
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  }
});
