import { expandSeries, lunarBirthday, dayDifference, occurrence, milestones } from './recurrence.mjs';
const main = document.querySelector('#main');
const nav = document.querySelector('#nav');
const space = document.querySelector('#space');
const dialog = document.querySelector('#dialog');
const status = document.querySelector('#status');
const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
let token = localStorage.getItem('together-token');
let state;
let snapshot;
let renderedDay;
let tab = location.hash === '#days' ? 'days' : 'today';
let selected = dateKey(new Date());
let month = selected.slice(0, 7);
let epoch = 0;
let pendingWrites = 0;
let connectionError = false;
let calendarSyncRequest = null;
let lastCalendarAttempt = 0;
const supportsPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushRegistration = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch(() => null) : null;

function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function pushKeyBytes(raw) {
  return Uint8Array.from(atob(raw.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

function inviteCode(value) {
  const text = (value || '').trim();
  try { return new URLSearchParams(new URL(text).hash.slice(1)).get('invite') || text; }
  catch { return text; }
}

function dateKey(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}
function dateText(date, options = { month: 'long', day: 'numeric', weekday: 'short' }) {
  return new Date(date + 'T12:00:00').toLocaleDateString('ko-KR', options);
}
function timeText(time) {
  if (!time) return '';
  const [hour, minute] = time.split(':').map(Number);
  return new Intl.DateTimeFormat('ko-KR', { hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(2000, 0, 1, hour, minute));
}
function escape(value) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, c => map[c]);
}
async function api(route, data) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch('/api/' + route, { headers, method: data ? 'POST' : 'GET', body: data && JSON.stringify(data) });
  const result = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(result.error || '연결을 확인하고 다시 시도해 주세요.'), { status: res.status });
  return result;
}
function message(text = '') {
  status.textContent = text;
  status.hidden = !text;
}
async function refresh() {
  if (!token || document.hidden || pendingWrites) return;
  const revision = ++epoch;
  try {
    const data = await api('state');
    if (revision !== epoch) return;
    const changed = JSON.stringify(data) !== JSON.stringify(snapshot) || renderedDay !== dateKey(new Date());
    snapshot = data;
    if (connectionError) message();
    connectionError = false;
    if (changed) {
      render();
      if (dialog.open) refreshSpaceIdentity();
    }
    updateCalendarSyncNotice();
    void syncCalendarIfDue();
  } catch (error) {
    if (revision !== epoch) return;
    if (error.status === 401) {
      localStorage.removeItem('together-token');
      token = null;
      snapshot = state = null;
      render();
    } else {
      connectionError = true;
      message('연결을 확인하고 있어요. 다시 연결되면 자동으로 새로고침합니다.');
    }
  }
}
const names = { event: '일정', task: '할 일', grocery: '장보기' };
const icons = {
  days: '<path d="M20.4 5.7a5.3 5.3 0 0 0-7.5 0l-.9.9-.9-.9a5.3 5.3 0 0 0-7.5 7.5L12 21l8.4-7.8a5.3 5.3 0 0 0 0-7.5Z"/>',
  event: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-13 5h3m2 3h3"/>',
  task: '<rect x="5" y="3" width="14" height="18" rx="3"/><path d="m8 12 3 3 5-6"/>',
  grocery: '<path d="M3 9h18l-2 11H5L3 9Zm4 0 5-6 5 6M9 13v3m6-3v3"/>',
  today: '<path d="m3 11 9-8 9 8v9H3v-9Zm7 9v-6h4v6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  arrow: '<path d="m9 18 6-6-6-6"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
  pin: '<path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="2"/>',
  sync: '<path d="M4 11a8 8 0 0 1 13.7-5.7L20 8m0-5v5h-5M20 13a8 8 0 0 1-13.7 5.7L4 16m0 5v-5h5"/>',
  cloud: '<path d="M6.5 19a4.5 4.5 0 1 1 .9-8.9 6 6 0 0 1 11.5 1.5 3.8 3.8 0 0 1-.7 7.4H6.5Z"/>',
  eye: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.8"/>',
  eyeOff: '<path d="m3 3 18 18M10.4 5.6a11.9 11.9 0 0 1 1.6-.1C18.4 5.5 22 12 22 12a14 14 0 0 1-3.1 3.8M6 6.5C3.4 8.4 2 12 2 12s3.6 6.5 10 6.5a10.8 10.8 0 0 0 4.1-.8"/><path d="M10 10a2.8 2.8 0 0 0 4 4"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 4v3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2"/>',
};
function icon(name) {
  return '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + icons[name] + '</svg>';
}
const categories = { produce: '채소·과일', dairy: '유제품·달걀', meat: '육류·수산', pantry: '식료품', frozen: '냉동식품', household: '생활용품', other: '기타' };
let taskFilter = 'open';
let groceryFilter = 'open';
let calendarMode = 'month';
const memberName = id => state.members.find(member => member.id === id)?.name || '';
const itemsOf = kind => state.items.filter(item => item.kind === kind)
  .sort((a, b) => Number(a.done) - Number(b.done) || (a.date || '9999').localeCompare(b.date || '9999')
    || (a.time || '').localeCompare(b.time || '') || Number(b.priority === 'high') - Number(a.priority === 'high'));
const empty = (text, kind = 'task') => '<div class="empty">' + icon(kind) + '<p class="empty-title">' + escape(text) + '</p></div>';
const rowList = (items, text, kind) => items.length ? items.map(row).join('') : empty(text, kind);
const add = (kind, parent = '') => '<button class="add-button" data-add="' + kind + '" data-parent="' + escape(parent) + '">' + icon('plus') + '<span>' + names[kind] + ' 추가</span></button>';
const avatar = member => {
  const { tone, symbol } = eventOwners().find(owner => owner.id === member.id);
  return '<span class="avatar schedule-avatar schedule-' + tone + '" role="img" aria-label="' + escape(member.name) + '" title="' + escape(member.name) + '">' + symbol + '</span>';
};
const isImportedEvent = item => item.kind === 'event' && item.source === 'icloud';
const isCalendarEvent = item => isImportedEvent(item) || item.kind === 'event' && item.calendarPublished === true;
const canEditItem = item => !isCalendarEvent(item) || item.calendarEditable === true;
const ownerLabel = item => item.assignee ? (item.assignee === state.memberId ? '나' : memberName(item.assignee)) : '';
const eventOwnerId = item => item.eventOwner ?? item.importedBy ?? item.author;
function eventOwners() {
  return [...state.members.map((member, index) => ({
    id: member.id, name: member.name, symbol: index === 0 ? '🐻' : '🐰', tone: 'member-' + index
  })), { id: 'both', name: '우리 둘', symbol: '💞', tone: 'shared' }];
}
function eventOwner(item) {
  return eventOwners().find(owner => owner.id === eventOwnerId(item))
    || { name: '일정', symbol: '📅', tone: 'unknown' };
}
function ownerMarker(owner) {
  return '<span class="schedule-marker schedule-' + owner.tone + '" aria-hidden="true"></span>';
}
function eventOwnerField(item) {
  const current = item ? eventOwnerId(item) : state.memberId;
  const owners = eventOwners().sort((a, b) => Number(b.id === state.memberId) - Number(a.id === state.memberId));
  return '<fieldset class="schedule-owners"><legend>누구의 일정인가요?</legend><div class="schedule-owner-options">'
    + owners.map(owner => '<label class="schedule-option schedule-' + owner.tone + '"><input type="radio" name="eventOwner" value="' + escape(owner.id) + '"'
      + (owner.id === current ? ' checked' : '') + ' required><span class="schedule-option-body"><span class="schedule-option-symbol" aria-hidden="true">' + owner.symbol
      + '</span><span class="schedule-option-name">' + escape(owner.name) + '</span><small>' + (owner.id === 'both' ? '공동 일정' : owner.id === state.memberId ? '내 일정' : '상대 일정')
      + '</small></span></label>').join('') + '</div></fieldset>';
}
function localDay(key, days) {
  const date = new Date(key + 'T12:00:00');
  date.setDate(date.getDate() + days);
  return dateKey(date);
}
function dateLabel(date) {
  const today = dateKey(new Date());
  if (date === today) return '오늘';
  if (date === localDay(today, 1)) return '내일';
  return dateText(date);
}
function row(item) {
  const id = escape(item.id);
  const isEvent = item.kind === 'event';
  const imported = isImportedEvent(item);
  const calendarLinked = isCalendarEvent(item);
  const editable = canEditItem(item);
  const owner = ownerLabel(item);
  const scheduleOwner = isEvent ? eventOwner(item) : null;
  const parent = state.items.find(candidate => candidate.id === item.parent);
  const overdue = item.kind === 'task' && !item.done && item.date && item.date < dateKey(new Date());
  const details = [item.date && dateLabel(item.date), isEvent && (timeText(item.time) + (item.endTime ? ' – ' + timeText(item.endTime) : '') || '하루 종일'), parent?.title, item.quantity, repeatLabels[item.repeat]]
    .filter(Boolean).map(escape).join(' · ');
  const leading = isEvent ? '<span class="event-icon schedule-avatar schedule-' + scheduleOwner.tone + '" aria-hidden="true">' + scheduleOwner.symbol + '</span>'
    : '<button class="check" aria-label="' + escape(item.title) + (item.done ? ' 완료 취소' : ' 완료')
      + '" aria-pressed="' + item.done + '" data-done="' + id + '">' + (item.done ? icon('check') : '') + '</button>';
  const claim = item.kind === 'task' && !item.done && (!owner || item.assignee === state.memberId)
    ? '<button class="claim" data-claim="' + id + '">' + (owner ? '맡기 취소' : '내가 할게') + '</button>' : '';
  const prep = isEvent ? itemsOf('task').filter(task => task.parent === item.id) : [];
  const linked = isEvent && !imported
    ? '<details class="preparation"><summary>준비할 일' + (prep.length ? ' <span class="section-count">' + prep.filter(task => task.done).length + '/' + prep.length + '</span>' : '') + '</summary>' + rowList(prep, '연결된 할 일이 없어요.', 'task') + add('task', id) + '</details>' : '';
  return '<article data-item-id="' + id + '" class="row' + (item.done ? ' done-row' : '') + (calendarLinked ? ' imported-row' : '') + '">' + leading + '<div class="item"><div class="item-heading"><h3 class="'
    + (item.done ? 'checked' : '') + '">' + escape(item.title) + '</h3></div>'
    + (isEvent ? '<div class="schedule-identities"><span class="schedule-badge schedule-' + scheduleOwner.tone + '">' + ownerMarker(scheduleOwner) + escape(scheduleOwner.name) + '</span>'
      + (!imported && memberName(item.author) ? '<span class="schedule-author">' + escape(memberName(item.author)) + '님 등록</span>' : '') + '</div>' : '')
    + (details ? '<p class="item-meta">' + details + '</p>' : '') + (item.location ? '<p class="item-meta">' + icon('pin') + escape(item.location) + '</p>' : '')
    + (item.notes ? '<p class="item-note">' + escape(item.notes) + '</p>' : '')
    + '<div class="item-meta">' + (calendarLinked ? '<span class="chip imported-chip">' + icon(editable ? 'sync' : 'cloud') + (item.calendarPublished && !imported ? 'iPhone 연동' : 'iCloud') + (editable ? ' · 편집 가능' : '') + (item.importedBy ? ' · ' + escape(memberName(item.importedBy)) : '') + (item.calendarName ? ' · ' + escape(item.calendarName) : '') + '</span>' : '') + (owner ? '<span class="chip owner">' + escape(owner) + ' 담당</span>' : '')
    + (overdue ? '<span class="chip overdue">기한 지남</span>' : '') + (item.priority === 'high' && !item.done ? '<span class="chip priority">중요</span>' : '') + claim + '</div>'
    + '</div>' + (editable ? '<button class="more" aria-label="' + escape(item.title) + ' 수정 및 삭제" data-edit="' + id + '">•••</button>' : '<span class="readonly-icon" role="img" aria-label="읽기 전용 iPhone 일정" title="아이폰 캘린더에서 수정하거나 연결한 사람이 수정할 수 있어요.">' + icon('lock') + '</span>') + linked + '</article>';
}
function section(kind, items, title, text, link = false) {
  return '<section class="section"><div class="section-head"><h2>' + title + ' <span class="section-count">' + items.length + '</span></h2>'
    + (link ? '<button class="section-link" data-tab="' + (kind === 'event' ? 'calendar' : kind) + '">전체 보기 ' + icon('arrow') + '</button>' : add(kind))
    + '</div>' + rowList(items, text, kind) + '</section>';
}
function heading(title, description, action = '') {
  return '<div class="page-heading heading"><div><h1>' + title + '</h1><p class="muted">' + description + '</p></div>' + action + '</div>';
}

