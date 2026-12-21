import { parseICloudCalendarText } from './public-ical.mjs';

const icloudOrigin = 'https://caldav.icloud.com/';
const icloudZone = 'Asia/Seoul';
const davNamespace = 'xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"';
const davResponseLimit = 4 * 1024 * 1024;

export function davFailure(status, message) {
  return Object.assign(new Error(message), { status });
}

export function davURL(location, base = icloudOrigin) {
  let url;
  try { url = new URL(location, base); }
  catch { throw davFailure(502, 'iCloud 캘린더 주소를 읽지 못했어요.'); }
  if (url.protocol !== 'https:' || !/^(?:p[0-9]+-)?caldav\.icloud\.com$/.test(url.hostname)
    || url.port || url.username || url.password || url.search || url.hash) {
    throw davFailure(502, '지원하지 않는 iCloud 캘린더 주소예요.');
  }
  return url.href;
}

// Only direct event resources within the selected collection may be written.
export function davEventResource(calendar, value) {
  if (!isICloudCalendarURL(calendar) || typeof value !== 'string' || !value) {
    throw davFailure(400, 'iCloud 일정 주소를 확인해 주세요.');
  }
  const collection = new URL(calendar);
  const prefix = collection.pathname.endsWith('/') ? collection.pathname : collection.pathname + '/';
  const base = collection.origin + prefix;
  const resource = new URL(davURL(value, base));
  const child = resource.pathname.startsWith(prefix) ? resource.pathname.slice(prefix.length) : '';
  if (!child || !/^[^/\\]+\.ics$/i.test(child) || /%(?:2f|5c|25|00|23|3f)/i.test(child)) {
    throw davFailure(400, '선택된 iCloud 캘린더의 일정 주소가 아니에요.');
  }
  return resource.href;
}

// Reports may return the same resource with a generic gateway or shard
// hostname. Use the selected collection's origin as its stable identity.
export function davEventIdentity(calendar, value) {
  const resource = new URL(davEventResource(calendar, value));
  return new URL(calendar).origin + resource.pathname;
}

export function davStrongEtag(value) {
  return typeof value === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value) ? value : null;
}

export function isICloudCalendarURL(value) {
  try { return typeof value === 'string' && value.startsWith('https://') && Boolean(davURL(value)); }
  catch { return false; }
}

export function davCredentials(email, password) {
  if (typeof email !== 'string' || !/^[^\s:@]+@[^\s:@]+$/.test(email) || email.length > 320
    || typeof password !== 'string' || !password || password.length > 128 || /[\r\n]/.test(password)) {
    throw davFailure(400, 'Apple 계정 이메일과 앱 전용 암호를 확인해 주세요.');
  }
  const bytes = new TextEncoder().encode(email + ':' + password);
  return 'Basic ' + btoa(String.fromCharCode(...bytes));
}

export async function davRead(response) {
  if (Number(response.headers.get('Content-Length')) > davResponseLimit) {
    throw davFailure(502, '가져올 iCloud 일정이 너무 많아요.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw davFailure(502, 'iCloud 응답을 읽을 수 없어요.');
  const decoder = new TextDecoder();
  let size = 0;
  let output = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > davResponseLimit) {
      await reader.cancel();
      throw davFailure(502, '가져올 iCloud 일정이 너무 많아요.');
    }
    output += decoder.decode(value, { stream: true });
  }
  return output + decoder.decode();
}

