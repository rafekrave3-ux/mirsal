// Mirsal — fast, password-protected photo sharing.
// Flow: photos are compressed in the uploader's browser BEFORE upload,
// uploaded 3 at a time, stored (local disk or Cloudflare R2), and shared
// through a link + password. Shares auto-delete after their expiry
// (default 2 days). Nothing here reads or reuses the old artifact build;
// this server was written from the spec.
import express from 'express';
import multer from 'multer';
import archiver from 'archiver';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStorage } from './lib/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const TOKEN_SECRET = process.env.SHARE_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const DEFAULT_EXPIRY_DAYS = 2;
const MAX_EXPIRY_DAYS = 7;
const storage = createStorage();

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });

// ---- tiny in-memory rate limit (200 req / 60 s per IP on /api) ----
const hits = new Map();
app.use('/api', (req, res, next) => {
  const now = Date.now();
  const arr = (hits.get(req.ip) || []).filter((t) => now - t < 60_000);
  arr.push(now); hits.set(req.ip, arr);
  if (arr.length > 200) return res.status(429).json({ error: 'too many requests, try again in a minute' });
  next();
});

// ---- password hashing (scrypt, never store the plain password) ----
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return { salt, hash };
}
function checkPassword(pw, stored) {
  const hash = crypto.scryptSync(pw, stored.salt, 64);
  const expected = Buffer.from(stored.hash, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

// ---- short-lived access tokens: id.exp.hmac(secret, id.exp) ----
function issueAccessToken(id, ttlSec = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(`${id}.${exp}`).digest('hex');
  return `${id}.${exp}.${sig}`;
}
function verifyAccessToken(id, token) {
  if (!token) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts[0] !== id) return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(`${id}.${exp}`).digest('hex');
  const a = Buffer.from(sig); const b = Buffer.from(parts[2]);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function safeName(name) {
  return String(name || 'photo').replace(/[^\w.\-() ]+/g, '_').slice(0, 120) || 'photo';
}

// ---- per-share lock: parallel uploads to the same share must not
// read-modify-write the share metadata at the same time, or files get lost.
const shareLocks = new Map();
function withShareLock(id, fn) {
  const prev = shareLocks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  shareLocks.set(id, run.catch(() => {}));
  return run;
}

async function loadShareOrFail(id, res) {
  const meta = await storage.getMeta(id);
  if (!meta) { res.status(404).json({ error: 'share not found' }); return null; }
  if (Date.now() > meta.expiresAt) {
    await storage.deleteShare(id).catch(() => {});
    res.status(410).json({ error: 'this share has expired and was deleted' });
    return null;
  }
  return meta;
}

// ---- background sweep: delete expired shares every 10 minutes ----
async function sweepExpired() {
  for (const id of await storage.listShareIds()) {
    const meta = await storage.getMeta(id);
    if (meta && Date.now() > meta.expiresAt) {
      await storage.deleteShare(id).catch(() => {});
      console.log(`[sweep] deleted expired share ${id}`);
    }
  }
}
setInterval(sweepExpired, 10 * 60 * 1000).unref();
sweepExpired().catch(() => {});

// ---- API ----
app.get('/api/health', (req, res) => res.json({ ok: true, storage: storage.kind, now: new Date().toISOString() }));

// Create a share. Body: { password (min 4 chars), expiresInDays (1|2|7, default 2) }
app.post('/api/shares', async (req, res) => {
  try {
    const { password, expiresInDays, expiresInHours } = req.body || {};
    if (!password || String(password).length < 4) {
      return res.status(400).json({ error: 'password is required (at least 4 characters)' });
    }
    let days = Number(expiresInDays);
    if (![1, 2, 7].includes(days)) days = DEFAULT_EXPIRY_DAYS;
    // expiresInHours is accepted for testing / fine-grained expiry; capped at 7 days.
    let ttlMs = days * 24 * 3600 * 1000;
    if (expiresInHours && Number(expiresInHours) > 0) {
      ttlMs = Math.min(Number(expiresInHours) * 3600 * 1000, MAX_EXPIRY_DAYS * 24 * 3600 * 1000);
    }
    const id = crypto.randomBytes(6).toString('base64url');
    const meta = {
      id, createdAt: Date.now(), expiresAt: Date.now() + ttlMs,
      expiresInDays: days, passwordHash: hashPassword(String(password)),
      uploadToken: crypto.randomBytes(24).toString('hex'), files: [],
    };
    await storage.saveMeta(id, meta);
    res.status(201).json({ id, uploadToken: meta.uploadToken, expiresAt: meta.expiresAt, url: `/s/${id}` });
  } catch (e) { console.error(e); res.status(500).json({ error: 'could not create share' }); }
});

// Upload one photo (+ its thumbnail). Header: x-upload-token. Concurrency is
// enforced client-side (3 at a time); the server just accepts and records.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });
app.post('/api/shares/:id/files', upload.fields([{ name: 'file', maxCount: 1 }, { name: 'thumb', maxCount: 1 }]), (req, res) => {
  withShareLock(req.params.id, async () => {
  try {
    const meta = await loadShareOrFail(req.params.id, res);
    if (!meta) return;
    if (req.get('x-upload-token') !== meta.uploadToken) return res.status(403).json({ error: 'bad upload token' });
    const file = req.files?.file?.[0];
    if (!file) return res.status(400).json({ error: 'no file uploaded' });
    if (!file.mimetype.startsWith('image/')) return res.status(415).json({ error: 'only images are accepted' });
    const stored = `${crypto.randomBytes(8).toString('hex')}-${safeName(file.originalname)}`;
    await storage.putObject(meta.id, 'files', stored, file.buffer, file.mimetype);
    let thumbStored = null;
    const thumb = req.files?.thumb?.[0];
    if (thumb) {
      thumbStored = `t-${stored}`;
      await storage.putObject(meta.id, 'thumbs', thumbStored, thumb.buffer, thumb.mimetype);
    }
    meta.files.push({
      name: file.originalname, stored, size: file.size, type: file.mimetype,
      thumbStored, thumbSize: thumb ? thumb.size : 0, uploadedAt: Date.now(),
    });
    await storage.saveMeta(meta.id, meta);
    res.json({ ok: true, serverCount: meta.files.length, file: { name: file.originalname, size: file.size } });
  } catch (e) { console.error(e); if (!res.headersSent) res.status(500).json({ error: 'upload failed, please retry this photo' }); }
  });
});

// Server-confirmed count after upload (drives the success panel).
app.get('/api/shares/:id/status', async (req, res) => {
  const meta = await loadShareOrFail(req.params.id, res);
  if (!meta) return;
  if (req.get('x-upload-token') !== meta.uploadToken) return res.status(403).json({ error: 'bad upload token' });
  res.json({ id: meta.id, serverCount: meta.files.length, expiresAt: meta.expiresAt,
    files: meta.files.map((f) => ({ name: f.name, size: f.size })) });
});

// Public state for the view page (no file list, no password check).
app.get('/api/shares/:id/public', async (req, res) => {
  const meta = await loadShareOrFail(req.params.id, res);
  if (!meta) return;
  res.json({ id: meta.id, fileCount: meta.files.length, expiresAt: meta.expiresAt });
});

// Unlock with the password -> short-lived access token + file list (thumbs).
app.post('/api/shares/:id/unlock', async (req, res) => {
  const meta = await loadShareOrFail(req.params.id, res);
  if (!meta) return;
  if (!checkPassword(String(req.body?.password || ''), meta.passwordHash)) {
    return res.status(403).json({ error: 'wrong password' });
  }
  const token = issueAccessToken(meta.id);
  res.json({ accessToken: token, expiresAt: meta.expiresAt,
    files: meta.files.map((f, i) => ({ index: i, name: f.name, size: f.size, type: f.type })) });
});

// Serve one full photo (verified token; R2 mode redirects to a 15-min presigned URL,
// so downloads come straight from R2 with free egress instead of through the server).
app.get('/api/shares/:id/file/:index', async (req, res) => {
  const meta = await loadShareOrFail(req.params.id, res);
  if (!meta) return;
  if (!verifyAccessToken(meta.id, req.query.token)) return res.status(403).json({ error: 'access token required' });
  const f = meta.files[Number(req.params.index)];
  if (!f) return res.status(404).json({ error: 'file not found' });
  const url = await storage.presignedUrl(meta.id, 'files', f.stored, 900).catch(() => null);
  if (url) return res.redirect(url);
  const obj = await storage.getObject(meta.id, 'files', f.stored);
  res.setHeader('Content-Type', f.type || 'application/octet-stream');
  res.setHeader('Content-Length', obj.size);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  obj.stream.pipe(res);
});

// Serve one thumbnail (same token check; grid loads thumbs only, never full photos).
app.get('/api/shares/:id/thumb/:index', async (req, res) => {
  const meta = await loadShareOrFail(req.params.id, res);
  if (!meta) return;
  if (!verifyAccessToken(meta.id, req.query.token)) return res.status(403).json({ error: 'access token required' });
  const f = meta.files[Number(req.params.index)];
  if (!f || !f.thumbStored) return res.status(404).json({ error: 'thumbnail not found' });
  const url = await storage.presignedUrl(meta.id, 'thumbs', f.thumbStored, 900).catch(() => null);
  if (url) return res.redirect(url);
  const obj = await storage.getObject(meta.id, 'thumbs', f.thumbStored);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', obj.size);
  obj.stream.pipe(res);
});

// Download all as ONE zip. Before streaming, every file is checked; if any is
// missing the request fails with the missing names instead of silently
// delivering a short zip.
app.get('/api/shares/:id/zip', async (req, res) => {
  const meta = await loadShareOrFail(req.params.id, res);
  if (!meta) return;
  if (!verifyAccessToken(meta.id, req.query.token)) return res.status(403).json({ error: 'access token required' });
  const missing = [];
  let totalBytes = 0;
  for (const f of meta.files) {
    const h = await storage.headObject(meta.id, 'files', f.stored);
    if (!h.exists) missing.push(f.name); else totalBytes += h.size;
  }
  if (missing.length) {
    return res.status(409).json({ error: 'some photos are missing on the server and were not included', missing, expectedCount: meta.files.length });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="mirsal-${meta.id}.zip"`);
  res.setHeader('X-Total-Bytes', String(totalBytes));
  res.setHeader('X-File-Count', String(meta.files.length));
  const archive = archiver('zip', { zlib: { level: 1 } }); // store-ish: photos are already compressed
  archive.on('error', (err) => { console.error(err); if (!res.headersSent) res.status(500).end(); else res.end(); });
  archive.pipe(res);
  for (const f of meta.files) {
    const obj = await storage.getObject(meta.id, 'files', f.stored);
    archive.append(obj.stream, { name: f.name });
  }
  await archive.finalize();
});

// ---- static site + SPA fallback ----
app.use(express.static(path.join(__dirname, 'public')));
app.get('/s/:id', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`Mirsal listening on :${PORT} (storage: ${storage.kind})`));
