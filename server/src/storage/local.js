import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import path from 'node:path';

export class ConflictError extends Error {
  constructor(message, details) {
    super(message);
    this.status = 409;
    this.details = details;
  }
}

export class NotFoundError extends Error {
  constructor(message = 'Recording not found') {
    super(message);
    this.status = 404;
  }
}

/**
 * Local storage: one folder per recording on disk. Finished recordings are also
 * uploaded to your S3 bucket for sharing (see s3.js); these files stay as the working copy,
 * unless recordings are kept only in the cloud (see cloud-only.js).
 *
 *   <dataDir>/<id>/record.json   status + metadata
 *   <dataDir>/<id>/video.raw.webm chunks appended as they arrive
 *   <dataDir>/<id>/video.webm     remuxed (seekable) copy, after processing
 *   <dataDir>/<id>/events.json    actions, console, network, navigation
 *   <dataDir>/<id>/poster.jpg     thumbnail
 *
 *   <dataDir>/s3.json            S3 storage state
 */
export class LocalStorage {
  constructor(dataDir, { maxRecordingBytes = 2 * 1024 ** 3 } = {}) {
    this.dataDir = dataDir;
    this.locks = new Map();
    this.maxRecordingBytes = maxRecordingBytes;
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
  }

  dir(id) {
    return path.join(this.dataDir, id);
  }

  file(id, name) {
    return path.join(this.dir(id), name);
  }

