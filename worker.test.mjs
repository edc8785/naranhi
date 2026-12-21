import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('concurrent retries commit one item and schedule one partner notification', async () => {
  // The deployment build combines the model and Worker entry in a single module.
  const [recurrence, model, caldav, published, writeback, feed, service, entry] = await Promise.all([
    './public/recurrence.mjs', './model.mjs', './worker/caldav.mjs', './worker/public-ical.mjs', './worker/caldav-write.mjs', './worker/calendar-feed.mjs', './worker/calendar-service.mjs', './worker/entry.mjs'
  ].map(async path => (await readFile(new URL(path, import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '')));
  const notify = (await readFile(new URL('./worker/web-push.mjs', import.meta.url), 'utf8')).split('export async function notifyWebPartner')[1];
  const pushStub = 'const assets = {}; async function sendWebPush(env,device,message) { return env.send(device,message); } async function notifyWebPartner' + notify;
  const vendor = (await readFile(new URL('./worker/vendor/ical.mjs', import.meta.url), 'utf8')).replace('export { ICALmodule as default };', 'return ICALmodule;');
  const ical = 'const ICAL = (() => {\n' + vendor + '\n})();';
  const { default: worker } = await import('data:text/javascript;base64,' +
    Buffer.from([recurrence, model, pushStub, ical, caldav, published, writeback, feed, service, entry].join('\n')).toString('base64'));

  let revision = 0;
  let rooms = '[]';
  const sent = [];
  let pushStatus = 201;
  const env = {
    async send(device, message) {
      await new Promise(resolve => setTimeout(resolve, 5));
      sent.push([device.endpoint, message]);
      return pushStatus;
    },
    DB: {
      prepare(sql) {
        if (sql.startsWith('SELECT')) {
          return { async first() { return { revision, rooms }; } };
        }
        return {
          bind(nextRooms, expectedRevision) {
            return {
              async run() {
                if (revision !== expectedRevision) return { meta: { changes: 0 } };
                rooms = nextRooms;
                revision += 1;
                return { meta: { changes: 1 } };
              }
            };
          }
        };
      }
    }
  };
  const pending = [];
  const context = { waitUntil(promise) { pending.push(promise); } };
  async function call(route, data, token) {
    const request = new Request('https://example.test/api/' + route, {
      method: data ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: data && JSON.stringify(data)
    });
    const response = await worker.fetch(request, env, context);
    assert.equal(response.status, 200);
    return response.json();
  }
  const owner = await call('create', { name: '나' });
  const mate = await call('join', { name: '상대', invite: owner.invite });
  await call('web-push', {
    endpoint: 'https://fcm.googleapis.com/fcm/send/example',
    keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) }
  }, mate.token);

  const payload = { kind: 'task', title: '예약', priority: 'high', requestId: 'same-request' };
  const [first, second] = await Promise.all([
    call('add', payload, owner.token),
    call('add', payload, owner.token)
  ]);
  await Promise.all(pending);
  assert.equal(first.id, second.id);
  assert.equal(pending.length, 1);
  assert.equal((await call('state', null, owner.token)).items.length, 1);
  assert.equal(revision, 4);
  const device = {endpoint:'https://fcm.googleapis.com/fcm/send/example'};
  assert.deepEqual(await call('web-push-status', device, mate.token), {registered:true});
  assert.deepEqual(await call('web-push-status', device, owner.token), {registered:false});
  assert.equal(revision, 4);
  const event = await call('add', {kind:'event',title:'모임',date:'2026-12-21'}, owner.token);
  assert.equal(event.partnerPushScheduled, true);
  assert.equal(event.partnerPushStatus, 'accepted');
  assert.deepEqual(sent[1], [device.endpoint,'상대가 새 일정을 추가했어요.']);
  assert.equal(pending.length, 1);
  for (const [status, expected] of [[410,'expired'],[503,'failed']]) {
    pushStatus = status;
    const saved = await call('add', {kind:'event',title:'약속',date:'2026-12-22'}, owner.token);
    assert.equal(saved.partnerPushStatus, expected);
    assert.ok((await call('state', null, mate.token)).items.some(item => item.id === saved.id));
  }
  await call('web-push-off', device, mate.token);
  assert.deepEqual(await call('web-push-status', device, mate.token), {registered:false});
  const next = await call('add', {kind:'event',title:'약속',date:'2026-12-22'}, owner.token);
  assert.equal(next.partnerPushScheduled, false);
  assert.equal(next.partnerPushStatus, 'unregistered');
  assert.equal(sent.length, 4);
});
