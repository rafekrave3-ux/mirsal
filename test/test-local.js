// Local API test for Mirsal (no browser needed).
// Spawns the server on a temp port with local storage, then checks:
// create share, parallel upload (3 at a time) + thumbs, server-confirmed count,
// wrong/correct password, thumb + file download, ZIP download, bad upload token,
// and expiry (410 after a ~4s TTL). Exits non-zero on any failure.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORT = 3101;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mirsal-test-'));
// Tiny valid 1x1 red JPEG (base64) reused with different names/sizes.
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==', 'base64');
const jpeg = (n) => Buffer.concat(Array.from({ length: n }, () => JPEG));

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

const server = spawn('node', ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), STORAGE_DRIVER: 'local', DATA_DIR: DATA, SHARE_TOKEN_SECRET: 'test-secret' },
  stdio: 'pipe',
});
server.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
server.stderr.on('data', (d) => process.stdout.write('[server:err] ' + d));

async function waitHealth() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return true; } catch {}
    await sleep(200);
  }
  return false;
}

async function uploadFile(shareId, token, name, buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'image/jpeg' }), name);
  fd.append('thumb', new Blob([jpeg(1)], { type: 'image/jpeg' }), 'thumb.jpg');
  return fetch(`${BASE}/api/shares/${shareId}/files`, { method: 'POST', headers: { 'x-upload-token': token }, body: fd });
}

try {
  check('server starts', await waitHealth());
  // --- create share ---
  let r = await fetch(`${BASE}/api/shares`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test1234', expiresInDays: 2 }) });
  const share = await r.json();
  check('create share (201)', r.status === 201, `id=${share.id}`);
  // short password rejected
  r = await fetch(`${BASE}/api/shares`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: '12', expiresInDays: 2 }) });
  check('short password rejected (400)', r.status === 400);
  // --- parallel upload, 3 at a time, 5 files ---
  const names = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'];
  let next = 0;
  async function worker() { while (next < names.length) { const i = next++; const res = await uploadFile(share.id, share.uploadToken, names[i], jpeg(i + 1)); if (!res.ok) console.log('upload failed', names[i], res.status, await res.text()); } }
  await Promise.all([worker(), worker(), worker()]);
  // bad upload token
  r = await uploadFile(share.id, 'wrong-token', 'x.jpg', jpeg(1));
  check('bad upload token rejected (403)', r.status === 403);
  // --- server-confirmed count ---
  r = await fetch(`${BASE}/api/shares/${share.id}/status`, { headers: { 'x-upload-token': share.uploadToken } });
  const status = await r.json();
  check('server-confirmed count = 5', status.serverCount === 5, `got ${status.serverCount}`);
  // --- password gate ---
  r = await fetch(`${BASE}/api/shares/${share.id}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }) });
  check('wrong password rejected (403)', r.status === 403);
  r = await fetch(`${BASE}/api/shares/${share.id}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test1234' }) });
  const unlocked = await r.json();
  check('correct password unlocks (200)', r.status === 200 && unlocked.files.length === 5);
  const token = unlocked.accessToken;
  // --- thumb + file ---
  r = await fetch(`${BASE}/api/shares/${share.id}/thumb/0?token=${token}`);
  check('thumbnail download (200)', r.status === 200, `bytes=${(await r.arrayBuffer()).byteLength}`);
  r = await fetch(`${BASE}/api/shares/${share.id}/file/0?token=${token}`);
  check('full photo download (200)', r.status === 200);
  r = await fetch(`${BASE}/api/shares/${share.id}/file/0`);
  check('file without token rejected (403)', r.status === 403);
  // --- ZIP ---
  r = await fetch(`${BASE}/api/shares/${share.id}/zip?token=${token}`);
  const zipBuf = Buffer.from(await r.arrayBuffer());
  check('ZIP download (200, zip magic, 5 files header)', r.status === 200 && zipBuf.subarray(0, 2).toString() === 'PK' && r.headers.get('x-file-count') === '5', `bytes=${zipBuf.length}`);
  fs.writeFileSync(path.join(DATA, 'download.zip'), zipBuf);
  // --- expiry ---
  r = await fetch(`${BASE}/api/shares`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test1234', expiresInHours: 0.001 }) });
  const short = await r.json();
  await sleep(5000);
  r = await fetch(`${BASE}/api/shares/${short.id}/public`);
  check('expired share returns 410', r.status === 410, `got ${r.status}`);
} catch (e) {
  console.error('TEST ERROR', e);
  failures++;
} finally {
  server.kill();
  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  console.log('test data dir:', DATA);
  process.exit(failures === 0 ? 0 : 1);
}
