import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('concurrent retries commit one item and schedule one partner notification', async () => {
  // The deployment build combines the model and Worker entry in a single module.
  const [recurrence, model, caldav, published, writeback, feed, service, entry] = await Promise.all([
    './public/recurrence.mjs', './model.mjs', './worker/caldav.mjs', './worker/public-ical.mjs', './worker/caldav-write.mjs', './worker/calendar-feed.mjs', './worker/calendar-service.mjs', './worker/entry.mjs'
  ].map(async path => (await readFile(new URL(path, import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '')));
  const pushStub = 'const assets = {};\nconst notifyWebPartner = async () => {};\n';
  const vendor = (await readFile(new URL('./worker/vendor/ical.mjs', import.meta.url), 'utf8')).replace('export { ICALmodule as default };', 'return ICALmodule;');
  const ical = 'const ICAL = (() => {\n' + vendor + '\n})();';
  const { default: worker } = await import('data:text/javascript;base64,' +
    Buffer.from([recurrence, model, pushStub, ical, caldav, published, writeback, feed, service, entry].join('\n')).toString('base64'));

  let revision = 0;
  let rooms = '[]';
  const env = {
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
});