async function davRequest(url, authorization, method, depth, body, fetcher) {
  const headers = {
    Authorization: authorization,
    'Content-Type': 'application/xml; charset=utf-8',
    'Depth': String(depth)
  };
  let current = davURL(url);
  let gatewayRetried = false;
  for (let redirects = 0; redirects < 4; redirects++) {
    let res;
    try {
      res = await fetcher(current, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    } catch {
      throw davFailure(502, 'iCloud에 연결할 수 없어요. 잠시 후 다시 시도해 주세요.');
    }
    if ([301, 302, 307, 308].includes(res.status)) {
      const destination = res.headers.get('Location');
      if (!destination) throw davFailure(502, 'iCloud 캘린더 주소를 찾지 못했어요.');
      await res.body?.cancel();
      current = davURL(destination, current);
      continue;
    }
    if (res.status === 401 && !gatewayRetried && /^p[0-9]+-caldav\.icloud\.com$/.test(new URL(current).hostname)) {
      // The same account path is sometimes accepted by Apple's shared gateway
      // even when its partition host rejects the authentication header.
      await res.body?.cancel();
      const gateway = new URL(current);
      gateway.hostname = 'caldav.icloud.com';
      current = davURL(gateway.href);
      gatewayRetried = true;
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      const error = res.status === 401
        ? davFailure(400, 'Apple 인증이 만료되었거나 앱 전용 암호가 거부되었어요. 연결 정보를 확인해 주세요. (401)')
        : davFailure(502, 'Apple에서 이 캘린더의 일정 조회를 거부했어요. 공유 권한을 확인해 주세요. (403)');
      error.upstreamStatus = res.status;
      throw error;
    }
    if (res.status !== 207) {
      await res.body?.cancel();
      throw Object.assign(davFailure(502, 'iCloud에서 캘린더를 반환하지 않았어요.'), { upstreamStatus: res.status });
    }
    try { return { url: current, root: parseDavXML(await davRead(res)) }; }
    catch (error) {
      if (error.status) throw error;
      throw davFailure(502, 'iCloud 캘린더 응답을 읽을 수 없어요.');
    }
  }
  throw davFailure(502, 'iCloud 캘린더 주소를 찾지 못했어요.');
}

function xmlDecode(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|#(?:[0-9]+|x[0-9a-fA-F]+));/g, (whole, entity) => {
    const predefined = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(predefined, entity)) return predefined[entity];
    const point = entity[1] === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '\uFFFD';
  });
}

