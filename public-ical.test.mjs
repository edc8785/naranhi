import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeICloudPublicURL, fetchICloudPublishedCalendar } from './worker/public-ical.mjs';

const url = 'webcal://p42-caldav.icloud.com/published/2/opaque-link-one';
const httpsURL = url.replace('webcal:', 'https:');
const ics = lines => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'X-WR-CALNAME:우리 둘', ...lines, 'END:VCALENDAR'].join('\r\n') + '\r\n';
const event = lines => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'];
const respond = text => async (_, init) => {
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.headers.Authorization, undefined);
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/calendar' } });
};

test('normalizes Apple publication URLs and rejects non-public or off-domain addresses', () => {
  assert.equal(normalizeICloudPublicURL(url), httpsURL);
  assert.equal(normalizeICloudPublicURL('https://p12-calendarws.icloud.com/ca/subscribe/1/older_link'), 'https://p12-calendarws.icloud.com/ca/subscribe/1/older_link');
  for (const invalid of [
    'https://example.com/published/2/one', 'https://p1-caldav.icloud.com.evil.com/published/2/one',
    'https://user@p1-caldav.icloud.com/published/2/one', 'https://p1-caldav.icloud.com:8443/published/2/one',
    'https://p1-caldav.icloud.com/published/2/one?redirect=evil', 'https://p1-caldav.icloud.com/private/calendars',
    'https://p1-caldav.icloud.com/published/2/one#fragment', 'http://p1-caldav.icloud.com/published/2/one'
  ]) assert.throws(() => normalizeICloudPublicURL(invalid), { status: 400 });
});

test('imports ordinary, all-day, multi-day and recurring Apple events with exclusions and overrides', async () => {
  const body = ics([
    ...event(['UID:office', 'DTSTART;TZID=America/New_York:20270105T090000', 'DTEND;TZID=America/New_York:20270105T100000', 'SUMMARY:Meeting', 'LOCATION:New York']),
    ...event(['UID:holiday', 'DTSTART;VALUE=DATE:20270108', 'DTEND;VALUE=DATE:20270110', 'SUMMARY:Holiday']),
    ...event(['UID:repeat', 'DTSTART;TZID=Asia/Seoul:20270101T090000', 'DTEND;TZID=Asia/Seoul:20270101T100000',
      'RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;TZID=Asia/Seoul:20270108T090000', 'RDATE;TZID=Asia/Seoul:20270106T090000',
      'SUMMARY:Coffee\\, time', 'DESCRIPTION:Line one\\nLine two']),
    ...event(['UID:repeat', 'RECURRENCE-ID;TZID=Asia/Seoul:20270115T090000', 'DTSTART;TZID=Asia/Seoul:20270116T120000', 'DTEND;TZID=Asia/Seoul:20270116T130000', 'SUMMARY:Rescheduled']),
    ...event(['UID:repeat', 'RECURRENCE-ID;TZID=Asia/Seoul:20270122T090000', 'STATUS:CANCELLED']),
    ...event(['UID:detached', 'RECURRENCE-ID:20261215T000000Z', 'DTSTART:20270103T010000Z', 'SUMMARY:Moved'])
  ]);
  const {name, events} = await fetchICloudPublishedCalendar(url, '2027-01-01', '2027-02-01', respond(body));
  assert.equal(name, '우리 둘');
  assert.equal(events.find(row => row.title === 'Meeting').time, '23:00');
  assert.deepEqual(events.filter(row => row.title === 'Holiday').map(row => row.date), ['2027-01-08','2027-01-09']);
  assert.deepEqual(events.filter(row => row.title === 'Coffee, time').map(row => row.date), ['2027-01-01','2027-01-06']);
  assert.equal(events.find(row => row.title === 'Coffee, time').notes, 'Line one\nLine two');
  assert.deepEqual(events.filter(row => row.title === 'Rescheduled').map(row => [row.date, row.time, row.endTime]), [['2027-01-16','12:00','13:00']]);
  assert.equal(events.find(row => row.title === 'Moved').time, '10:00');
  assert.deepEqual((await fetchICloudPublishedCalendar(httpsURL, '2027-01-01','2027-02-01', respond(body))).events, events);
});

test('RDATE-only events preserve DTSTART and per-occurrence period lengths', async () => {
  const body = ics(event(['UID:rdate', 'DTSTART:20270102T010000Z', 'DTEND:20270102T020000Z', 'RDATE;VALUE=PERIOD:20270104T010000Z/20270104T033000Z', 'SUMMARY:Period']));
  const {events} = await fetchICloudPublishedCalendar(url, '2027-01-01', '2027-02-01', respond(body));
  assert.deepEqual(events.map(row => [row.date, row.time, row.endTime]), [['2027-01-02','10:00','11:00'],['2027-01-04','10:00','12:30']]);
});

test('validates redirects, refuses malformed data and never leaks publication links in errors', async () => {
  let calls = 0;
  const redirected = 'https://p44-caldav.icloud.com/published/2/another-link';
  const result = await fetchICloudPublishedCalendar(url, '2027-01-01', '2027-02-01', async request => {
    calls++;
    if (calls === 1) return new Response(null, {status: 302, headers: {Location: redirected}});
    assert.equal(request, redirected);
    return new Response(ics([]));
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.events, []);
  await assert.rejects(fetchICloudPublishedCalendar(url, '2027-01-01', '2027-02-01', async () => new Response(null,{status: 302, headers:{Location:'https://evil.test/'}})), {status:502});
  await assert.rejects(fetchICloudPublishedCalendar(url, '2027-01-01', '2027-02-01', async () => new Response('<html>oops</html>')), {status:502});
  await assert.rejects(fetchICloudPublishedCalendar(url, '2027-01-01', '2027-02-01', async () => new Response(null,{status:404})), error => error.status === 400 && !error.message.includes('opaque-link-one'));
});
