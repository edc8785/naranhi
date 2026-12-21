import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';

await mkdir('dist/server', { recursive: true });
await mkdir('dist/.openai', { recursive: true });
try {
  await cp('.openai/hosting.json', 'dist/.openai/hosting.json');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
await cp('drizzle', 'dist/drizzle', { recursive: true });

const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/recurrence.mjs': ['recurrence.mjs', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/home-lavender.png': ['home-lavender.png', 'image/png'],
  '/icon.png': ['icon.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png']
};
const assets = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([path, [file, type]]) => [
  path, [type, await readFile('public/' + file, type === 'image/png' ? 'base64' : 'utf8')]
])));
const worker = await Promise.all(['public/recurrence.mjs', 'model.mjs', 'worker/web-push.mjs', 'worker/reminders.mjs', 'worker/caldav.mjs', 'worker/public-ical.mjs', 'worker/caldav-write.mjs', 'worker/calendar-feed.mjs', 'worker/calendar-service.mjs', 'worker/entry.mjs']
  .map(async path => (await readFile(path, 'utf8')).replace(/^import .*;\n/gm, '')));
const ical = (await readFile('worker/vendor/ical.mjs', 'utf8')).replace('export { ICALmodule as default };', 'return ICALmodule;');
await writeFile('dist/server/index.js', 'const assets = ' + JSON.stringify(assets) + ';\nconst ICAL = (() => {\n' + ical + '\n})();\n' + worker.join('\n'));