// DAV responses use a small XML vocabulary; this parser handles namespaces,
// attributes, escaped text, and CDATA, with no DTD or external entity expansion.
function parseDavXML(xml) {
  const invalid = () => davFailure(502, 'iCloud 캘린더 응답을 읽을 수 없어요.');
  const document = { children: [], text: '' };
  const stack = [document];
  const tokens = /<!--(?:[\s\S]*?)-->|<\?(?:[\s\S]*?)\?>|<!\[CDATA\[(?:[\s\S]*?)\]\]>|<\/?[^>]+>|[^<]+/g;
  let position = 0;
  let count = 0;
  for (const match of xml.matchAll(tokens)) {
    if (match.index !== position) throw invalid();
    const token = match[0];
    position += token.length;
    const parent = stack.at(-1);
    if (token.startsWith('<!--') || token.startsWith('<?')) continue;
    if (token.startsWith('<![CDATA[')) {
      parent.text += token.slice(9, -3);
      continue;
    }
    if (token.startsWith('</')) {
      if (stack.length === 1 || token.slice(2, -1).trim() !== parent.tag) throw invalid();
      stack.pop();
    } else if (token.startsWith('<')) {
      const tag = token.match(/^<([\w.-]+(?::[\w.-]+)?)(?=[\s/>])/);
      if (!tag || stack.length > 64 || ++count > 50000) throw invalid();
      const node = { tag: tag[1], name: tag[1].split(':').at(-1), attributes: Object.create(null), children: [], text: '' };
      for (const attr of token.slice(tag[0].length).matchAll(/([\w.:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
        node.attributes[attr[1]] = xmlDecode(attr[3] ?? attr[4]);
      }
      parent.children.push(node);
      if (!token.endsWith('/>')) stack.push(node);
    } else {
      parent.text += xmlDecode(token);
    }
  }
  if (position !== xml.length || stack.length !== 1 || document.children.length !== 1
    || document.children[0].name !== 'multistatus') throw invalid();
  return document.children[0];
}

function xmlChild(node, name) {
  return node?.children.find(child => child.name === name);
}
function xmlChildren(node, name) {
  return node?.children.filter(child => child.name === name) || [];
}
function davSuccessful(status) {
  return /(?:^|\s)2\d\d(?:\s|$)/.test(status?.text ?? '');
}
function davProperties(response) {
  const properties = [];
  for (const propstat of xmlChildren(response, 'propstat')) {
    if (davSuccessful(xmlChild(propstat, 'status'))) {
      properties.push(...(xmlChild(propstat, 'prop')?.children || []));
    }
  }
  return { children: properties };
}
function davPropfind(props) {
  return '<D:propfind ' + davNamespace + '><D:prop>' + props + '</D:prop></D:propfind>';
}
function davRequiredHref(root, property, base) {
  for (const response of xmlChildren(root, 'response')) {
    const href = xmlChild(xmlChild(davProperties(response), property), 'href')?.text.trim();
    if (href) return davURL(href, base);
  }
  throw davFailure(502, 'iCloud 캘린더 위치를 찾지 못했어요.');
}

export async function discoverICloudCalendars(email, password, fetcher = fetch) {
  const authorization = davCredentials(email, password);
  const principalQuery = davPropfind('<D:current-user-principal/>');
  let principal;
  try { principal = await davRequest(icloudOrigin, authorization, 'PROPFIND', 0, principalQuery, fetcher); }
  catch (error) {
    if (![400, 401, 404].includes(error.upstreamStatus)) throw error;
    try {
      principal = await davRequest(icloudOrigin + '.well-known/caldav', authorization, 'PROPFIND', 0, principalQuery, fetcher);
    } catch (retryError) {
      if (retryError.upstreamStatus === 401) retryError.message = 'Apple이 계정 이메일 또는 앱 전용 암호를 거부했어요. 앱 암호를 생성한 Apple 계정의 로그인 이메일과 같은지 확인해 주세요. (401 · 계정 인증)';
      throw retryError;
    }
  }
  const principalURL = davRequiredHref(principal.root, 'current-user-principal', principal.url);
  const discoveryStep = async (url, depth, query, phase) => {
    try { return await davRequest(url, authorization, 'PROPFIND', depth, davPropfind(query), fetcher); }
    catch (error) {
      if (error.upstreamStatus === 401) error.message = 'Apple 계정은 확인됐지만 iCloud ' + phase + ' 접근이 거부됐어요. 잠시 후 다시 시도해 주세요. (401)';
      throw error;
    }
  };
  const home = await discoveryStep(principalURL, 0, '<C:calendar-home-set/>', '캘린더 위치');
  const homeURL = davRequiredHref(home.root, 'calendar-home-set', home.url);
  const result = await discoveryStep(homeURL, 1,
    '<D:displayname/><D:resourcetype/><D:owner/><D:current-user-privilege-set/><C:supported-calendar-component-set/>', '캘린더 목록');
  const calendars = new Map();
  for (const response of xmlChildren(result.root, 'response')) {
    const props = davProperties(response);
    if (!xmlChild(xmlChild(props, 'resourcetype'), 'calendar')) continue;
    const components = xmlChild(props, 'supported-calendar-component-set');
    if (components && !xmlChildren(components, 'comp').some(comp => comp.attributes.name?.toUpperCase() === 'VEVENT')) continue;
    const href = xmlChild(response, 'href')?.text.trim();
    if (!href) continue;
    const id = davURL(href, result.url);
    const name = xmlChild(props, 'displayname')?.text.trim().slice(0, 120) || '캘린더';
    const privilegeSet = xmlChild(props, 'current-user-privilege-set');
    const privileges = xmlChildren(privilegeSet, 'privilege').flatMap(priv => priv.children);
    let writable = privileges.some(priv => ['all', 'write', 'write-content'].includes(priv.name));
    if (!privilegeSet) {
      const owner = xmlChild(xmlChild(props, 'owner'), 'href')?.text.trim();
      try {
        const principalPath = new URL(principalURL).pathname.replace(/\/+$/, '');
        const ownerPath = new URL(davURL(owner, result.url)).pathname.replace(/\/+$/, '');
        writable = Boolean(owner && principalPath && ownerPath === principalPath);
      } catch {}
    }
    calendars.set(id, { id, name, writable });
  }
  return [...calendars.values()];
}

export function calendarDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw davFailure(400, '가져올 날짜 범위를 확인해 주세요.');
  }
  const time = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
    throw davFailure(400, '가져올 날짜 범위를 확인해 주세요.');
  }
  return time;
}

export function calendarNext(date) {
  return new Date(calendarDate(date) + 86400000).toISOString().slice(0, 10);
}

const calendarSeoulFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: icloudZone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

export function calendarParts(time, formatter = calendarSeoulFormatter) {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(time)).map(part => [part.type, part.value]));
  return {
    date: parts.year + '-' + parts.month + '-' + parts.day,
    time: parts.hour + ':' + parts.minute,
    second: parts.second
  };
}

