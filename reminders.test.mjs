import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from './model.mjs';
import { checkReminders, reminderMessage } from './worker/reminders.mjs';

const morning = Date.parse('2026-09-25T00:00:00Z');
const birthday = { kind: 'event', id: 'birthday', title: '엄마 생일', repeat: 'lunar',
  date: '2026-09-25', lunarYear: 2026, lunarMonth: 8, lunarDay: 15 };

function testEnv() {
  const member = { webSubscriptions: [{ endpoint: 'phone' }, { endpoint: 'tablet' }] };
  let rooms = JSON.stringify([{ members: [member], items: [birthday] }]);
  let revision = 0;
  const DB = {
    prepare(sql) {
      if (sql.startsWith('SELECT')) return { async first() { return { rooms, revision }; } };
      return { bind(value, version) {
        return { async run() {
          if (revision !== version) return { meta: { changes: 0 } };
          rooms = value;
          revision++;
          return { meta: { changes: 1 } };
        } };
      } };
    }
  };
  return { DB, WEB_PUSH_PRIVATE: 'mock', WEB_PUSH_PUBLIC: 'mock', read: () => JSON.parse(rooms)[0].members[0] };
}

test('only due dates and enabled offsets are included in the KST daily digest', () => {
  const items = [birthday, { ...birthday, id: 'gone', stopIndex: 0, title: '삭제' },
    { kind: 'event', id: 'trip', title: '여행', date: '2026-09-26', repeat: 'countdown' },
    { kind: 'event', id: 'year', title: '결혼', date: '2020-10-02', repeat: 'anniversary' }];
  assert.equal(reminderMessage(items, {}, '2026-09-25'), '오늘  엄마 생일\n내일  여행\n7일 후  결혼 · 6주년');
  const prefs = { dayAlerts: { birthday: [], trip: [0], year: [7] } };
  assert.equal(reminderMessage(items, prefs, '2026-09-25'), '7일 후  결혼 · 6주년');
  assert.equal(reminderMessage(items, { remindersEnabled: false }, '2026-09-25'), '');
  assert.equal(reminderMessage([{ kind:'event', repeat:'together', title:'첫날', date:'2024-01-01' }], {}, '2024-04-09'), '오늘  첫날 · 100일');
});

test('each account keeps private reminder preferences across edits and deletion', () => {
  const rooms = [];
  const a = apply(rooms, 'create', { name: 'A' });
  const b = apply(rooms, 'join', { name: 'B', invite: a.invite });
  const item = apply(rooms, 'add', birthday, a.token);
  const state = user => apply(rooms, 'state', {}, user.token);
  apply(rooms, 'day-alerts', { id: item.id, offsets: [0] }, a.token);
  apply(rooms, 'day-alerts', { enabled: false }, b.token);
  assert.deepEqual(state(b).dayAlerts, {});
  assert.equal(state(a).remindersEnabled, true);
  assert.throws(() => apply(rooms, 'day-alerts', { id: item.id, offsets: [2] }, a.token), { status: 400 });
  const edit = apply(rooms, 'update', { ...birthday, id: item.id + ':0', action: 'edit',
    scope: 'future', expectedUpdatedAt: item.updatedAt }, b.token).item;
  assert.deepEqual(state(a).dayAlerts, { [edit.id]: [0] });
  apply(rooms, 'update', { id: edit.id + ':0', action: 'remove', scope: 'future', expectedUpdatedAt: edit.updatedAt }, a.token);
  assert.deepEqual(state(a).dayAlerts, {});
});

test('concurrent checks send once per device after 09:00 Korea time', async () => {
  const env = testEnv();
  const sent = [];
  const send = async (_, device) => { sent.push(device.endpoint); return 201; };
  await checkReminders(env, morning - 1, send);
  assert.equal(sent.length, 0);
  await Promise.all([checkReminders(env, morning, send), checkReminders(env, morning, send)]);
  await checkReminders(env, morning + 60000, send);
  assert.deepEqual(sent.sort(), ['phone', 'tablet']);
});

test('expired endpoints are removed and only failed devices are retried', async () => {
  const env = testEnv();
  const send = async (_, device) => device.endpoint === 'phone' ? 410 : 503;
  await checkReminders(env, morning, send);
  assert.equal(env.read().webSubscriptions.length, 1);
  const retried = [];
  const retry = async (_, device) => { retried.push(device.endpoint); return 201; };
  for (const seconds of [30, 61, 140]) await checkReminders(env, morning + seconds * 1000, retry);
  assert.deepEqual(retried, ['tablet']);
});
