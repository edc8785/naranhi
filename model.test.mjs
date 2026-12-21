import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from './model.mjs';

test('event ownership defaults to the creator and can be changed independently', () => {
  const rooms = [];
  const first = apply(rooms, 'create', { name: '곰' });
  const second = apply(rooms, 'join', { name: '토끼', invite: first.invite });
  const outside = apply(rooms, 'create', { name: '외부' });
  const details = { kind: 'event', title: '약속', date: '2026-12-20' };
  const personal = apply(rooms, 'add', details, second.token);
  const partner = apply(rooms, 'add', { ...details, eventOwner: first.memberId }, second.token);
  const shared = apply(rooms, 'add', { ...details, eventOwner: 'both' }, first.token);
  assert.equal(personal.eventOwner, second.memberId);
  assert.equal(partner.eventOwner, first.memberId);
  assert.equal(partner.author, second.memberId);
  assert.equal(shared.eventOwner, 'both');
  assert.throws(() => apply(rooms, 'add', { ...details, eventOwner: outside.memberId }, first.token), { status: 400 });
  assert.throws(() => apply(rooms, 'add', { ...details, eventOwner: null }, first.token), { status: 400 });
  assert.throws(() => apply(rooms, 'update', { id: personal.id, action: 'edit', eventOwner: outside.memberId }, first.token), { status: 400 });
  apply(rooms, 'update', { id: personal.id, action: 'edit', eventOwner: 'both' }, first.token);
  apply(rooms, 'update', { id: personal.id, action: 'edit', title: '새 약속' }, second.token);
  assert.equal(personal.eventOwner, 'both');
  assert.equal(personal.author, second.memberId);
  apply(rooms, 'update', { id: personal.id, action: 'edit', eventOwner: first.memberId }, second.token);
  assert.equal(personal.eventOwner, first.memberId);
  delete shared.eventOwner;
  apply(rooms, 'update', { id: shared.id, action: 'edit', eventOwner: 'both' }, second.token);
  assert.equal(shared.eventOwner, 'both');
  assert.equal(shared.author, first.memberId);
  assert.deepEqual(apply(rooms, 'state', {}, first.token).items, apply(rooms, 'state', {}, second.token).items);
});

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

test('enriched items validate fields and remain editable by legacy clients', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const mate = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  const outsider = apply(rooms, 'create', { name: '외부' });
  const event = apply(rooms, 'add', {
    kind: 'event', title: '저녁', date: '2026-12-20', time: '18:30', endTime: '20:00', location: '식당'
  }, owner.token);
  assert.equal(event.endTime, '20:00');
  assert.throws(() => apply(rooms, 'update', { id: event.id, action: 'edit', date: '2026-12-20junk' }, mate.token), { status: 400 });
  assert.throws(() => apply(rooms, 'update', { id: event.id, action: 'edit', time: '18:30junk' }, mate.token), { status: 400 });
  assert.equal(event.location, '식당');
  assert.ok(Date.parse(event.createdAt));
  assert.throws(() => apply(rooms, 'update', { id: event.id, action: 'edit', endTime: '17:00' }, mate.token), { status: 400 });
  const task = apply(rooms, 'add', {
    kind: 'task', title: '예약', priority: 'high', assignee: mate.memberId, parent: event.id, requestId: 'first-task'
  }, owner.token);
  assert.equal(task.assignee, mate.memberId);
  assert.throws(() => apply(rooms, 'update', { id: task.id, action: 'assign', assignee: outsider.memberId }, owner.token), { status: 400 });
  assert.throws(() => apply(rooms, 'update', { id: task.id, action: 'edit', priority: 'urgent' }, mate.token), { status: 400 });
  const retry = apply(rooms, 'add', { kind: 'task', title: '예약', requestId: 'first-task' }, owner.token);
  assert.equal(retry.id, task.id);
  assert.equal(retry.duplicate, true);
  apply(rooms, 'update', { id: task.id, action: 'edit', title: '자리 예약' }, mate.token);
  const updated = apply(rooms, 'state', {}, owner.token).items.find(item => item.id === task.id);
  assert.equal(updated.parent, event.id);
  assert.equal(updated.priority, 'high');
  assert.equal(updated.assignee, mate.memberId);
  apply(rooms, 'update', { id: task.id, action: 'assign', assignee: null }, owner.token);
  apply(rooms, 'update', { id: event.id, action: 'edit', time: '' }, owner.token);
  assert.equal(rooms[0].items[0].endTime, '');
  assert.throws(() => apply(rooms, 'update', { id: task.id, action: 'remove' }, outsider.token), { status: 404 });
  apply(rooms, 'update', { id: task.id, action: 'remove' }, mate.token);
  const delayedRetry = apply(rooms, 'add', { kind: 'task', title: '예약', requestId: 'first-task' }, owner.token);
  assert.deepEqual(delayedRetry, { id: task.id, duplicate: true });
  assert.equal(rooms[0].items.length, 1);
});

