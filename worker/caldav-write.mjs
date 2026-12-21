import ICAL from './vendor/ical.mjs';
import { davFailure, davCredentials, davRead, davReadVersionedEvent, davEventResource, davEventIdentity, davStrongEtag, parseCalendarEvents, calendarSingleWritableEvent, calendarDate, calendarDateTime, calendarNext, calendarParts, calendarEventRows } from './caldav.mjs';

function calWriteValidation(message = '수정할 일정 정보를 확인해 주세요.') {
  return davFailure(400, message);
}

function calWriteConflict() {
  return davFailure(409, '아이폰 일정이 변경됐어요. 최신 일정을 다시 가져온 뒤 수정해 주세요.');
}

function calWriteExpectedEtag(etag) {
  if (!davStrongEtag(etag)) throw calWriteConflict();
  return etag;
}

function calWriteFields(fields) {
  const { title, date, time = '', endTime = '', location = '', notes = '' } = fields || {};
  if (typeof title !== 'string' || !title.trim() || title.length > 120
      || typeof location !== 'string' || location.length > 120
      || typeof notes !== 'string' || notes.length > 400) throw calWriteValidation();
  calendarDate(date);
  const validTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  if ((time !== '' && !validTime(time)) || (endTime !== '' && (!time || !validTime(endTime) || endTime <= time))) {
    throw calWriteValidation('일정의 시작 시간과 종료 시간을 확인해 주세요.');
  }
  return { title: title.trim(), date, time, endTime, location: location.trim(), notes: notes.trim() };
}

function calWriteUID(uid) {
  if (typeof uid !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(uid)) throw calWriteValidation();
  return uid;
}

async function calWriteRequest(calendarURL, resourceURL, authorization, method, headers, body, fetcher) {
  let url = davEventResource(calendarURL, resourceURL);
  const resourcePath = new URL(url).pathname;
  let gatewayRetried = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    let response;
    try {
      response = await fetcher(url, {
        method,
        headers: { Authorization: authorization, Accept: 'text/calendar', ...headers },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw davFailure(502, 'iCloud에서 일정을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.');
    }
    if ([301, 302, 307, 308].includes(response.status)) {
      const destination = response.headers.get('Location');
      await response.body?.cancel();
      let redirected;
      try { redirected = davEventResource(calendarURL, new URL(destination || '', url).href); }
      catch { throw davFailure(502, 'iCloud 일정 주소가 변경됐어요. 다시 동기화해 주세요.'); }
      if (!destination || new URL(redirected).pathname !== resourcePath) {
        throw davFailure(502, 'iCloud 일정 주소가 변경됐어요. 다시 동기화해 주세요.');
      }
      url = redirected;
      continue;
    }
    if (response.status === 401 && !gatewayRetried && /^p[0-9]+-caldav\.icloud\.com$/.test(new URL(url).hostname)) {
      await response.body?.cancel();
      const gateway = new URL(url);
      gateway.hostname = 'caldav.icloud.com';
      url = davEventResource(calendarURL, gateway.href);
      gatewayRetried = true;
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw davFailure(response.status === 401 ? 400 : 403, response.status === 401
        ? 'Apple 인증이 만료됐어요. 앱 전용 암호를 확인해 주세요.'
        : '이 iCloud 캘린더는 일정 수정 권한이 없어요.');
    }
    return { response, resourceURL: url };
  }
  throw davFailure(502, 'iCloud 일정 주소를 찾지 못했어요.');
}

async function calWriteRead(calendarURL, resourceURL, authorization, fetcher) {
  const { response, resourceURL: actualURL } = await calWriteRequest(calendarURL, resourceURL, authorization, 'GET', {}, undefined, fetcher);
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    throw davFailure(404, '아이폰에서 이미 삭제된 일정이에요.');
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw davFailure(502, 'iCloud 일정을 읽을 수 없어요.');
  }
  const etag = davStrongEtag(response.headers.get('ETag'));
  if (!etag) {
    await response.body?.cancel();
    return davReadVersionedEvent(calendarURL, actualURL, authorization, fetcher);
  }
  const text = await davRead(response);
  return { text, etag, resourceURL: actualURL };
}

