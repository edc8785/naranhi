import ICAL from './vendor/ical.mjs';
import { calendarDate, calendarDateTime, calendarEventRows, calendarUtcStamp, davRead } from './caldav.mjs';

const publicCalendarDayMillis = 86400000;
const publicCalendarOccurrenceLimit = 60000;
const publicCalendarRowLimit = 3000;

function publicCalendarError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function normalizeICloudPublicURL(value) {
  const invalid = () => publicCalendarError(400, '아이폰에서 복사한 iCloud 공개 캘린더 링크를 확인해 주세요.');
  if (typeof value !== 'string') throw invalid();
  const input = value.trim();
  if (input.length > 4096 || !/^(webcal|https):\/\//i.test(input) || /[\s\x00-\x1f\x7f]/.test(input)) throw invalid();
  let url;
  try { url = new URL(input.replace(/^webcal:/i, 'https:')); }
  catch { throw invalid(); }
  const appleHost = /^(?:p\d+-)?(?:caldav|calendarws)\.icloud\.com$/;
  const publication = /^\/(?:published\/2|ca\/subscribe\/1)\/[A-Za-z0-9_-]+(?:=|%3D){0,2}\/?$/i;
  if (url.protocol !== 'https:' || !appleHost.test(url.hostname) || !publication.test(url.pathname)
    || url.username || url.password || url.port || url.search || url.hash) throw invalid();
  return url.href;
}

async function readICloudPublicFeed(url, fetcher) {
  let current = url;
  for (let attempt = 0; attempt < 4; attempt++) {
    let response;
    try {
      response = await fetcher(current, {
        method: 'GET', headers: { Accept: 'text/calendar, */*;q=0.5' },
        redirect: 'manual', signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw publicCalendarError(502, 'iCloud에 연결할 수 없어요. 잠시 후 다시 시도해 주세요.');
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');
      await response.body?.cancel();
      try {
        if (!location) throw new Error();
        current = normalizeICloudPublicURL(new URL(location, current).href);
      }
      catch { throw publicCalendarError(502, '다른 주소로 이동한 iCloud 캘린더를 읽을 수 없어요.'); }
      continue;
    }
    if ([401, 403, 404, 410].includes(response.status)) {
      await response.body?.cancel();
      throw publicCalendarError(400, 'iCloud 공개 캘린더가 꺼져 있거나 링크가 만료됐어요. 링크를 다시 복사해 주세요.');
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw publicCalendarError(502, 'iCloud에서 캘린더를 가져올 수 없어요.');
    }
    return davRead(response);
  }
  throw publicCalendarError(502, 'iCloud 공개 캘린더의 주소를 찾지 못했어요.');
}

function publicCalendarTime(time, property) {
  if (!(time instanceof ICAL.Time)) throw publicCalendarError(502, 'iCloud 일정에 필요한 시간 정보가 없어요.');
  if (time.isDate) return { value: time.toICALString(), params: {} };
  if (time.zone === ICAL.Timezone.localTimezone) {
    const tzid = property?.getParameter('tzid');
    return { value: time.toICALString(), params: tzid ? { TZID: tzid } : {} };
  }
  return { value: calendarUtcStamp(time.toUnixTime() * 1000), params: {} };
}

function publicCalendarTimeKey(time, property) {
  const value = calendarDateTime(publicCalendarTime(time, property));
  return value.allDay ? value.date.replaceAll('-', '') : calendarUtcStamp(value.epoch);
}

function publicCalendarTimeNumber(time, property) {
  const value = calendarDateTime(publicCalendarTime(time, property));
  return value.allDay ? calendarDate(value.date) : value.epoch + 9 * 3600000;
}

// ICAL has already decoded text values. Escape literal backslashes again for
// the shared CalDAV-to-row conversion, preserving their original meaning.
function publicCalendarText(value) {
  return { value: String(value ?? '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n') };
}

function publicCalendarCancelled(event) {
  return event.component.getFirstPropertyValue('status')?.toUpperCase() === 'CANCELLED';
}

async function publicCalendarAddRows(rows, event, start, end, recurrence, calendarURL, from, to, endProperty) {
  if (publicCalendarCancelled(event)) return;
  const startProperty = event.component.getFirstProperty('dtstart');
  const fields = {
    UID: { value: event.uid },
    DTSTART: publicCalendarTime(start, startProperty),
    DTEND: publicCalendarTime(end, endProperty || event.component.getFirstProperty('dtend') || startProperty),
    SUMMARY: publicCalendarText(event.summary),
    LOCATION: publicCalendarText(event.location),
    DESCRIPTION: publicCalendarText(event.description)
  };
  if (recurrence) fields['RECURRENCE-ID'] = { value: recurrence };
  for (const row of await calendarEventRows(fields, calendarURL, from, to)) {
    rows.set(row.id, row);
    if (rows.size > publicCalendarRowLimit) throw publicCalendarError(502, '가져올 iCloud 일정이 너무 많아요.');
  }
}

function publicCalendarPeriodEnds(component) {
  const periods = new Map();
  for (const property of component.getAllProperties('rdate')) {
    if (property.type !== 'period') continue;
    const dates = [];
    for (const period of property.getValues()) {
      const key = publicCalendarTimeKey(period.start, property);
      periods.set(key, { end: period.getEnd(), property });
      dates.push(period.start);
    }
    // The recurrence library accepts date-time RDATE values, while a PERIOD
    // additionally specifies a per-occurrence end time. Retain that separately.
    property.setValues(dates);
  }
  return periods;
}

async function expandPublicCalendarGroup(rows, components, calendarURL, from, to, budget) {
  const masters = components.filter(component => !component.hasProperty('recurrence-id'));
  if (masters.length > 1) throw publicCalendarError(502, 'iCloud에 중복된 일정 정보가 있어요.');
  const exceptions = components.filter(component => component.hasProperty('recurrence-id'))
    .map(component => new ICAL.Event(component));
  const master = masters.length === 1 ? new ICAL.Event(masters[0], { exceptions, strictExceptions: true }) : null;
  const matched = new Set();
  if (master && !publicCalendarCancelled(master)) {
    if (!master.startDate) throw publicCalendarError(502, 'iCloud 일정에 시작 시간이 없어요.');
    if (!master.isRecurring()) {
      await publicCalendarAddRows(rows, master, master.startDate, master.endDate, '', calendarURL, from, to);
    } else {
      const originalStart = master.component.getFirstProperty('dtstart');
      const periods = publicCalendarPeriodEnds(master.component);
      const exceptionByKey = new Map();
      let cutoff = calendarDate(to);
      for (const exception of exceptions) {
        const property = exception.component.getFirstProperty('recurrence-id');
        const key = publicCalendarTimeKey(exception.recurrenceId, property);
        if (exceptionByKey.has(key)) throw publicCalendarError(502, 'iCloud에 중복된 반복 일정 정보가 있어요.');
        exceptionByKey.set(key, exception);
        const range = property.getParameter('range');
        if (range && range !== 'THISANDFUTURE') throw publicCalendarError(502, '지원하지 않는 반복 일정의 범위가 있어요.');
        if (range === 'THISANDFUTURE' && !publicCalendarCancelled(exception)) {
          const difference = publicCalendarTimeNumber(exception.recurrenceId, property)
            - publicCalendarTimeNumber(exception.startDate, exception.component.getFirstProperty('dtstart'));
          cutoff = Math.max(cutoff, calendarDate(to) + difference);
        }
        if (range === 'THISANDFUTURE' && publicCalendarCancelled(exception)) {
          throw publicCalendarError(502, '지원하지 않는 반복 일정의 취소 정보가 있어요.');
        }
      }
      const excluded = new Set();
      for (const property of master.component.getAllProperties('exdate')) {
        for (const value of property.getValues()) excluded.add(publicCalendarTimeKey(value, property));
      }
      const seen = new Set();
      const iterate = async occurrence => {
        const recurrence = publicCalendarTimeKey(occurrence, originalStart);
        if (seen.has(recurrence) || excluded.has(recurrence)) return;
        seen.add(recurrence);
        const direct = exceptionByKey.get(recurrence);
        if (direct) {
          matched.add(direct);
          if (publicCalendarCancelled(direct)) return;
          await publicCalendarAddRows(rows, direct, direct.startDate, direct.endDate, recurrence, calendarURL, from, to);
          return;
        }
        const details = master.getOccurrenceDetails(occurrence);
        const period = details.item === master ? periods.get(recurrence) : null;
        await publicCalendarAddRows(rows, details.item, details.startDate,
          period?.end || details.endDate, recurrence, calendarURL, from, to, period?.property);
      };
      // DTSTART is included even in an RDATE-only recurrence set.
      await iterate(master.startDate);
      const iterator = master.iterator();
      for (;;) {
        if (++budget.count > publicCalendarOccurrenceLimit) throw publicCalendarError(502, '가져올 반복 일정이 너무 많아요.');
        const occurrence = iterator.next();
        if (!occurrence || publicCalendarTimeNumber(occurrence, originalStart) >= cutoff) break;
        await iterate(occurrence);
      }
    }
  }
  // Detached exceptions may move an occurrence into the selected time range
  // even when its original time lies outside it.
  if (!master || !publicCalendarCancelled(master)) {
    for (const exception of exceptions) {
      if (matched.has(exception) || publicCalendarCancelled(exception)) continue;
      const key = publicCalendarTimeKey(exception.recurrenceId, exception.component.getFirstProperty('recurrence-id'));
      await publicCalendarAddRows(rows, exception, exception.startDate, exception.endDate, key, calendarURL, from, to);
    }
  }
}

export async function fetchICloudPublishedCalendar(value, from, to, fetcher = fetch) {
  const url = normalizeICloudPublicURL(value);
  const start = calendarDate(from), end = calendarDate(to);
  if (end <= start || end - start > 370 * publicCalendarDayMillis) {
    throw publicCalendarError(400, '가져올 날짜 범위를 확인해 주세요.');
  }
  const text = await readICloudPublicFeed(url, fetcher);
  return parseICloudCalendarText(text, url, from, to);
}

export async function parseICloudCalendarText(text, url, from, to) {
  try {
    const source = text.replace(/^\uFEFF/, '').trim();
    if (!/^BEGIN:VCALENDAR(?:\r\n|\r|\n)/i.test(source) || !/(?:\r\n|\r|\n)END:VCALENDAR$/i.test(source)) {
      throw publicCalendarError(502, 'iCloud 캘린더 형식을 읽지 못했어요.');
    }
    const document = new ICAL.Component(ICAL.parse(source));
    if (document.name !== 'vcalendar') throw publicCalendarError(502, 'iCloud 캘린더 형식을 읽지 못했어요.');
    const name = String(document.getFirstPropertyValue('x-wr-calname') || 'iCloud 캘린더').trim().slice(0, 120) || 'iCloud 캘린더';
    const groups = new Map();
    const components = document.getAllSubcomponents('vevent');
    if (components.length > publicCalendarRowLimit) throw publicCalendarError(502, '가져올 iCloud 일정이 너무 많아요.');
    for (const component of components) {
      const uid = component.getFirstPropertyValue('uid');
      if (!uid || component.hasProperty('exrule')) throw publicCalendarError(502, '지원하지 않는 iCloud 일정 형식이 있어요.');
      if (groups.has(uid)) groups.get(uid).push(component);
      else groups.set(uid, [component]);
    }
    const rows = new Map(), budget = { count: 0 };
    for (const group of groups.values()) await expandPublicCalendarGroup(rows, group, url, from, to, budget);
    return { name, events: [...rows.values()].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id.localeCompare(b.id)) };
  } catch (error) {
    if (error.status) throw error;
    throw publicCalendarError(502, 'iCloud 캘린더 형식을 읽지 못했어요.');
  }
}
