import test from 'node:test';
import assert from 'node:assert/strict';
import { createICloudEvent, deleteICloudEvent, readICloudEvent, updateICloudEvent } from './worker/caldav-write.mjs';
import { fetchICloudEvents } from './worker/caldav.mjs';

const email = 'calendar@example.test';
const password = 'test-only-password';
const calendar = 'https://p42-caldav.icloud.com/123/calendars/work/';
const resource = calendar + 'existing.ics';
const fields = { title: '한국 일정', date: '2026-12-20', time: '09:30', endTime: '10:45', location: '서울', notes: '메모' };
const fieldsKeys = Object.keys(fields);

function calendarText(lines = []) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//EN', 'BEGIN:VEVENT',
    'UID:existing', 'DTSTAMP:20261201T000000Z', 'DTSTART:20261220T003000Z', 'DTEND:20261220T014500Z',
    'SUMMARY:한국 일정', 'LOCATION:서울', 'DESCRIPTION:메모', ...lines, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}

test('creates an event using deterministic UID and conditional PUT in Korean time', async () => {
  const calls = [];
  const result = await createICloudEvent(email, password, calendar, 'stable-id', fields, async (url, init) => {
    calls.push([url, init]);
    assert.equal(init.headers['If-None-Match'], '*');
    assert.equal(init.headers['Content-Type'], 'text/calendar; charset=utf-8');
    assert.match(init.body, /UID:stable-id\r\n/);
    assert.match(init.body, /DTSTART:20261220T003000Z\r\nDTEND:20261220T014500Z/);
    return new Response(null, { status: 201, headers: { ETag: '"created"' } });
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], calendar + 'stable-id.ics');
  assert.equal(result.remoteEditable, true);
  assert.equal(result.remoteUid, 'stable-id');
  assert.equal(result.remoteEtag, '"created"');
  assert.deepEqual(Object.fromEntries(fieldsKeys.map(key => [key, result[key]])), fields);
});

test('a repeated create recovers the existing event only when UID and fields match', async () => {
  let body;
  await createICloudEvent(email, password, calendar, 'stable-id', fields, async (url, init) => {
    body = init.body;
    return new Response(null, { status: 201, headers: { ETag: '"created"' } });
  });
  const fetcher = async (url, init) => init.method === 'PUT'
    ? new Response(null, { status: 412 })
    : new Response(body, { headers: { ETag: '"created"' } });
  assert.equal((await createICloudEvent(email, password, calendar, 'stable-id', fields, fetcher)).remoteUid, 'stable-id');
  await assert.rejects(createICloudEvent(email, password, calendar, 'stable-id', { ...fields, title: '다른 제목' }, fetcher), { status: 409 });
});

