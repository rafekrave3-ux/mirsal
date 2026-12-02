// Storage abstraction for Mirsal.
// Two drivers, one interface:
//   - "local": files under DATA_DIR/shares/<shareId>/ (meta.json + files/ + thumbs/)
//   - "r2":    Cloudflare R2 (S3-compatible) objects under shares/<shareId>/...
// The server never assumes files live on its own disk, which is what makes
// the app work on free hosts whose filesystem is ephemeral (e.g. Render Free).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const META = 'meta.json';

export function createStorage(env = process.env) {
  const driver = (env.STORAGE_DRIVER || 'local').toLowerCase();
  if (driver === 'r2') return new R2Storage(env);
  return new LocalStorage(env.DATA_DIR || path.join(process.cwd(), 'data'));
}

// ---------- local filesystem ----------
class LocalStorage {
  constructor(root) { this.root = root; this.kind = 'local'; }
  dir(id) { return path.join(this.root, 'shares', id); }
  async saveMeta(id, meta) {
    await fs.mkdir(this.dir(id), { recursive: true });
    await fs.writeFile(path.join(this.dir(id), META), JSON.stringify(meta, null, 2));
  }
  async getMeta(id) {
    try { return JSON.parse(await fs.readFile(path.join(this.dir(id), META), 'utf8')); }
    catch { return null; }
  }
  async deleteShare(id) { await fs.rm(this.dir(id), { recursive: true, force: true }); }
  async listShareIds() {
    try { return await fs.readdir(path.join(this.root, 'shares')); } catch { return []; }
  }
  async putObject(id, sub, name, buffer, contentType) {
    const dir = path.join(this.dir(id), sub);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), buffer);
  }
  async getObject(id, sub, name) {
    const file = path.join(this.dir(id), sub, name);
    const stat = await fs.stat(file);
    const { createReadStream } = await import('node:fs');
    return { stream: createReadStream(file), size: stat.size, contentType: null };
  }
  async headObject(id, sub, name) {
    try { const s = await fs.stat(path.join(this.dir(id), sub, name)); return { exists: true, size: s.size }; }
    catch { return { exists: false, size: 0 }; }
  }
  async presignedUrl() { return null; } // local driver streams directly
}

// ---------- Cloudflare R2 (S3-compatible) ----------
class R2Storage {
  constructor(env) {
    this.kind = 'r2';
    this.bucket = env.R2_BUCKET;
    if (!env.R2_ACCOUNT_ID || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !this.bucket) {
      throw new Error('R2 driver needs R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET');
    }
    this.client = new S3Client({
      region: 'auto',
      endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
    });
  }
  key(id, sub, name) { return sub ? `shares/${id}/${sub}/${name}` : `shares/${id}/${name}`; }
  async saveMeta(id, meta) {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: this.key(id, '', META),
      Body: JSON.stringify(meta), ContentType: 'application/json',
    }));
  }
  async getMeta(id) {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(id, '', META) }));
      return JSON.parse(await r.Body.transformToString());
    } catch { return null; }
  }
  async deleteShare(id) {
    let token;
    do {
      const list = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket, Prefix: `shares/${id}/`, ContinuationToken: token,
      }));
      if (list.Contents?.length) {
        await this.client.send(new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: list.Contents.map((o) => ({ Key: o.Key })) },
        }));
      }
      token = list.IsTruncated ? list.NextContinuationToken : undefined;
    } while (token);
  }
  async listShareIds() {
    const ids = new Set();
    let token;
    do {
      const list = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket, Prefix: 'shares/', Delimiter: '/', ContinuationToken: token,
      }));
      for (const p of list.CommonPrefixes || []) {
        const id = p.Prefix.replace('shares/', '').replace('/', '');
        if (id) ids.add(id);
      }
      token = list.IsTruncated ? list.NextContinuationToken : undefined;
    } while (token);
    return [...ids];
  }
  async putObject(id, sub, name, buffer, contentType) {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: this.key(id, sub, name), Body: buffer, ContentType: contentType,
    }));
  }
  async getObject(id, sub, name) {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(id, sub, name) }));
    return { stream: r.Body, size: Number(r.ContentLength || 0), contentType: r.ContentType || null };
  }
  async headObject(id, sub, name) {
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(id, sub, name) }));
      return { exists: true, size: Number(r.ContentLength || 0) };
    } catch { return { exists: false, size: 0 }; }
  }
  async presignedUrl(id, sub, name, expiresInSec = 900) {
    return getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.bucket, Key: this.key(id, sub, name),
    }), { expiresIn: expiresInSec });
  }
}
