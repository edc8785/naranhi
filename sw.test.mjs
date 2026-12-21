import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('./public/sw.js', import.meta.url), 'utf8');

function serviceWorker(fetch) {
  const handlers = new Map();
  const entries = new Map();
  const cache = {
    addAll: async paths => { for (const path of paths) entries.set(path, new Response(path)); },
    put: async (path, response) => entries.set(path, response),
    match: async path => entries.get(path)
  };
  runInNewContext(script, {
    URL, Response, fetch,
    self: {
      location: { origin: 'https://example.test' },
      addEventListener: (name, handler) => handlers.set(name, handler)
    },
    caches: { open: async () => cache }
  });
  return {
    entries,
    install() {
      let promise;
      handlers.get('install')({ waitUntil: value => { promise = value; } });
      return promise;
    },
    request(path, method = 'GET') {
      let promise;
      handlers.get('fetch')({
        request: { url: new URL(path, 'https://example.test').href, method },
        respondWith: value => { promise = value; }
      });
      return promise;
    }
  };
}

test('service worker caches the app shell but never intercepts shared data or mutations', async () => {
  const worker = serviceWorker(async () => new Response('fresh'));
  await worker.install();
  assert.equal(worker.entries.has('/'), true);
  assert.equal(worker.entries.has('/icon-512.png'), true);
  assert.equal(worker.request('/api/state'), undefined);
  assert.equal(worker.request('/api/add', 'POST'), undefined);
  assert.equal(worker.request('https://other.test/'), undefined);
  const response = await worker.request('/app.js');
  assert.equal(await response.text(), 'fresh');
  assert.equal(await worker.entries.get('/app.js').text(), 'fresh');
});

test('service worker serves the cached shell when opening offline', async () => {
  const worker = serviceWorker(async () => { throw new Error('offline'); });
  await worker.install();
  const response = await worker.request('/?source=homescreen');
  assert.equal(await response.text(), '/');
});