test('shopping completion clears only completed items in the selected list', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const mate = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  const milk = apply(rooms, 'add', { kind: 'grocery', title: '우유', category: 'dairy', quantity: '2개' }, owner.token);
  const apple = apply(rooms, 'add', { kind: 'grocery', title: '사과', category: 'produce' }, mate.token);
  const task = apply(rooms, 'add', { kind: 'task', title: '예약' }, owner.token);
  assert.throws(() => apply(rooms, 'update', { id: milk.id, action: 'edit', category: 'invalid' }, owner.token), { status: 400 });
  apply(rooms, 'update', { id: milk.id, action: 'done', done: true }, mate.token);
  assert.ok(Date.parse(milk.completedAt));
  const completedAt = milk.completedAt;
  apply(rooms, 'update', { id: milk.id, action: 'done', done: true }, mate.token);
  assert.equal(milk.completedAt, completedAt);
  apply(rooms, 'update', { id: task.id, action: 'done', done: true }, mate.token);
  assert.equal(apply(rooms, 'clear-completed', { kind: 'grocery' }, owner.token).removed, 1);
  assert.deepEqual(apply(rooms, 'state', {}, owner.token).items.map(item => item.id), [apple.id, task.id]);
});

test('recovery codes restore the same member without leaking into shared state', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const mate = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  assert.throws(() => apply(rooms, 'recovery-code', {}, ''), { status: 401 });
  const backup = apply(rooms, 'recovery-code', {}, owner.token).code;
  const partnerBackup = apply(rooms, 'recovery-code', {}, mate.token).code;
  assert.notEqual(backup, partnerBackup);
  assert.equal(apply(rooms, 'recovery-code', {}, owner.token).code, backup);
  assert.equal(apply(rooms, 'recover', { code: backup }).token, owner.token);
  assert.ok(!JSON.stringify(apply(rooms, 'state', {}, mate.token)).includes(backup));
  const rotated = apply(rooms, 'recovery-code', { rotate: true }, owner.token).code;
  assert.throws(() => apply(rooms, 'recover', { code: backup }), { status: 401 });
  assert.equal(apply(rooms, 'recover', { code: rotated }).memberId, owner.memberId);
  assert.equal(apply(rooms, 'recover', { code: partnerBackup }).token, mate.token);
});

test('an edit rejects a stale version and an older stored item can be edited safely', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const mate = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  const task = apply(rooms, 'add', { kind: 'task', title: '기존 할 일' }, owner.token);
  delete task.updatedAt;
  apply(rooms, 'update', { id: task.id, action: 'edit', title: '첫 수정', expectedUpdatedAt: null }, owner.token);
  assert.ok(Date.parse(task.updatedAt));
  const openedVersion = task.updatedAt;
  apply(rooms, 'update', { id: task.id, action: 'edit', title: '상대의 수정', expectedUpdatedAt: openedVersion }, mate.token);
  assert.notEqual(task.updatedAt, openedVersion);
  assert.throws(() => apply(rooms, 'update', {
    id: task.id, action: 'edit', title: '오래된 수정', expectedUpdatedAt: openedVersion
  }, owner.token), { status: 409 });
  assert.equal(task.title, '상대의 수정');
  apply(rooms, 'update', {
    id: task.id, action: 'edit', title: '최신 내용', expectedUpdatedAt: task.updatedAt
  }, owner.token);
  assert.equal(task.title, '최신 내용');
});

test('checking an invite never joins, and distinguishes recovery and used codes', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', {name:'A'});
  const {code} = apply(rooms, 'recovery-code', {}, owner.token);
  const check = invite => apply(rooms, 'invite-check', {invite});
  const before = JSON.stringify(rooms);
  assert.deepEqual(check(owner.invite), {available:true});
  assert.throws(() => check(code), /복구 코드/);
  assert.throws(() => check(''), /초대 링크/);
  assert.equal(JSON.stringify(rooms), before);
  apply(rooms, 'join', {name:'B', invite:'나란히 초대 https://example.org/#invite=' + owner.invite});
  assert.throws(() => check(owner.invite), /이미/);
  assert.equal(rooms[0].members.length, 2);
});

test('two devices on one account cannot overwrite a newer name from a stale form', () => {
  const rooms = [];
  const a = apply(rooms,'create',{name:'첫째'});
  const b = apply(rooms,'join',{name:'둘째', invite:a.invite});
  const code = apply(rooms,'recovery-code',{},a.token).code;
  const otherDevice = apply(rooms,'recover',{code});
  apply(rooms,'profile',{name:'새 이름',expectedName:'첫째'},a.token);
  assert.throws(() => apply(rooms,'profile',{name:'이전 이름',expectedName:'첫째'},otherDevice.token),{status:409});
  const state = apply(rooms,'state',{},otherDevice.token);
  assert.equal(state.memberId,a.memberId);
  assert.deepEqual(state.members.map(m=>m.name),['새 이름','둘째']);
  assert.equal(apply(rooms,'state',{},b.token).memberId,b.memberId);
});
