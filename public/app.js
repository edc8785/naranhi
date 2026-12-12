const main = document.querySelector('#main');
const nav = document.querySelector('#nav');
const space = document.querySelector('#space');
const dialog = document.querySelector('#dialog');
const status = document.querySelector('#status');
const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
let token = localStorage.getItem('together-token');
let state;
let tab = 'today';
let selected = dateKey(new Date());
let month = selected.slice(0, 7);
let epoch = 0;
const supportsPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushRegistration = supportsPush ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch(() => null) : null;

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
  const result = await res.json();
  if (!res.ok) throw Object.assign(new Error(result.error), { status: res.status });
  return result;
}
function message(text = '') {
  status.textContent = text;
  status.hidden = !text;
}
async function refresh() {
  if (!token || document.hidden) return;
  const revision = ++epoch;
  try {
    const data = await api('state');
    if (revision !== epoch) return;
    const changed = JSON.stringify(data) !== JSON.stringify(state);
    state = data;
    message();
    if (changed) render();
  } catch (error) {
    if (revision !== epoch) return;
    if (error.status === 401) {
      localStorage.removeItem('together-token');
      token = null;
      state = null;
      render();
    } else {
      message('연결을 확인하고 있어요. 다시 연결되면 자동으로 새로고침합니다.');
    }
  }
}
const names = { event: '일정', task: '할 일', grocery: '장보기' };
const memberName = id => state.members.find(member => member.id === id)?.name || '';
const itemsOf = kind => state.items.filter(item => item.kind === kind)
  .sort((a, b) => Number(a.done) - Number(b.done) || (a.date + a.time).localeCompare(b.date + b.time));
const empty = text => '<p class="empty">' + text + '</p>';
const rowList = (items, text) => items.length ? items.map(row).join('') : empty(text);
const add = (kind, parent = '') => '<button data-add="' + kind + '" data-parent="' + parent + '">+ ' + names[kind] + '</button>';

