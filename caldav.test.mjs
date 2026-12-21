import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverICloudCalendars, fetchICloudEvents, isICloudCalendarURL } from './worker/caldav.mjs';

const email = 'person@example.com';
const password = 'test-app-password';
const principal = '/12345/principal/';
const home = 'https://p42-caldav.icloud.com/12345/calendars/';
const calendar = home + 'work/';

function multistatus(content) {
  return new Response('<?xml version="1.0" encoding="UTF-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' + content + '</d:multistatus>', { status: 207 });
}
function propstat(content, status = '200 OK') {
  return '<d:propstat><d:prop>' + content + '</d:prop><d:status>HTTP/1.1 ' + status + '</d:status></d:propstat>';
}
function davResponse(href, properties) {
  return '<d:response><d:href>' + href + '</d:href>' + properties + '</d:response>';
}
function eventFixture(events) {
  const calendarData = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flatMap(lines => ['BEGIN:VEVENT', ...lines, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
  return davResponse('/12345/calendars/work/event.ics', propstat('<d:getetag>"abc"</d:getetag><c:calendar-data><![CDATA[' + calendarData + ']]></c:calendar-data>'));
}

test('discovers a private iCloud principal, follows the shard and filters event calendars', async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, init });
    switch (requests.length) {
      case 1: return multistatus(davResponse('/', propstat('<d:current-user-principal><d:href>' + principal + '</d:href></d:current-user-principal>')));
      case 2: return multistatus(davResponse(principal, propstat('<c:calendar-home-set><d:href>' + home + '</d:href></c:calendar-home-set>')));
      case 3: return multistatus(
        davResponse('/12345/calendars/work/', propstat('<d:displayname>Work &amp; Home</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><d:current-user-privilege-set><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>'))
        + davResponse('/12345/calendars/tasks/', propstat('<d:resourcetype><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>'))
        + davResponse('/12345/calendars/readonly/', propstat('<d:displayname>Shared</d:displayname><d:resourcetype><c:calendar/></d:resourcetype>')));
      default: throw new Error('unexpected');
    }
  };
  const result = await discoverICloudCalendars(email, password, fetcher);
  assert.deepEqual(result, [{ id: calendar, name: 'Work & Home', writable: true }, { id: home + 'readonly/', name: 'Shared', writable: false }]);
  assert.deepEqual(requests.map(r => [r.url, r.init.method, r.init.headers.Depth]), [
    ['https://caldav.icloud.com/', 'PROPFIND', '0'], ['https://caldav.icloud.com' + principal, 'PROPFIND', '0'], [home, 'PROPFIND', '1']
  ]);
  assert.ok(requests.every(r => r.init.headers.Authorization === 'Basic ' + btoa(email + ':' + password) && r.init.redirect === 'manual'));
});

test('rejects non-iCloud calendar URLs and redirects before sending credentials', async () => {
  assert.equal(isICloudCalendarURL('https://caldav.icloud.com.example.com/calendar'), false);
  assert.equal(isICloudCalendarURL('https://p42-caldav.icloud.com:444/calendar'), false);
  assert.equal(isICloudCalendarURL('https://user@caldav.icloud.com/calendar'), false);
  assert.equal(isICloudCalendarURL(calendar), true);
  let attempts = 0;
  await assert.rejects(discoverICloudCalendars(email, password, async () => {
    attempts++;
    return new Response(null, { status: 302, headers: { Location: 'https://example.com/' } });
  }), { status: 502 });
  assert.equal(attempts, 1);
  await assert.rejects(fetchICloudEvents(email, password, 'https://example.com/', '2026-12-01', '2027-01-01', async () => {
    attempts++;
    throw new Error('should never fetch');
  }), { status: 400 });
  assert.equal(attempts, 1);
});

test('expired or incorrect iCloud password reports a validation error without exposing credentials', async () => {
  await assert.rejects(discoverICloudCalendars(email, password, async () => new Response('Unauthorized', { status: 401 })), error => {
    assert.equal(error.status, 400);
    assert.ok(!error.message.includes(email) && !error.message.includes(password));
    return true;
  });
});