function calendarConnection() {
  return state?.calendarSync || { connected: false, calendars: [], selectedIds: [], available: false, feedEnabled: false };
}
function writableCalendars(connection = calendarConnection()) {
  if (!connection.connected || !connection.available || connection.method !== 'account') return [];
  return (connection.calendars || []).filter(calendar => calendar.writable === true && (connection.selectedIds || []).includes(calendar.id));
}
function calendarDestinationOptions(calendars, selectedId, emptyLabel = null) {
  return (emptyLabel === null ? '' : '<option value="">' + escape(emptyLabel) + '</option>') + calendars.map(calendar =>
    '<option value="' + escape(calendar.id) + '"' + (calendar.id === selectedId ? ' selected' : '') + '>' + escape(calendar.name) + '</option>'
  ).join('');
}
function preferredWriteCalendar(connection = calendarConnection()) {
  return connection.writeTargetConfigured
    ? connection.defaultWriteCalendarId
    : connection.suggestedWriteCalendarId || connection.defaultWriteCalendarId;
}
function unpublishedEvents() {
  return itemsOf('event').filter(item => item.author === state.memberId && !item.repeat && !isCalendarEvent(item));
}
function eventCalendarField(item) {
  if (item && isCalendarEvent(item)) {
    return '<div class="calendar-write-hint"><span class="calendar-write-icon">' + icon('sync') + '</span><div><strong>iPhone 캘린더와 연동된 일정</strong><p>' + (item.calendarName ? escape(item.calendarName) + ' 캘린더의 ' : 'iCloud의 ') + '원본 일정도 함께 수정하거나 삭제돼요.</p></div></div>';
  }
  const connection = calendarConnection();
  const calendars = writableCalendars(connection);
  if (item && item.author !== state.memberId) return '';
  if (!calendars.length) {
    return '<div class="calendar-write-hint"><span class="calendar-write-icon">' + icon('lock') + '</span><div><strong>나란히에만 저장되는 일정</strong><p>iPhone에서도 수정하려면 Apple 계정으로 연결하고 편집 가능한 캘린더를 선택해 주세요.</p></div></div>';
  }
  const defaultId = preferredWriteCalendar(connection);
  const remember = !item && !connection.writeTargetConfigured && Boolean(connection.suggestedWriteCalendarId);
  return '<div class="calendar-destination"><label>저장 위치<select name="publishCalendar" aria-describedby="calendar-destination-hint" class="calendar-event-target">'
    + calendarDestinationOptions(calendars, defaultId, '나란히에만 저장') + '</select></label>'
    + (remember ? '<input type="hidden" name="rememberWriteTarget" value="yes">' : '')
    + '<p id="calendar-destination-hint" class="muted">iCloud 캘린더를 선택하면 iPhone에서도 이 일정을 수정할 수 있어요. 양쪽에서 변경한 내용이 동기화돼요.</p>'
    + (remember ? '<p class="calendar-default-note">지금 선택한 저장 위치를 다음 새 일정에도 기본으로 사용해요.</p>' : '')
    + '</div>';
}
function lastSyncLabel(value, count) {
  if (!value || !Number.isFinite(Date.parse(value))) return '아직 가져온 일정이 없어요.';
  return '최근 동기화 ' + new Intl.DateTimeFormat('ko-KR', {
    month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit'
  }).format(new Date(value)) + (Number.isInteger(count) ? ' · ' + count + '개 가져옴' : '');
}
function iCloudCard() {
  const connection = calendarConnection();
  const count = connection.selectedIds?.length || 0;
  const summary = !connection.connected ? (connection.roomConnected ? '상대의 아이폰 캘린더가 연결되어 있어요.' : '아이폰 캘린더의 일정도 함께 보세요.')
    : count ? (connection.error ? '동기화 상태를 확인하세요.' : count + '개 캘린더 · ' + lastSyncLabel(connection.lastSyncAt, connection.importedCount))
      : '공유할 캘린더를 선택하세요.';
  const writeName = writableCalendars(connection).find(calendar => calendar.id === preferredWriteCalendar(connection))?.name;
  const writeStatus = connection.method === 'link' ? '읽기 전용 연결'
    : writeName ? '양방향 편집 · ' + writeName + (connection.writeTargetConfigured ? '에 자동 저장' : '에 저장하도록 제안')
    : '';
  return '<button class="icloud-card" data-icloud-settings><span class="icloud-mark">' + icon('cloud') + '</span>'
    + '<span class="icloud-card-copy"><strong>iPhone 캘린더</strong><small>' + escape(summary) + (writeStatus ? '<br>' + escape(writeStatus) : '') + '</small></span>'
    + '<span class="icloud-card-action">' + (connection.connected ? '관리' : '연결') + ' ' + icon('arrow') + '</span></button>';
}
async function syncCalendar(force = false) {
  const connection = calendarConnection();
  if (!connection.roomConnected) return { skipped: true };
  if (calendarSyncRequest) return calendarSyncRequest;
  lastCalendarAttempt = Date.now();
  calendarSyncRequest = (async () => {
    try {
      const result = await api('calendar-sync', force ? { force: true } : { automatic: true });
      if (result.ok === false) throw new Error(result.error || 'iCloud 일정을 가져오지 못했어요.');
      return result;
    } finally {
      calendarSyncRequest = null;
      await refresh();
    }
  })();
  return calendarSyncRequest;
}
function syncCalendarIfDue() {
  const connection = calendarConnection();
  if (document.hidden || pendingWrites || !token || !connection.roomConnected
    || calendarSyncRequest || Date.now() - lastCalendarAttempt < 10 * 60 * 1000) return;
  return syncCalendar().catch(() => {});
}

function shiftsOn(date) {
  return state.members.flatMap(member => {
    const id = member.roster?.days[date];
    const type = member.roster?.types.find(entry => entry.id === id);
    if (!type) return [];
    const time = type.start ? type.start + '–' + (type.end <= type.start ? '다음날 ' : '') + type.end : '';
    return [{ ...type, member, label: [member.name, type.name, time].filter(Boolean).join(' ') }];
  });
}

function shiftTag(type, label = type.name) {
  return '<span class="shift-tag" data-color="' + escape(type.color) + '">' + escape(label) + '</span>';
}

function colorShifts(container) {
  for (const tag of container.querySelectorAll('.shift-tag')) {
    const color = tag.dataset.color;
    const [r, g, b] = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    tag.style.backgroundColor = color;
    tag.style.color = r * .299 + g * .587 + b * .114 > 152 ? '#162921' : '#fff';
  }
}

function shiftSummary(date) {
  return shiftsOn(date).map(type => '<div class="shift-summary">' + shiftTag(type) + '<span>'
    + escape(type.member.name) + (type.start ? ' · ' + type.start + ' – ' + (type.end <= type.start ? '다음날 ' : '') + type.end : '') + '</span></div>').join('');
}

function calendar() {
  const [year, m] = month.split('-').map(Number);
  const owners = eventOwners();
  const dayItems = new Map();
  for (const item of [...itemsOf('event'), ...itemsOf('task')]) {
    if (!item.date) continue;
    if (!dayItems.has(item.date)) dayItems.set(item.date, []);
    dayItems.get(item.date).push(item);
  }
  const today = dateKey(new Date());
  const dayButton = key => {
    const items = dayItems.get(key) || [];
    const shifts = shiftsOn(key);
    const limit = calendarMode === 'week' ? items.length : 3;
    const summary = [dateText(key), ...shifts.map(type => type.label), ...items.map(item => item.title)];
    const lines = items.slice(0, limit).map(item => {
      const tone = item.kind === 'event' ? eventOwner(item).tone : owners.find(owner => owner.id === item.assignee)?.tone || 'shared';
      return '<span class="day-entry schedule-' + tone + (item.done ? ' checked' : '') + '"><span>'
        + escape(item.title) + '</span></span>';
    });
    return '<button data-date="' + key + '" aria-label="' + escape(summary.join(', ')) + '" aria-pressed="' + (key === selected) + '"'
      + (key === today ? ' aria-current="date"' : '') + '><span class="day-num">' + Number(key.slice(-2)) + '</span>'
      + shifts.map(type => shiftTag(type, shifts.length > 1 ? type.member.name.slice(0, 1) + '·' + type.name : type.name)).join('') + lines.join('')
      + (items.length > limit ? '<span class="more-days">+' + (items.length - limit) + '</span>' : '') + '</button>';
  };
  let dates;
  if (calendarMode === 'week') {
    const first = localDay(selected, -new Date(selected + 'T12:00:00').getDay());
    dates = Array.from({ length: 7 }, (_, index) => dayButton(localDay(first, index))).join('');
  } else {
    const offset = new Date(year, m - 1, 1).getDay();
    const last = new Date(year, m, 0).getDate();
    dates = '<span></span>'.repeat(offset);
    for (let day = 1; day <= last; day++) dates += dayButton(month + '-' + String(day).padStart(2, '0'));
  }
  const period = calendarMode === 'week' ? '주' : '달';
  const selectedItems = dayItems.get(selected) || [];
  return '<section class="calendar-card"><div class="month"><div class="month-controls"><button data-month="-1" aria-label="이전 ' + period + '">‹</button><h2>'
    + dateText(month + '-01', { year: 'numeric', month: 'long' }) + '</h2><button data-month="1" aria-label="다음 ' + period + '">›</button></div>'
    + '<button class="light" data-date="' + today + '">오늘</button><button class="primary" data-add="event" aria-label="일정 추가">' + icon('plus') + '</button></div>'
    + '<div class="calendar-tools"><div class="calendar-mode segmented" aria-label="달력 보기"><button data-calendar-mode="month" aria-pressed="' + (calendarMode === 'month') + '">월간</button><button data-calendar-mode="week" aria-pressed="' + (calendarMode === 'week') + '">주간</button></div>'
    + '<button data-roster>근무표</button></div>'
    + '<div class="calendar">' + [...'일월화수목금토'].map(day => '<span>' + day + '</span>').join('') + dates + '</div>'
    + '<div class="schedule-legend" aria-label="일정 색상 안내">' + owners.map(owner => '<span class="schedule-legend-item schedule-' + owner.tone + '">' + ownerMarker(owner) + escape(owner.name) + '</span>').join('') + '</div></section>'
    + '<section class="section day-detail"><div class="section-head"><h2>' + dateText(selected) + '</h2>' + add('task') + add('event') + '</div>'
    + shiftSummary(selected) + selectedItems.map(row).join('') + '</section>' + iCloudCard();
}

const dayKinds = {
  together: '며칠째',
  anniversary: '매년 기념일',
  countdown: '디데이',
  birthday: '양력 생일',
  lunar: '음력 생일'
};
const isSpecialDay = item => item.kind === 'event' && Object.hasOwn(dayKinds, item.repeat);
const shortDate = date => dateText(date, { year: 'numeric', month: 'short', day: 'numeric' });
function dDay(date) {
  const left = dayDifference(renderedDay, date);
  if (!left) return 'D-Day';
  return 'D' + (left > 0 ? '−' : '+') + Math.abs(left).toLocaleString('ko-KR');
}

function specialDays() {
  return snapshot.items.filter(item => isSpecialDay(item) && item.stopIndex == null).map(series => {
    const dates = milestones(series, renderedDay);
    const elapsed = dayDifference(series.date, renderedDay);
    const next = dates[0];
    const count = series.repeat === 'together' && elapsed >= 0
      ? (elapsed + 1).toLocaleString('ko-KR') + '일째'
      : next ? dDay(next.date) : '계산 범위 밖';
    const origin = series.repeat === 'lunar'
      ? '음력 ' + (series.leap ? '윤' : '') + series.lunarMonth + '월 ' + series.lunarDay + '일'
      : shortDate(series.date);
    return { series, dates, next, count, origin };
  }).sort((a, b) => {
    const sortKey = entry => entry.next?.date >= renderedDay ? entry.next.date : '9999-12-31';
    return sortKey(a).localeCompare(sortKey(b));
  });
}

function milestoneLine(entry) {
  return '<div class="milestone"><strong>' + entry.label + '</strong><time datetime="' + entry.date + '">'
    + shortDate(entry.date) + '</time><b>' + dDay(entry.date) + '</b></div>';
}

