import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from './model.mjs';

test('shared edits keep task state and deleting an event preserves preparation tasks', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const mate = apply(rooms, 'join', { name: '배우자', invite: owner.invite });
  const event = apply(rooms, 'add', { kind: 'event', title: '식사', date: '2026-12-20' }, owner.token);
  const task = apply(rooms, 'add', { kind: 'task', title: '예약', parent: event.id }, owner.token);
  apply(rooms, 'update', { id: task.id, action: 'claim' }, mate.token);
  apply(rooms, 'update', { id: task.id, action: 'edit', title: '식당 예약', date: '2026-12-19', notes: '창가 자리' }, mate.token);
  const updated = apply(rooms, 'state', {}, owner.token).items.find(item => item.id === task.id);
  assert.equal(updated.title, '식당 예약');
  assert.equal(updated.date, '2026-12-19');
  assert.equal(updated.notes, '창가 자리');
  assert.equal(updated.assignee, mate.memberId);
  assert.equal(updated.parent, event.id);
  assert.throws(() => apply(rooms, 'update', { id: event.id, action: 'edit', title: '무효', date: '2026-02-31' }, mate.token), { status: 400 });
  apply(rooms, 'update', { id: event.id, action: 'remove' }, mate.token);
  const remaining = apply(rooms, 'state', {}, owner.token).items;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].parent, null);
});

test('a member can rename only themselves without losing their room or items', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '오타' });
  const partner = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  const task = apply(rooms, 'add', { kind: 'task', title: '장보기' }, owner.token);
  apply(rooms, 'update', { id: task.id, action: 'claim' }, owner.token);
  assert.throws(() => apply(rooms, 'profile', { name: '  ' }, owner.token), { status: 400 });
  assert.throws(() => apply(rooms, 'profile', { name: '외부' }, ''), { status: 401 });
  apply(rooms, 'profile', { name: '  새 이름 ', memberId: partner.memberId }, owner.token);
  const state = apply(rooms, 'state', {}, partner.token);
  assert.deepEqual(state.members.map(member => member.name), ['새 이름', '상대']);
  assert.equal(state.items[0].assignee, owner.memberId);
});
