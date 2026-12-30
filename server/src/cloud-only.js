// "Keep recordings only in the cloud": once a recording is safely in your bucket, its video or
// image is removed from this computer. What stays is small: details, steps, logs and a thumbnail,
// so the list of recordings and share links keep working. When something needs the file again
// (playing, trimming, a frame) it is streamed or fetched back from the bucket.
import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// original.png and annotations.json (a screenshot before its marks) go too: they never go to the
// public bucket, because a blur may hide something in the original.
const VIDEO_FILES = ['video.webm', 'video.raw.webm', 'import.src'];
const IMAGE_FILES = ['image.png', 'original.png', 'annotations.json'];
const GRACE_MS = 60 * 60 * 1000;

const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

/** Address of a recording's media in the bucket it was uploaded to, or null when it isn't there. */
export function cloudUrl(record) {
  const d = record?.drive;
  if (!d || record.type === 'link' || d.backend !== 's3' || d.unshared || !d.videoId || !d.manifestId || !d.shareUrl?.endsWith(`/${d.manifestId}`)) return null;
  // From the link itself, so it stays right if another bucket is chosen later.
  return d.shareUrl.slice(0, -d.manifestId.length) + encPath(d.videoId);
}

export class CloudOnly {
  /**
   * @param {object} o
   * @param {import('./storage/local.js').LocalStorage} o.storage
   * @param {() => boolean} o.enabled
   * @param {() => string} o.since  only recordings made after this date ('' = all)
   * @param {(id: string) => boolean} o.busy  being uploaded, edited or trimmed right now
   */
  constructor({ storage, enabled, since, busy, graceMs = GRACE_MS }) {
    this.storage = storage;
    this.enabled = enabled;
    this.since = since;
    this.busy = busy;
    this.graceMs = graceMs;
    this.fetching = new Map(); // id -> promise
    this.sweeping = null;
  }

  localPath(record) {
    return record.type === 'screenshot' ? this.storage.imagePath(record.id) : this.storage.videoPath(record.id);
  }

  /** The media file on this computer, fetched back from the bucket when it is only there. */
  async restore(id) {
    const record = await this.storage.get(id);
    const here = this.localPath(record);
    if (here) return here;
    const url = cloudUrl(record);
    if (!url) return null;
    if (!this.fetching.has(id)) this.fetching.set(id, this.download(record, url).finally(() => this.fetching.delete(id)));
    return this.fetching.get(id);
  }

  async download(record, url) {
    const target = this.storage.file(record.id, record.type === 'screenshot' ? 'image.png' : 'video.webm');
    const tmp = `${target}.part`;
    try {
      const res = await fetch(url, { headers: { 'accept-encoding': 'identity' } });
      if (!res.ok || !res.body) throw new Error(`answer ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
      const want = Number(res.headers.get('content-length'));
      if (want && (await fs.stat(tmp)).size !== want) throw new Error('the download was cut short');
      await fs.rename(tmp, target);
      return target;
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw Object.assign(new Error(`Could not get this recording from your cloud storage: ${err.cause?.code || err.message}`), { status: 502 });
    }
  }

  /** With the setting on, an uploaded recording plays from the bucket even if the file is still here. */
  async streamFirst(req, res) {
    if (!this.enabled()) return false;
    const record = await this.storage.get(req.params.id).catch(() => null);
    if (record?.drive?.status !== 'done' || this.busy(record.id)) return false; // newer here than there
    return this.stream(req, res, record, { hasLocal: true });
  }

  /**
   * Answer a request for the media from the bucket (with Range, so seeking works). False: not
   * answered, because it isn't there or (with a local copy to use instead) can't be reached.
   */
  async stream(req, res, record, { hasLocal = false } = {}) {
    const url = cloudUrl(record);
    if (!url) return false;
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    try {
      const up = await fetch(url, { signal: stop.signal, headers: { 'accept-encoding': 'identity', ...(req.headers.range ? { range: req.headers.range } : {}) } });
      if (up.status !== 416 && !up.ok) {
        await up.body?.cancel();
        if (hasLocal) return false;
        res.status(up.status === 404 ? 404 : 502).json({ error: 'This recording could not be read from your cloud storage.' });
        return true;
      }
      res.status(up.status);
      for (const h of ['content-length', 'content-range', 'accept-ranges']) if (up.headers.get(h)) res.set(h, up.headers.get(h));
      res.set('Content-Type', record.type === 'screenshot' ? 'image/png' : 'video/webm');
      res.set('Cache-Control', 'private, max-age=60');
      if (req.method === 'HEAD' || !up.body) {
        stop.abort();
        res.end();
      } else await pipeline(Readable.fromWeb(up.body), res);
    } catch (err) {
      if (stop.signal.aborted) return true; // the player closed or jumped somewhere else
      if (!res.headersSent && hasLocal) return false;
      if (!res.headersSent) res.status(502).json({ error: 'Your cloud storage could not be reached.' });
      else res.destroy();
    }
    return true;
  }

  /** Remove one recording's media from this computer, only if the bucket surely has it. */
  async offload(id) {
    const before = await this.storage.get(id);
    const url = cloudUrl(before);
    const file = url && before.status === 'ready' && before.drive.status === 'done' && !this.busy(id) ? this.localPath(before) : null;
    if (!file) return 0;
    const stat = await fs.stat(file);
    const touched = Math.max(Date.parse(before.updatedAt) || 0, stat.mtimeMs);
    if (Date.now() - touched < this.graceMs || (before.createdAt || '') < this.since()) return 0;
    // Readable by the public address, and the same size as the file here.
    const head = await fetch(url, { method: 'HEAD', headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(20_000) });
    if (!head.ok || Number(head.headers.get('content-length')) !== stat.size) {
      console.warn(`[cloud ${id}] kept on this computer: the copy in the bucket is ${head.ok ? 'a different size' : `not readable (${head.status})`}`);
      return 0;
    }
    return this.storage.withLock(id, async () => {
      const now = await this.storage.get(id);
      if (now.updatedAt !== before.updatedAt || this.busy(id) || (await fs.stat(file)).mtimeMs !== stat.mtimeMs) return 0;
      let freed = 0;
      for (const name of now.type === 'screenshot' ? IMAGE_FILES : VIDEO_FILES) {
        const p = this.storage.file(id, name);
        if (!existsSync(p)) continue;
        const { size } = await fs.stat(p);
        await fs.rm(p); // in use (being played): throws, and the next round tries again
        freed += size;
      }
      return freed;
    });
  }

  /** Go through all recordings (at start, every few minutes, and when the setting is turned on). */
  sweep() {
    if (!this.enabled()) return Promise.resolve();
    this.sweeping ||= (async () => {
      let count = 0;
      let bytes = 0;
      for (const r of await this.storage.list()) {
        if (!this.enabled()) break;
        const freed = await this.offload(r.id).catch((err) => {
          console.warn(`[cloud ${r.id}] kept on this computer for now:`, err.cause?.code || err.code || err.message);
          return 0;
        });
        if (freed) {
          count += 1;
          bytes += freed;
        }
      }
      if (count) console.log(`Cloud only: ${count} recording(s) removed from this computer, ${(bytes / 2 ** 20).toFixed(1)} MB`);
    })().finally(() => (this.sweeping = null));
    return this.sweeping;
  }
}