function daysPage() {
  const entries = specialDays();
  const featured = entries.find(entry => entry.series.repeat === 'together') || entries[0];
  const headingRow = '<div class="heading"><h1>기념일</h1><button class="add-button" data-new-day="together">' + icon('plus') + '추가</button></div>';
  if (!featured) {
    return headingRow + '<div class="days-intro"><h2>우리의 첫날은 언제인가요?</h2><p>만난 날부터 오늘까지 며칠째인지,<br>다음 100일과 주년은 언제인지 계산해요.</p>'
      + '<button data-new-day="together">' + icon('days') + '첫날 등록하기</button></div>'
      + '<div class="day-choices">' + [['anniversary','기념일','결혼기념일처럼 매년 돌아오는 날'],['birthday','생일','양력 또는 음력으로 매년 계산'],['countdown','디데이','여행이나 시험까지 남은 날짜']].map(([key,title,desc]) =>
        '<button data-new-day="' + key + '"><span><strong>' + title + '</strong><small>' + desc + '</small></span>' + icon('plus') + '</button>').join('') + '</div>';
  }
  const cards = [featured, ...entries.filter(entry => entry !== featured)];
  return headingRow + '<div class="day-cards">' + cards.map(({ series, next, count, origin }, index) =>
    '<button class="day-card ' + (index ? '' : 'featured-day') + '" data-show-day="' + series.id + '">'
    + '<span class="day-kind">' + dayKinds[series.repeat] + '</span><strong>' + escape(series.title) + '</strong>'
    + '<span class="day-count">' + count + '</span><span class="day-origin">' + origin + '</span>'
    + (next && series.repeat !== 'countdown' ? '<span class="day-next">' + next.label + ' · ' + shortDate(next.date)
      + (series.repeat === 'together' ? '<b>' + dDay(next.date) + '</b>' : '') + '</span>' : '')
    + '</button>').join('') + '</div>';
}

function reminderSettings(series) {
  const offsets = series ? state.dayAlerts?.[series.id] ?? [7, 1, 0] : [];
  const choices = series ? [[7, '7일 전'], [1, '하루 전'], [0, '당일']] : [['all', '내 기념일 알림 받기']];
  const fields = choices.map(([value, label]) => {
    const checked = series ? offsets.includes(value) : state.remindersEnabled !== false;
    return '<label><input type="checkbox" name="alert" value="' + value + '"' + (checked ? ' checked' : '') + '>' + label + '</label>';
  }).join('');
  return '<form class="day-alerts" data-day-id="' + (series?.id || '') + '">'
    + '<h3>' + (series ? '이 기념일의 내 알림' : '기념일 알림') + '</h3>'
    + '<p class="muted">한국 시간 오전 9시 · 내 계정에만 적용</p>'
    + '<div class="alert-choices">' + fields + '</div>'
    + (series && state.remindersEnabled === false ? '<p class="muted">공유 공간에서 기념일 알림이 꺼져 있어요.</p>' : '')
    + '<div class="alert-save"><button type="submit">알림 설정 저장</button><span role="status"></span></div>'
    + '<p role="alert"></p>' + (series ? '<p class="muted" data-device-status></p>' : '') + '</form>';
}

async function showDeviceStatus() {
  const target = dialog.querySelector('[data-device-status]');
  if (!target) return;
  if (!supportsPush) {
    target.textContent = 'iPhone에서는 Safari에서 홈 화면에 추가한 뒤 공유 공간에서 알림을 켜세요.';
    return;
  }
  try {
    const registration = await pushRegistration;
    const subscribed = registration && await registration.pushManager.getSubscription();
    if (!subscribed || Notification.permission !== 'granted') {
      target.textContent = '이 기기에서 받으려면 공유 공간에서 알림을 켜세요.';
      return;
    }
    const { registered } = await api('web-push-status', { endpoint: subscribed.endpoint });
    target.textContent = registered
      ? '이 기기가 현재 계정의 알림 수신 기기로 등록돼 있어요.'
      : '이 기기가 현재 계정에 연결되지 않았어요. 공유 공간에서 알림 켜기를 눌러 주세요.';
  } catch {
    target.textContent = '공유 공간에서 이 기기의 알림을 확인하세요.';
  }
}

function showDay(id) {
  const entry = specialDays().find(day => day.series.id === id);
  if (!entry) return;
  const { series, origin, count, dates } = entry;
  dialog.classList.remove('composer');
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  dialog.innerHTML = '<div class="integration-title"><h2 id="dialog-title">' + escape(series.title) + '</h2><button class="icon-button" data-close aria-label="닫기">×</button></div>'
    + '<p class="muted">' + dayKinds[series.repeat] + ' · ' + origin + '</p><p class="detail-count">' + count + '</p>'
    + (series.notes ? '<p class="item-note">' + escape(series.notes) + '</p>' : '')
    + reminderSettings(series)
    + (series.repeat === 'countdown' ? '' : dates.map(milestoneLine).join(''))
    + '<div class="actions day-actions"><button data-edit-day="' + id + '">수정 및 삭제</button></div>';
  dialog.showModal();
  void showDeviceStatus();
}

function dayEditor(kind, series) {
  let item;
  if (series) {
    let index = 0;
    do { item = occurrence(series, index++); } while (item?.skipped);
    if (!item) return;
  }
  const date = item?.date || renderedDay;
  dialog.classList.add('composer');
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  dialog.innerHTML = '<header class="dialog-heading"><h2 id="dialog-title">기념일 ' + (item ? '수정' : '추가') + '</h2><button data-close aria-label="닫기" class="icon-button">×</button></header>'
    + '<form id="add-form" data-kind="event" data-special="yes" data-id="' + escape(item?.id) + '" data-request-id="' + requestId() + '" data-updated-at="' + escape(item?.updatedAt) + '">'
    + '<div class="form-content"><label>종류<select name="repeat">' + Object.entries(dayKinds).map(([key, name]) =>
      '<option value="' + key + '"' + (kind === key ? ' selected' : '') + '>' + name + '</option>').join('') + '</select></label>'
    + '<label>이름<input required name="title" maxlength="120" value="' + escape(item?.title) + '"></label>'
    + '<label><span class="day-date-label">날짜</span>' + pickerControl('date', date, 'required') + '</label>'
    + lunarControls(item, date) + '<p class="day-preview" aria-live="polite"></p>'
    + '<label>메모<textarea name="notes" maxlength="400" rows="2">' + escape(item?.notes) + '</textarea></label>'
    + '<input type="hidden" name="scope" value="future"><input type="hidden" name="eventOwner" value="' + escape(item?.eventOwner || 'both') + '">'
    + '</div><div class="composer-actions">' + (item ? '<button type="button" data-remove="' + item.id + '" class="danger">삭제</button>' : '')
    + '<button type="submit" class="primary">저장</button></div></form>';
  previewDay(dialog.querySelector('form'));
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}

function previewDay(form) {
  const fields = form.elements;
  const repeat = fields.repeat.value;
  const lunar = repeat === 'lunar';
  fields.title.placeholder = { together: '우리 처음 만난 날', anniversary: '결혼기념일', countdown: '제주 여행' }[repeat] || '엄마 생일';
  fields.date.required = !lunar;
  fields.date.closest('label').hidden = lunar;
  form.querySelector('.day-date-label').textContent = { together: '첫날', anniversary: '첫 기념일', countdown: '목표일', birthday: '양력 생일' }[repeat] || '날짜';
  const lunarFields = form.querySelector('.lunar-fields');
  lunarFields.hidden = lunarFields.disabled = !lunar;
  const rule = { repeat, lunarYear: +fields.lunarYear.value, lunarMonth: +fields.lunarMonth.value, lunarDay: +fields.lunarDay.value, leap: fields.leap.checked };
  rule.date = lunar ? lunarBirthday(rule.lunarYear, rule.lunarMonth, rule.lunarDay, rule.leap) : fields.date.value;
  const preview = form.querySelector('.day-preview');
  if (!rule.date) {
    preview.textContent = '날짜를 확인하세요.';
    return;
  }
  const elapsed = dayDifference(rule.date, renderedDay);
  const next = milestones(rule, renderedDay, 1)[0];
  const lead = repeat === 'together' ? (elapsed >= 0 ? '오늘로 ' + (elapsed + 1).toLocaleString('ko-KR') + '일째 · ' : '첫날을 1일로 계산해요. ') : '';
  preview.textContent = lead + (next ? next.label + ' ' + shortDate(next.date) + ' · ' + dDay(next.date) : '음력은 2100년까지 지원해요.');
}

function lunarControls(item, date) {
  const year = item?.lunarYear ? item.lunarYear + item.index : Number(date.slice(0, 4));
  return '<fieldset class="lunar-fields"><legend>음력 생일</legend><label>시작 연도<input type="number" name="lunarYear" min="1900" max="2100" value="' + year + '"></label>'
      + '<label>월<input type="number" name="lunarMonth" min="1" max="12" value="' + (item?.lunarMonth || 1) + '"></label>'
      + '<label>일<input type="number" name="lunarDay" min="1" max="30" value="' + (item?.lunarDay || 1) + '"></label>'
      + '<label><input type="checkbox" name="leap" value="yes"' + (item?.leap ? ' checked' : '') + '> 윤달이 있으면 윤달에 기념</label></fieldset>';
}

const repeatLabels = { '': '반복 안 함', monthly: '매달', yearly: '매년' };
function repeatControls(item) {
  const options = Object.entries(repeatLabels);
  return (item?.seriesId ? '<label>수정·삭제 범위<select name="scope"><option value="one">이번만</option><option value="future">이번부터 이후 모두</option></select></label>' : '')
    + '<label>반복<select name="repeat">' + options.map(([key, text]) => '<option value="' + key + '"' + (key === item?.repeat ? ' selected' : '') + '>' + text + '</option>').join('') + '</select></label>'
    + '<p class="muted repeat-note">반복 항목은 나란히에서 두 사람이 공유해요. 해당 날짜가 없는 달은 말일에 표시해요.</p>';
}

function updateRepeat(form) {
  const fields = form.elements;
  const single = fields.scope?.value === 'one';

  const recurring = !!fields.repeat.value || !!fields.scope;
  fields.repeat.disabled = single;
  if (fields.repeat.value && !fields.date.value && form.dataset.kind === 'task') {
    fields.date.value = tab === 'calendar' ? selected : dateKey(new Date());
    renderPickerValue(fields.date);
  }
  fields.date.required = recurring || form.dataset.kind === 'event';
  const optional = fields.date.closest('label').querySelector('.optional');
  if (optional) optional.hidden = recurring;
  form.querySelector('.repeat-note').hidden = !recurring;
  const destination = form.querySelector('.event-destination');
  if (destination) {
    destination.hidden = recurring;
    for (const field of destination.querySelectorAll('select,input')) field.disabled = recurring;
  }
}

const initialShifts = [
  ['D', '#ffb2a5', '07:00', '15:00'], ['E', '#f9d38e', '15:00', '23:00'],
  ['N', '#c6c4ff', '23:00', '07:00'], ['OFF', '#a8e0c6', '', '']
].map(([name, color, start, end]) => ({ id: name, name, color, start, end }));
let rosterDraft;

function openRoster(memberId = state.memberId) {
  const member = state.members.find(entry => entry.id === memberId);
  const { types, days, revision } = member.roster || { types: initialShifts, days: {}, revision: 0 };
  rosterDraft = { memberId, revision, month, types: structuredClone(types), active: types[0]?.id || '',
    days: Object.fromEntries(Object.entries(days).filter(([date]) => date.startsWith(month + '-'))) };
  dialog.classList.remove('composer');
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  dialog.innerHTML = '<div class="integration-title"><h2 id="dialog-title">' + dateText(month + '-01', { year: 'numeric', month: 'long' }) + ' 근무표</h2><button data-close aria-label="닫기">×</button></div>'
    + '<form id="roster-form"><label>근무자<select name="worker">' + state.members.map(entry => '<option value="' + entry.id + '"' + (entry.id === memberId ? ' selected' : '') + '>' + escape(entry.name) + '</option>').join('') + '</select></label>'
    + '<p class="muted">근무를 고르고 날짜를 연달아 누르세요. 같은 근무를 다시 누르면 지워져요.</p>'
    + '<div class="shift-palette"></div><div class="roster-grid"></div>'
    + '<details><summary>근무 종류와 시간 설정</summary><p class="muted">이름·색상·시간 변경은 이 사람의 모든 달에 적용돼요. 휴무는 시간을 비워 두세요.</p>'
    + '<div class="type-fields"></div><button type="button" data-new-shift>근무 추가</button></details>'
    + '<p role="alert"></p><button type="submit" class="primary">근무표 저장</button></form>';
  renderTypes();
  paintRoster();
  if (!dialog.open) dialog.showModal();
}

function renderTypes() {
  dialog.querySelector('.type-fields').innerHTML = rosterDraft.types.map(type =>
    '<div data-type-id="' + type.id + '"><input type="color" aria-label="색상" data-prop="color" value="' + type.color + '">'
    + '<input aria-label="근무 이름" maxlength="8" data-prop="name" value="' + escape(type.name) + '">'
    + '<button type="button" data-delete-type="' + type.id + '">삭제</button>'
    + '<label>출근<input type="time" data-prop="start" value="' + type.start + '"></label>'
    + '<label>퇴근<input type="time" data-prop="end" value="' + type.end + '"></label></div>').join('');
}