test('updates a single event while preserving alarms, custom metadata, UID and unchanged original times', async () => {
  const source = calendarText(['X-CUSTOM-SETTING:keep-me', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:알림', 'END:VALARM']);
  const result = await updateICloudEvent(email, password, calendar, resource, { ...fields, title: '새 제목' }, '"old"', async (url, init) => {
    if (init.method === 'GET') return new Response(source, { headers: { ETag: '"old"' } });
    assert.equal(init.headers['If-Match'], '"old"');
    assert.match(init.body, /UID:existing/);
    assert.match(init.body, /X-CUSTOM-SETTING:keep-me/);
    assert.match(init.body, /BEGIN:VALARM/);
    assert.match(init.body, /TRIGGER:-PT15M/);
    assert.match(init.body, /DTSTART:20261220T003000Z/);
    assert.match(init.body, /DTEND:20261220T014500Z/);
    return new Response(null, { status: 204, headers: { ETag: '"updated"' } });
  });
  assert.equal(result.remoteEtag, '"updated"');
  assert.equal(result.title, '새 제목');
  assert.equal(result.remoteUid, 'existing');
});

test('updates an event to all-day with an exclusive end date, using fresh ETag after write', async () => {
  let body = calendarText();
  let etag = '"old"';
  const methods = [];
  const result = await updateICloudEvent(email, password, calendar, resource, {
    ...fields, date: '2026-12-21', time: '', endTime: ''
  }, etag, async (url, init) => {
    methods.push(init.method);
    if (init.method === 'GET') return new Response(body, { headers: { ETag: etag } });
    body = init.body;
    etag = '"new"';
    assert.match(body, /DTSTART;VALUE=DATE:20261221/);
    assert.match(body, /DTEND;VALUE=DATE:20261222/);
    return new Response(null, { status: 204 });
  });
  assert.deepEqual(methods, ['GET', 'PUT', 'GET']);
  assert.equal(result.remoteEtag, etag);
  assert.equal(result.date, '2026-12-21');
  assert.equal(result.time, '');
});

test('refuses stale ETags, missing ETags, recurring events, meetings and multi-day events before PUT or DELETE', async () => {
  for (const source of [
    calendarText(['RRULE:FREQ=DAILY']),
    calendarText(['ATTENDEE:mailto:guest@example.test']),
    calendarText(['ORGANIZER:mailto:host@example.test']),
    calendarText().replace('DTEND:20261220T014500Z', 'DTEND:20261221T014500Z'),
    calendarText().replace('BEGIN:VEVENT', 'METHOD:REQUEST\r\nBEGIN:VEVENT')
  ]) {
    let reads = 0;
    const fetcher = async (url, init) => {
      assert.equal(init.method, 'GET');
      reads++;
      return new Response(source, { headers: { ETag: '"valid"' } });
    };
    await assert.rejects(updateICloudEvent(email, password, calendar, resource, fields, '"valid"', fetcher), { status: 409 });
    await assert.rejects(deleteICloudEvent(email, password, calendar, resource, '"valid"', fetcher), { status: 409 });
    assert.equal(reads, 2);
  }
  const stale = async (url, init) => {
    assert.equal(init.method, 'GET');
    return new Response(calendarText(), { headers: { ETag: '"newer"' } });
  };
  await assert.rejects(updateICloudEvent(email, password, calendar, resource, fields, '"valid"', stale), { status: 409 });
  await assert.rejects(deleteICloudEvent(email, password, calendar, resource, 'W/"weak"', async () => { throw new Error('unexpected fetch'); }), { status: 409 });
});

test('delete revalidates and uses If-Match; concurrent absence is idempotent', async () => {
  const methods = [];
  const result = await deleteICloudEvent(email, password, calendar, resource, '"old"', async (url, init) => {
    methods.push(init.method);
    if (init.method === 'GET') return new Response(calendarText(), { headers: { ETag: '"old"' } });
    assert.equal(init.headers['If-Match'], '"old"');
    return new Response(null, { status: 204 });
  });
  assert.deepEqual(result, { deleted: true });
  assert.deepEqual(methods, ['GET', 'DELETE']);
  assert.deepEqual(await deleteICloudEvent(email, password, calendar, resource, '"old"', async () => new Response(null, { status: 404 })), result);
});

test('does not send credentials outside an Apple-hosted direct calendar resource, including redirects', async () => {
  const malicious = [
    'https://not-apple.example/123/calendars/work/event.ics',
    'https://p42-caldav.icloud.com/123/calendars/private/event.ics',
    calendar + 'nested/item.ics', calendar + 'bad%2fchild.ics'
  ];
  for (const url of malicious) {
    let attempts = 0;
    await assert.rejects(updateICloudEvent(email, password, calendar, url, fields, '"valid"', async () => { attempts++; throw new Error(); }));
    assert.equal(attempts, 0);
  }
  let attempts = 0;
  await assert.rejects(deleteICloudEvent(email, password, calendar, resource, '"valid"', async () => {
    attempts++;
    return new Response(null, { status: 302, headers: { Location: calendar + 'other.ics' } });
  }));
  assert.equal(attempts, 1);
});

test('REPORT provides conditional edit metadata for safe single events only', async () => {
  const fixture = '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>/123/calendars/work/existing.ics</D:href><D:propstat><D:prop><D:getetag>"valid"</D:getetag><C:calendar-data><![CDATA[';
  const report = lines => new Response(fixture + calendarText(lines) + ']]></C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>', { status: 207 });
  const [single] = await fetchICloudEvents(email, password, calendar, '2026-12-20', '2026-12-21', async () => report([]));
  assert.equal(single.remoteResource, resource);
  assert.equal(single.remoteEtag, '"valid"');
  assert.equal(single.remoteEditable, true);
  assert.equal(single.remoteUid, 'existing');
  const [meeting] = await fetchICloudEvents(email, password, calendar, '2026-12-20', '2026-12-21', async () => report(['ATTENDEE:mailto:friend@example.test']));
  assert.equal(meeting.remoteEditable, false);
});

test('resource read distinguishes confirmed deletion, complex events and errors', async () => {
  assert.deepEqual(await readICloudEvent(email, password, calendar, resource, async () => new Response(null, { status: 404 })), { deleted: true });
  assert.deepEqual(await readICloudEvent(email, password, calendar, resource, async () => new Response(null, { status: 410 })), { deleted: true });
  const found = await readICloudEvent(email, password, calendar, resource, async () =>
    new Response(calendarText(), { headers: { ETag: '"old"' } }));
  assert.equal(found.deleted, false);
  assert.equal(found.row.title, fields.title);
  const complex = await readICloudEvent(email, password, calendar, resource, async () =>
    new Response(calendarText(['RRULE:FREQ=DAILY']), { headers: { ETag: '"old"' } }));
  assert.deepEqual(complex, { deleted: false, row: null });
  await assert.rejects(readICloudEvent(email, password, calendar, resource, async () => new Response(null, { status: 401 })), { status: 400 });
});

test('a rejected partition write retries the Apple gateway with the same conditional headers', async () => {
  const requests = [];
  const result = await createICloudEvent(email, password, calendar, 'gateway-retry', fields, async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 1) return new Response(null, { status: 401 });
    return new Response(null, { status: 201, headers: { ETag: '"created"' } });
  });
  assert.equal(requests[0].url, calendar + 'gateway-retry.ics');
  assert.equal(requests[1].url, 'https://caldav.icloud.com/123/calendars/work/gateway-retry.ics');
  assert.equal(requests[1].options.headers['If-None-Match'], '*');
  assert.equal(requests[0].options.body, requests[1].options.body);
  assert.equal(result.remoteUid, 'gateway-retry');
});

