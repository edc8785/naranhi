import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCalendarFeed, calendarFeedSubscriber } from './worker/calendar-feed.mjs';

test('calendar feed contains native events with Korea-time conversion and exclusive all-day end dates', () => {
  const room = {
    items: [
      {
        id: 'morning', author: 'owner', kind: 'event', title: '아침 약속', date: '2026-01-01',
        time: '08:30', endTime: '10:00', location: '서울',
        createdAt: '2025-12-31T10:23:01.345Z',
        updatedAt: '2025-12-31T11:30:14.234Z',
      },
      { id: 'holiday', author: 'owner', kind: 'event', title: '휴일', date: '2026-12-31', time: '' },
      { id: 'single', author: 'owner', kind: 'event', title: '알람', date: '2026-12-01', time: '17:00' },
      { id: 'imported', author: 'owner', kind: 'event', title: '중복 제외', date: '2026-01-01', source: 'icloud' },
      { id: 'remote', author: 'owner', kind: 'event', title: '중복 제외', date: '2026-01-01', externalKey: 'key' },
      { id: 'task', kind: 'task', title: '할 일', date: '2026-01-01' },
      { id: 'bad', author: 'owner', kind: 'event', title: '잘못된 날짜', date: '2026-02-31' },
    ],
  };
  const feed = buildCalendarFeed(room, 'owner');
  assert.ok(feed.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
  assert.ok(feed.endsWith('END:VCALENDAR\r\n'));
  assert.equal((feed.match(/BEGIN:VEVENT/g) || []).length, 3);
  const [morning, holiday, single] = feed.match(/BEGIN:VEVENT\r\n.*?\r\nEND:VEVENT/gs);
  assert.match(morning, /UID:morning@naranhi\r\n/);
  assert.match(morning, /DTSTAMP:20251231T113014Z\r\n/);
  assert.match(morning, /DTSTART:20251231T233000Z\r\n/);
  assert.match(morning, /DTEND:20260101T010000Z\r\n/);
  assert.match(morning, /LOCATION:서울\r\n/);
  assert.match(holiday, /DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101\r\n/);
  assert.match(single, /DTSTART:20261201T080000Z\r\n/);
  assert.doesNotMatch(single, /DTEND/);
  assert.doesNotMatch(feed, /UID:(?:imported|remote|task|bad)@/);
  assert.equal(buildCalendarFeed(room, 'owner'), feed);
});

test('calendar feed escapes text values and folds long lines without splitting UTF-8 characters', () => {
  const summary = '장보기🙂'.repeat(32) + ',;\\\n다음 줄';
  const feed = buildCalendarFeed({ items: [{
    author: 'owner', kind: 'event', id: 'escape-test', title: summary, date: '2026-02-28', time: '',
    notes: '메모\r\nBEGIN:VEVENT\r악의적 값\n종료', location: '서울, 한국; 2층\\복도',
  }] }, 'owner');
  assert.ok(feed.includes('\r\n '));
  for (const line of feed.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75);
    assert.doesNotMatch(line, /[\uD800-\uDBFF]$/u);
    assert.doesNotMatch(line, /^[\uDC00-\uDFFF]/u);
  }
  const unfolded = feed.replaceAll('\r\n ', '');
  assert.ok(unfolded.includes('SUMMARY:' + '장보기🙂'.repeat(32) + '\\,\\;\\\\\\n다음 줄\r\n'));
  assert.ok(unfolded.includes('DESCRIPTION:메모\\nBEGIN:VEVENT\\n악의적 값\\n종료\r\n'));
  assert.ok(unfolded.includes('LOCATION:서울\\, 한국\\; 2층\\\\복도\r\n'));
  assert.equal((unfolded.match(/^BEGIN:VEVENT$/gm) || []).length, 1);
});

test('calendar feed retains stable event identity when edited and removes deleted events', () => {
  const item = { author: 'owner', kind: 'event', id: 'stable', title: '원래 제목', date: '2026-01-01', time: '' };
  const initial = buildCalendarFeed({ items: [item] }, 'owner');
  const edited = buildCalendarFeed({ items: [{ ...item, title: '수정', date: '2026-01-02',
    updatedAt: '2026-01-01T00:34:56.123Z' }] }, 'owner');
  assert.match(initial, /UID:stable@naranhi\r\n/);
  assert.match(edited, /UID:stable@naranhi\r\n/);
  assert.match(edited, /DTSTAMP:20260101T003456Z\r\n/);
  assert.doesNotMatch(edited, /원래 제목/);
  assert.doesNotMatch(buildCalendarFeed({ items: [] }, 'owner'), /BEGIN:VEVENT/);
});

test('each subscription includes only its own unpublished events', () => {
  const event = { kind: 'event', date: '2026-12-20' };
  const room = {
    members: [{ id: 'owner', calendarFeedToken: 'private-owner' }, { id: 'partner', calendarFeedToken: 'private-partner' }],
    items: [
      { ...event, id: 'published', author: 'owner', title: 'Published', calendarPublishedBy: 'owner' },
      { ...event, id: 'native', author: 'owner', title: 'Native' },
      { ...event, id: 'other', author: 'partner', title: 'Other' },
      { ...event, id: 'unknown', title: 'Unknown' }
    ]
  };
  const summaries = token => buildCalendarFeed(room, calendarFeedSubscriber(room, '/calendar/' + token + '.ics')).match(/^SUMMARY:.*/gm);
  assert.deepEqual(summaries('private-owner'), ['SUMMARY:Native']);
  assert.deepEqual(summaries('private-partner'), ['SUMMARY:Other']);
  assert.equal(summaries('invalid'), null);
});