test('fetches expanded recurrences, all-day spans, and correctly converts timezones to Korea', async () => {
  const fixture = () => multistatus(
    eventFixture([
      ['UID:repeating', 'RECURRENCE-ID:20261220T180000Z', 'DTSTART:20261220T180000Z', 'DTEND:20261220T190000Z', 'SUMMARY:Test\\, folded', ' title', 'LOCATION:Room\\; A', 'DESCRIPTION:Line 1\\nLine 2', 'BEGIN:VALARM', 'DESCRIPTION:Alarm text', 'END:VALARM'],
      ['UID:repeating', 'RECURRENCE-ID:20261227T180000Z', 'DTSTART:20261227T180000Z', 'DTEND:20261227T190000Z', 'SUMMARY:Another'],
      ['UID:holiday', 'DTSTART;VALUE=DATE:20261219', 'DTEND;VALUE=DATE:20261221', 'SUMMARY:Holiday'],
      ['UID:ny', 'DTSTART;TZID=America/New_York:20261219T090000', 'DTEND;TZID=America/New_York:20261219T100000', 'SUMMARY:New York'],
      ['UID:overnight', 'DTSTART;TZID="Asia/Seoul":20261221T230000', 'DTEND;TZID=Asia/Seoul:20261222T010000', 'SUMMARY:Night'],
      ['UID:cancelled', 'STATUS:CANCELLED', 'DTSTART:20261220T150000Z', 'SUMMARY:Cancelled']
    ]));
  const fetcher = async (url, init) => {
    assert.equal(url, calendar);
    assert.equal(init.method, 'REPORT');
    assert.ok(init.body.includes('<C:expand start="20261218T150000Z" end="20261229T150000Z"/>'));
    return fixture();
  };
  const items = await fetchICloudEvents(email, password, { id: calendar }, '2026-12-19', '2026-12-30', fetcher);
  assert.equal(items.length, 7);
  assert.equal(new Set(items.map(item => item.id)).size, items.length);
  assert.deepEqual(items.filter(item => item.title === 'Holiday').map(({ date, time, endTime }) => ({ date, time, endTime })), [
    { date: '2026-12-19', time: '', endTime: '' }, { date: '2026-12-20', time: '', endTime: '' }
  ]);
  const repeating = items.find(item => item.title === 'Test, foldedtitle');
  assert.equal(repeating.date, '2026-12-21');
  assert.equal(repeating.time, '03:00');
  assert.equal(repeating.endTime, '04:00');
  assert.equal(repeating.location, 'Room; A');
  assert.equal(repeating.notes, 'Line 1\nLine 2');
  assert.deepEqual(items.filter(item => item.title === 'New York').map(({ date, time, endTime }) => ({ date, time, endTime })), [
    { date: '2026-12-19', time: '23:00', endTime: '' }
  ]);
  assert.deepEqual(items.filter(item => item.title === 'Night').map(({ date, time, endTime }) => ({ date, time, endTime })), [
    { date: '2026-12-21', time: '23:00', endTime: '' }, { date: '2026-12-22', time: '00:00', endTime: '01:00' }
  ]);
  assert.deepEqual(items.map(item => item.id), (await fetchICloudEvents(email, password, calendar, '2026-12-19', '2026-12-30', fetcher)).map(item => item.id));
});