  /** Serialise writes per recording so chunk appends never interleave. */
  async withLock(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    let release;
    const next = new Promise((r) => (release = r));
    this.locks.set(id, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(id) === next) this.locks.delete(id);
    }
  }

  async create(id, meta) {
    await fs.mkdir(this.dir(id), { recursive: true });
    const record = {
      id,
      status: 'recording',
      createdAt: new Date().toISOString(),
      chunks: 0,
      bytes: 0,
      meta: meta || {},
    };
    await this.writeRecord(record);
    return record;
  }

  async get(id) {
    // Each record's JSON text is kept in memory after the first read (all of them together are a
    // few hundred KB), so lists and status checks skip the disk. Every write goes through
    // writeRecord, which refreshes it. A fresh object is parsed each time: callers may change it.
    this.texts ||= new Map();
    const known = this.texts.get(id);
    if (known) return JSON.parse(known);
    try {
      const raw = await fs.readFile(this.file(id, 'record.json'), 'utf8');
      const record = JSON.parse(raw);
      this.texts.set(id, raw);
      return record;
    } catch (err) {
      if (err.code === 'ENOENT') throw new NotFoundError();
      throw err;
    }
  }

  async writeRecord(record) {
    record.updatedAt = new Date().toISOString();
    const tmp = this.file(record.id, 'record.json.tmp');
    const text = JSON.stringify(record, null, 2);
    this.texts ||= new Map();
    this.texts.delete(record.id); // a failed write must not leave a copy the disk does not have
    await fs.writeFile(tmp, text);
    // Windows refuses to replace a file another request is reading at that instant: retry briefly.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmp, this.file(record.id, 'record.json'));
        this.texts.set(record.id, text);
        return;
      } catch (err) {
        if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
      }
    }
  }

  async update(id, patch) {
    return this.withLock(id, async () => {
      const record = { ...(await this.get(id)), ...patch };
      await this.writeRecord(record);
      return record;
    });
  }

  /** Read, change and write a record under its lock (for nested fields like `drive`). */
  async updateWith(id, fn) {
    return this.withLock(id, async () => {
      const record = await this.get(id);
      fn(record);
      await this.writeRecord(record);
      return record;
    });
  }

  async appendChunk(id, index, buffer) {
    return this.withLock(id, async () => {
      const record = await this.get(id);
      if (record.status !== 'recording') {
        throw new ConflictError('Recording is no longer accepting chunks', { status: record.status });
      }
      if (index < record.chunks) {
        // Duplicate retry of a chunk we already have: acknowledge without writing.
        return record;
      }
      if (index !== record.chunks) {
        throw new ConflictError('Chunk out of order', { expected: record.chunks, got: index });
      }
      // Recordings are WebM (they start with the EBML signature), and have a size limit.
      if (index === 0 && !(buffer.length >= 4 && buffer.readUInt32BE(0) === 0x1a45dfa3)) {
        throw Object.assign(new Error('Not a WebM recording'), { status: 415 });
      }
      if (record.bytes + buffer.length > this.maxRecordingBytes) {
        throw Object.assign(new Error(`Recording is larger than the limit (${Math.round(this.maxRecordingBytes / 2 ** 20)} MB)`), { status: 413 });
      }
      await new Promise((resolve, reject) => {
        const ws = createWriteStream(this.file(id, 'video.raw.webm'), { flags: 'a' });
        ws.on('error', reject);
        ws.end(buffer, resolve);
      });
      record.chunks += 1;
      record.bytes += buffer.length;
      await this.writeRecord(record);
      return record;
    });
  }

  async remove(id) {
    return this.withLock(id, async () => {
      await this.get(id); // 404 if unknown
      this.texts?.delete(id);
      await fs.rm(this.dir(id), { recursive: true, force: true });
    });
  }

  /** Delete uploads that never finished (browser crashed, recorder window closed). */
  async sweepAbandoned(maxAgeMs) {
    const cutoff = Date.now() - maxAgeMs;
    const removed = [];
    for (const r of await this.list()) {
      const touched = Date.parse(r.updatedAt || r.createdAt);
      if (r.status === 'recording' && touched < cutoff) {
        await this.remove(r.id).catch(() => {});
        removed.push(r.id);
      }
    }
    return removed;
  }

  async finalize(id, { events, pauses, startedAt, endedAt, durationMs, mimeType, env }) {
    await fs.writeFile(this.file(id, 'events.json'), JSON.stringify(events || []));
    return this.withLock(id, async () => {
      const record = await this.get(id);
      record.status = 'processing';
      record.startedAt = startedAt;
      record.endedAt = endedAt;
      record.durationMs = durationMs;
      record.mimeType = mimeType;
      record.pauses = Array.isArray(pauses) ? pauses : [];
      record.meta = { ...record.meta, env: { ...(record.meta.env || {}), ...(env || {}) } };
      record.eventCounts = countEvents(events || []);
      await this.writeRecord(record);
      return record;
    });
  }

  async getEvents(id) {
    try {
      return JSON.parse(await fs.readFile(this.file(id, 'events.json'), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  /** Path of the best available video file, or null. */
  videoPath(id) {
    const processed = this.file(id, 'video.webm');
    if (existsSync(processed)) return processed;
    const raw = this.file(id, 'video.raw.webm');
    return existsSync(raw) ? raw : null;
  }

  posterPath(id) {
    const p = this.file(id, 'poster.jpg');
    if (existsSync(p)) return p;
    const img = this.file(id, 'image.png'); // screenshots without ffmpeg use the image itself
    return existsSync(img) ? img : null;
  }

  /** Screenshot image (annotated PNG), or null. */
  imagePath(id) {
    const p = this.file(id, 'image.png');
    return existsSync(p) ? p : null;
  }

  async writeImage(id, buffer) {
    await this.get(id); // 404 if unknown
    await fs.writeFile(this.file(id, 'image.png'), buffer);
  }

  async list() {
    const entries = await fs.readdir(this.dataDir, { withFileTypes: true });
    // Read together rather than one after another (only the first list touches the disk).
    const found = await Promise.all(entries.filter((e) => e.isDirectory()).map((e) => this.get(e.name).catch(() => null)));
    const records = found.filter(Boolean); // half-written folders are skipped
    return records.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }
}

/**
 * A request can be reported up to three times (page hook, Chrome's request API, Resource Timing)
 * and WebSockets several times: count each request once. Timing rows only add details; Chrome's
 * rows for fetch/XHR and WebSockets repeat what the page hook saw.
 */
export function isPrimaryNetwork(e) {
  if (e.via === 'timing') return false;
  if (e.via === 'web' && ['xmlhttprequest', 'websocket'].includes(e.resourceType)) return false;
  return true;
}

export function countEvents(events) {
  const counts = { action: 0, navigation: 0, console: 0, consoleErrors: 0, network: 0, networkErrors: 0 };
  const seen = new Set();
  for (const e of events) {
    if (e.type === 'network' && (!isPrimaryNetwork(e) || (e.reqId && seen.has(e.reqId)))) continue;
    if (e.type === 'network' && e.reqId) seen.add(e.reqId);
    if (e.type in counts) counts[e.type] += 1;
    if (e.type === 'console' && e.level === 'error') counts.consoleErrors += 1;
    if (e.type === 'network' && (e.status === 0 || e.status >= 400)) counts.networkErrors += 1;
  }
  return counts;
}