function calWriteParse(text) {
  let document;
  let raw;
  try {
    const source = text.replace(/^\uFEFF/, '').trim();
    if (!/^BEGIN:VCALENDAR(?:\r\n|\r|\n)/i.test(source) || !/(?:\r\n|\r|\n)END:VCALENDAR$/i.test(source)) throw new Error();
    raw = parseCalendarEvents(source);
    document = new ICAL.Component(ICAL.parse(source));
    if (document.name !== 'vcalendar' || raw.length !== 1) throw new Error();
  } catch {
    throw davFailure(409, '복잡한 iCloud 일정은 아이폰 캘린더에서 수정해 주세요.');
  }
  const event = document.getFirstSubcomponent('vevent');
  if (!event || document.getAllSubcomponents().some(child => !['vevent', 'vtimezone'].includes(child.name))
      || document.hasProperty('method') || !calendarSingleWritableEvent(raw[0])
      || ['uid', 'dtstart', 'dtend', 'duration'].some(name => event.getAllProperties(name).length > 1)
      || (event.hasProperty('dtend') && event.hasProperty('duration'))) {
    throw davFailure(409, '반복·여러 날·초대 일정은 아이폰 캘린더에서 수정해 주세요.');
  }
  return { document, event, raw: raw[0] };
}

async function calWriteRow(text, calendarURL, resourceURL, etag) {
  const { raw } = calWriteParse(text);
  const start = calendarDateTime(raw.DTSTART);
  const day = start.allDay ? start.date : calendarParts(start.epoch).date;
  const rows = await calendarEventRows(raw, calendarURL, day, calendarNext(day));
  if (rows.length !== 1) throw davFailure(409, '여러 날 일정은 아이폰 캘린더에서 수정해 주세요.');
  return {
    ...rows[0], remoteResource: davEventIdentity(calendarURL, resourceURL), remoteEtag: etag,
    remoteEditable: Boolean(etag), remoteUid: raw.UID.value
  };
}

function calWriteTime(date, time) {
  if (!time) return ICAL.Time.fromDateString(date);
  const instant = new Date(date + 'T' + time + ':00+09:00');
  return ICAL.Time.fromJSDate(instant, true);
}

function calWriteText(event, name, value) {
  if (value || event.hasProperty(name)) event.updatePropertyWithValue(name, value);
}

function calWriteApply(event, fields, previous) {
  const text = { summary: 'title', location: 'location', description: 'notes' };
  for (const [property, key] of Object.entries(text)) {
    if (!previous || previous[key] !== fields[key]) calWriteText(event, property, fields[key]);
  }
  if (!previous || ['date', 'time', 'endTime'].some(key => fields[key] !== previous[key])) {
    // Removing the old properties clears a previous TZID or DATE value type.
    event.removeAllProperties('dtstart');
    event.removeAllProperties('dtend');
    event.removeAllProperties('duration');
    event.addPropertyWithValue('dtstart', calWriteTime(fields.date, fields.time));
    if (fields.time && fields.endTime) {
      event.addPropertyWithValue('dtend', calWriteTime(fields.date, fields.endTime));
    } else if (!fields.time) {
      event.addPropertyWithValue('dtend', ICAL.Time.fromDateString(calendarNext(fields.date)));
    }
  }
  const now = ICAL.Time.fromJSDate(new Date(), true);
  event.updatePropertyWithValue('dtstamp', now);
  if (previous) event.updatePropertyWithValue('last-modified', now);
}

function calWriteSerialize(document) {
  return document.toString() + '\r\n';
}

function calWriteNew(uid, fields) {
  const document = new ICAL.Component('vcalendar');
  document.addPropertyWithValue('version', '2.0');
  document.addPropertyWithValue('prodid', '-//Naranhi//Calendar//KO');
  const event = new ICAL.Component('vevent');
  event.addPropertyWithValue('uid', uid);
  calWriteApply(event, fields, null);
  document.addSubcomponent(event);
  return calWriteSerialize(document);
}

async function calWriteAfterPut(calendarURL, url, authorization, response, text, fetcher) {
  const etag = davStrongEtag(response.headers.get('ETag'));
  await response.body?.cancel();
  if (etag) return calWriteRow(text, calendarURL, url, etag);
  // iCloud may omit ETag on PUT. A later sync can still recover the version
  // if the follow-up read is unavailable after the acknowledged write.
  try {
    const fresh = await calWriteRead(calendarURL, url, authorization, fetcher);
    return await calWriteRow(fresh.text, calendarURL, fresh.resourceURL, fresh.etag);
  } catch {
    return calWriteRow(text, calendarURL, url, null);
  }
}