test('rejects incomplete reports and expands raw recurrence data without losing events', async () => {
  await assert.rejects(fetchICloudEvents(email, password, calendar, '2026-12-01', '2027-01-01', async () => multistatus(
    davResponse('/12345/calendars/work/unavailable.ics', propstat('<c:calendar-data/>', '403 Forbidden'))
  )), { status: 502 });
  const recurring = await fetchICloudEvents(email, password, calendar, '2026-12-01', '2027-01-01', async () => multistatus(
    eventFixture([['UID:repeating', 'DTSTART:20261220T180000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'SUMMARY:Repeating']])
  ));
  assert.deepEqual(recurring.map(item => item.date), ['2026-12-21', '2026-12-22', '2026-12-23']);
});

test('a completely empty report is valid and ranges are exclusive', async () => {
  assert.deepEqual(await fetchICloudEvents(email, password, calendar, '2026-12-01', '2027-01-01', async () => multistatus('')), []);
  const items = await fetchICloudEvents(email, password, calendar, '2026-12-01', '2027-01-01', async () => multistatus(
    eventFixture([['UID:holiday', 'DTSTART;VALUE=DATE:20261230', 'DTEND;VALUE=DATE:20270102', 'SUMMARY:Holiday']])
  ));
  assert.deepEqual(items.map(item => item.date), ['2026-12-30', '2026-12-31']);
});


test('retries without CalDAV recurrence expansion when Apple refuses or returns an empty expanded report', async () => {
  for (const initial of [() => new Response(null, { status: 403 }), () => multistatus('')]) {
    const queries = [];
    const items = await fetchICloudEvents(email, password, calendar, '2026-12-01', '2027-01-01', async (url, options) => {
      queries.push(options.body);
      if (queries.length === 1) return initial();
      return multistatus(eventFixture([['UID:plain', 'DTSTART;VALUE=DATE:20261220', 'SUMMARY:Recovered']]));
    });
    assert.equal(items[0].title, 'Recovered');
    assert.ok(queries[0].includes('<C:expand'));
    assert.ok(!queries[1].includes('<C:expand'));
  }
  await assert.rejects(fetchICloudEvents(email, password, calendar, '2026-12-01', '2027-01-01', async () => new Response(null, { status: 401 })), error => error.upstreamStatus === 401);
});

test('missing privileges infer write access only for a calendar owned by the authenticated principal', async () => {
  const fetcher = async (url, init) => {
    if (url === 'https://caldav.icloud.com/') return multistatus(davResponse('/', propstat('<d:current-user-principal><d:href>' + principal + '</d:href></d:current-user-principal>')));
    if (url.endsWith('/principal/')) return multistatus(davResponse(principal, propstat('<c:calendar-home-set><d:href>' + home + '</d:href></c:calendar-home-set>')));
    assert.match(init.body, /<D:owner\/>/);
    const props = '<d:resourcetype><c:calendar/></d:resourcetype>';
    const own = '<d:owner><d:href>https://p42-caldav.icloud.com' + principal + '</d:href></d:owner>';
    return multistatus(
      davResponse(calendar, propstat(props + own))
      + davResponse(home + 'different/', propstat(props + '<d:owner><d:href>/456/principal/</d:href></d:owner>'))
      + davResponse(home + 'explicit/', propstat(props + own + '<d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>'))
    );
  };
  const result = await discoverICloudCalendars(email, password, fetcher);
  assert.deepEqual(result.map(entry => entry.writable), [true, false, false]);
});

test('retries Apple gateway when a partition refuses otherwise valid discovery credentials', async () => {
  const requests = [];
  const result = await discoverICloudCalendars(email, password, async (url, options) => {
    requests.push(url);
    assert.equal(options.headers.Authorization, 'Basic ' + btoa(email + ':' + password));
    if (url === 'https://caldav.icloud.com/') return multistatus(davResponse('/', propstat('<d:current-user-principal><d:href>' + principal + '</d:href></d:current-user-principal>')));
    if (url.endsWith('/principal/')) return multistatus(davResponse(principal, propstat('<c:calendar-home-set><d:href>' + home + '</d:href></c:calendar-home-set>')));
    if (url === home) return new Response(null, { status: 401 });
    assert.equal(url, 'https://caldav.icloud.com/12345/calendars/');
    return multistatus(davResponse(calendar, propstat('<d:displayname>Test</d:displayname><d:resourcetype><c:calendar/></d:resourcetype>')));
  });
  assert.equal(result[0].id, calendar);
  assert.equal(requests.length, 4);
});

test('distinguishes Apple account authentication denial from later calendar-list access denial', async () => {
  await assert.rejects(discoverICloudCalendars(email, password, async () => new Response(null, { status: 401 })),
    error => error.upstreamStatus === 401 && error.message.includes('계정 인증'));
  await assert.rejects(discoverICloudCalendars(email, password, async url => {
    if (url === 'https://caldav.icloud.com/') return multistatus(davResponse('/', propstat('<d:current-user-principal><d:href>' + principal + '</d:href></d:current-user-principal>')));
    if (url.endsWith('/principal/')) return multistatus(davResponse(principal, propstat('<c:calendar-home-set><d:href>' + home + '</d:href></c:calendar-home-set>')));
    return new Response(null, { status: 401 });
  }), error => error.upstreamStatus === 401 && error.message.includes('캘린더 목록'));
});
