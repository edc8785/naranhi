import { createServer as httpServer } from 'node:http';
import { apply, fail } from './model.mjs';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';

const assets = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/sw.js': ['sw.js', 'text/javascript'],
  '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'],
  '/icon.png': ['icon.png', 'image/png']
};
export function createServer(file) {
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
      if (!url.pathname.startsWith('/api/')) {
        const asset = Object.hasOwn(assets, url.pathname) && assets[url.pathname];
        if (!asset || req.method !== 'GET') throw fail(404, '페이지를 찾을 수 없어요.');
        const file = await readFile(new URL('./public/' + asset[0], import.meta.url));
        res.writeHead(200, { 'Content-Type': asset[1] + (asset[1].startsWith('text/') ? '; charset=utf-8' : '') });
        return res.end(file);
      }

      const route = url.pathname.slice(5);
      if (req.method !== (route === 'state' ? 'GET' : 'POST')) throw fail(405, '지원하지 않는 요청이에요.');
      let body = {};
      if (req.method === 'POST') {
        let input = '';
        for await (const chunk of req) {
          input += chunk;
          if (input.length > 8192) throw fail(413, '입력이 너무 길어요.');
        }
        try { body = JSON.parse(input); } catch { throw fail(400, '입력을 확인하세요.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '입력을 확인하세요.');
      }
      const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
      const previous = req.method === 'POST' ? JSON.stringify(rooms) : null;
      const result = apply(rooms, route, body, token);
      if (previous !== null) {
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
