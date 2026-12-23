// S3-compatible storage (Backblaze B2, Cloudflare R2, Wasabi, MinIO, AWS S3): where share links
// live. Setup is a public bucket and an access key, nothing else.
//
// The bucket holds everything a share link needs, so there is no separate player to host:
//   p/…              the share player (uploaded by BugSnap, refreshed after updates)
//   <slug>           a tiny page that forwards to p/index.html?id=<slug> (the short share link)
//   d/<slug>/m.json  the manifest (details, steps, logs)
//   d/<slug>/<media> the video (webm) or screenshot (png), a new name per version
// Player, data and video share one address, so the bucket needs no CORS rules.
//
// Requests are signed with AWS Signature V4 using plain fetch: no SDK.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { playerFiles } from './player-build.js';

const MANIFEST_VERSION = 1;
const PART_BYTES = 16 * 1024 * 1024; // multipart piece size (S3 needs at least 5 MiB)
const SINGLE_MAX = 32 * 1024 * 1024; // up to this size a file goes up in one request
const SLUG = /^[a-z0-9]{22}$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const EMPTY_HASH = sha256('');

export class S3Error extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** RFC 3986 encoding, as Signature V4 wants it ( !'()* encoded too). */
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encPath = (p) => p.split('/').map(enc).join('/');

/**
 * Sign a request with AWS Signature V4. Returns the headers to send (host is set by fetch).
 * Exported for the tests, which check it against the AWS CLI's own signatures.
 */
export function signV4({ method, url, headers = {}, body, region, accessKeyId, secretAccessKey, service = 's3', now = new Date() }) {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = headers['x-amz-content-sha256'] || (body ? sha256(body) : EMPTY_HASH);
  const all = { ...lower(headers), host: u.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(all[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...u.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  // The path is already encoded in the URL (see objectUrl): use it as it is.
  const canonical = [method, u.pathname || '/', query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let key = hmac(`AWS4${secretAccessKey}`, day);
  for (const part of [region, service, 'aws4_request']) key = hmac(key, part);
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  const out = { ...headers, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
  out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

function lower(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

/** Region from a well-known endpoint (s3.us-west-004.backblazeb2.com → us-west-004). */
export function regionOf(endpoint) {
  let host = '';
  try {
    host = new URL(endpoint).host;
  } catch {
    return 'us-east-1';
  }
  if (/\.r2\.cloudflarestorage\.com$/.test(host)) return 'auto';
  const m = /^s3[.-]([a-z0-9-]+)\.(?:backblazeb2|amazonaws|wasabisys)\.com$/.exec(host);
  return m && m[1] !== 'external-1' ? m[1] : 'us-east-1';
}

/** Where anyone can read the bucket's files, when the provider has a standard address for it. */
export function guessPublicUrl(endpoint, bucket) {
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    return '';
  }
  if (!bucket) return '';
  // Cloudflare R2's S3 address is never public: it needs an r2.dev address or your own domain.
  if (/\.r2\.cloudflarestorage\.com$/.test(u.host)) return '';
  // One address per bucket (its own origin) where the name allows it, else the shared one.
  if (u.protocol === 'https:' && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) && /\.(backblazeb2|amazonaws|wasabisys)\.com$/.test(u.host)) {
    return `https://${bucket}.${u.host}`;
  }
  return `${u.origin}/${encodeURIComponent(bucket)}`;
}

/** A random link name: 22 lowercase letters and digits (~113 bits), so links can't be guessed. */
function newSlug() {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (const b of crypto.randomBytes(22)) s += abc[b % 36];
  return s;
}

/** The page at <slug>: forwards to the player, keeping ?t= and #tab. */
function forwardPage(slug) {
  const target = `p/index.html?id=${slug}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>BugSnap</title>
<meta http-equiv="refresh" content="0;url=${target}">
<script>location.replace(${JSON.stringify(target)} + (location.search ? '&' + location.search.slice(1) : '') + location.hash);</script>
</head><body></body></html>`;
}

export class S3Store {
  constructor({ dataDir }) {
    this.stateFile = path.join(dataDir, 's3.json');
    this.settings = { endpoint: '', region: '', bucket: '', accessKeyId: '', secretAccessKey: '', publicUrl: '' };
    this.saved = {}; // { playerHash, checkedAt, checkMessage }
    this.shareBodies = false;
    this.playerSync = null;
  }

  /** Called with the values from the setup page whenever they change. */
  configure({ endpoint, region, bucket, accessKeyId, secretAccessKey, publicUrl }) {
    const next = {
      endpoint: (endpoint || '').replace(/\/+$/, ''),
      region: region || '',
      bucket: bucket || '',
      accessKeyId: accessKeyId || '',
      secretAccessKey: secretAccessKey || '',
      publicUrl: (publicUrl || '').replace(/\/+$/, ''),
    };
    const changed = JSON.stringify(next) !== JSON.stringify(this.settings);
    this.settings = next;
    return changed;
  }

  get region() {
    return this.settings.region || regionOf(this.settings.endpoint);
  }

  get publicBase() {
    return this.settings.publicUrl || guessPublicUrl(this.settings.endpoint, this.settings.bucket);
  }

  get configured() {
    const s = this.settings;
    return Boolean(s.endpoint && s.bucket && s.accessKeyId && s.secretAccessKey && this.publicBase);
  }

  /** Links can be made. */
  get connected() {
    return this.configured;
  }

  /** The player lives in the bucket, so links open on the bucket's own address. */
  get viewerUrl() {
    return this.publicBase;
  }

  status() {
    return {
      provider: 's3',
      configured: this.configured,
      connected: this.connected,
      email: null,
      bucket: this.settings.bucket || null,
      endpoint: this.settings.endpoint || null,
      folderName: this.settings.bucket || '',
      viewerUrl: this.publicBase || null,
    };
  }

  async load() {
    try {
      this.saved = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
    } catch {
      this.saved = {};
    }
  }

  async save() {
    const tmp = `${this.stateFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.saved, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.stateFile);
  }

  // ------------------------------------------------------------ requests

  objectUrl(key, query = '') {
    return `${this.settings.endpoint}/${enc(this.settings.bucket)}/${encPath(key)}${query ? `?${query}` : ''}`;
  }

  publicUrlFor(key) {
    return `${this.publicBase}/${encPath(key)}`;
  }

  /** Signed fetch with retries on network errors, rate limits and server errors. */
  async request(method, url, { body, headers = {} } = {}, attempts = 5) {
    for (let i = 1; ; i++) {
      const signed = signV4({ method, url, headers, body, region: this.region, accessKeyId: this.settings.accessKeyId, secretAccessKey: this.settings.secretAccessKey });
      let res;
      try {
        res = await fetch(url, { method, body, headers: signed, signal: AbortSignal.timeout(120_000) });
      } catch (err) {
        if (i >= attempts) throw new S3Error(`Can't reach the storage (${this.hostName()}): ${err.cause?.code || err.message}`, 503);
        await sleep(500 * 2 ** i);
        continue;
      }
      if ((res.status === 429 || res.status === 503 || res.status >= 500) && i < attempts) {
        await res.arrayBuffer().catch(() => {});
        await sleep(500 * 2 ** i + Math.random() * 300);
        continue;
      }
      return res;
    }
  }

  hostName() {
    try {
      return new URL(this.settings.endpoint).host;
    } catch {
      return this.settings.endpoint || 'no address';
    }
  }

  /** A readable message from an S3 error answer. */
  async fail(res, what) {
    const text = await res.text().catch(() => '');
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] || '';
    const msg = /<Message>([^<]+)<\/Message>/.exec(text)?.[1] || '';
    return new S3Error(explain(code, msg, res.status, what, this.settings.bucket), res.status);
  }

  async put(key, body, contentType, cacheControl = 'no-cache') {
    const res = await this.request('PUT', this.objectUrl(key), { body, headers: { 'content-type': contentType, 'cache-control': cacheControl } });
    if (!res.ok) throw await this.fail(res, 'upload');
    await res.arrayBuffer().catch(() => {});
  }

  /** Upload a file on disk: one request when small, else multipart in 16 MiB pieces. */
  async putFile(key, filePath, contentType, cacheControl) {
    const size = (await fs.stat(filePath)).size;
    if (size <= SINGLE_MAX) return this.put(key, await fs.readFile(filePath), contentType, cacheControl);
    const init = await this.request('POST', this.objectUrl(key, 'uploads='), { headers: { 'content-type': contentType, 'cache-control': cacheControl } });
    if (!init.ok) throw await this.fail(init, 'upload');
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await init.text())?.[1];
    if (!uploadId) throw new S3Error('The storage did not start the upload.', 502);
    const handle = await fs.open(filePath, 'r');
    try {
      const parts = [];
      for (let offset = 0, n = 1; offset < size; offset += PART_BYTES, n++) {
        const len = Math.min(PART_BYTES, size - offset);
        const piece = Buffer.alloc(len);
        await handle.read(piece, 0, len, offset);
        const res = await this.request('PUT', this.objectUrl(key, `partNumber=${n}&uploadId=${enc(uploadId)}`), { body: piece });
        if (!res.ok) throw await this.fail(res, 'upload');
        await res.arrayBuffer().catch(() => {});
        parts.push(`<Part><PartNumber>${n}</PartNumber><ETag>${res.headers.get('etag')}</ETag></Part>`);
      }
      const xml = `<CompleteMultipartUpload>${parts.join('')}</CompleteMultipartUpload>`;
      const done = await this.request('POST', this.objectUrl(key, `uploadId=${enc(uploadId)}`), { body: xml, headers: { 'content-type': 'application/xml' } });
      const text = await done.text();
      // S3 may answer 200 with an error inside.
      if (!done.ok || /<Error>/.test(text)) throw new S3Error(`Upload could not be finished: ${/<Message>([^<]+)/.exec(text)?.[1] || done.status}`, 502);
    } catch (err) {
      await this.request('DELETE', this.objectUrl(key, `uploadId=${enc(uploadId)}`)).then((r) => r.arrayBuffer()).catch(() => {});
      throw err;
    } finally {
      await handle.close();
    }
  }

  async remove(keys) {
    for (const key of keys.filter(Boolean)) {
      const res = await this.request('DELETE', this.objectUrl(key));
      if (!res.ok && res.status !== 404) throw await this.fail(res, 'delete');
      await res.arrayBuffer().catch(() => {});
    }
  }

  async exists(key) {
    const res = await this.request('HEAD', this.objectUrl(key));
    return res.ok;
  }

  // ------------------------------------------------------------ the player in the bucket

  /** Upload the share player into p/ when it is missing or BugSnap was updated. */
  syncPlayer({ force = false } = {}) {
    if (!this.configured) return Promise.resolve();
    if (this.playerSync) return this.playerSync;
    this.playerSync = (async () => {
      const files = await playerFiles({ storageUrl: this.publicBase, linkBase: this.publicBase });
      const hash = sha256(JSON.stringify([this.publicBase, ...files.map((f) => [f.name, sha256(f.body)])]));
      if (!force && this.saved.playerHash === hash) return;
      for (const f of files) await this.put(`p/${f.name}`, f.body, f.type, f.name === 'index.html' ? 'no-cache' : 'public, max-age=300');
      this.saved.playerHash = hash;
      await this.save();
      console.log(`S3: share player uploaded to ${this.publicBase}/p/`);
    })().finally(() => (this.playerSync = null));
    return this.playerSync;
  }

  // ------------------------------------------------------------ links

  shareUrlFor(slug) {
    return `${this.publicBase}/${slug}`;
  }

  /** Reserve the link as soon as a capture starts: the page says "uploading" until it is there. */
  async reserve(record) {
    await this.syncPlayer();
    const slug = newSlug();
    const placeholder = {
      app: 'bugsnap',
      version: MANIFEST_VERSION,
      status: 'processing',
      record: { id: record.id, createdAt: record.createdAt, meta: { title: record.meta?.title, reporter: record.meta?.reporter } },
      video: {},
    };
    await this.put(`d/${slug}/m.json`, JSON.stringify(placeholder), 'application/json');
    await this.put(slug, forwardPage(slug), 'text/html; charset=utf-8');
    return { backend: 's3', manifestId: slug, videoId: null, shareUrl: this.shareUrlFor(slug) };
  }

  /** What the share player reads: the record, its events and where its media is in the bucket. */
  async buildManifest({ record, events, videoId, posterPath }) {
    // Left out of share links: upload bookkeeping, and details only you need (which GitHub issues
    // were made from it, which folder it sits in).
    const { chunks, processing, drive, github, folderId, ...publicRecord } = record;
    // Setting: leave request and response bodies (which can hold real user data) out of share links.
    const bodiesHidden = !this.shareBodies;
    if (bodiesHidden && Array.isArray(events)) {
      events = events.map((e) => (e?.type === 'network' && (e.requestBody || e.responseBody) ? { ...e, requestBody: undefined, responseBody: undefined } : e));
    }
    let posterData = null;
    if (posterPath) {
      // Inline the small thumbnail so the player shows it without another request.
      const jpg = await fs.readFile(posterPath).catch(() => null);
      if (jpg && jpg.length < 200_000) posterData = `data:image/jpeg;base64,${jpg.toString('base64')}`;
    }
    return {
      app: 'bugsnap',
      version: MANIFEST_VERSION,
      status: 'ready',
      record: { ...publicRecord, status: 'ready', hasPoster: Boolean(posterData) },
      events,
      video: { id: videoId, mimeType: record.type === 'screenshot' ? 'image/png' : 'video/webm' },
      posterData,
      ...(bodiesHidden ? { bodiesHidden: true } : {}),
    };
  }

  /** Upload a recording (into its reserved link when it has one). */
  async publish({ record, events, videoPath, posterPath, reserved }) {
    const own = reserved?.backend === 's3' && SLUG.test(reserved?.manifestId || '');
    // Sharing turned off: nothing goes up until it is turned on again.
    if (own && reserved.unshared) {
      const { backend, manifestId, videoId, shareUrl, imageUrl } = reserved;
      return { backend, manifestId, videoId, shareUrl, imageUrl, uploadedAt: reserved.uploadedAt };
    }
    await this.syncPlayer();
    const slug = own ? reserved.manifestId : newSlug();
    const isShot = record.type === 'screenshot';
    const oldKey = own ? reserved.videoId : null;
    // Screenshots change when edited and trims replace the video: a new name each time, so no
    // browser or CDN keeps showing an old copy. Otherwise the uploaded file is kept.
    let videoKey = oldKey;
    const fresh = isShot || reserved?.needsVideo || !oldKey || !(await this.exists(oldKey));
    if (fresh) {
      videoKey = `d/${slug}/${isShot ? 'image' : 'video'}-${Date.now().toString(36)}.${isShot ? 'png' : 'webm'}`;
      await this.putFile(videoKey, videoPath, isShot ? 'image/png' : 'video/webm', 'public, max-age=31536000, immutable');
    }
    const manifest = await this.buildManifest({ record, events, videoId: videoKey, posterPath });
    await this.put(`d/${slug}/m.json`, JSON.stringify(manifest), 'application/json');
    // A link never reserved, or whose page went missing, gets its page.
    if (!own || !(await this.exists(slug))) await this.put(slug, forwardPage(slug), 'text/html; charset=utf-8');
    // An old video goes. Old screenshot versions stay: GitHub issues may show them already.
    if (fresh && !isShot && oldKey && oldKey !== videoKey) await this.remove([oldKey]).catch(() => {});
    return {
      backend: 's3',
      manifestId: slug,
      videoId: videoKey,
      imageUrl: isShot ? this.publicUrlFor(videoKey) : undefined,
      shareUrl: own && reserved.shareUrl ? reserved.shareUrl : this.shareUrlFor(slug),
      uploadedAt: new Date().toISOString(),
    };
  }

  /** Re-publish the manifest after the title, description or notes changed. */
  async refreshManifest({ record, events, posterPath }) {
    const { manifestId, videoId } = record.drive || {};
    if (!manifestId || !videoId) throw new S3Error('Not uploaded yet', 409);
    if (record.drive.unshared) return;
    const manifest = await this.buildManifest({ record, events, videoId, posterPath });
    await this.put(`d/${manifestId}/m.json`, JSON.stringify(manifest), 'application/json');
  }

  /** Delete a recording's files: [slug, videoKey] pairs, as stored in record.drive. */
  async deleteFiles(ids) {
    const keys = [];
    for (const id of ids.filter(Boolean)) {
      if (SLUG.test(id)) keys.push(id, `d/${id}/m.json`);
      else if (id.startsWith('d/')) keys.push(id);
    }
    await this.remove(keys);
  }

  /** Turn a link off: its page and details go; the link says "no longer shared". */
  async unshare(ids) {
    const keys = [];
    for (const id of ids.filter(Boolean)) {
      if (SLUG.test(id)) keys.push(`d/${id}/m.json`);
      else if (id.startsWith('d/')) keys.push(id);
    }
    await this.remove(keys);
  }

  /**
   * Check everything a share link needs: the key may write, delete and read, and the public
   * address serves files to anyone (and pages as pages). Returns { ok, message }.
   */
  async test() {
    if (!this.settings.endpoint || !this.settings.bucket || !this.settings.accessKeyId || !this.settings.secretAccessKey) {
      return { ok: false, message: 'Fill in the endpoint, bucket, key ID and secret key first.' };
    }
    if (!this.publicBase) return { ok: false, message: 'Add the public address of the bucket (Cloudflare R2: the r2.dev address or your own domain).' };
    const key = `bugsnap-check-${newSlug().slice(0, 8)}.html`;
    const marker = `bugsnap-${Date.now()}`;
    try {
      await this.put(key, `<!doctype html><title>${marker}</title>`, 'text/html; charset=utf-8');
    } catch (err) {
      return { ok: false, message: err.message };
    }
    try {
      let res;
      try {
        res = await fetch(this.publicUrlFor(key), { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      } catch (err) {
        return { ok: false, message: `Uploading works, but the public address can't be reached: ${this.publicBase} (${err.cause?.code || err.message}).` };
      }
      const text = await res.text().catch(() => '');
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: 'Uploading works, but files are not public. Make the bucket public (Backblaze: Bucket Settings, Files in Bucket are: Public).' };
      }
      if (!res.ok || !text.includes(marker)) {
        return { ok: false, message: `Uploading works, but ${this.publicBase} doesn't show the file (answer ${res.status}). Check the public address.` };
      }
      const type = res.headers.get('content-type') || '';
      if (!/text\/html/i.test(type)) {
        return { ok: false, message: `Files are public, but this storage serves web pages as "${type || 'unknown'}", so the share player can't open from it.` };
      }
    } finally {
      await this.remove([key]).catch(() => {});
    }
    try {
      await this.syncPlayer({ force: true });
    } catch (err) {
      return { ok: false, message: `The check passed, but the share player could not be uploaded: ${err.message}` };
    }
    return { ok: true, message: `Ready. Share links open at ${this.publicBase}/…` };
  }
}

function explain(code, msg, status, what, bucket) {
  if (code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch' || status === 401) return 'The key ID or secret key is wrong. Copy both again (the secret is shown only once when the key is made).';
  if (code === 'NoSuchBucket') return `There is no bucket called "${bucket}" at this endpoint. Check the name and the endpoint.`;
  if (code === 'AccessDenied' || status === 403) return `This key isn't allowed to ${what} files in "${bucket}". Give the key read and write access to this bucket.`;
  if (code === 'AuthorizationHeaderMalformed' || code === 'InvalidRegion') return 'The region does not match the endpoint. Leave the region empty, or copy it from the endpoint.';
  return `Storage ${what} failed: ${msg || code || `HTTP ${status}`}`;
}