function paintRoster() {
  const { types, active, days, month } = rosterDraft;
  const [year, m] = month.split('-').map(Number);
  const counts = Object.values(days);
  dialog.querySelector('.shift-palette').innerHTML = types.map(type => '<button type="button" data-brush="' + type.id + '" aria-pressed="' + (active === type.id) + '">'
    + shiftTag(type) + counts.filter(id => id === type.id).length + '</button>').join('')
    + '<button type="button" data-brush="" aria-pressed="' + !active + '">지우개</button>';
  let grid = [...'일월화수목금토'].map(day => '<span>' + day + '</span>').join('') + '<span></span>'.repeat(new Date(year, m - 1, 1).getDay());
  for (let i = 1; i <= new Date(year, m, 0).getDate(); i++) {
    const key = month + '-' + String(i).padStart(2, '0');
    const type = types.find(entry => entry.id === days[key]);
    grid += '<button type="button" data-shift-day="' + key + '">' + i + (type ? shiftTag(type) : '') + '</button>';
  }
  dialog.querySelector('.roster-grid').innerHTML = grid;
  colorShifts(dialog);
}

function editRoster(d) {
  const draft = rosterDraft;
  if ('brush' in d) draft.active = d.brush;
  if (d.shiftDay) {
    if (!draft.active || draft.days[d.shiftDay] === draft.active) delete draft.days[d.shiftDay];
    else draft.days[d.shiftDay] = draft.active;
  }
  if ('newShift' in d) {
    if (draft.types.length >= 24) return alert('근무는 최대 24개까지 설정할 수 있어요.');
    draft.active = requestId();
    draft.types.push({ id: draft.active, name: '', color: '#9ed4eb', start: '', end: '' });
    renderTypes();
    dialog.querySelector('.type-fields > div:last-child [data-prop=name]').focus();
  }
  if (d.deleteType) {
    if (Object.values(draft.days).includes(d.deleteType)) return alert('먼저 달력에서 이 근무를 지워 주세요.');
    draft.types = draft.types.filter(entry => entry.id !== d.deleteType);
    if (draft.active === d.deleteType) draft.active = '';
    renderTypes();
  }
  draft.dirty = true;
  paintRoster();
}

const groceryGroups = {
  produce: ['사과', '바나나', '딸기', '귤', '포도', '토마토', '방울토마토', '감자', '고구마', '양파', '당근', '오이', '대파', '마늘', '상추', '배추', '양배추', '버섯', '애호박', '시금치', '콩나물'],
  dairy: ['우유', '계란', '달걀', '치즈', '버터', '요거트', '요구르트', '그릭요거트'],
  meat: ['소고기', '돼지고기', '삼겹살', '목살', '닭', '닭가슴살', '닭고기', '연어', '새우', '고등어', '오징어'],
  pantry: ['쌀', '라면', '두부', '빵', '식빵', '간장', '고추장', '쌈장', '된장', '소금', '설탕', '참기름', '식용유', '생수', '커피', '김', '김치'],
  frozen: ['냉동만두', '아이스크림', '냉동피자', '냉동볶음밥'],
  household: ['휴지', '물티슈', '키친타월', '키친타올', '세제', '세탁세제', '주방세제', '샴푸', '치약', '칫솔', '비누', '종량제봉투']
};
const groceryKey = title => title.replace(/\s+/g, '').toLowerCase();

function groceryCategory(title) {
  const key = groceryKey(title);
  const previous = state.items.findLast(item => item.kind === 'grocery' && groceryKey(item.title) === key);
  if (previous?.category && previous.category !== 'other') return previous.category;
  return Object.keys(groceryGroups).find(group => groceryGroups[group].includes(key)) || 'other';
}

function recentGroceries(items) {
  const seen = new Set(items.filter(item => !item.done).map(item => groceryKey(item.title)));
  const buttons = [];
  const purchased = items.filter(item => item.done)
    .sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || ''));
  for (const item of purchased) {
    const key = groceryKey(item.title);
    if (seen.has(key)) continue;
    seen.add(key);
    buttons.push('<button data-rebuy="' + escape(item.id) + '">' + icon('plus')
      + '<span>' + escape(item.title) + (item.quantity ? ' · ' + escape(item.quantity) : '') + '</span></button>');
    if (buttons.length === 6) break;
  }
  return buttons.length ? '<section class="recent"><h2>다시 담기</h2><div>' + buttons.join('') + '</div></section>' : '';
}

function quickEntry(kind) {
  const task = kind === 'task';
  const label = task ? '할 일' : '장볼 물건';
  const options = task
    ? '<div class="quick-options"><select name="due" aria-label="기한"><option value="">기한 없음</option><option value="today">오늘</option><option value="tomorrow">내일</option></select>'
      + '<label><input type="checkbox" name="priority" value="high">중요</label>'
      + '<label><input type="checkbox" name="assignee" value="' + escape(state.memberId) + '">내가 할게</label></div>'
    : '<input name="quantity" maxlength="40" aria-label="수량" placeholder="수량">';
  return '<form class="quick-add" id="quick-' + kind + '" data-kind="' + kind + '">'
    + '<input name="title" aria-label="' + label + '" placeholder="' + label + ' 입력" maxlength="120" required>'
    + (task ? '' : options) + '<button class="primary" aria-label="' + label + ' 바로 추가">' + icon('plus') + '</button>'
    + (task ? options : '') + '<p class="form-feedback" role="alert"></p></form>';
}

