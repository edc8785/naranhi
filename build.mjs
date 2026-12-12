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
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icon.png': ['icon.png', 'image/png']
};
const assets = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([path, [file, type]]) => [
  path, [type, await readFile('public/' + file, type === 'image/png' ? 'base64' : 'utf8')]
])));
const worker = await Promise.all(['model.mjs', 'worker/web-push.mjs', 'worker/entry.mjs']
  .map(path => readFile(path, 'utf8')));
await writeFile('dist/server/index.js', 'const assets = ' + JSON.stringify(assets) + ';\n' + worker.join('\n'));