export async function readICloudEvent(email, password, calendarURL, resourceURL, fetcher = fetch) {
  const authorization = davCredentials(email, password);
  let current;
  try { current = await calWriteRead(calendarURL, resourceURL, authorization, fetcher); }
  catch (error) {
    if (error.status === 404) return { deleted: true };
    throw error;
  }
  try {
    return { deleted: false, row: await calWriteRow(current.text, calendarURL, current.resourceURL, current.etag) };
  } catch (error) {
    if (error.status === 409) return { deleted: false, row: null };
    throw error;
  }
}

export async function updateICloudEvent(email, password, calendarURL, resourceURL, changes, expectedEtag, fetcher = fetch) {
  const fields = calWriteFields(changes);
  const ifMatch = calWriteExpectedEtag(expectedEtag);
  const authorization = davCredentials(email, password);
  const current = await calWriteRead(calendarURL, resourceURL, authorization, fetcher);
  if (current.etag !== ifMatch) throw calWriteConflict();
  const previous = await calWriteRow(current.text, calendarURL, current.resourceURL, current.etag);
  const { document, event } = calWriteParse(current.text);
  calWriteApply(event, fields, previous);
  const text = calWriteSerialize(document);
  const { response, resourceURL: url } = await calWriteRequest(calendarURL, current.resourceURL, authorization, 'PUT', {
    'Content-Type': 'text/calendar; charset=utf-8', 'If-Match': ifMatch
  }, text, fetcher);
  if (![200, 201, 204].includes(response.status)) {
    await response.body?.cancel();
    if ([409, 412].includes(response.status)) throw calWriteConflict();
    throw davFailure(502, 'iCloud에서 일정 수정을 처리하지 못했어요.');
  }
  return calWriteAfterPut(calendarURL, url, authorization, response, text, fetcher);
}

export async function deleteICloudEvent(email, password, calendarURL, resourceURL, expectedEtag, fetcher = fetch) {
  const ifMatch = calWriteExpectedEtag(expectedEtag);
  const authorization = davCredentials(email, password);
  let current;
  try { current = await calWriteRead(calendarURL, resourceURL, authorization, fetcher); }
  catch (error) {
    if (error.status === 404) return { deleted: true };
    throw error;
  }
  if (current.etag !== ifMatch) throw calWriteConflict();
  calWriteParse(current.text);
  const { response } = await calWriteRequest(calendarURL, current.resourceURL, authorization, 'DELETE', { 'If-Match': ifMatch }, undefined, fetcher);
  await response.body?.cancel();
  if ([200, 204, 404, 410].includes(response.status)) return { deleted: true };
  if ([409, 412].includes(response.status)) throw calWriteConflict();
  throw davFailure(502, 'iCloud에서 일정 삭제를 처리하지 못했어요.');
}

export async function createICloudEvent(email, password, calendarURL, uid, fields, fetcher = fetch) {
  const validatedUID = calWriteUID(uid);
  const validatedFields = calWriteFields(fields);
  const authorization = davCredentials(email, password);
  const resourceURL = davEventResource(calendarURL, validatedUID + '.ics');
  const text = calWriteNew(validatedUID, validatedFields);
  const { response, resourceURL: url } = await calWriteRequest(calendarURL, resourceURL, authorization, 'PUT', {
    'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*'
  }, text, fetcher);
  if ([409, 412].includes(response.status)) {
    await response.body?.cancel();
    // Retrying a create that already reached iCloud is safe only when it
    // resolves to the same UID and the same user-visible fields.
    const current = await calWriteRead(calendarURL, url, authorization, fetcher);
    const existing = await calWriteRow(current.text, calendarURL, current.resourceURL, current.etag);
    if (existing.remoteUid !== validatedUID
        || Object.keys(validatedFields).some(key => existing[key] !== validatedFields[key])) throw calWriteConflict();
    return existing;
  }
  if (![200, 201, 204].includes(response.status)) {
    await response.body?.cancel();
    throw davFailure(502, 'iCloud에서 새 일정을 저장하지 못했어요.');
  }
  return calWriteAfterPut(calendarURL, url, authorization, response, text, fetcher);
}