function listPage(kind) {
  const shown = new Set();
  const all = itemsOf(kind).filter(item => {
    if (!item.seriesId || item.done || item.date <= renderedDay) return true;
    if (shown.has(item.seriesId)) return false;
    shown.add(item.seriesId);
    return true;
  });
  const isTask = kind === 'task';
  const current = isTask ? taskFilter : groceryFilter;
  const filters = isTask ? { open: '진행 중', mine: '내 할 일', high: '중요', done: '완료', all: '전체' }
    : { open: '장 볼 것', done: '구매 완료', all: '전체' };
  const done = all.filter(item => item.done).length;
  const visible = all.filter(item => {
    if (current === 'all') return true;
    if (current === 'done') return item.done;
    if (item.done) return false;
    if (current === 'mine') return item.assignee === state.memberId;
    if (current === 'high') return item.priority === 'high';
    return true;
  });
  const today = dateKey(new Date());
  const tomorrow = localDay(today, 1);
  const groups = isTask ? [
    ['기한 지남', item => !item.done && item.date && item.date < today],
    ['오늘', item => !item.done && item.date === today],
    ['내일', item => !item.done && item.date === tomorrow],
    ['예정', item => !item.done && item.date > tomorrow],
    ['기한 없음', item => !item.done && !item.date],
    ['완료', item => item.done]
  ] : Object.entries(categories).map(([key, label]) => [label, item => (categories[item.category] ? item.category : 'other') === key]);
  const list = groups.map(([label, filter]) => {
    const items = visible.filter(filter);
    if (!items.length) return '';
    if (isTask) items.sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high'));
    return '<section class="list-group"><h2>' + label + ' <span class="section-count">' + items.length
      + '</span></h2><div class="list-rows">' + items.map(row).join('') + '</div></section>';
  }).join('');
  const summary = all.length ? (all.length - done) + '개 남음 · 전체 ' + all.length + '개' : (isTask ? '함께 할 일을 적어 보세요.' : '필요한 물건을 적어 보세요.');
  return heading(names[kind], summary, add(kind))
    + (all.length ? '<progress class="list-progress" aria-label="완료 진행률" max="' + all.length + '" value="' + done + '"></progress>' : '')
    + quickEntry(kind)
    + (!isTask && current === 'open' ? recentGroceries(all) : '')
    + '<div class="filter-bar" aria-label="목록 필터">' + Object.entries(filters).map(([key, name]) => '<button class="filter-chip" data-filter="' + key + '" aria-pressed="' + (key === current) + '">' + name + '</button>').join('') + '</div>'
    + (list || empty(isTask ? '표시할 할 일이 없어요.' : '표시할 물건이 없어요.', kind))
    + (done && (current === 'done' || current === 'all') ? '<button class="light clear-completed" data-clear="' + kind + '">완료 항목 모두 정리</button>' : '');
}
function onboarding() {
  return '<div class="onboarding"><div class="onboarding-visual"><strong>나란히</strong><h1>'
    + (invite ? '초대받은 공간에서\n함께 시작해요' : '둘의 하루를\n한곳에 모아요')
    + '</h1><p>일정부터 할 일, 장보기까지<br>둘이 함께 기록하고 챙겨요.</p></div>'
    + '<form id="onboard"><label>내 이름<input name="name" maxlength="30" autocomplete="given-name" placeholder="이름 또는 애칭" required></label>'
    + '<label>초대 코드 또는 링크 <span class="muted">(선택)</span><input name="invite" autocomplete="off" autocapitalize="off" placeholder="상대에게 받은 초대 링크 (복구 코드 제외)" value="' + escape(invite) + '"></label>'
    + '<button class="primary">' + (invite ? '함께 쓰기' : '시작하기') + '</button><p role="alert"></p></form>'
    + '<p class="muted">다른 브라우저에서 이미 참여했다면 그곳의 공유 공간에서 본인 복구 코드를 확인하세요.</p><button class="light" data-recover>기존 계정 복구하기</button><p class="muted">iPhone에서 Safari의 공유 → 홈 화면에 추가를 선택하면 알림을 받을 수 있어요.</p></div>';
}
function render() {
  nav.hidden = space.hidden = !snapshot;
  if (!snapshot) {
    main.innerHTML = token ? '<p class="empty" role="status">공유 공간을 불러오는 중이에요.</p>' : onboarding();
    return;
  }
  renderedDay = dateKey(new Date());
  state = { ...snapshot, items: snapshot.items.filter(item => !isSpecialDay(item)).flatMap(item => item.repeat ? expandSeries(item, renderedDay, month) : [item]) };
  // Keep pending quick entry while the other member's changes arrive.
  const quickForm = main.querySelector('.quick-add');
  const focused = quickForm?.contains(document.activeElement) ? document.activeElement : null;
  const cursor = focused?.selectionStart != null ? [focused.selectionStart, focused.selectionEnd] : null;
  const openPreparation = Array.from(main.querySelectorAll('.preparation[open]')).map(el => el.closest('.row').dataset.itemId);
  for (const button of nav.children) {
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (tab === 'today') {
    const today = dateKey(new Date());
    const events = itemsOf('event');
    const todayEvents = events.filter(item => item.date === today);
    const tasks = itemsOf('task').filter(item => !item.done && (!item.date || item.date <= today));
    const groceries = itemsOf('grocery').filter(item => !item.done);
    const upcoming = events.filter(item => item.date > today).slice(0, 3);
    const members = state.members.map(avatar).join('');
    main.innerHTML = '<div class="hero"><div><p>' + escape(memberName(state.memberId)) + '님, 반가워요!</p>'
      + '<h1>' + dateText(today, { month: 'long', day: 'numeric', weekday: 'long' }) + '</h1></div>'
      + '<div class="hero-members">' + members + '</div></div>'
      + '<div class="overview-grid">' + [['calendar', 'event', '오늘 일정', todayEvents.length], ['task', 'task', '할 일', tasks.length], ['grocery', 'grocery', '장볼 것', groceries.length]].map(([target, kind, label, count]) => '<button class="overview-card" data-tab="' + target + '">' + icon(kind) + '<span>' + label + '</span><strong>' + count + '<small>개</small></strong></button>').join('') + '</div>'
      + shiftSummary(today)
      + (state.invite ? '<button class="invite-banner light" id="invite-banner">상대를 초대하고 함께 시작해 보세요 ' + icon('arrow') + '</button>' : '')
      + '<div class="dashboard-grid"><div class="dashboard-main">' + section('event', todayEvents, '오늘 일정', '오늘 일정이 없어요.', true)
      + section('task', tasks.slice(0, 5), '오늘 할 일', '남은 할 일이 없어요.', true) + '</div><div class="dashboard-side">'
      + section('grocery', groceries.slice(0, 5), '장 볼 것', '장보기 목록이 비었어요.', true)
      + section('event', upcoming, '다가오는 일정', '다가오는 일정이 없어요.', true) + '</div></div>';
  } else if (tab === 'calendar') {
    main.innerHTML = calendar();
  } else if (tab === 'days') {
    main.innerHTML = daysPage();
  } else {
    main.innerHTML = listPage(tab);
  }
  colorShifts(main);
  if (quickForm?.dataset.kind === tab) {
    main.querySelector('.quick-add').replaceWith(quickForm);
    focused?.focus({ preventScroll: true });
    if (cursor) focused.setSelectionRange(...cursor);
  }
  for (const el of main.querySelectorAll('.preparation')) {
    if (openPreparation.includes(el.closest('.row').dataset.itemId)) el.open = true;
  }
}
function pickerValue(type, value) {
  if (!value) return type === 'date' ? '날짜 선택' : '시간 선택';
  return type === 'date' ? dateText(value, { year: 'numeric', month: 'long', day: 'numeric' }) : timeText(value);
}

function pickerControl(type, value, attributes = '') {
  return '<span class="picker-control"><span class="picker-value" aria-hidden="true">' + escape(pickerValue(type, value))
    + '</span><span class="picker-icon" aria-hidden="true"></span><input type="' + type + '" name="' + type
    + '" value="' + escape(value) + '" ' + attributes + '></span>';
}

function renderPickerValue(input) {
  const output = input.closest('.picker-control')?.querySelector('.picker-value');
  if (output) output.textContent = pickerValue(input.type, input.value);
}

function openAdd(kind, parent, item) {
  const selectedDay = tab === 'calendar' ? selected : dateKey(new Date());
  const scheduled = Boolean(item?.time);
  const calendarWrite = Boolean(item && isCalendarEvent(item));
  const date = item?.date ?? (kind === 'event' || tab === 'calendar' ? selectedDay : '');
  const dateField = kind === 'grocery' ? '' : '<label>' + (kind === 'task' ? '기한 <span class="optional">선택</span>' : '날짜')
    + pickerControl('date', date, kind === 'event' ? 'required' : '') + '</label>';
  const timeField = kind === 'event' ? '<div class="time-options"><label class="switch-line"><span>시간 지정</span><input type="checkbox" id="time-toggle" '
    + (scheduled ? 'checked' : '') + '></label><label id="time-entry"' + (scheduled ? '' : ' hidden')
    + '>시간' + pickerControl('time', item?.time, scheduled ? 'required' : 'disabled')
    + '</label><label id="end-entry"' + (scheduled ? '' : ' hidden') + '>종료 시간 <span class="optional">선택</span><input type="time" name="endTime" value="' + escape(item?.endTime) + '" ' + (scheduled ? '' : ' disabled') + '></label><p class="muted" id="all-day-caption"' + (scheduled ? ' hidden' : '') + '>시간을 지정하지 않으면 하루 종일 일정으로 표시돼요.</p></div>' : '';
  const taskFields = kind === 'task' ? '<label>담당자<select name="assignee"><option value="">함께 / 미지정</option>' + state.members.map(member => '<option value="' + escape(member.id) + '"' + (item?.assignee === member.id ? ' selected' : '') + '>' + escape(member.name) + '</option>').join('') + '</select></label><label>중요도<select name="priority">' + Object.entries({ normal: '보통', high: '중요', low: '낮음' }).map(([key, label]) => '<option value="' + key + '"' + ((item?.priority || 'normal') === key ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label>' : '';
  const groceryFields = kind === 'grocery' ? '<label>수량 <span class="optional">선택</span><input name="quantity" maxlength="40" placeholder="예: 2개, 500g" value="' + escape(item?.quantity) + '"></label><label>분류<select name="category">' + Object.entries(categories).map(([key, label]) => '<option value="' + key + '"' + ((item?.category || 'other') === key ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label>' : '';
  const locationField = kind === 'event' ? '<label>장소 <span class="optional">선택</span><input name="location" maxlength="120" value="' + escape(item?.location) + '" placeholder="예: 서울역"></label>' : '';
  dialog.classList.add('composer');
  dialog.innerHTML = '<header class="dialog-heading"><h2 id="dialog-title">' + names[kind] + (item ? ' 수정' : ' 추가')
    + '</h2><button type="button" class="icon-button" data-close aria-label="닫기" autofocus>×</button></header>'
    + '<form id="add-form" data-kind="' + kind + '" data-parent="' + escape(parent) + '" data-id="' + escape(item?.id) + '" data-request-id="' + requestId() + '" data-updated-at="' + escape(item?.updatedAt) + '"' + (calendarWrite ? ' data-calendar-write="yes"' : '') + '>'
    + '<div class="form-content"><label>제목<input name="title" required maxlength="120" value="' + escape(item?.title)
    + '" placeholder="' + (kind === 'event' ? '예: 토요일 저녁 약속' : kind === 'task' ? '예: 식당 예약하기' : '예: 우유') + '"></label>'
    + (kind === 'event' && !(item && isImportedEvent(item)) ? eventOwnerField(item) : '') + (kind !== 'grocery' && !calendarWrite ? repeatControls(item) : '') + dateField + timeField + locationField + taskFields + groceryFields
    + ('<label>메모 <span class="optional">선택</span><textarea name="notes" rows="2" maxlength="400">' + escape(item?.notes) + '</textarea></label>')
    + (kind === 'event' ? '<div class="event-destination">' + eventCalendarField(item) + '</div>' : '') + '<p class="form-feedback" role="alert"></p></div><div class="composer-actions">'
    + (item ? '<button type="button" class="danger" data-remove="' + escape(item.id) + '">삭제</button>' : '')
    + '<button class="primary">' + (calendarWrite ? 'iPhone에도 저장' : '저장') + '</button></div></form>';
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  const form = dialog.querySelector('#add-form');
  if (form.elements.repeat) {
    updateRepeat(form);
  }
  dialog.showModal();
}
document.addEventListener('input', event => {
  const field = event.target;
  if (field.name === 'alert') field.form.querySelector('[role=status]').textContent = '';
  if (field.dataset.prop) {
    const type = rosterDraft.types.find(entry => entry.id === field.closest('[data-type-id]').dataset.typeId);
    type[field.dataset.prop] = field.value;
    rosterDraft.dirty = true;
    paintRoster();
  }
  if (field.form?.dataset.special) previewDay(field.form);
  if (event.target.matches('.picker-control input')) renderPickerValue(event.target);
  if (event.target.closest('.quick-add')) delete event.target.form.dataset.requestId;
});
document.addEventListener('change', event => {
  if (event.target.matches('.picker-control input')) renderPickerValue(event.target);
  const fieldName = event.target.name;
  if (fieldName === 'worker') {
    if (rosterDraft.dirty && !confirm('저장하지 않은 근무표 변경을 취소할까요?')) event.target.value = rosterDraft.memberId;
    else openRoster(event.target.value);
  }
  if (event.target.form?.dataset.special) previewDay(event.target.form);
  else if (fieldName === 'repeat' || fieldName === 'scope') updateRepeat(event.target.form);
  if (event.target.id !== 'time-toggle') return;
  const on = event.target.checked;
  dialog.querySelector('#time-entry').hidden = !on;
  dialog.querySelector('#all-day-caption').hidden = on;
  const field = dialog.querySelector('[name=time]');
  field.disabled = !on;
  dialog.querySelector('#end-entry').hidden = !on;
  dialog.querySelector('[name=endTime]').disabled = !on;
  field.required = on;
  if (on && !field.value) field.value = '09:00';
  renderPickerValue(field);
});
function updateCalendarSyncNotice() {
  if (!dialog.open || dialog.dataset.view !== 'icloud') return;
  const connection = calendarConnection();
  const status = dialog.querySelector('#icloud-last-sync');
  const error = dialog.querySelector('#icloud-sync-error');
  if (status) status.textContent = lastSyncLabel(connection.lastSyncAt, connection.importedCount);
  if (error) {
    error.textContent = connection.error || '';
    error.hidden = !connection.error;
  }
}

function iCloudLinkForm(replace = false) {
  return '<div class="icloud-link-setup"><ol class="icloud-steps">'
    + '<li>아이폰 <strong>캘린더 앱</strong>에서 하단의 <strong>캘린더</strong>를 누르세요.</li>'
    + '<li>연결할 iCloud 캘린더 옆 <strong>ⓘ</strong>를 누르세요.</li>'
    + '<li><strong>공개 캘린더</strong>를 켜고 <strong>링크 공유</strong>에서 <strong>복사</strong>하세요.</li>'
    + '</ol><p class="calendar-privacy"><strong>공개 링크 주의</strong><br>링크를 가진 사람은 캘린더의 일정을 볼 수 있어요. 서로 공유해도 괜찮은 전용 캘린더를 만들고 연결하는 걸 권장해요.</p>'
    + '<form id="icloud-link">' + (replace ? '<input type="hidden" name="replace" value="yes"><p class="muted">기존 Apple 계정 연결은 새 링크로 일정을 가져온 뒤 변경돼요.</p>' : '') + '<label>복사한 캘린더 링크<input name="url" type="url" inputmode="url" maxlength="2048" placeholder="webcal://… 또는 https://…" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>'
    + '<button type="submit" class="primary">링크로 연결하기</button><p class="form-feedback" role="alert"></p></form></div>';
}

function iCloudAccountForm(connection = calendarConnection()) {
  const reconnect = connection.connected;
  const linked = reconnect && connection.method === 'link';
  const title = linked ? 'Apple 계정으로 연결하여 양방향 편집' : reconnect ? 'Apple 계정 다시 연결' : 'Apple 계정으로 연결하여 양방향 편집';
  return '<details class="icloud-account-setup"' + (!reconnect || connection.error && !linked ? ' open' : '') + '><summary>' + title + '</summary><div class="icloud-account-body">'
    + '<p class="muted">iPhone에서도 일정을 수정하려면 Apple 계정의 이중 인증 및 앱 암호가 필요해요.</p>'
    + (reconnect ? '<p class="muted">새 계정 정보의 인증에 성공할 때까지 기존 연결을 유지해요.</p>' : '')
    + '<form id="icloud-connect">' + (reconnect ? '<input type="hidden" name="replace" value="yes">' : '') + '<label>Apple 계정 이메일<input name="email" type="email" maxlength="254" placeholder="Apple 계정 이메일" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required><small class="account-input-hint">앱 암호를 생성한 Apple 계정의 로그인 이메일을 입력하세요. Gmail 주소여도 괜찮아요.</small></label>'
    + '<label for="icloud-app-password">앱 전용 암호</label><div class="password-field"><input id="icloud-app-password" name="password" type="password" maxlength="80" placeholder="xxxx-xxxx-xxxx-xxxx" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required><button type="button" class="password-toggle" data-toggle-password aria-label="앱 암호 보기" title="앱 암호 보기" aria-pressed="false" aria-controls="icloud-app-password">' + icon('eye') + '</button></div>'
    + '<div class="icloud-help-links"><a class="icloud-help-link" href="https://account.apple.com/" target="_blank" rel="noopener noreferrer">앱 암호 만들기 ' + icon('arrow') + '</a><a class="icloud-help-link" href="https://support.apple.com/ko-kr/102654" target="_blank" rel="noopener noreferrer">이용 방법</a></div>'
    + '<button type="submit" class="primary">' + (reconnect ? 'Apple 계정 다시 연결하기' : 'iCloud 연결하기') + '</button><p class="form-feedback" role="alert"></p></form></div></details>';
}

function calendarWriteTargetForm(connection) {
  const calendars = writableCalendars(connection);
  if (connection.method !== 'account') {
    return '<p class="muted">공개 링크로 연결된 일정은 읽기 전용이에요. iPhone에 일정을 저장하려면 앱 암호로 연결해 주세요.</p>';
  }
  if (!calendars.length) {
    return '<p class="muted">iPhone에 저장하려면 편집 가능한 캘린더를 선택하고 공유 설정을 저장해 주세요.</p>';
  }
  const target = preferredWriteCalendar(connection);
  const targetName = calendars.find(calendar => calendar.id === target)?.name;
  const description = connection.writeTargetConfigured
    ? targetName ? targetName + '에 자동 저장 중 · iPhone에서도 수정 가능' : '나란히에만 자동 저장 중'
    : '제안된 저장 위치를 확인하고 선택해 주세요.';
  return '<form id="icloud-write-target" class="calendar-destination"><label>새 일정의 기본 저장 위치<select name="calendarId" aria-describedby="calendar-write-target-hint">'
    + calendarDestinationOptions(calendars, target, '나란히에만 저장') + '</select></label>'
    + '<p class="calendar-default-note">' + escape(description) + '</p>'
    + '<p id="calendar-write-target-hint" class="muted">iCloud에 자동 저장되는 새 일정은 iPhone에서도 수정할 수 있어요. iPhone에서 수정할 때는 선택한 iCloud 캘린더의 일정을 열어 주세요.</p>'
    + '<button type="submit" class="light">' + (connection.writeTargetConfigured ? '기본 저장 위치 변경' : '기본 저장 위치 확인') + '</button><p class="form-feedback" role="alert"></p></form>';
}
function calendarBulkForm(connection) {
  const calendars = writableCalendars(connection);
  if (!calendars.length) return '';
  const events = unpublishedEvents();
  if (!events.length) {
    const linkedCount = itemsOf('event').filter(item => item.author === state.memberId && item.calendarPublished === true).length;
    return linkedCount ? '<section class="calendar-destination"><h3>기존 일정도 iPhone에서 수정하기</h3><p class="muted">미연동 일정 0개 · 내가 등록한 일정 ' + linkedCount + '개 연결됨</p></section>' : '';
  }
  const target = preferredWriteCalendar(connection) || calendars[0].id;
  return '<form id="icloud-publish-existing" class="calendar-destination"><h3>기존 일정도 iPhone에서 수정하기</h3>'
    + '<p class="muted">내가 나란히에 등록한 미연동 일정 ' + events.length + '개를 선택한 iCloud 캘린더에 저장해 양쪽에서 수정할 수 있게 연결해요.</p>'
    + '<label>저장할 캘린더<select name="calendarId" required>' + calendarDestinationOptions(calendars, target) + '</select></label>'
    + '<button type="submit" class="light">기존 일정 ' + events.length + '개 저장하기</button><p class="form-feedback" role="status" aria-live="polite"></p></form>';
}
function showICloudDialog(notice = '') {
  const connection = calendarConnection();
  const selectedIds = connection.selectedIds || [];
  const calendars = connection.calendars || [];
  const selected = calendar => selectedIds.includes(calendar.id);
  const secure = window.isSecureContext;
  dialog.classList.remove('composer');
  dialog.dataset.view = 'icloud';
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  let importPanel;
  if (connection.connected) {
    const linked = connection.method === 'link';
    const writeEnabled = writableCalendars(connection).length > 0;
    importPanel = '<section class="integration-panel"><div class="integration-heading"><span class="integration-icon">' + icon('cloud') + '</span><div><h3>아이폰 일정 가져오기</h3><p><span class="connected-pill">' + (linked ? '공개 링크 연결됨 · 읽기 전용' : 'Apple 계정 연결됨' + (writeEnabled ? ' · 양방향 편집 가능' : '')) + '</span>'
      + (!linked && connection.accountHint ? ' <span class="calendar-account-hint">' + escape(connection.accountHint) + '</span>' : '') + ' <span id="icloud-last-sync">' + escape(lastSyncLabel(connection.lastSyncAt, connection.importedCount)) + '</span></p></div></div>'
      + '<p id="icloud-sync-error" class="form-feedback" role="status"' + (connection.error ? '' : ' hidden') + '>' + escape(connection.error) + '</p>'
      + '<form id="icloud-select"><fieldset class="calendar-choices"><legend>공유할 캘린더 (최대 5개)</legend><p class="muted">선택한 캘린더의 일정 제목, 시간, 장소, 메모는 상대에게도 보여요. 최근 30일과 앞으로 330일의 일정을 가져와요.</p>'
      + (calendars.length ? calendars.map(calendar => '<label class="calendar-choice"><input type="checkbox" name="calendar" value="' + escape(calendar.id) + '"' + (selected(calendar) ? ' checked' : '') + '><span>' + escape(calendar.name) + (calendar.writable ? ' <small class="calendar-writable">편집 가능</small>' : '') + '</span></label>').join('') : '<p class="muted">연결 가능한 캘린더가 없어요. Apple 캘린더에서 캘린더를 만든 뒤 다시 연결해 주세요.</p>')
      + '</fieldset><button type="submit" class="primary">공유 설정 저장</button><p class="form-feedback" role="alert"></p></form>'
      + calendarWriteTargetForm(connection) + calendarBulkForm(connection)
      + (secure && connection.available ? iCloudAccountForm(connection) : '')
      + (secure && connection.available && (!linked || calendars.length < 5) ? '<details class="icloud-account-setup"><summary>' + (linked ? '다른 캘린더 링크 추가' : '캘린더 링크 방식으로 전환') + '</summary><div class="icloud-account-body">' + iCloudLinkForm(!linked) + '</div></details>' : '')
      + '<div class="integration-actions"><button type="button" data-icloud-sync' + (!connection.roomConnected ? ' disabled' : '') + '>' + icon('sync') + ' 지금 동기화</button><button type="button" class="danger" data-icloud-disconnect>연결 해제</button></div>'
      + '<p class="muted">앱을 열면 주기적으로 동기화해요. 본인의 편집 가능한 일정은 나란히에서도 수정할 수 있어요. 반복 일정과 읽기 전용 일정은 iPhone 캘린더에서 변경해 주세요.</p></section>';
  } else {
    importPanel = '<section class="integration-panel"><div class="integration-heading"><span class="integration-icon">' + icon('cloud') + '</span><div><h3>아이폰 일정 가져오기</h3><p>캘린더를 가져오고, Apple 계정으로 연결하면 iPhone에서도 수정할 수 있어요.</p></div></div>'
      + (connection.available && secure
        ? iCloudAccountForm(connection) + '<details class="icloud-account-setup"><summary>공개 링크로 읽기 전용 연결</summary><div class="icloud-account-body">' + iCloudLinkForm() + '</div></details>'
        : '<p class="integration-unavailable">' + (!secure ? '보안 연결(HTTPS)에서 iCloud 캘린더를 연결할 수 있어요.' : '이 환경에서는 iCloud 캘린더 연결을 준비하고 있어요.') + '</p>') + '</section>';
  }
  dialog.innerHTML = '<div class="integration-title"><h2 id="dialog-title">캘린더 연동</h2><button type="button" class="icon-button" data-close aria-label="닫기" autofocus>×</button></div>'
    + '<p id="icloud-action-status" class="integration-feedback" role="status">' + escape(notice) + '</p>'
    + importPanel
    + (connection.feedEnabled ? '<button type="button" class="light" data-disable-feed>기존 구독 주소 해제</button>' : '');
  if (!dialog.open) dialog.showModal();
}

dialog.addEventListener('cancel', event => {
  if (dialog.querySelector('form[data-saving="true"]') ||
      (dialog.querySelector('#roster-form') && rosterDraft.dirty && !confirm('저장하지 않은 변경을 취소할까요?'))) event.preventDefault();
});
dialog.addEventListener('close', () => {
  if (dialog.querySelector('#roster-form')) dialog.replaceChildren();
  dialog.querySelector('#icloud-connect')?.reset();
  dialog.querySelector('#icloud-link')?.reset();
  delete dialog.dataset.view;
});

function refreshSpaceIdentity() {
  const form = dialog.querySelector('#rename-form');
  if (!form || !state) return;
  const field = form.elements.namedItem('name');
  const current = memberName(state.memberId);
  const spaceLabel = state.members[0].id.slice(0, 8).toUpperCase();
  const me = state.members.findIndex(member => member.id === state.memberId);
  const label = index => index === 0 ? '🐻 곰' : '🐰 토끼';
  dialog.querySelector('#space-identity').textContent = '공간 ' + spaceLabel + ' · 이 기기 ' + label(me);
  const partner = state.members.find(member => member.id !== state.memberId);
  dialog.querySelector('#space-names').textContent = '나 · ' + current + (partner ? '　상대 · ' + partner.name : '　상대방 참여 전');
  dialog.querySelector('#space-help').textContent = (state.multiplePushDevices ? '이 계정에 알림 기기가 여러 대 등록돼 있어요. ' : '')
    + '두 분의 공간 번호는 같고, 계정은 곰과 토끼로 달라야 해요. 이름을 바꿔도 계정은 그대로예요.';
  if (field.defaultValue !== current && !form.dataset.saving) {
    const edited = field.value !== field.defaultValue;
    field.defaultValue = current;
    if (!edited) field.value = current;
    form.querySelector('[role=alert]').textContent = '다른 기기에서 이 계정의 이름을 변경했어요. 두 분이 같은 계정인지 확인해 주세요.';
  }
}

function showSpace() {
  dialog.classList.remove('composer');
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  dialog.innerHTML = '<h2 id="dialog-title">공유 공간</h2><p id="space-identity"></p><p id="space-names"></p><p id="space-help" class="muted"></p>' + (state.invite ? '<form><label>상대방용 일회용 초대 링크<input id="invite-link" readonly></label><button type="button" data-share>초대 링크 공유</button></form>' : '')
    + '<form id="rename-form"><label>내 이름<input name="name" autocomplete="off" maxlength="30" value="' + escape(memberName(state.memberId)) + '" required></label><button>이름 저장</button><p role="alert"></p></form>'
    + '<div class="notification-settings"><h3>캘린더 연동</h3><p class="muted">아이폰 iCloud 일정과 나란히를 연결해요.</p><div class="actions"><button type="button" data-icloud-settings>' + icon('cloud') + ' iCloud 캘린더 관리</button></div></div>'
    + '<div class="notification-settings"><h3>알림</h3><p class="muted">상대가 나란히에서 새 일정을 등록하면 이 기기로 알려 드려요.</p><p data-device-status class="muted"></p>'
    + (supportsPush ? '<div class="actions"><button data-push="enable">알림 켜기</button><button data-push="test">테스트 알림</button><button data-push="disable">알림 끄기</button></div>' :
      '<p class="muted">' + (standalone ? '이 환경에서 푸시 알림을 지원하지 않아요.' : '아이폰 Safari에서 홈 화면에 추가한 뒤 아이콘으로 열어주세요.') + '</p>')
    + '<p id="push-status" role="status"></p></div>' + reminderSettings() + '<div class="notification-settings"><h3>내 계정 복구</h3><p class="muted">내 기기에서만 쓰는 코드예요. Safari에서 홈 화면 앱으로 옮길 때 ‘기존 계정 복구하기’에 입력하세요. 상대에게 보내지 마세요.</p><div class="actions"><button data-recovery>복구 코드 보기</button><button data-recovery="rotate">코드 재발급</button></div><p id="recovery-status" role="status"></p></div>'
    + '<section class="notification-settings"><h3>이 기기 관리</h3><p class="muted">현재 ' + (standalone ? '홈 화면 앱' : '브라우저') + '의 로그인 기록과 알림 연결을 지워요. 공유 일정, 계정, iCloud 연동과 다른 기기의 로그인은 유지돼요.</p>'
    + '<div class="actions"><button class="danger" data-logout>로그아웃 및 기록 삭제</button></div>'
    + '<div id="logout-check" hidden><p>다시 들어오려면 본인의 복구 코드가 필요해요. 이전 초대 링크는 다시 쓸 수 없어요. 이 기기에서 로그아웃할까요?</p>'
    + '<div class="actions"><button data-logout-cancel>취소</button><button class="danger" data-logout-confirm>로그아웃하기</button></div></div><p role="alert" id="logout-status"></p></section>'
    + '<div class="actions"><button data-close>닫기</button></div>';
  refreshSpaceIdentity();
  if (state.invite) dialog.querySelector('#invite-link').value = location.origin + '/#invite=' + encodeURIComponent(state.invite);
  dialog.showModal();
  void showDeviceStatus();
}
async function disconnectLocalPush() {
  const registration = await navigator.serviceWorker?.getRegistration();
  if (!registration) return;
  const subscription = await registration.pushManager?.getSubscription();
  if (subscription) {
    const results = await Promise.allSettled([
      api('web-push-off', { endpoint: subscription.endpoint }),
      subscription.unsubscribe()
    ]);
    if (results[0].status === 'rejected' && !results[1].value) throw new Error();
  }
  for (const notice of await registration.getNotifications?.() || []) notice.close();
}

async function logoutHere() {
  const feedback = dialog.querySelector('#logout-status');
  if (pendingWrites || dialog.querySelector('button:disabled[data-push],button:disabled[data-recovery]')) {
    feedback.textContent = '저장이 끝나면 다시 시도해 주세요.';
    return;
  }
  ++epoch;
  ++pendingWrites;
  dialog.inert = true;
  feedback.textContent = '이 기기의 연결을 정리하고 있어요.';
  let timer;
  let warning = false;
  try {
    await Promise.race([disconnectLocalPush(), new Promise((_, reject) => {
      timer = setTimeout(reject, 5000);
    })]);
  } catch {
    warning = true;
  } finally {
    clearTimeout(timer);
  }
  if (localStorage.getItem('together-token') === token) localStorage.removeItem('together-token');
  token = snapshot = state = null;
  dialog.replaceChildren();
  main.replaceChildren();
  history.replaceState(null, '', warning ? '/#check-notifications' : '/');
  location.reload();
}

async function setupPush(action) {
  if (action === 'enable' && await Notification.requestPermission() !== 'granted') {
    throw new Error('아이폰 설정에서 나란히 알림을 허용해 주세요.');
  }
  const registration = await pushRegistration;
  if (!registration) throw new Error('알림을 준비하지 못했어요. 홈 화면에서 다시 열어주세요.');
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription && action === 'enable') {
    const { key } = await api('web-push-key');
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushKeyBytes(key) });
  }
  if (action === 'disable') {
    if (!subscription) return;
    await api('web-push-off', { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
    return;
  }
  if (!subscription) throw new Error('이 기기에서 알림을 먼저 켜주세요.');
  await api('web-push', subscription.toJSON());
  if (action === 'test') await api('web-test', { endpoint: subscription.endpoint });
}
document.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const inputs = Object.fromEntries(new FormData(form));
  const submit = event.submitter || form.querySelector('button[type="submit"], button:not([type])');
  if (form.dataset.saving === 'true' || (dialog.contains(form) && dialog.querySelector('form[data-saving="true"]'))) return;
  form.dataset.saving = 'true';
  const remove = form.querySelector('[data-remove]');
  const close = dialog.contains(form) ? dialog.querySelector('[data-close]') : null;
  if (remove) remove.disabled = true;
  if (close) close.disabled = true;
  if (form.matches('.quick-add') && !form.dataset.requestId) form.dataset.requestId = requestId();
  ++pendingWrites; ++epoch;
  if (submit) submit.disabled = true;
  let calendarNotice = '';
  let operationNotice = '';
  const submitText = submit?.textContent;
  try {
    if (form.matches('.day-alerts')) {
      const id = form.dataset.dayId;
      const offsets = new FormData(form).getAll('alert');
      const status = form.querySelector('[role=status]');
      status.textContent = '';
      form.querySelector('[role=alert]').textContent = '';
      form.inert = true;
      try {
        await api('day-alerts', id ? { id, offsets: offsets.map(Number) } : { enabled: offsets.length > 0 });
      } finally {
        form.inert = false;
      }
      status.textContent = offsets.length ? '저장했어요.' : '알림을 껐어요.';
    } else if (form.id === 'roster-form') {
      if (rosterDraft.types.some(type => !type.name.trim() || !!type.start !== !!type.end)) {
        form.querySelector('details').open = true;
        throw new Error('근무 이름을 입력하고 출퇴근 시간은 둘 다 입력하거나 비워 주세요.');
      }
      form.inert = true;
      try { await api('shifts', rosterDraft); }
      finally { form.inert = false; }
      dialog.close();
    } else if (form.id === 'icloud-link') {
      if (!window.isSecureContext || !calendarConnection().available) throw new Error('보안 연결에서 iCloud 캘린더를 연결해 주세요.');
      if (inputs.replace === 'yes' && !confirm('기존 Apple 계정에서 가져온 일정이 새 링크의 일정으로 바뀝니다. 연결 방식을 전환할까요?')) return;
      if (submit) submit.textContent = '일정 가져오는 중…';
      form.reset();
      await api('calendar-link', { url: inputs.url.trim(), replace: inputs.replace === 'yes' });
      lastCalendarAttempt = 0;
      calendarNotice = '캘린더를 연결했어요. 앞으로도 일정이 자동으로 반영돼요.';
    } else if (form.id === 'icloud-connect') {
      if (!window.isSecureContext || !calendarConnection().available) throw new Error('보안 연결에서 iCloud 계정을 연결해 주세요.');
      const replace = inputs.replace === 'yes';
      if (replace && !confirm('Apple 계정을 다시 연결할까요? 다른 계정이면 공유할 캘린더를 다시 선택해야 해요.')) return;
      if (submit) submit.textContent = '연결하는 중…';
      setPasswordVisible(form, false);
      await api('calendar-connect', { email: inputs.email.trim(), password: inputs.password.trim(), replace });
      form.reset();
      lastCalendarAttempt = 0;
      calendarNotice = replace ? 'Apple 계정을 다시 연결했어요. 공유할 캘린더를 확인해 주세요.' : '연결했어요. 공유할 캘린더를 선택해 주세요.';
    } else if (form.id === 'icloud-write-target') {
      if (submit) submit.textContent = '저장하는 중…';
      await api('calendar-write-target', { calendarId: inputs.calendarId || null });
      calendarNotice = inputs.calendarId ? '새 일정의 기본 저장 위치를 변경했어요. iPhone에서 수정할 때는 선택한 iCloud 캘린더의 일정을 열어 주세요.' : '앞으로 새 일정은 나란히에만 저장해요.';
    } else if (form.id === 'icloud-publish-existing') {
      const calendar = writableCalendars().find(candidate => candidate.id === inputs.calendarId);
      const events = unpublishedEvents();
      if (!calendar || !events.length) throw new Error('저장할 캘린더와 일정을 다시 확인해 주세요.');
      if (!confirm('내 나란히 일정 ' + events.length + '개를 iCloud의 ' + calendar.name + '에 저장할까요? 이후 iPhone에서도 수정할 수 있어요.')) return;
      const feedback = form.querySelector('[role=status]');
      const controls = [...dialog.querySelectorAll('button, input, select, textarea')].filter(control => !control.disabled);
      controls.forEach(control => { control.disabled = true; });
      let saved = 0, uncertain = 0;
      const failures = [];
      try {
        for (const item of events) {
          feedback.textContent = '일정을 저장하는 중이에요. ' + (saved + uncertain + failures.length) + '/' + events.length;
          try {
            const result = await api('calendar-publish', { id: item.id, calendarId: calendar.id, expectedUpdatedAt: item.updatedAt ?? null });
            if (result.ok === false) {
              if (!result.remoteSaved) throw new Error(result.error || '일정을 저장하지 못했어요.');
              uncertain++;
            } else {
              saved++;
              // Apply a confirmed receipt immediately so the bulk counter stays
              // accurate if the next background refresh is deferred.
              if (result.item?.id === item.id) {
                const index = state.items.findIndex(candidate => candidate.id === item.id);
                if (index >= 0) state.items[index] = result.item;
              }
            }
          } catch (error) {
            failures.push(error.message);
            if ([401, 403].includes(error.status) || error.message.includes('Apple 인증')) break;
          }
        }
      } finally {
        controls.forEach(control => { control.disabled = false; });
      }
      const remaining = events.length - saved - uncertain - failures.length;
      if (saved) render();
      calendarNotice = 'iPhone에 ' + saved + '개 일정을 저장했어요.'
        + (saved ? ' iPhone에서 수정할 때는 ' + calendar.name + ' 캘린더의 일정을 열어 주세요.' : '')
        + (uncertain ? ' ' + uncertain + '개는 iPhone에 저장됐으며 나란히 동기화 상태를 확인해 주세요.' : '')
        + (failures.length ? ' ' + failures.length + '개는 저장하지 못했어요. ' + failures[0] + ' 다시 시도해 주세요.' : '')
        + (remaining ? ' 나머지 ' + remaining + '개 일정은 연결 상태를 확인한 뒤 다시 저장할 수 있어요.' : '');
    } else if (form.id === 'icloud-select') {
      const ids = new FormData(form).getAll('calendar');
      if (ids.length > 5) throw new Error('캘린더는 최대 5개까지 선택할 수 있어요.');
      if (submit) submit.textContent = '저장하는 중…';
      await api('calendar-select', { ids });
      lastCalendarAttempt = 0;
      calendarNotice = ids.length ? '공유 설정을 저장했어요. 잠시 후 일정을 가져와요.' : '일정 공유를 껐어요.';
    } else if (form.id === 'recover-form') {
      const result = await api('recover', { code: inputs.code.trim() });
      token = result.token;
      localStorage.setItem('together-token', token);
      dialog.close();
      render();
    } else if (form.id === 'onboard') {
      const code = inviteCode(inputs.invite);
      const result = await api(code ? 'join' : 'create', { name: inputs.name, invite: code });
      token = result.token;
      localStorage.setItem('together-token', token);
      if (invite) history.replaceState(null, '', '/');
      render();
    } else if (form.id === 'add-form') {
      const id = form.dataset.id;
      if (inputs.scope === 'future' && !inputs.repeat && !confirm('이번 항목만 남기고 이후 반복을 종료할까요?')) return;
      if (inputs.repeat === 'lunar') {
        inputs.date = lunarBirthday(+inputs.lunarYear, +inputs.lunarMonth, +inputs.lunarDay, inputs.leap === 'yes');
        if (!inputs.date) throw new Error('음력 날짜를 확인하세요.');
      }
      const { publishCalendar, rememberWriteTarget, ...fields } = inputs;
      if (form.dataset.special && id) {
        const series = snapshot.items.find(entry => entry.id === id.split(':')[0]);
        if (series) {
          fields.time = series.time;
          fields.endTime = series.endTime;
        }
      }
      const remote = form.dataset.calendarWrite === 'yes';
      const expectedUpdatedAt = form.dataset.updatedAt || null;
      let saved;
      if (remote) {
        if (submit) submit.textContent = 'iPhone에 저장하는 중…';
        const result = await api('calendar-write', { time: '', endTime: '', ...fields, id, action: 'edit', expectedUpdatedAt });
        if (result.ok === false) {
          if (!result.remoteSaved) throw new Error(result.error || 'iPhone에 일정을 저장하지 못했어요.');
          operationNotice = result.error || 'iPhone에는 저장했어요. 나란히의 동기화 상태를 확인해 주세요.';
        } else message();
      } else {
        if (id) {
          const result = await api('update', { time: '', endTime: '', ...fields, id, action: 'edit', expectedUpdatedAt });
          saved = result.item;
        } else {
          saved = await api('add', { ...fields, kind: form.dataset.kind, parent: form.dataset.parent, requestId: form.dataset.requestId });
        }
        if (!id && rememberWriteTarget === 'yes') {
          try {
            await api('calendar-write-target', { calendarId: publishCalendar || null, onlyIfUnset: true });
          } catch (error) {
            operationNotice = '이번 일정은 나란히에 저장했지만 기본 저장 위치를 기억하지 못했어요. ' + error.message;
          }
        }
        if (publishCalendar) {
          if (submit) submit.textContent = 'iPhone에 저장하는 중…';
          try {
            if (!saved?.id || !saved.updatedAt) throw new Error('저장된 일정을 다시 열어주세요.');
            const result = await api('calendar-publish', { id: saved.id, calendarId: publishCalendar, expectedUpdatedAt: saved.updatedAt });
            if (result.ok === false) {
              if (!result.remoteSaved) throw new Error(result.error || 'iPhone에 일정을 저장하지 못했어요.');
              operationNotice = [operationNotice, result.error || 'iPhone에는 저장했어요. 나란히의 동기화 상태를 확인해 주세요.'].filter(Boolean).join(' ');
            } else if (!operationNotice) {
              operationNotice = 'iCloud 캘린더에도 저장했어요. iPhone에서 수정할 때는 선택한 iCloud 캘린더의 일정을 열어 주세요.';
            }
          } catch (error) {
            operationNotice = [operationNotice, '나란히에는 일정을 저장했어요. iPhone에도 저장됐는지 확인해 주세요. ' + error.message].filter(Boolean).join(' ');
          }
        }
      }
      if (saved?.partnerPushStatus && state.members.length === 2 && !form.dataset.special) {
        const notice = {
          accepted: '상대방 알림이 푸시 서버에 접수됐어요.',
          unregistered: '상대방 계정에 알림 수신 기기가 없어요. 상대방이 홈 화면 앱의 공유 공간에서 알림을 켜야 해요.',
          expired: '상대방의 알림 연결이 만료됐어요. 상대방 기기에서 알림을 끈 뒤 다시 켜 주세요.',
          failed: '상대방 알림 전송을 확인하지 못했어요. 일정을 다시 등록할 필요는 없어요.'
        }[saved.partnerPushStatus];
        operationNotice = [operationNotice || '일정을 저장했어요.', notice].join(' ');
      }
      dialog.close();
      if (!form.dataset.special && form.dataset.kind === 'event' && inputs.date && (tab === 'calendar' || inputs.date !== dateKey(new Date()))) {
        selected = inputs.date;
        month = selected.slice(0, 7);
        tab = 'calendar';
        render();
      }
    } else if (form.matches('.quick-add')) {
      const kind = form.dataset.kind;
      const payload = { kind, title: inputs.title.trim(), requestId: form.dataset.requestId };
      if (kind === 'task') {
        const today = dateKey(new Date());
        if (inputs.due) payload.date = inputs.due === 'today' ? today : localDay(today, 1);
        payload.priority = inputs.priority;
        payload.assignee = inputs.assignee;
      } else {
        payload.quantity = inputs.quantity;
        payload.category = groceryCategory(payload.title);
      }
      await api('add', payload);
      if (form.dataset.requestId === payload.requestId) {
        form.reset();
        delete form.dataset.requestId;
        form.querySelector('[role=alert]').textContent = '';
      }
      if (kind === 'task') taskFilter = 'open';
      else groceryFilter = 'open';
    } else if (form.id === 'rename-form') {
      const field = form.elements.namedItem('name');
      const result = await api('profile', { name: inputs.name, expectedName: field.defaultValue });
      field.defaultValue = field.value = result.name || inputs.name.trim();
      form.querySelector('[role=alert]').textContent = '이름을 저장했어요.';
    }
  } catch (error) {
    const feedback = form.querySelector('[role=alert]');
    if (feedback) feedback.textContent = error.message;
    else message(error.message);
  } finally {
    --pendingWrites;
    delete form.dataset.saving;
    if (remove) remove.disabled = false;
    if (close) close.disabled = false;
    if (submit) {
      submit.disabled = false;
      if (!form.matches('.quick-add')) submit.textContent = submitText;
    }
    await refresh();
    if (operationNotice) message(operationNotice);
    if (calendarNotice && dialog.open && dialog.dataset.view === 'icloud' && dialog.contains(form)) {
      showICloudDialog(calendarNotice);
    }
  }
});
function setPasswordVisible(form, visible) {
  const input = form?.querySelector('[name="password"]');
  const toggle = form?.querySelector('[data-toggle-password]');
  if (!input || !toggle) return;
  input.type = visible ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(visible));
  toggle.setAttribute('aria-label', visible ? '앱 암호 숨기기' : '앱 암호 보기');
  toggle.title = visible ? '앱 암호 숨기기' : '앱 암호 보기';
  toggle.innerHTML = icon(visible ? 'eyeOff' : 'eye');
}

document.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const d = button.dataset;
  if (d.newDay) return dayEditor(d.newDay);
  if (d.showDay) return showDay(d.showDay);
  if (d.editDay) {
    const series = snapshot.items.find(item => item.id === d.editDay && isSpecialDay(item) && item.stopIndex == null);
    if (series) dayEditor(series.repeat, series);
    else dialog.close();
    return;
  }
  if ('roster' in d) return openRoster();
  if ('brush' in d || d.shiftDay || 'newShift' in d || d.deleteType) return editRoster(d);
  if ('togglePassword' in d) {
    setPasswordVisible(button.form, button.getAttribute('aria-pressed') !== 'true');
    return;
  }
  if ('close' in d) {
    if (dialog.querySelector('#roster-form') && rosterDraft.dirty && !confirm('저장하지 않은 변경을 취소할까요?')) return;
    if (!dialog.querySelector('form[data-saving="true"]')) dialog.close();
    return;
  }
  if (button === space || button.id === 'invite-banner') return showSpace();
  if ('icloudSettings' in d) return showICloudDialog();
  if ('icloudSync' in d) {
    const feedback = dialog.querySelector('#icloud-action-status');
    button.disabled = true;
    feedback.textContent = 'iCloud 일정을 가져오는 중이에요…';
    try {
      const result = await syncCalendar(true);
      feedback.textContent = result.skipped ? '최근에 일정을 동기화했어요.' : '일정을 업데이트했어요.';
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
    return;
  }
  if ('icloudDisconnect' in d) {
    if (!confirm('내 iCloud 연결을 해제하고 나란히에서 가져온 일정을 제거할까요? 아이폰에 있는 원본 일정은 유지돼요.')) return;
    const feedback = dialog.querySelector('#icloud-action-status');
    ++pendingWrites; ++epoch; button.disabled = true;
    let success = false;
    try {
      await api('calendar-disconnect', {});
      lastCalendarAttempt = 0;
      success = true;
    } catch (error) { feedback.textContent = error.message; }
    finally { --pendingWrites; button.disabled = false; await refresh(); }
    if (success && dialog.open && dialog.dataset.view === 'icloud' && dialog.contains(button)) showICloudDialog('내 iCloud 연결을 해제했어요.');
    return;
  }
  if ('disableFeed' in d) {
    if (!confirm('기존 구독 주소를 해제할까요? 이 주소를 사용하는 모든 기기에서 일정 업데이트가 중단돼요.')) return;
    const feedback = dialog.querySelector('#icloud-action-status');
    ++pendingWrites; ++epoch; button.disabled = true;
    let result;
    try { result = await api('calendar-feed', { action: 'disable' }); }
    catch (error) { feedback.textContent = error.message; }
    finally { --pendingWrites; button.disabled = false; await refresh(); }
    if (result && dialog.open && dialog.dataset.view === 'icloud' && dialog.contains(button)) {
      showICloudDialog('기존 구독 주소를 해제했어요.');
    }
    return;
  }
  if ('recover' in d) {
    dialog.classList.remove('composer');
    dialog.innerHTML = '<h2 id="dialog-title">계정 복구</h2><p class="muted">이전 기기에서 저장한 내 복구 코드를 입력하세요.</p><form id="recover-form"><label>복구 코드<input name="code" required autocomplete="off" autocapitalize="off"></label><button class="primary">복구하기</button><p role="alert"></p></form><button data-close>닫기</button>';
    dialog.setAttribute('aria-labelledby', 'dialog-title');
    dialog.showModal();
    return;
  }
  if ('logout' in d || 'logoutCancel' in d) {
    const check = dialog.querySelector('#logout-check');
    check.hidden = 'logoutCancel' in d;
    const open = dialog.querySelector('[data-logout]');
    open.hidden = !check.hidden;
    (check.hidden ? open : check.querySelector('[data-logout-cancel]')).focus();
    return;
  }
  if ('logoutConfirm' in d) return logoutHere();
  if ('recovery' in d) {
    if (d.recovery === 'rotate' && !confirm('이전 복구 코드는 사용할 수 없게 됩니다. 새 코드를 발급할까요?')) return;
    const feedback = dialog.querySelector('#recovery-status');
    button.disabled = true;
    try {
      const result = await api('recovery-code', { rotate: d.recovery === 'rotate' });
      feedback.textContent = result.code;
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
    return;
  }
  if (d.calendarMode) {
    calendarMode = d.calendarMode;
    render();
    return;
  }
  if (d.filter) {
    if (tab === 'task') taskFilter = d.filter;
    else groceryFilter = d.filter;
    render();
    return;
  }
  if (d.clear) {
    if (!confirm('이 목록의 완료 항목을 모두 삭제할까요?')) return;
    ++pendingWrites; ++epoch; button.disabled = true;
    try { await api('clear-completed', { kind: d.clear }); }
    catch (error) { message(error.message); }
    finally { --pendingWrites; button.disabled = false; await refresh(); }
    return;
  }
  if (d.push) {
    const feedback = dialog.querySelector('#push-status');
    button.disabled = true;
    try {
      await setupPush(d.push);
      void showDeviceStatus();
      feedback.textContent = d.push === 'test' ? '테스트 알림을 전송했어요.' : d.push === 'disable' ? '이 기기의 알림을 껐어요.' : '이 기기의 알림을 켰어요.';
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
    return;
  }
  if ('share' in d) {
    const field = dialog.querySelector('#invite-link');
    try {
      if (navigator.share) await navigator.share({ title: '나란히 초대', text: '나란히를 사용할 앱이나 브라우저 한 곳에서만 이 링크로 참여해 주세요. ' + field.value });
      else if (navigator.clipboard) {
        await navigator.clipboard.writeText(field.value);
        dialog.querySelector('#push-status').textContent = '초대 코드를 복사했어요.';
      } else {
        field.select();
        dialog.querySelector('#push-status').textContent = '선택된 초대 코드를 복사해서 보내세요.';
      }
    } catch (error) {
      if (error.name !== 'AbortError') field.select();
    }
    return;
  }
  if (d.tab) {
    tab = d.tab;
    render();
    window.scrollTo(0, 0);
    return;
  }
  if (d.date) {
    selected = d.date;
    month = selected.slice(0, 7);
    render();
    if (event.target.closest('.more-days')) main.querySelector('.day-detail').scrollIntoView({ block: 'start' });
    return;
  }
  if (d.month) {
    const [year, m] = month.split('-').map(Number);
    selected = calendarMode === 'week' ? localDay(selected, 7 * Number(d.month)) : dateKey(new Date(year, m - 1 + Number(d.month), 1));
    month = selected.slice(0, 7);
    render();
    return;
  }
  if (d.add) return openAdd(d.add, d.parent);
  if (d.edit) {
    const item = state.items.find(candidate => candidate.id === d.edit);
    if (item && canEditItem(item)) openAdd(item.kind, item.parent, item);
    return;
  }
  const id = d.claim || d.done || d.rebuy || d.remove;
  if (!id) return;
  const action = d.claim ? 'claim' : (d.done || d.rebuy) ? 'done' : 'remove';
  const item = state.items.find(candidate => candidate.id === id);
  const editor = d.remove && dialog.open ? dialog.querySelector('#add-form') : null;
  const remote = d.remove && (editor?.dataset.calendarWrite === 'yes' || item && isCalendarEvent(item));
  if (editor?.dataset.saving === 'true') return;
  if (remote && (!item || !canEditItem(item))) {
    const feedback = editor?.querySelector('[role=alert]');
    if (feedback) feedback.textContent = '이 일정의 상태가 변경됐어요. 창을 닫고 다시 확인해 주세요.';
    else message('이 일정의 상태가 변경됐어요. 다시 확인해 주세요.');
    return;
  }
  const scope = editor?.elements.scope?.value;
  if (d.remove && !confirm(editor?.dataset.special ? '이 기념일과 자동 계산된 날짜를 삭제할까요?' : scope === 'future' ? '이번부터 이후 반복 항목을 모두 삭제할까요?' : remote ? '나란히와 iPhone 캘린더에서 이 일정을 삭제할까요?' : '이 항목을 삭제할까요?')) return;
  button.disabled = true;
  const save = editor?.querySelector('button.primary');
  const close = editor ? dialog.querySelector('[data-close]') : null;
  if (editor) editor.dataset.saving = 'true';
  if (save) save.disabled = true;
  if (close) close.disabled = true;
  ++pendingWrites; ++epoch;
  let operationNotice = '';
  try {
    if (remote) {
      button.textContent = '삭제 중…';
      const result = await api('calendar-write', { id, action, expectedUpdatedAt: (editor ? editor.dataset.updatedAt : item.updatedAt) || null });
      if (result.ok === false) {
        if (!result.remoteSaved) throw new Error(result.error || 'iPhone 일정을 삭제하지 못했어요.');
        operationNotice = result.error || 'iPhone에서는 삭제했어요. 나란히의 동기화 상태를 확인해 주세요.';
      } else message();
    } else {
      await api('update', { id, action, scope, expectedUpdatedAt: editor?.dataset.updatedAt, done: !d.rebuy && button.getAttribute('aria-pressed') !== 'true' });
    }
    if (d.remove && dialog.open) dialog.close();
  } catch (error) {
    const feedback = editor?.querySelector('[role=alert]');
    if (feedback) {
      feedback.textContent = error.message;
      feedback.scrollIntoView({ block: 'nearest' });
    } else message(error.message);
  } finally {
    if (editor) delete editor.dataset.saving;
    if (save) save.disabled = false;
    if (close) close.disabled = false;
    --pendingWrites; button.disabled = false;
    if (remote) button.textContent = '삭제';
    await refresh();
    if (operationNotice) message(operationNotice);
  }
});
for (const button of nav.children) {
  const kind = button.dataset.tab === 'calendar' ? 'event' : button.dataset.tab;
  button.innerHTML = icon(kind) + '<span>' + button.textContent.trim().replace(/^[◷▦✓≡]\s*/, '') + '</span>';
}
space.innerHTML = icon('settings') + '<span>공유 공간</span>';
render();
refresh();
if (!token && location.hash === '#check-notifications') {
  message('로그아웃했어요. 알림 해제를 확인하지 못했어요. 기기 설정에서 나란히 알림을 확인해 주세요.');
  history.replaceState(null, '', '/');
}
function checkSession() {
  if (localStorage.getItem('together-token') !== token) {
    history.replaceState(null, '', '/');
    location.reload();
  }
}
window.addEventListener('storage', event => {
  if (event.key === 'together-token' || event.key === null) checkSession();
});
window.addEventListener('pageshow', event => { if (event.persisted) checkSession(); });
setInterval(refresh, 4000);
document.addEventListener('visibilitychange', refresh);
window.addEventListener('online', refresh);
navigator.serviceWorker?.addEventListener('message', event => {
  if (event.data !== 'open-days' || !state || dialog.open) return;
  tab = 'days';
  render();
  window.scrollTo(0, 0);
});