export function calendarUtcStamp(time) {
  return new Date(time).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function readCalendarText(text) {
  return text.replace(/\\([nN,;\\])/g, (_, value) => /[nN]/.test(value) ? '\n' : value);
}

function parseCalendarProperty(line) {
  const separator = line.match(/^(?:[^":]|"[^"]*")*:/)?.[0].length;
  if (!separator) return null;
  const key = line.slice(0, separator - 1);
  const split = key.match(/(?:[^;"]|"[^"]*")+/g);
  if (!split?.length) return null;
  const name = split.shift().split('.').at(-1).toUpperCase();
  const params = Object.create(null);
  for (const part of split) {
    const equal = part.indexOf('=');
    if (equal < 0) continue;
    params[part.slice(0, equal).toUpperCase()] = part.slice(equal + 1).replace(/^"|"$/g, '');
  }
  return { name, params, value: line.slice(separator) };
}

export function parseCalendarEvents(text) {
  const events = [];
  let current = null;
  const components = [];
  for (const line of text.replace(/\r\n[ \t]|\n[ \t]|\r[ \t]/g, '').split(/\r\n|\n|\r/)) {
    const property = parseCalendarProperty(line);
    if (!property) continue;
    if (property.name === 'BEGIN') {
      const type = property.value.toUpperCase();
      components.push(type);
      if (type === 'VEVENT') current = {};
    } else if (property.name === 'END') {
      const type = components.pop();
      if (type !== property.value.toUpperCase()) throw davFailure(502, 'iCloud 일정 형식을 읽지 못했어요.');
      if (type === 'VEVENT') {
        events.push(current);
        current = null;
      }
    } else if (current && components.at(-1) === 'VEVENT') {
      current[property.name] = property;
    }
  }
  if (components.length) throw davFailure(502, 'iCloud 일정 형식을 읽지 못했어요.');
  return events;
}

export function calendarDateTime(property) {
  if (!property) return null;
  const { value, params } = property;
  const dateMatch = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateMatch) {
    const key = dateMatch.slice(1).join('-');
    calendarDate(key);
    return { date: key, allDay: true };
  }
  const dateTimeMatch = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i);
  if (!dateTimeMatch) throw davFailure(502, 'iCloud 일정 시간 형식을 읽지 못했어요.');
  const [, year, month, day, hour, minute, second, utc] = dateTimeMatch;
  const key = [year, month, day].join('-');
  const raw = calendarDate(key) + Number(hour) * 3600000 + Number(minute) * 60000 + Number(second) * 1000;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 60) {
    throw davFailure(502, 'iCloud 일정 시간 형식을 읽지 못했어요.');
  }
  if (utc) return { epoch: raw, allDay: false };

  const zone = (params.TZID || icloudZone).replace(/^\/[^/]+\/Tzfile\//i, '');
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    });
  } catch {
    throw davFailure(502, '지원하지 않는 iCloud 일정 시간대가 있어요.');
  }
  const offset = epoch => {
    const local = calendarParts(epoch, formatter);
    return Date.parse(local.date + 'T' + local.time + ':' + local.second + 'Z') - epoch;
  };
  // For ambiguous local times, RFC 5545 chooses the first occurrence.
  // For spring-forward gaps it uses the pre-transition offset.
  const before = offset(raw - 86400000);
  const after = offset(raw + 86400000);
  const candidates = [raw - before, raw - after].filter(epoch => epoch + offset(epoch) === raw);
  return { epoch: candidates.length ? Math.min(...candidates) : raw - before, allDay: false };
}

function calendarDuration(property) {
  if (!property) return 0;
  const duration = property.value.match(/^P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/);
  if (!duration) throw davFailure(502, 'iCloud 일정 길이를 읽지 못했어요.');
  const [, weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0] = duration;
  const milliseconds = (Number(weeks) * 7 + Number(days)) * 86400000
    + Number(hours) * 3600000 + Number(minutes) * 60000 + Number(seconds) * 1000;
  if (!Number.isSafeInteger(milliseconds)) throw davFailure(502, 'iCloud 일정 길이를 읽지 못했어요.');
  return milliseconds;
}