test('missing or weak GET version requires matching calendar-multiget before deletion', async () => {
  for (const [href, tag, status] of [['existing.ics','"old"',204], ['existing.ics','"changed"',409],
    ['other.ics','"old"',502], ['existing.ics','W/"old"',502]]) {
    const methods = [];
    const result = deleteICloudEvent(email, password, calendar, resource, '"old"', async (url, init) => {
      methods.push(init.method);
      if (init.method === 'GET') return new Response(calendarText(), {headers: status === 204 ? {} : {ETag:'W/"old"'}});
      if (init.method === 'REPORT') {
        assert.equal(url, calendar);
        assert.match(init.body, /calendar-multiget/);
        assert.ok(init.body.includes('/123/calendars/work/existing.ics'));
        return new Response('<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>/123/calendars/work/' + href
          + '</D:href><D:propstat><D:prop><D:getetag>' + tag + '</D:getetag><C:calendar-data><![CDATA[' + calendarText()
          + ']]></C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>', {status:207});
      }
      assert.equal(init.headers['If-Match'], '"old"');
      return new Response(null,{status:204});
    });
    if (status === 204) assert.equal((await result).deleted,true);
    else await assert.rejects(result,{status});
    assert.deepEqual(methods,status === 204 ? ['GET','REPORT','DELETE'] : ['GET','REPORT']);
  }
});
