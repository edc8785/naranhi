import { createServer as httpServer } from 'node:http';
import { apply, fail } from './model.mjs';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { calendarRoutes, calendarPublicState, prepareCalendarAction, commitCalendarAction, calendarFeedRoom } from './worker/calendar-service.mjs';
import { buildCalendarFeed, calendarFeedSubscriber } from './worker/calendar-feed.mjs';

const assets = {
  '/': ['index.html', 'text/html'],
  '/recurrence.mjs': ['recurrence.mjs', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/sw.js': ['sw.js', 'text/javascript'],
  '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'],
  '/home-lavender.png': ['home-lavender.png', 'image/png'],
  '/icon.png': ['icon.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png']
};
function localCalendarKey(file) {
  if (process.env.CALENDAR_SECRET) return process.env.CALENDAR_SECRET;
  const path = file + '.calendar-key';
  try { return readFileSync(path, 'utf8').trim(); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32).toString('hex');
  try { writeFileSync(path, key, { mode: 0o600, flag: 'wx' }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readFileSync(path, 'utf8').trim();
  }
  return key;
}

export function createServer(file, options = {}) {
  const calendarKey = options.calendarKey ?? localCalendarKey(file);
  let rooms = [];
  try {
    rooms = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return httpServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      if (url.pathname.startsWith('/calendar/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw fail(405, '지원하지 않는 요청이에요.');
        const room = calendarFeedRoom(rooms, url.pathname);
        if (!room) throw fail(404, '구독 주소를 찾을 수 없어요.');
        res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow' });
        return res.end(req.method === 'HEAD' ? undefined : buildCalendarFeed(room, calendarFeedSubscriber(room, url.pathname)));
      }
      if (!url.pathname.startsWith('/api/')) {
        const asset = Object.hasOwn(assets, url.pathname) && assets[url.pathname];
        if (!asset || req.method !== 'GET') throw fail(404, '페이지를 찾을 수 없어요.');
        const file = await readFile(new URL('./public/' + asset[0], import.meta.url));
        res.writeHead(200, { 'Content-Type': asset[1] + (asset[1].startsWith('text/') ? '; charset=utf-8' : '') });
        return res.end(file);
      }

      const route = url.pathname.slice(5);
      if (req.method !== (['state', 'web-push-key'].includes(route) ? 'GET' : 'POST')) throw fail(405, '지원하지 않는 요청이에요.');
      let body = {};
      if (req.method === 'POST') {
        const decoder = new StringDecoder('utf8');
        let input = '';
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 8192) throw fail(413, '입력이 너무 길어요.');
          input += decoder.write(chunk);
        }
        try { body = JSON.parse(input + decoder.end()); } catch { throw fail(400, '입력을 확인하세요.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '입력을 확인하세요.');
      }
      const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
      if (route === 'web-push-key') throw fail(503, '로컬 실행에서는 웹 알림을 사용할 수 없어요.');
      if (route === 'web-test') {
        apply(rooms, route, body, token);
        throw fail(503, '로컬 실행에서는 웹 알림을 사용할 수 없어요.');
      }
      const localConnection = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      let preparedCalendar;
      if (calendarRoutes.has(route)) {
        if (['calendar-connect', 'calendar-link'].includes(route) && !localConnection) throw fail(400, '캘린더는 HTTPS 환경 또는 이 Mac에서만 연결할 수 있어요.');
        preparedCalendar = await prepareCalendarAction(rooms, route, body, token, calendarKey, options.calendarFetch);
      }
      const previous = req.method === 'POST' && !['recover', 'invite-check', 'web-push-status'].includes(route) ? JSON.stringify(rooms) : null;
      const operation = preparedCalendar ? commitCalendarAction(rooms, preparedCalendar, token) : null;
      const result = operation ? operation.result : apply(rooms, route, body, token);
      if (route === 'state') result.calendarSync = calendarPublicState(rooms, token, localConnection ? calendarKey : null);
      if (previous !== null && (operation ? operation.changed : !(route === 'add' && result.duplicate))) {
        try {
          writeFileSync(file + '.tmp', JSON.stringify(rooms), { mode: 0o600 });
          renameSync(file + '.tmp', file);
        } catch (error) {
          rooms = JSON.parse(previous);
          throw error;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (error) {
      if (!error.status) console.error(error);
      res.writeHead(error.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error.status ? error.message : '서버에서 변경 내용을 저장하지 못했어요.' }));
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  const file = fileURLToPath(new URL('./data.json', import.meta.url));
  createServer(file).listen(port, '0.0.0.0', () => {
    console.log('Mac: http://localhost:' + port);
    for (const item of Object.values(networkInterfaces()).flat()) {
      if (item.family === 'IPv4' && !item.internal && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address)) {
        console.log('iPhone: http://' + item.address + ':' + port);
      }
    }
  });
}
