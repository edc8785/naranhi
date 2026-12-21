import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from './model.mjs';
import { dayDifference, expandSeries, lunarBirthday, milestones, occurrence } from './public/recurrence.mjs';

function space() {
  const rooms = [];
  const me = apply(rooms, 'create', { name: '나' });
  const partner = apply(rooms, 'join', { name: '짝', invite: me.invite });
  const run = (route, body = {}) => apply(rooms, route, body, me.token);
  const read = () => apply(rooms, 'state', {}, partner.token);
  return { run, read, partner };
}

test('Korean birthdays use lunar months and restore the original day after short months', () => {
  assert.equal(lunarBirthday(2026, 1, 1), '2026-02-17');
  assert.equal(lunarBirthday(2026, 8, 15), '2026-09-25');
  assert.equal(lunarBirthday(2025, 6, 1, true), '2025-07-25');
  assert.equal(lunarBirthday(2026, 6, 1, true), lunarBirthday(2026, 6, 1));
  assert.equal(lunarBirthday(2026, 13, 1), null);
  const { run, read } = space();
  run('add', { title: '생일', kind: 'event', repeat: 'lunar', date: '2025-01-29', lunarYear: 2025, lunarMonth: 1, lunarDay: 1 });
  const series = read().items[0];
  assert.equal(occurrence(series, 1).date, '2026-02-17');
  assert.equal(occurrence(series, 2).date, '2027-02-07');
  const birthday = { date: '2024-02-29', repeat: 'birthday' };
  assert.equal(occurrence(birthday, 1).date, '2025-02-28');
  assert.equal(occurrence(birthday, 4).date, '2028-02-29');
});

test('repeating tasks can be completed, claimed, cleared and changed independently', () => {
  const { run, read } = space();
  const source = { title: '납부', kind: 'task', repeat: 'monthly', date: '2026-01-31', requestId: 'monthly' };
  const series = run('add', source);
  assert.equal(run('add', source).duplicate, true);
  const first = occurrence(series, 0);
  const second = occurrence(series, 1);
  assert.equal(second.date, '2026-02-28');
  run('update', { action: 'claim', id: first.id });
  run('update', { action: 'done', id: first.id, done: true });
  assert.equal(occurrence(read().items[0], 1).done, false);
  assert.equal(occurrence(read().items[0], 1).assignee, null);
  run('clear-completed', { kind: 'task' });
  const remaining = expandSeries(read().items[0], '2026-02-01', '2026-02');
  assert.equal(remaining[0].id, second.id);
  run('update', { id: second.id, action: 'edit', title: '납부 변경', scope: 'future',
    repeat: 'monthly', expectedUpdatedAt: second.updatedAt });
  const [old, next] = read().items;
  assert.equal(occurrence(old, 1), null);
  assert.equal(occurrence(next, 1).date, '2026-03-31');
  assert.equal(occurrence(next, 1).title, '납부 변경');
});

test('editing and removing one birthday preserves the series and handles stale edits', () => {
  const { run, read } = space();
  const series = run('add', { kind: 'event', title: '생일', repeat: 'birthday', date: '2026-12-20' });
  const first = occurrence(series, 0);
  const edit = { action: 'edit', id: first.id, title: '생일 파티', expectedUpdatedAt: first.updatedAt };
  run('update', edit);
  assert.throws(() => run('update', edit), { status: 409 });
  const changed = occurrence(read().items[0], 0);
  assert.equal(changed.title, '생일 파티');
  run('update', { id: first.id, action: 'remove', expectedUpdatedAt: changed.updatedAt });
  assert.equal(occurrence(read().items[0], 0).skipped, true);
  assert.equal(occurrence(read().items[0], 1).title, '생일');
});

test('roster updates preserve other months and reject stale or invalid submissions', () => {
  const { run, read, partner } = space();
  const types = [{ name: 'N', color: '#bbbbff', id: 'n', start: '22:00', end: '07:00' }];
  const data = { memberId: partner.memberId, types, days: { '2026-12-31': 'n' }, month: '2026-12', revision: 0 };
  run('shifts', data);
  assert.throws(() => run('shifts', data), { status: 409 });
  const next = { ...data, month: '2027-01', revision: 1, days: { '2027-01-01': 'n' } };
  assert.throws(() => run('shifts', { ...next, days: { '2027-01-32': 'n' } }), { status: 400 });
  run('shifts', next);
  assert.deepEqual(read().members[1].roster.days, { ...data.days, ...next.days });
  assert.throws(() => run('shifts', { ...next, types: [], days: {}, revision: 2 }), { status: 409 });
});

test('first day counts as one, milestones include today, anniversaries follow leap years', () => {
  const first = { repeat: 'together', date: '2024-01-01' };
  assert.equal(dayDifference(first.date, '2024-04-09'), 99);
  assert.deepEqual(milestones(first, '2024-04-09', 1), [{ date: '2024-04-09', label: '100일' }]);
  assert.deepEqual(milestones(first, '2024-12-31', 2), [
    { date: '2025-01-01', label: '1주년' },
    { date: '2025-02-03', label: '400일' }
  ]);
  const wedding = { repeat: 'anniversary', date: '2024-02-29' };
  assert.deepEqual(milestones(wedding, '2025-02-28', 1), [{ date: '2025-02-28', label: '1주년' }]);
  assert.equal(milestones(wedding, '2025-03-01', 1)[0].label, '2주년');
});

test('countdowns keep one target date and lunar birthdays move to the next lunar year', () => {
  const { run, read } = space();
  run('add', { title: '여행', kind: 'event', date: '2026-09-25', repeat: 'countdown' });
  const target = read().items[0];
  assert.equal(occurrence(target, 1), null);
  assert.equal(dayDifference('2026-09-26', milestones(target, '2026-09-26')[0].date), -1);
  const birthday = { repeat: 'lunar', date: '2025-01-29', lunarYear: 2025, lunarMonth: 1, lunarDay: 1 };
  assert.equal(milestones(birthday, '2026-02-17', 1)[0].date, '2026-02-17');
  assert.equal(milestones(birthday, '2026-02-18', 1)[0].date, '2027-02-07');
});