function row(item) {
  const id = escape(item.id);
  const event = item.kind === 'event';
  const owner = memberName(item.assignee);
  const parent = state.items.find(candidate => candidate.id === item.parent);
  const details = [item.date && dateText(item.date), event && (timeText(item.time) || '하루 종일'), parent?.title, owner && owner + ' 담당']
    .filter(Boolean).map(escape).join(' · ');
  const leading = event ? '<span class="event-icon" aria-hidden="true">▦</span>'
    : '<button class="check" aria-label="' + escape(item.title) + (item.done ? ' 완료 취소' : ' 완료')
      + '" aria-pressed="' + item.done + '" data-done="' + id + '">' + (item.done ? '✓' : '○') + '</button>';
  const claim = item.kind === 'task' && !item.done && (!owner || item.assignee === state.memberId)
    ? '<button class="claim" data-claim="' + id + '">' + (owner ? '맡기 취소' : '내가 할게') + '</button>' : '';
  const linked = event
    ? '<details class="preparation"><summary>준비할 일</summary>' + rowList(itemsOf('task').filter(task => task.parent === item.id),
      '연결된 할 일이 없어요.') + add('task', id) + '</details>' : '';
  return '<article class="row">' + leading + '<div class="item"><div class="item-heading"><h3 class="'
    + (item.done ? 'checked' : '') + '">' + escape(item.title) + '</h3>' + claim + '</div>'
    + (details ? '<p>' + details + '</p>' : '') + (item.notes ? '<p class="item-note">' + escape(item.notes) + '</p>' : '')
    + '</div><button class="more" aria-label="' + escape(item.title) + ' 수정 및 삭제" data-edit="' + id + '">···</button>' + linked + '</article>';
}
function section(kind, items, title, text) {
  return '<section class="section"><div class="section-head"><h2>' + title + '</h2>' + add(kind)
    + '</div>' + rowList(items, text) + '</section>';
}
function calendar() {
  const [year, m] = month.split('-').map(Number);
  const offset = new Date(year, m - 1, 1).getDay();
  const last = new Date(year, m, 0).getDate();
  const events = itemsOf('event');
  const days = events.reduce((known, item) => known.add(item.date), new Set());
  let dates = '<span></span>'.repeat(offset);
  for (let day = 1; day <= last; day++) {
    const key = month + '-' + String(day).padStart(2, '0');
    dates += '<button data-date="' + key + '" aria-pressed="' + (key === selected) + '" class="' + (key === selected ? 'selected' : '') + '">'
      + day + (days.has(key) ? '<i aria-label="일정 있음"></i>' : '') + '</button>';
  }
  return '<div class="heading"><h1>일정</h1></div><div class="month"><button data-month="-1" aria-label="이전 달">‹</button><h2>'
    + dateText(month + '-01', { year: 'numeric', month: 'long' }) + '</h2><button data-month="1" aria-label="다음 달">›</button></div>'
    + '<div class="calendar">' + [...'일월화수목금토'].map(day => '<span>' + day + '</span>').join('') + dates + '</div>'
    + section('event', events.filter(item => item.date === selected), dateText(selected), '이날 일정이 없어요.');
}
function render() {
  nav.hidden = space.hidden = !state;
  if (!state) {
    main.innerHTML = token ? '<p role="status">공유 공간을 불러오는 중이에요.</p>'
      : '<div class="onboarding"><h1>' + (invite ? '나란히에 초대됐어요' : '둘이 쓰는 하루') + '</h1><p>일정, 할 일, 장보기를 한곳에서 같이 봐요.</p>'
      + '<form id="onboard"><label>내 이름<input name="name" maxlength="30" autocomplete="given-name" required></label>'
      + '<label>초대 코드 또는 링크 <span class="muted">(받은 경우)</span><input name="invite" autocomplete="off" autocapitalize="off" value="' + escape(invite) + '"></label>'
      + '<button class="primary">' + (invite ? '함께 쓰기' : '시작하기') + '</button><p role="alert"></p></form>'
      + '<p class="muted">아이폰에서는 Safari 공유 메뉴에서 ‘홈 화면에 추가’한 뒤 시작하면 알림을 켤 수 있어요.</p></div>';
    return;
  }
  for (const button of nav.children) {
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (tab === 'today') {
    const today = dateKey(new Date());
    const events = itemsOf('event');
    const upcoming = events.find(item => item.date > today);
    main.innerHTML = '<div class="hero"><p>' + dateText(today) + '</p><h1>우리의 오늘</h1></div>'
      + section('event', events.filter(item => item.date === today), '오늘 일정', '오늘 일정이 없어요.')
      + (upcoming ? '<section class="section"><div class="section-head"><h2>다가오는 일정</h2></div>' + row(upcoming) + '</section>' : '')
      + section('task', itemsOf('task').filter(item => !item.done && (!item.assignee || !item.date || item.date <= today)), '할 일', '남은 할 일이 없어요.')
      + section('grocery', itemsOf('grocery').filter(item => !item.done), '장 볼 것', '장보기 목록이 비었어요.');
  } else if (tab === 'calendar') {
    main.innerHTML = calendar();
  } else {
    main.innerHTML = '<div class="heading"><h1>' + names[tab] + '</h1>' + add(tab) + '</div>'
      + rowList(itemsOf(tab), '아직 목록이 비었어요.');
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
  const date = item?.date ?? (kind === 'event' ? selectedDay : '');
  const dateField = kind === 'grocery' ? '' : '<label>' + (kind === 'task' ? '기한 <span class="optional">선택</span>' : '날짜')
    + pickerControl('date', date, kind === 'event' ? 'required' : '') + '</label>';
  const timeField = kind === 'event' ? '<div class="time-options"><label class="switch-line"><span>시간 지정</span><input type="checkbox" id="time-toggle" '
    + (scheduled ? 'checked' : '') + '></label><label id="time-entry"' + (scheduled ? '' : ' hidden')
    + '>시간' + pickerControl('time', item?.time, scheduled ? 'required' : 'disabled')
    + '</label><p class="muted" id="all-day-caption"' + (scheduled ? ' hidden' : '') + '>시간을 지정하지 않으면 하루 종일 일정으로 표시돼요.</p></div>' : '';
  dialog.classList.add('composer');
  dialog.innerHTML = '<header class="dialog-heading"><h2 id="dialog-title">' + names[kind] + (item ? ' 수정' : ' 추가')
    + '</h2><button type="button" class="icon-button" data-close aria-label="닫기" autofocus>×</button></header>'
    + '<form id="add-form" data-kind="' + kind + '" data-parent="' + escape(parent) + '" data-id="' + escape(item?.id) + '">'
    + '<div class="form-content"><label>제목<input name="title" required maxlength="120" value="' + escape(item?.title)
    + '" placeholder="' + (kind === 'event' ? '예: 토요일 저녁 약속' : kind === 'task' ? '예: 식당 예약하기' : '예: 우유') + '"></label>'
    + dateField + timeField
    + (kind === 'grocery' ? '' : '<label>메모 <span class="optional">선택</span><textarea name="notes" rows="2" maxlength="400">' + escape(item?.notes) + '</textarea></label>')
    + '<p class="form-feedback" role="alert"></p></div><div class="composer-actions">'
    + (item ? '<button type="button" class="danger" data-remove="' + escape(item.id) + '">삭제</button>' : '')
    + '<button class="primary">저장</button></div></form>';
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  dialog.showModal();
}
document.addEventListener('input', event => {
  if (event.target.matches('.picker-control input')) renderPickerValue(event.target);
});
document.addEventListener('change', event => {
  if (event.target.matches('.picker-control input')) renderPickerValue(event.target);
  if (event.target.id !== 'time-toggle') return;
  const on = event.target.checked;
  dialog.querySelector('#time-entry').hidden = !on;
  dialog.querySelector('#all-day-caption').hidden = on;
  const field = dialog.querySelector('[name=time]');
  field.disabled = !on;
  field.required = on;
  if (on && !field.value) field.value = '09:00';
  renderPickerValue(field);
});
function showSpace() {
  dialog.classList.remove('composer');
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  dialog.innerHTML = '<h2 id="dialog-title">공유 공간</h2><p class="muted">' + state.members.map(member => escape(member.name)).join(' · ')
    + '</p>' + (state.invite ? '<form><label>한 사람만 사용할 수 있는 초대 코드<input id="invite-link" readonly></label><button type="button" data-share>초대 코드 공유</button></form>' : '')
    + '<form id="rename-form"><label>내 이름<input name="name" maxlength="30" value="' + escape(memberName(state.memberId)) + '" required></label><button>이름 저장</button><p role="alert"></p></form>'
    + '<div class="notification-settings"><h3>알림</h3>'
    + (supportsPush ? '<div class="actions"><button data-push="enable">알림 켜기</button><button data-push="test">테스트 알림</button></div>' :
      '<p class="muted">' + (standalone ? '이 환경에서 푸시 알림을 지원하지 않아요.' : '아이폰 Safari에서 홈 화면에 추가한 뒤 아이콘으로 열어주세요.') + '</p>')
    + '<p id="push-status" role="status"></p></div><div class="actions"><button data-close>닫기</button></div>';
  if (state.invite) dialog.querySelector('#invite-link').value = state.invite;
  dialog.showModal();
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
  if (!subscription) throw new Error('이 기기에서 알림을 먼저 켜주세요.');
  await api('web-push', subscription.toJSON());
  if (action === 'test') await api('web-test', { endpoint: subscription.endpoint });
}
document.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const inputs = Object.fromEntries(new FormData(form));
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  try {
    if (form.id === 'onboard') {
      const code = inviteCode(inputs.invite);
      const result = await api(code ? 'join' : 'create', { name: inputs.name, invite: code });
      token = result.token;
      localStorage.setItem('together-token', token);
      if (invite) history.replaceState(null, '', '/');
      render();
    } else if (form.id === 'add-form') {
      const id = form.dataset.id;
      if (id) await api('update', { ...inputs, id, action: 'edit' });
      else await api('add', { ...inputs, kind: form.dataset.kind, parent: form.dataset.parent });
      dialog.close();
      if (form.dataset.kind === 'event' && inputs.date && (tab === 'calendar' || inputs.date !== dateKey(new Date()))) {
        selected = inputs.date;
        month = selected.slice(0, 7);
        tab = 'calendar';
        render();
      }
    } else if (form.id === 'rename-form') {
      await api('profile', inputs);
      form.querySelector('[role=alert]').textContent = '이름을 저장했어요.';
    }
    await refresh();
  } catch (error) {
    const feedback = form.querySelector('[role=alert]');
    if (feedback) feedback.textContent = error.message;
    else message(error.message);
  } finally {
    if (submit) submit.disabled = false;
  }
});
document.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const d = button.dataset;
  if ('close' in d) return dialog.close();
  if (button === space) return showSpace();
  if (d.push) {
    const feedback = dialog.querySelector('#push-status');
    button.disabled = true;
    try {
      await setupPush(d.push);
      feedback.textContent = d.push === 'test' ? '테스트 알림을 전송했어요.' : '이 기기의 알림을 켰어요.';
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
    return;
  }
  if ('share' in d) {
    const field = dialog.querySelector('#invite-link');
    try {
      if (navigator.share) await navigator.share({ title: '나란히 초대', text: '나란히 홈 화면 앱에서 이 초대 코드를 입력해 주세요. ' + field.value });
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
    return;
  }
  if (d.date) {
    selected = d.date;
    render();
    return;
  }
  if (d.month) {
    const [year, m] = month.split('-').map(Number);
    selected = dateKey(new Date(year, m - 1 + Number(d.month), 1));
    month = selected.slice(0, 7);
    render();
    return;
  }
  if (d.add) return openAdd(d.add, d.parent);
  if (d.edit) {
    const item = state.items.find(candidate => candidate.id === d.edit);
    if (item) openAdd(item.kind, item.parent, item);
    return;
  }
  const id = d.claim || d.done || d.remove;
  if (!id) return;
  const action = d.claim ? 'claim' : d.done ? 'done' : 'remove';
  if (d.remove && !confirm('이 항목을 삭제할까요?')) return;
  button.disabled = true;
  try {
    await api('update', { id, action, done: button.getAttribute('aria-pressed') !== 'true' });
    if (d.remove && dialog.open) dialog.close();
    await refresh();
  } catch (error) {
    message(error.message);
  } finally {
    button.disabled = false;
  }
});
render();
refresh();
setInterval(refresh, 4000);
document.addEventListener('visibilitychange', refresh);