// The local editor represents values to the minute and a single Korean day.
export function calendarSingleWritableEvent(event) {
  if (!event || !event.DTSTART || !event.UID?.value || event.STATUS?.value.toUpperCase() === 'CANCELLED'
      || ['RRULE', 'RDATE', 'EXDATE', 'EXRULE', 'RECURRENCE-ID', 'ORGANIZER', 'ATTENDEE'].some(name => event[name])) return false;
  try {
    const start = calendarDateTime(event.DTSTART);
    const end = calendarDateTime(event.DTEND);
    const duration = calendarDuration(event.DURATION);
    if (end && start.allDay !== end.allDay) return false;
    if (start.allDay) {
      const exclusiveEnd = end?.date || new Date(calendarDate(start.date) + (duration || 86400000)).toISOString().slice(0, 10);
      return exclusiveEnd === calendarNext(start.date);
    }
    const finish = end?.epoch ?? start.epoch + duration;
    return finish >= start.epoch && calendarParts(finish).date === calendarParts(start.epoch).date;
  } catch {
    return false;
  }
}

async function calendarEventId(calendar, uid, recurrence, date) {
  const bytes = new TextEncoder().encode(JSON.stringify([calendar, uid, recurrence, date]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return 'icloud-' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function calendarEventRows(event, calendar, from, to) {
  if (event.STATUS?.value.toUpperCase() === 'CANCELLED') return [];
  if (!event.DTSTART || !event.UID?.value) throw davFailure(502, 'iCloud 일정에 필요한 정보가 빠져 있어요.');
  if (event.RRULE || event.RDATE || event.EXDATE) {
    throw davFailure(502, 'iCloud가 반복 일정을 펼쳐서 반환하지 않았어요. 잠시 후 다시 시도해 주세요.');
  }
  const start = calendarDateTime(event.DTSTART);
  const end = calendarDateTime(event.DTEND);
  const duration = calendarDuration(event.DURATION);
  if (end && end.allDay !== start.allDay) throw davFailure(502, 'iCloud 일정 종료 시간 형식을 읽지 못했어요.');
  let first, last, startTime = '', endTime = '';
  if (start.allDay) {
    first = start.date;
    const exclusiveEnd = end?.date || new Date(calendarDate(first) + (duration || 86400000)).toISOString().slice(0, 10);
    last = new Date(Math.max(calendarDate(first), calendarDate(exclusiveEnd) - 86400000)).toISOString().slice(0, 10);
  } else {
    const endEpoch = Math.max(start.epoch, end?.epoch ?? start.epoch + duration);
    const beginning = calendarParts(start.epoch);
    const ending = calendarParts(endEpoch);
    first = beginning.date;
    startTime = beginning.time;
    const lastInstant = endEpoch > start.epoch ? endEpoch - 1 : endEpoch;
    last = calendarParts(lastInstant).date;
    endTime = ending.date === last && ending.time > '00:00' ? ending.time : '';
  }
  const recurrence = event['RECURRENCE-ID']?.value || '';
  const fields = {
    title: readCalendarText(event.SUMMARY?.value || '').trim().slice(0, 120) || '제목 없는 일정',
    location: readCalendarText(event.LOCATION?.value || '').trim().slice(0, 120),
    notes: readCalendarText(event.DESCRIPTION?.value || '').trim().slice(0, 400)
  };
  const dates = [];
  for (let date = first < from ? from : first; date <= last && date < to; date = calendarNext(date)) {
    dates.push(date);
  }
  return Promise.all(dates.map(async date => {
    const time = start.allDay ? '' : date === first ? startTime : '00:00';
    const finish = !start.allDay && date === last && endTime > time ? endTime : '';
    const id = await calendarEventId(calendar, event.UID.value, recurrence, date);
    return { id, externalKey: id, ...fields, date, time, endTime: finish };
  }));
}

export async function fetchICloudEvents(email, password, calendar, from, to, fetcher = fetch) {
  const start = calendarDate(from), end = calendarDate(to);
  if (end <= start || end - start > 370 * 86400000) {
    throw davFailure(400, '가져올 날짜 범위를 확인해 주세요.');
  }
  const id = typeof calendar === 'string' ? calendar : calendar?.id;
  if (!isICloudCalendarURL(id)) throw davFailure(400, '선택한 iCloud 캘린더를 확인해 주세요.');
  const authorization = davCredentials(email, password);
  const fromUTC = calendarUtcStamp(start - 9 * 3600000);
  const toUTC = calendarUtcStamp(end - 9 * 3600000);
  const bounds = 'start="' + fromUTC + '" end="' + toUTC + '"';
  const query = expand => '<C:calendar-query ' + davNamespace + '><D:prop><D:getetag/><C:calendar-data>'
    + (expand ? '<C:expand ' + bounds + '/>' : '') + '</C:calendar-data></D:prop><C:filter><C:comp-filter name="VCALENDAR">'
    + '<C:comp-filter name="VEVENT"><C:time-range ' + bounds + '/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>';
  const collect = async result => {
    const { root, url } = result;
    const rows = new Map();
    for (const response of xmlChildren(root, 'response')) {
      const properties = davProperties(response);
      const data = xmlChild(properties, 'calendar-data');
      if (!data?.text.trim()) {
        if (xmlChild(davProperties(response), 'getetag') || xmlChild(response, 'href')) {
          throw davFailure(502, 'iCloud에서 가져오지 못한 일정이 있어요.');
        }
        continue;
      }
      // Apple's servers may ignore the optional recurrence expansion request.
      // The standard iCalendar parser can expand raw recurrence sets locally.
      const events = parseCalendarEvents(data.text);
      const entries = events.some(event => event.RRULE || event.RDATE || event.EXDATE)
        ? (await parseICloudCalendarText(data.text, id, from, to)).events
        : (await Promise.all(events.map(event => calendarEventRows(event, id, from, to)))).flat();
      let remoteResource = null;
      try {
        const href = xmlChild(response, 'href')?.text.trim();
        if (href) remoteResource = davEventIdentity(id, new URL(href, url).href);
      } catch {}
      const remoteEtag = davStrongEtag(xmlChild(properties, 'getetag')?.text.trim());
      const remoteEditable = Boolean(remoteResource && remoteEtag && events.length === 1
        && !/(?:^|[\r\n])METHOD[;:]/i.test(data.text) && calendarSingleWritableEvent(events[0]));
      const remoteUid = events.length === 1 ? events[0].UID?.value : null;
      for (const row of entries) {
        rows.set(row.id, { ...row, remoteResource, remoteEtag, remoteEditable, remoteUid });
      }
      if (rows.size > 3000) throw davFailure(502, '가져올 iCloud 일정이 너무 많아요.');
    }
    return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
  };
  let expanded;
  try {
    expanded = await davRequest(id, authorization, 'REPORT', 1, query(true), fetcher);
  } catch (error) {
    if (error.upstreamStatus !== 403) throw error;
  }
  if (expanded) {
    const rows = await collect(expanded);
    if (rows.length || xmlChildren(expanded.root, 'response').length) return rows;
  }
  // Some iCloud collections reject or return no resources for an expanded
  // report. Retry the same date filter with plain iCalendar data.
  const plain = await davRequest(id, authorization, 'REPORT', 1, query(false), fetcher);
  return collect(plain);
}

// GET can lose a strong ETag in transit. Request the exact resource and
// version together so the body checked before a write belongs to that ETag.
export async function davReadVersionedEvent(calendar, resource, authorization, fetcher) {
  const target = davEventIdentity(calendar, resource);
  const path = new URL(target).pathname.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const body = '<C:calendar-multiget ' + davNamespace + '><D:prop><D:getetag/><C:calendar-data/></D:prop>'
    + '<D:href>' + path + '</D:href></C:calendar-multiget>';
  const { root, url } = await davRequest(calendar, authorization, 'REPORT', 1, body, fetcher);
  const responses = xmlChildren(root, 'response');
  const invalid = () => davFailure(502, 'iCloud 일정 버전을 확인할 수 없어요. 다시 동기화해 주세요.');
  if (responses.length !== 1) throw invalid();
  const href = xmlChild(responses[0], 'href')?.text.trim();
  if (!href || davEventIdentity(calendar, new URL(href, url).href) !== target) throw invalid();
  const props = davProperties(responses[0]);
  const etag = davStrongEtag(xmlChild(props, 'getetag')?.text.trim());
  const text = xmlChild(props, 'calendar-data')?.text;
  if (!etag || !text?.trim()) throw invalid();
  return { text, etag, resourceURL: resource };
}
