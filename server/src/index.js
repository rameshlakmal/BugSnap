import { redactEvents, redactMeta } from './redact.js';
import { Jobs, publicJob } from './jobs.js';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { config } from './config.js';
import { newId, ID_PATTERN } from './ids.js';
import { LocalStorage, countEvents } from './storage/local.js';
import { processVideo, makeImagePoster, trimVideo, extractFrame, run as runFfmpeg, videoColorRange, toNormalRange, probeImport, importVideo } from './media.js';
import { cleanLink, previewLink, saveVideo, ImportError } from './importer.js';
import { PhoneManager } from './phone/index.js';
import { S3Store } from './s3.js';
import { CloudOnly, cloudUrl } from './cloud-only.js';
import { ReportWriter, reportContext } from './ai.js';
import { GitHub, splitReport } from './github.js';
import { Auth } from './auth.js';
import { SetupStore } from './setup.js';
import { Integrations } from './integrations.js';
import { Updater, installedVersion, restartSoon } from './update.js';
import { cleanNotes, trimNotes } from './notes.js';
import { cleanTest, cleanRun, runComment, MAX_RUNS, RUN_ID } from './replay.js';

const storage = new LocalStorage(config.dataDir, { maxRecordingBytes: config.maxRecordingBytes });
await storage.init();
// Share links live in an S3-compatible bucket you own (Backblaze B2, Cloudflare R2…).
const s3 = new S3Store({ dataDir: config.dataDir });
await s3.load();
// With "Only this computer" there is nowhere to share to: links stay local.
const NO_STORE = {
  connected: false,
  configured: false,
  status: () => ({ provider: 'local', configured: false, connected: false, email: null, bucket: null, endpoint: null, folderName: '', viewerUrl: null }),
};
/** Where share links go: the bucket when S3 is chosen on the setup page, otherwise nowhere. */
const activeStore = () => (setup.saved.storage === 's3' ? s3 : NO_STORE);
/** Where a recording's link lives. (Links from the old Google Drive sharing are cleared at start.) */
const storeOf = () => activeStore();
// "drive" below means the active store: the bucket, or NO_STORE. (The name stays from when
// recordings could also go to Google Drive; record.drive and /api/drive keep it for old data.)
const drive = new Proxy(
  {},
  {
    get(_, key) {
      const store = activeStore();
      const value = store[key];
      return typeof value === 'function' ? value.bind(store) : value;
    },
    set(_, key, value) {
      if (key === 'shareBodies') s3.shareBodies = value;
      return true;
    },
  },
);
// The setup page (/setup) holds where recordings go and your bucket's details.
const setup = new SetupStore({ dataDir: config.dataDir });
await setup.load();
await setup.startCloudOnly();
function applySetup() {
  s3.configure(setup.s3Settings());
  if (setup.saved.storage === 's3' && s3.configured) s3.syncPlayer().catch((err) => console.error('S3: could not upload the share player:', err.message));
  // Request and response bodies stay out of share links unless you turn them on in Settings.
  drive.shareBodies = setup.saved.shareBodies === true;
}
applySetup();
const writer = new ReportWriter({ command: config.claudePath, model: config.aiModel, dataDir: config.dataDir, envApiKey: config.anthropicApiKey });
await writer.load();
// Check Claude Code now (starting it takes ~1 s), so the first report or settings page doesn't wait.
if (writer.prefs?.provider === 'claude-code') writer.cliStatus().catch(() => {});
const github = new GitHub({ dataDir: config.dataDir, envToken: config.githubToken });
await github.load();
github.warm();
const integrations = new Integrations({ dataDir: config.dataDir });
await integrations.load();
const auth = new Auth({ dataDir: config.dataDir, required: config.requireLogin, legacyToken: config.uploadToken });
await auth.load();

const app = express();
app.disable('x-powered-by');

// Who may call this server from a browser. A website you visit can send requests to
// http://localhost:4800 too, and they arrive from 127.0.0.1 like your own, so the address alone
// proves nothing. Only BugSnap's own pages (this origin) and the browser extension
// (chrome-extension://) get in; everything else with an Origin header is refused.
const loopbackBind = ['127.0.0.1', '::1', 'localhost'].includes(config.host);
const ownHosts = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`, `[::1]:${config.port}`]);
try {
  ownHosts.add(new URL(config.publicBaseUrl).host);
} catch {
  /* bad PUBLIC_BASE_URL: the defaults still work */
}
for (const h of (process.env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean)) ownHosts.add(h);
const extensionOrigin = (o) => /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(o);
const ownOrigin = (o, req) => {
  try {
    return new URL(o).host === req.get('host') && ownHosts.has(req.get('host'));
  } catch {
    return false;
  }
};
app.use((req, res, next) => {
  // DNS rebinding: a site whose name points at 127.0.0.1 still sends its own name as Host.
  if (loopbackBind && !ownHosts.has(String(req.get('host') || '').toLowerCase())) return res.status(403).type('text').send('Unknown host');
  const origin = req.get('origin');
  const safe = req.method === 'GET' || req.method === 'HEAD';
  if (origin && !extensionOrigin(origin) && !ownOrigin(origin, req) && (!safe || req.path.startsWith('/api'))) {
    return res.status(403).json({ error: 'Requests from other websites are not allowed' });
  }
  if (origin && extensionOrigin(origin) && req.path.startsWith('/api')) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-Upload-Token');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});
// Pages of this server can't be framed by other sites (clickjacking), and don't leak their URL.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  // ?embed= views sit inside the extension's capture dialog, which itself sits on the page you
  // were testing, so every site is an ancestor there. They need a recording's unguessable id.
  if (!('embed' in req.query)) res.set('Content-Security-Policy', "frame-ancestors 'self' chrome-extension: moz-extension:");
  next();
});

// ---------------------------------------------------------------- sign-in (hosted server)

// Behind a reverse proxy (Caddy) on the same machine: trust its X-Forwarded-* headers only.
app.set('trust proxy', 'loopback');

app.get('/healthz', (req, res) => res.type('text').send('ok'));

// What the login page itself needs before anyone is signed in.
const OPEN_PATHS = /^\/(login|logout|tokens\.css|logo\.svg|favicon-32\.png|favicon-16\.png|favicon\.ico|theme\.js|apple-touch-icon\.png|site\.webmanifest|fonts\/[\w.-]+)$/;

// Who is asking: the extension sends a personal access key; browsers use the session cookie.
app.use((req, res, next) => {
  req.user = auth.userForKey(req.get('X-Upload-Token')) || auth.userForCookie(req.get('Cookie'));
  if (!auth.enabled || req.user || req.method === 'OPTIONS' || OPEN_PATHS.test(req.path)) return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
    return res.status(401).json({ error: auth.users.length ? 'Sign in required. Add your access key in BugSnap Settings → Server.' : 'No users yet. On the server run: npm run user add <name>' });
  }
  res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
});

const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function loginPage({ next = '/', error = '', name = '' } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex" />
<title>Sign in · BugSnap</title><link rel="icon" href="/logo.svg?v=4" type="image/svg+xml" /><script src="/theme.js"></script><link rel="stylesheet" href="/tokens.css" />
<style>
body { min-height: 100dvh; display: grid; place-items: center; padding: 24px; }
.box { width: min(380px, 100%); padding: 28px; display: grid; gap: 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 18px; box-shadow: var(--shadow-md); animation: rise-in .25s var(--ease); }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; }
.brand img { width: 32px; height: 32px; }
h1 { margin: 6px 0 0; font-size: 19px; } p { margin: 0; color: var(--muted); font-size: 14px; }
label { display: grid; gap: 6px; font-size: 13px; font-weight: 600; }
input { font: 400 14px/1.4 var(--font); height: 42px; padding: 0 12px; border-radius: var(--r-field); border: 1px solid var(--border-strong); background: var(--surface); color: var(--text); }
input:focus { outline: none; border-color: var(--text); box-shadow: var(--ring); }
.err { padding: 10px 12px; border-radius: var(--r-field); background: var(--live-soft); color: var(--live); font-size: 13px; }
.btn { height: 42px; justify-content: center; }
</style></head>
<body><form class="box" method="post" action="/login">
<div class="brand"><img src="/logo.svg?v=4" alt="" />BugSnap</div>
<h1>Sign in</h1><p>Use the name and password your BugSnap server was set up with.</p>
${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ''}
<input type="hidden" name="next" value="${escapeHtml(next)}" />
<label>Name<input name="name" autocomplete="username" required value="${escapeHtml(name)}" autofocus /></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required /></label>
<button class="btn primary" type="submit">Sign in</button>
</form></body></html>`;
}

app.get('/login', (req, res) => {
  if (req.user) return res.redirect(302, safeNext(req.query.next));
  res.set('Cache-Control', 'no-store').type('html').send(loginPage({ next: safeNext(req.query.next) }));
});

app.post('/login', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
  const ip = req.ip;
  const next = safeNext(req.body?.next);
  const name = String(req.body?.name || '').slice(0, 60);
  res.set('Cache-Control', 'no-store');
  if (auth.blocked(ip)) return res.status(429).type('html').send(loginPage({ next, name, error: 'Too many tries. Wait 15 minutes and try again.' }));
  const user = await auth.checkPassword(name, String(req.body?.password || '').slice(0, 200));
  if (!user) {
    auth.failed(ip);
    return res.status(401).type('html').send(loginPage({ next, name, error: 'That name and password do not match.' }));
  }
  auth.succeeded(ip);
  res.set('Set-Cookie', auth.cookie(auth.sessionValue(user), req.secure)).redirect(303, next);
});

app.get('/logout', (req, res) => {
  res.set('Set-Cookie', auth.cookie('', req.secure, 0)).redirect(302, '/login');
});

function requireUploadToken(req, res, next) {
  if (req.user) return next();
  if (!config.uploadToken) return next();
  if (req.get('X-Upload-Token') === config.uploadToken) return next();
  res.status(401).json({ error: 'Invalid upload token' });
}

// Publishing and other owner-only actions: only this computer may use them.
function localOnly(req, res, next) {
  if (req.user) return next();
  if (auth.enabled) return res.status(403).json({ error: 'Sign in required' });
  const ip = req.socket.remoteAddress || '';
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return next();
  res.status(403).json({ error: 'Only available on the computer running the server' });
}

// Server-wide settings and connected accounts (storage, AI keys, GitHub, Jira…): on a hosted
// server only an admin may change them (the first person added; npm run user admin <name>).
function adminOnly(req, res, next) {
  if (req.user) {
    const legacySoleUser = req.user.name === 'upload-token' && !auth.users.length;
    if (legacySoleUser || auth.isAdmin(req.user)) return next();
    return res.status(403).json({ error: 'Only an admin can change this. Ask the person who runs this BugSnap server.' });
  }
  return localOnly(req, res, next);
}

/** Edits and deletes: this computer, or anyone with the upload token. */
function localOrToken(req, res, next) {
  if (req.user) return next();
  if (auth.enabled) return res.status(403).json({ error: 'Sign in required' });
  const ip = req.socket.remoteAddress || '';
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return next();
  if (config.uploadToken && req.get('X-Upload-Token') === config.uploadToken) return next();
  res.status(403).json({ error: 'Not allowed' });
}

// Reading the unannotated original: this computer, or the upload token.
const uploaderOrLocalRead = (req, res, next) =>
  req.user ? next() : config.uploadToken && req.get('X-Upload-Token') === config.uploadToken ? next() : localOnly(req, res, next);

app.param('id', (req, res, next, id) => {
  if (!ID_PATTERN.test(id)) return res.status(404).json({ error: 'Recording not found' });
  next();
});

const viewerUrl = (id) => `${config.publicBaseUrl}/r/${id}`;

// Metadata partly comes from arbitrary web pages: keep it plain JSON and cap its size.
function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const json = JSON.stringify(meta);
  return json.length > 200_000 ? {} : redactMeta(JSON.parse(json));
}

// ---------------------------------------------------------------- folders (projects)
// Recordings and screenshots can sit in one folder each (record.folderId). New captures go to the
// folder last chosen in the create dialog. Deleting a folder never deletes what was in it.

const FOLDERS_FILE = path.join(config.dataDir, 'folders.json');
const FOLDER_COLORS = ['#e5484d', '#2f81f7', '#2da44e', '#d4a72c', '#8250df', '#e16f24', '#db61a2', '#0f766e'];
let folders = { list: [], lastUsed: null };
try {
  folders = { list: [], lastUsed: null, ...JSON.parse(await fsp.readFile(FOLDERS_FILE, 'utf8')) };
} catch {
  /* no folders yet */
}
const saveFolders = () => fsp.writeFile(FOLDERS_FILE, JSON.stringify(folders, null, 2));
const folderOf = (id) => folders.list.find((f) => f.id === id) || null;
const cleanFolderName = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 60) : '');

app.get('/api/folders', async (req, res, next) => {
  try {
    const counts = {};
    for (const r of await storage.list()) if (r.folderId) counts[r.folderId] = (counts[r.folderId] || 0) + 1;
    res.json({ folders: folders.list.map((f) => ({ ...f, count: counts[f.id] || 0 })), lastUsed: folderOf(folders.lastUsed) ? folders.lastUsed : null });
  } catch (err) {
    next(err);
  }
});

app.post('/api/folders', localOrToken, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const name = cleanFolderName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Give the folder a name' });
    if (folders.list.some((f) => f.name.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: `There is already a folder called "${name}"` });
    const folder = { id: newId(), name, color: FOLDER_COLORS[folders.list.length % FOLDER_COLORS.length], createdAt: new Date().toISOString() };
    folders.list.push(folder);
    await saveFolders();
    res.status(201).json({ ...folder, count: 0 });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/folders/:id', localOrToken, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const folder = folderOf(req.params.id);
    if (!folder) return res.status(404).json({ error: 'Folder not found' });
    const name = cleanFolderName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Give the folder a name' });
    if (folders.list.some((f) => f !== folder && f.name.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: `There is already a folder called "${name}"` });
    folder.name = name;
    await saveFolders();
    res.json(folder);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/folders/:id', localOrToken, async (req, res, next) => {
  try {
    const folder = folderOf(req.params.id);
    if (!folder) return res.status(404).json({ error: 'Folder not found' });
    // What was inside stays, just without a folder.
    for (const r of await storage.list()) if (r.folderId === folder.id) await storage.updateWith(r.id, (x) => delete x.folderId);
    folders.list = folders.list.filter((f) => f !== folder);
    if (folders.lastUsed === folder.id) folders.lastUsed = null;
    await saveFolders();
    res.sendStatus(204);
  } catch (err) {
    next(err);
  }
});

// Move recordings into a folder (folderId null = no folder). remember: new captures go there too.
app.post('/api/folders/move', localOrToken, express.json({ limit: '64kb' }), async (req, res, next) => {
  try {
    const folderId = req.body?.folderId || null;
    if (folderId && !folderOf(folderId)) return res.status(404).json({ error: 'Folder not found' });
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((x) => ID_PATTERN.test(String(x))).slice(0, 500);
    let moved = 0;
    for (const id of ids) {
      const ok = await storage
        .updateWith(id, (r) => {
          if (folderId) r.folderId = folderId;
          else delete r.folderId;
        })
        .then(() => true, () => false);
      if (ok) moved += 1;
    }
    if (req.body?.remember) {
      folders.lastUsed = folderId;
      await saveFolders();
    }
    res.json({ moved, folderId });
  } catch (err) {
    next(err);
  }
});

app.post('/api/recordings', requireUploadToken, express.json({ limit: '1mb' }), async (req, res, next) => {
  try {
    const id = newId();
    let record = await storage.create(id, withSourceUrl(sanitizeMeta(req.body?.meta), req.body?.meta));
    // Straight into the folder last used for captures.
    if (folderOf(folders.lastUsed)) record = await storage.updateWith(id, (r) => (r.folderId = folders.lastUsed));
    res.status(201).json({ id, viewerUrl: viewerUrl(id) });
    // Reserve the public link in the background so recording starts without waiting on the bucket.
    if (drive.connected) reserveDriveLink(record || (await storage.get(id)));
  } catch (err) {
    next(err);
  }
});

app.put(
  '/api/recordings/:id/chunks/:index',
  requireUploadToken,
  express.raw({ type: () => true, limit: config.maxChunkBytes }),
  async (req, res, next) => {
    try {
      const index = Number(req.params.index);
      if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: 'Bad chunk index' });
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'Empty chunk' });
      const record = await storage.appendChunk(req.params.id, index, req.body);
      res.json({ received: record.chunks });
    } catch (err) {
      next(err);
    }
  },
);

app.post('/api/recordings/:id/finalize', requireUploadToken, express.json({ limit: '50mb' }), async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    await storage.finalize(id, {
      events: redactEvents(Array.isArray(body.events) ? body.events : []),
      pauses: Array.isArray(body.pauses)
        ? body.pauses.filter((p) => Number.isFinite(p?.start) && Number.isFinite(p?.end) && p.end >= p.start).map((p) => ({ start: p.start, end: p.end }))
        : [],
      startedAt: Number(body.startedAt) || null,
      endedAt: Number(body.endedAt) || null,
      durationMs: Number(body.durationMs) || null,
      mimeType: typeof body.mimeType === 'string' ? body.mimeType : 'video/webm',
      env: sanitizeMeta(body.env),
    });
    if (drive.connected) await patchDrive(id, { status: 'pending' });
    res.json({ id, viewerUrl: viewerUrl(id) });
    processInBackground(id);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- from a customer's link or file
// A bug from something a customer sent. A link (a video on Loom, Drive, YouTube, an image…) is the
// attachment as it is: a "link" record, shown as a card with the page's title and preview picture,
// and never copied to your storage. A video file dropped in becomes a recording, converted to
// WebM in the background.

const MAX_IMPORT_BYTES = Math.min(config.maxRecordingBytes, 1024 * 2 ** 20);
// Tests fetch from a local server; real use never opens this computer or the local network.
const importOpts = { allowPrivate: process.env.BUGSNAP_IMPORT_ALLOW_PRIVATE === '1' };

/** meta.sourceUrl as the person gave it (an http(s) link), after the meta's secrets were hidden. */
function withSourceUrl(clean, raw) {
  try {
    if (typeof raw?.sourceUrl === 'string') clean.sourceUrl = cleanLink(raw.sourceUrl).slice(0, 2000);
  } catch {
    delete clean.sourceUrl;
  }
  return clean;
}

async function newImportRecord(meta) {
  const id = newId();
  let record = await storage.create(id, withSourceUrl(sanitizeMeta(meta), meta));
  if (folderOf(folders.lastUsed)) record = await storage.updateWith(id, (r) => (r.folderId = folders.lastUsed));
  if (drive.connected) reserveDriveLink(record || (await storage.get(id)));
  return id;
}

/** A downloaded or uploaded file: check it is a video, then convert it in the background. */
async function startImport(id, src) {
  const probe = await probeImport(config.ffmpegPath, src);
  if (!probe.format || !probe.hasVideo) throw new ImportError("That file isn't a video BugSnap can open. Try an MP4, MOV or WebM.", 415);
  const now = Date.now();
  await storage.finalize(id, { events: [], pauses: [], startedAt: now, endedAt: now + (probe.durationMs || 0), durationMs: probe.durationMs, mimeType: 'video/webm', env: {} });
  if (drive.connected) await patchDrive(id, { status: 'pending' });
  (async () => {
    try {
      await importVideo({ ffmpegPath: config.ffmpegPath, inPath: src, outPath: storage.file(id, 'video.raw.webm'), format: probe.format, hasAudio: probe.hasAudio });
    } catch (err) {
      console.error(`[import ${id}]`, err.message);
      await storage.update(id, { status: 'ready', processing: { error: "This video couldn't be converted." } }).catch(() => {});
      return fsp.rm(src, { force: true }).catch(() => {});
    }
    await fsp.rm(src, { force: true }).catch(() => {});
    processInBackground(id);
  })();
}

const importTitle = (name) => String(name || '').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_]+/g, ' ').trim().slice(0, 120);

app.post('/api/import/link', requireUploadToken, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const url = cleanLink(req.body?.url);
    const preview = await previewLink(url, importOpts);
    const id = newId();
    await storage.create(id, withSourceUrl(sanitizeMeta({ title: preview.title || preview.site, site: preview.site, linkKind: preview.kind, recordedAt: new Date().toISOString() }), { sourceUrl: url }));
    let image = null;
    if (preview.image) {
      // The preview picture, as PNG, for the card and the thumbnail.
      const src = storage.file(id, 'preview.src');
      const png = storage.file(id, 'preview.png');
      try {
        await fsp.writeFile(src, preview.image.buffer);
        await runFfmpeg(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-f', 'image2pipe', '-i', src, '-frames:v', '1', '-vf', "scale='min(1600,iw)':-2", png]);
        const buf = await fsp.readFile(png);
        await storage.writeImage(id, buf);
        image = { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
        schedulePoster(id, storage.imagePath(id));
      } catch (err) {
        console.error(`[link ${id}] preview picture:`, err.message);
      } finally {
        await fsp.rm(src, { force: true }).catch(() => {});
        await fsp.rm(png, { force: true }).catch(() => {});
      }
    }
    await storage.updateWith(id, (r) => {
      r.type = 'link';
      r.status = 'ready';
      r.startedAt = Date.parse(r.createdAt);
      r.durationMs = null;
      r.eventCounts = null;
      r.image = image;
      r.meta = { ...r.meta, type: 'link', mode: 'link', source: 'link', description: '', kind: 'bug' };
      if (folderOf(folders.lastUsed)) r.folderId = folders.lastUsed;
    });
    res.status(201).json({ kind: 'link', id, viewerUrl: viewerUrl(id), title: preview.title, note: preview.note });
  } catch (err) {
    if (err instanceof ImportError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

app.post('/api/import/video', requireUploadToken, async (req, res, next) => {
  try {
    const declared = Number(req.headers['content-length']);
    if (declared > MAX_IMPORT_BYTES) throw new ImportError(`That video is bigger than ${Math.round(MAX_IMPORT_BYTES / 2 ** 20)} MB.`, 413);
    const id = await newImportRecord({ mode: 'imported', source: 'file', title: importTitle(req.query.name) || 'Imported video', recordedAt: new Date().toISOString() });
    const src = storage.file(id, 'import.src');
    try {
      await saveVideo(req, src, MAX_IMPORT_BYTES);
      await startImport(id, src);
    } catch (err) {
      await storage.remove(id).catch(() => {});
      throw err;
    }
    res.status(201).json({ kind: 'video', id, viewerUrl: viewerUrl(id) });
  } catch (err) {
    if (err instanceof ImportError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// ---------------------------------------------------------------- screenshots
// Create with POST /api/recordings (meta.type = "screenshot"), then upload the PNG, then finalize.

app.put('/api/recordings/:id/image', requireUploadToken, express.raw({ type: () => true, limit: '40mb' }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body) || req.body.length < 8) return res.status(400).json({ error: 'Empty image' });
    // PNG signature: \x89PNG
    if (req.body[0] !== 0x89 || req.body[1] !== 0x50 || req.body[2] !== 0x4e || req.body[3] !== 0x47) return res.status(400).json({ error: 'Not a PNG image' });
    await storage.writeImage(req.params.id, req.body);
    res.json({ bytes: req.body.length });
  } catch (err) {
    next(err);
  }
});

app.post('/api/recordings/:id/finalize-shot', requireUploadToken, express.json({ limit: '1mb' }), async (req, res, next) => {
  try {
    const { id } = req.params;
    const imagePath = storage.imagePath(id);
    if (!imagePath) return res.status(409).json({ error: 'Upload the image first' });
    const body = req.body || {};
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
    // The thumbnail is rebuilt in the background so autosaves answer quickly.
    schedulePoster(id, imagePath);
    const record = await storage.updateWith(id, (r) => {
      r.type = 'screenshot';
      r.status = 'ready';
      r.startedAt = r.startedAt || Date.parse(r.createdAt);
      r.durationMs = null;
      r.eventCounts = null;
      r.image = { width: Number(body.width) || null, height: Number(body.height) || null };
      r.meta = {
        ...r.meta,
        type: 'screenshot',
        title: str(body.title, 200)?.trim() || r.meta?.title,
        // Left out = unchanged (the editor's autosave sends only the image size).
        description: str(body.description, 5000) ?? r.meta?.description ?? '',
        kind: body.kind === undefined ? r.meta?.kind || 'bug' : body.kind === 'suggestion' ? 'suggestion' : 'bug',
        env: { ...(r.meta?.env || {}), ...sanitizeMeta(body.env) },
      };
    });
    if (drive.connected) scheduleDriveRefresh(id, req.query.now === '1' ? 0 : 4000);
    res.json({ id, viewerUrl: viewerUrl(id), shareUrl: shareUrlOf(record) });
  } catch (err) {
    next(err);
  }
});

// The unannotated capture and the marks, so a screenshot can be edited again later. They stay
// on this computer (the original may show what a blur hides) and are never uploaded to the bucket.
app.put('/api/recordings/:id/original', requireUploadToken, express.raw({ type: () => true, limit: '40mb' }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body) || req.body[0] !== 0x89 || req.body[1] !== 0x50) return res.status(400).json({ error: 'Not a PNG image' });
    await storage.get(req.params.id);
    await fsp.writeFile(storage.file(req.params.id, 'original.png'), req.body);
    res.json({ bytes: req.body.length });
  } catch (err) {
    next(err);
  }
});

app.get('/api/recordings/:id/original', uploaderOrLocalRead, async (req, res, next) => {
  const p = [storage.file(req.params.id, 'original.png'), storage.imagePath(req.params.id)].find((f) => f && existsSync(f));
  if (!p) return fromCloud(req, res, next);
  res.sendFile(p, { headers: { 'Cache-Control': 'no-store' } });
});

app.put('/api/recordings/:id/annotations', requireUploadToken, express.json({ limit: '2mb' }), async (req, res, next) => {
  try {
    await storage.get(req.params.id);
    const shapes = Array.isArray(req.body?.shapes) ? req.body.shapes.slice(0, 500) : [];
    await fsp.writeFile(storage.file(req.params.id, 'annotations.json'), JSON.stringify({ version: 1, shapes }));
    res.json({ count: shapes.length });
  } catch (err) {
    next(err);
  }
});

app.get('/api/recordings/:id/annotations', uploaderOrLocalRead, async (req, res) => {
  try {
    // Without the original (kept only in the cloud) the marks are already part of the image.
    if (!existsSync(storage.file(req.params.id, 'original.png'))) return res.json({ version: 1, shapes: [] });
    res.json(JSON.parse(await fsp.readFile(storage.file(req.params.id, 'annotations.json'), 'utf8')));
  } catch {
    res.json({ version: 1, shapes: [] });
  }
});

/** The video or image is not on this computer: send it from the bucket, when it is there. */
async function fromCloud(req, res, next) {
  try {
    const record = await storage.get(req.params.id).catch(() => null);
    if (!record || !(await cloud.stream(req, res, record))) res.status(404).json({ error: 'No file yet' });
  } catch (err) {
    next(err);
  }
}

app.get('/api/recordings/:id/image', async (req, res, next) => {
  const p = storage.imagePath(req.params.id);
  if (!p) return fromCloud(req, res, next);
  if (await cloud.streamFirst(req, res)) return;
  res.sendFile(p, { headers: { 'Cache-Control': 'private, max-age=60' } });
});

// Discard or delete: removes the local copy and, when it was shared, its files in the bucket.
const uploaderOrLocal = (req, res, next) =>
  req.user || (!auth.enabled && !config.uploadToken) || req.get('X-Upload-Token') === config.uploadToken ? next() : localOrToken(req, res, next);

app.delete('/api/recordings/:id', uploaderOrLocal, async (req, res, next) => {
  try {
    const record = await storage.get(req.params.id).catch(() => null);
    await reservations.get(req.params.id)?.catch(() => {});
    const d = (await storage.get(req.params.id).catch(() => null))?.drive || record?.drive;
    const store = storeOf({ drive: d });
    if (d && store.connected && (d.manifestId || d.videoId)) {
      await store.deleteFiles([d.manifestId, d.videoId]).catch((err) => console.error(`[drive ${req.params.id}] delete:`, err.message));
    }
    await storage.remove(req.params.id);
    res.sendStatus(204);
  } catch (err) {
    next(err);
  }
});

// Title and description, set on the review screen after recording; notes drawn on the video.
app.patch('/api/recordings/:id', localOrToken, express.json({ limit: '1mb' }), async (req, res, next) => {
  try {
    const clean = (v, max) => (typeof v === 'string' ? v.replace(/\s+$/g, '').slice(0, max) : undefined);
    const title = clean(req.body?.title, 200);
    const description = clean(req.body?.description, 5000);
    const notes = req.body?.notes === undefined ? undefined : cleanNotes(req.body.notes);
    const record = await storage.updateWith(req.params.id, (r) => {
      r.meta = { ...r.meta };
      if (title !== undefined) r.meta.title = title.trim() || r.meta.title;
      if (description !== undefined) r.meta.description = description;
      if (notes !== undefined && r.type !== 'screenshot') r.notes = notes;
    });
    if (record.drive?.status === 'done' && drive.connected) queueManifestRefresh(record.id);
    res.json({ id: record.id, title: record.meta.title, description: record.meta.description || '', notes: record.notes || [] });
  } catch (err) {
    next(err);
  }
});

async function processInBackground(id) {
  try {
    const rawPath = storage.file(id, 'video.raw.webm');
    const result = await processVideo({
      ffmpegPath: config.ffmpegPath,
      rawPath,
      outPath: storage.file(id, 'video.webm'),
      posterPath: storage.file(id, 'poster.jpg'),
    });
    await storage.update(id, { status: 'ready', processing: result });
  } catch (err) {
    console.error(`[process ${id}]`, err.message);
    // The raw file is still playable, just less seekable.
    await storage.update(id, { status: 'ready', processing: { error: err.message } }).catch(() => {});
  }
  if (drive.connected) queueDriveUpload(id);
}

// ---------------------------------------------------------------- Share links (S3 bucket)

/** Merge into record.drive (the share state) without losing the reserved link. */
// A link record is the customer's link itself: it is never published to the bucket.
const patchDrive = (id, patch) => storage.updateWith(id, (r) => {
  if (r.type !== 'link') r.drive = { ...(r.drive || {}), ...patch };
});

const reservations = new Map(); // id -> promise while the link is being reserved

function reserveDriveLink(record) {
  if (record?.type === 'link') return Promise.resolve();
  const p = drive
    .reserve(record)
    .then((reserved) => patchDrive(record.id, { ...reserved, status: 'reserved' }))
    .catch((err) => console.error(`[drive ${record.id}] could not reserve a link:`, err.message))
    .finally(() => reservations.delete(record.id));
  reservations.set(record.id, p);
  return p;
}

// One upload at a time keeps bandwidth predictable.
let driveQueue = Promise.resolve();
const queued = new Set();

const rerun = new Set(); // changed again while queued or uploading

function queueDriveUpload(id) {
  if (queued.has(id)) {
    rerun.add(id);
    return;
  }
  queued.add(id);
  patchDrive(id, { status: 'pending' }).catch(() => {});
  driveQueue = driveQueue
    .then(() => uploadToDrive(id))
    .finally(() => {
      queued.delete(id);
      if (rerun.delete(id)) queueDriveUpload(id);
    });
}

// Screenshot edits save every few seconds; upload once they settle.
// A screenshot's thumbnail: made at once the first time, then at most once per few seconds while
// marks are being added (each one starts ffmpeg, and the editor autosaves after every change).
const posterTimers = new Map();
function schedulePoster(id, imagePath) {
  const make = () => {
    posterTimers.delete(id);
    makeImagePoster({ ffmpegPath: config.ffmpegPath, imagePath, posterPath: storage.file(id, 'poster.jpg') }).catch(() => {});
  };
  clearTimeout(posterTimers.get(id));
  if (!existsSync(storage.file(id, 'poster.jpg'))) return make();
  posterTimers.set(id, setTimeout(make, 3000));
}

const refreshTimers = new Map();
function scheduleDriveRefresh(id, delayMs) {
  clearTimeout(refreshTimers.get(id));
  patchDrive(id, { status: 'pending' }).catch(() => {});
  refreshTimers.set(id, setTimeout(() => {
    refreshTimers.delete(id);
    queueDriveUpload(id);
  }, delayMs));
}

/** Direct image address of a screenshot in the bucket (public), for showing it inside GitHub issues. */
function shotImageUrl(record) {
  return record?.type === 'screenshot' && record.drive?.backend === 's3' ? record.drive.imageUrl || null : null;
}

/** Images to show inside a GitHub issue: the screenshot itself, or a recording's captured frames. */
async function issueImages(record, { wait = false } = {}) {
  if (record?.type === 'link') return []; // the link is the attachment
  if (record?.type === 'screenshot') {
    const r = wait && imageComing(record) ? await waitForDrive(record.id) : record;
    const url = shotImageUrl(r);
    return url ? [{ alt: 'Screenshot', url, fileId: r.drive.videoId }] : [];
  }
  const out = [];
  const until = Date.now() + 20000;
  for (const f of record?.frames?.length ? await frameShotsOf(record) : []) {
    let shot = await storage.get(f.id).catch(() => null);
    if (wait && shot && imageComing(shot)) shot = await waitForDrive(shot.id, Math.max(0, until - Date.now()));
    const url = shotImageUrl(shot);
    if (url) out.push({ alt: `Frame at ${clock(f.at)}`, url, fileId: shot.drive.videoId });
  }
  return out;
}

/** Has (or will soon have) a public image address: worth waiting for its upload. */
function imageComing(record) {
  return record?.type === 'screenshot' && record.drive?.backend === 's3' && record.drive.status !== 'error';
}

/** Put those images into an issue body (under Attachments), each once. */
function withImages(body, images) {
  let text = String(body || '');
  const lines = images.filter((i) => !text.includes(i.url)).map((i) => `![${i.alt}](${i.url})`);
  if (!lines.length) return text;
  const block = lines.join('\n');
  const m = /^##\s*Attachments[^\n]*\n/im.exec(text);
  if (m) return text.slice(0, m.index + m[0].length) + block + '\n' + text.slice(m.index + m[0].length);
  return `${text}${text ? '\n\n' : ''}## Attachments\n${block}`;
}

/** Wait (a little) for a pending upload so the image is there when GitHub first shows it. */
async function waitForDrive(id, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await storage.get(id);
    if (!r.drive || r.drive.status === 'done' || r.drive.status === 'error' || Date.now() > end) return r;
    if (refreshTimers.has(id)) {
      // An edit is waiting to upload: send it now.
      clearTimeout(refreshTimers.get(id));
      refreshTimers.delete(id);
      queueDriveUpload(id);
    }
    await new Promise((res) => setTimeout(res, 250));
  }
}

function queueManifestRefresh(id) {
  driveQueue = driveQueue.then(async () => {
    try {
      const record = await storage.get(id);
      await storeOf(record).refreshManifest({ record, events: await storage.getEvents(id), posterPath: storage.posterPath(id) });
    } catch (err) {
      console.error(`[drive ${id}] refresh:`, err.message);
    }
  });
}

// Setting: keep videos and images only in the bucket (src/cloud-only.js).
const cloud = new CloudOnly({
  storage,
  enabled: () => setup.cloudOnly && drive.connected,
  since: () => setup.saved.cloudOnlySince || '',
  busy: (id) => queued.has(id) || refreshTimers.has(id) || reservations.has(id) || trimming.has(id) || posterTimers.has(id),
  graceMs: process.env.BUGSNAP_CLOUD_ONLY_GRACE_MS ? Number(process.env.BUGSNAP_CLOUD_ONLY_GRACE_MS) : undefined,
});

async function uploadToDrive(id) {
  try {
    await reservations.get(id)?.catch(() => {});
    const record = await storage.get(id);
    if (record.type === 'link') return;
    const videoPath = await cloud.restore(id);
    if (!videoPath) throw new Error(record.type === 'screenshot' ? 'No image to upload' : 'No video file to upload');
    const store = storeOf(record);
    if (!store.connected) {
      await patchDrive(id, { status: 'error', error: 'S3 storage is not set up', at: new Date().toISOString() });
      return;
    }
    const reserved = { ...record.drive, needsVideo: (record.videoRev || 0) !== (record.drive?.videoRev || 0) };
    await patchDrive(id, { status: 'uploading', startedAt: new Date().toISOString(), error: undefined });
    const result = await store.publish({
      record,
      events: await storage.getEvents(id),
      videoPath,
      posterPath: storage.posterPath(id),
      // After a trim (videoRev goes up) the video in the bucket is replaced, not kept.
      reserved,
    });
    const after = await patchDrive(id, { ...result, status: 'done', error: undefined, videoRev: record.videoRev || undefined });
    console.log(`[drive ${id}] shared: ${result.shareUrl}`);
    setTimeout(cloudSweep, cloud.graceMs + 1000).unref();
    // Title or description edited while uploading: publish the latest.
    if (after.meta?.title !== record.meta?.title || after.meta?.description !== record.meta?.description) queueManifestRefresh(id);
  } catch (err) {
    console.error(`[drive ${id}]`, err.message);
    await patchDrive(id, { status: 'error', error: err.message, at: new Date().toISOString() }).catch(() => {});
  }
}

// The reserved link works from the start; it shows "uploading" until the video is there.
const shareUrlOf = (r) => (r.type === 'link' && r.meta?.sourceUrl) || r.drive?.shareUrl || null;

/**
 * The record with its public share link, reserving one now if it has none yet (a GitHub issue
 * or report opened right after a capture can be faster than the background reservation).
 * Without a bucket (or if it fails) the local player link is the only one there is.
 */
async function withPublicLink(record) {
  if (record.type === 'link' || record.drive?.shareUrl || !drive.connected) return record;
  await (reservations.get(record.id) || reserveDriveLink(record));
  const fresh = await storage.get(record.id);
  if (fresh.drive?.shareUrl && fresh.status === 'ready' && !['pending', 'uploading', 'done'].includes(fresh.drive.status)) queueDriveUpload(fresh.id);
  return fresh;
}
const linkOf = (record) => (record.type === 'link' && record.meta?.sourceUrl) || record.drive?.shareUrl || viewerUrl(record.id);

// ---------------------------------------------------------------- setup page

app.get('/api/setup', adminOnly, async (req, res) => {
  res.json({ ...setup.status(), s3: s3.status(), port: config.port });
});

app.put('/api/setup', adminOnly, express.json({ limit: '16kb' }), async (req, res, next) => {
  try {
    const patch = { ...req.body };
    // An empty secret field means "keep the saved one".
    if (patch.s3SecretKey === '') delete patch.s3SecretKey;
    await setup.update(patch);
    applySetup();
    res.json({ ...setup.status(), s3: s3.status() });
  } catch (err) {
    next(err);
  }
});

// Try the S3 storage: upload, public read, delete, then put the share player in the bucket.
app.post('/api/setup/check-s3', adminOnly, async (req, res, next) => {
  try {
    res.json(await s3.test());
  } catch (err) {
    next(err);
  }
});

app.get('/setup', adminOnly, (req, res) => res.sendFile(path.join(config.publicDir, 'setup.html')));

app.get('/api/drive', localOnly, (req, res) => res.json({ ...drive.status(), shareBodies: drive.shareBodies, cloudOnly: setup.cloudOnly }));

// ---------------------------------------------------------------- updates (src/update.js)
// One-click updates are for BugSnap on your own computer; a hosted server uses deploy/update.sh.
const updater = new Updater({ dataDir: config.dataDir, allowInstall: loopbackBind && process.env.BUGSNAP_UPDATES !== 'off' });
// The version on disk: the extension compares it with its own and reloads after an update.
app.get('/api/version', (req, res) => res.json({ version: installedVersion() }));

app.get('/api/update', localOnly, async (req, res, next) => {
  try {
    res.json(await updater.status({ force: req.query.check === '1' }));
  } catch (err) {
    next(err);
  }
});

app.post('/api/update/install', adminOnly, async (req, res, next) => {
  try {
    const done = await updater.install();
    res.json({ ok: true, ...done });
    console.log(`Updated to ${done.version} (${done.changed} files changed). ${done.restartsItself ? 'Restarting.' : 'Start the server again to finish.'}`);
    if (done.restartsItself) restartSoon(done);
  } catch (err) {
    next(err);
  }
});

// Settings for share links. Changing one updates the links already shared (in the background).
app.post('/api/drive/prefs', adminOnly, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    if (typeof req.body?.shareBodies === 'boolean' && req.body.shareBodies !== drive.shareBodies) {
      await setup.update({ shareBodies: req.body.shareBodies });
      drive.shareBodies = req.body.shareBodies;
      if (drive.connected) {
        for (const r of await storage.list()) if (r.drive?.status === 'done' && r.drive.manifestId) queueManifestRefresh(r.id);
      }
    }
    if (typeof req.body?.cloudOnly === 'boolean') {
      await setup.update({ cloudOnly: req.body.cloudOnly });
      cloud.sweep().catch((err) => console.error('[cloud]', err.message));
    }
    res.json({ ...drive.status(), shareBodies: drive.shareBodies, cloudOnly: setup.cloudOnly });
  } catch (err) {
    next(err);
  }
});

// Stop sharing a recording (its link stops opening for everyone), or share it again (the same
// link works again). Frames captured from a recording follow it.
app.post('/api/recordings/:id/sharing', localOnly, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    const record = await storage.get(req.params.id);
    const store = storeOf(record);
    if (!store.connected) return res.status(409).json({ error: 'S3 storage is not set up.' });
    const shared = req.body?.shared !== false;
    const family = [record];
    for (const fid of record.frames || []) {
      const f = await storage.get(fid).catch(() => null);
      if (f) family.push(f);
    }
    const files = family.flatMap((r) => [r.drive?.manifestId, r.drive?.videoId]).filter(Boolean);
    if (!files.length) return res.status(409).json({ error: 'This is not uploaded yet.' });
    // Files in the bucket are public or gone: stopping deletes them, sharing again uploads them again.
    // If the bucket has the only copy, bring it back to this computer first.
    if (!shared) {
      for (const r of family) if (cloudUrl(r) && !(await cloud.restore(r.id))) throw new Error('The recording could not be brought back to this computer, so it is still shared.');
      await s3.unshare(files);
    }
    for (const r of family) if (r.drive) await patchDrive(r.id, { unshared: !shared });
    if (shared) for (const r of family) if (r.drive && r.status === 'ready') queueDriveUpload(r.id);
    res.json({ shared, shareUrl: shareUrlOf(await storage.get(record.id)) });
  } catch (err) {
    next(err);
  }
});

// Upload one recording now (retry after an error, or one made before the bucket was set up).
app.post('/api/recordings/:id/drive', localOnly, async (req, res, next) => {
  try {
    if (!drive.connected) return res.status(409).json({ error: 'S3 storage is not set up' });
    const record = await storage.get(req.params.id);
    if (record.status !== 'ready') return res.status(409).json({ error: 'Recording is still processing' });
    queueDriveUpload(record.id);
    res.status(202).json({ queued: true });
  } catch (err) {
    next(err);
  }
});

// Public link for any recording, on demand (Copy link buttons). Recordings made before the bucket
// was set up get their link reserved now and start uploading; the link works right away.
app.post('/api/recordings/:id/share', localOrToken, async (req, res, next) => {
  try {
    let record = await storage.get(req.params.id);
    if (record.type === 'link') return res.json({ shareUrl: record.meta?.sourceUrl, status: 'done' });
    if (record.drive?.shareUrl) return res.json({ shareUrl: record.drive.shareUrl, status: record.drive.status });
    if (!drive.connected) return res.status(409).json({ error: 'S3 storage is not set up', viewerUrl: viewerUrl(record.id) });
    await (reservations.get(record.id) || reserveDriveLink(record));
    record = await storage.get(record.id);
    if (!record.drive?.shareUrl) return res.status(502).json({ error: record.drive?.error || 'Could not create a share link in your bucket' });
    if (record.status === 'ready' && !['pending', 'uploading', 'done'].includes(record.drive.status)) queueDriveUpload(record.id);
    res.json({ shareUrl: record.drive.shareUrl, status: record.drive.status });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- AI bug reports

app.get('/api/ai', localOnly, async (req, res) => res.json(await writer.status()));

// Choose the provider (Claude Code or API key), the API model, and save or clear the key.
app.put('/api/ai', adminOnly, express.json({ limit: '16kb' }), async (req, res, next) => {
  try {
    const b = req.body || {};
    // Older clients sent { provider: 'api', apiKey, apiModel } for Anthropic.
    const patch = {
      provider: b.provider === 'api' ? 'anthropic' : b.provider,
      keys: { ...(b.keys || {}), ...(typeof b.apiKey === 'string' ? { anthropic: b.apiKey } : {}) },
      models: { ...(b.models || {}), ...(b.apiModel ? { anthropic: b.apiModel } : {}) },
      ollamaUrl: b.ollamaUrl,
    };
    await writer.save(patch);
    res.json(await writer.status());
  } catch (err) {
    next(err);
  }
});

app.get('/api/ai/models', localOnly, async (req, res, next) => {
  try {
    res.json(await writer.listModels(String(req.query.provider || '')));
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/test', localOnly, async (req, res, next) => {
  try {
    res.json(await writer.test(req.query.provider ? String(req.query.provider) : undefined));
  } catch (err) {
    err.status = err.status || 502;
    next(err);
  }
});

// Write the report with Claude Code from the reporter's description plus the recording's data.
app.post('/api/recordings/:id/report', localOrToken, express.json({ limit: '64kb' }), async (req, res, next) => {
  try {
    const description = typeof req.body?.description === 'string' ? req.body.description.slice(0, 5000) : '';
    const kind = req.body?.kind === 'suggestion' ? 'suggestion' : 'bug';
    const record = await storage.updateWith(req.params.id, (r) => {
      r.meta = { ...r.meta, description: description || r.meta?.description || '' };
    });
    if (record.status !== 'ready') return res.status(409).json({ error: 'The recording is still processing. Try again in a moment.' });
    const status = await writer.status();
    if (!status.available) return res.status(503).json({ error: `${status.error} Change it in BugSnap Settings → AI reports.` });
    const link = linkOf(await withPublicLink(record));
    const out = await writer.write(reportContext({ record, events: await storage.getEvents(record.id), link, description: record.meta.description, kind }));
    const saved = await storage.updateWith(record.id, (r) => {
      r.report = { markdown: out.markdown, kind, generatedAt: new Date().toISOString(), model: out.model, provider: out.provider };
    });
    if (saved.drive?.status === 'done' && drive.connected) queueManifestRefresh(saved.id);
    res.json(saved.report);
  } catch (err) {
    err.status = err.status || 502;
    next(err);
  }
});

// Save edits to the report (it is shown on the shared link too).
app.put('/api/recordings/:id/report', localOrToken, express.json({ limit: '128kb' }), async (req, res, next) => {
  try {
    const markdown = typeof req.body?.markdown === 'string' ? req.body.markdown.slice(0, 60_000) : '';
    const saved = await storage.updateWith(req.params.id, (r) => {
      r.report = { ...(r.report || {}), markdown, editedAt: new Date().toISOString() };
    });
    if (saved.drive?.status === 'done' && drive.connected) queueManifestRefresh(saved.id);
    res.json(saved.report);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- GitHub issues

app.get('/api/github', localOnly, (req, res) => res.json(github.status()));

app.put('/api/github', adminOnly, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    if (typeof req.body?.token === 'string') await github.setToken(req.body.token);
    if (typeof req.body?.defaultRepo === 'string') await github.setDefaultRepo(req.body.defaultRepo);
    res.json(github.status());
  } catch (err) {
    next(err);
  }
});

app.get('/api/github/repos', localOnly, async (req, res, next) => {
  try {
    res.json(await github.repos());
  } catch (err) {
    next(err);
  }
});

app.get('/api/github/meta', localOnly, async (req, res, next) => {
  try {
    res.json(await github.repoMeta(String(req.query.repo || '')));
  } catch (err) {
    next(err);
  }
});

// Remember the boards and dropdown values used with a repository (kept on the server, so every
// site the dialog opens on shares them; browser storage inside the overlay is per site).
app.put('/api/github/boards', localOnly, express.json({ limit: '16kb' }), async (req, res, next) => {
  try {
    await github.setBoardPrefs(String(req.body?.repo || ''), req.body || {});
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.get('/api/github/projects', localOnly, async (req, res, next) => {
  try {
    res.json(await github.projects(String(req.query.repo || '')));
  } catch (err) {
    next(err);
  }
});

// What the issue form starts with: the saved report split into title and body, with the link.
app.get('/api/recordings/:id/github/draft', localOrToken, async (req, res, next) => {
  try {
    const record = await withPublicLink(await storage.get(req.params.id));
    const link = linkOf(record);
    const { title, body } = splitReport(record.report?.markdown, record.meta?.title);
    const label = record.type === 'link' ? 'Attachment' : record.type === 'screenshot' ? 'Screenshot' : 'Recording';
    const withLink = withImages(withCustomerLink(body.includes(link) ? body : [body, `**${label}:** ${link}`].filter(Boolean).join('\n\n'), record), await issueImages(record));
    res.json({ title, body: withLink, link, hasReport: Boolean(record.report?.markdown), repo: github.status().defaultRepo, issues: record.github || [] });
  } catch (err) {
    next(err);
  }
});

/** The link the customer shared, under the report, unless the report already has it. */
function withCustomerLink(body, record) {
  const src = record.meta?.sourceUrl;
  return src && !body.includes(src) ? `${body}\n\n**Customer's link:** ${src}` : body;
}

/** Create the GitHub issue for a recording (also run by a background job). */
async function createIssueFor(id, payload = {}) {
  const record = await withPublicLink(await storage.get(id));
  // Screenshots (and frames captured from a recording) go into the issue as images, not links.
  const images = await issueImages(record, { wait: true });
  // A body written before the public link existed still has the local one: swap it in.
  const local = viewerUrl(record.id);
  const body = String(payload.body || '').split(local).join(linkOf(record));
  const { nodeId, ...issue } = await github.createIssue({ ...payload, body: withImages(body, images) });
  await github.setDefaultRepo(issue.repo);
  // Boards are set right after the issue exists (GitHub cannot do both in one call).
  const picked = Array.isArray(payload.projects) ? payload.projects : [];
  const boards = picked.length && nodeId ? await github.addToProjects(nodeId, picked) : [];
  // Boards used for this issue are picked again (and listed first) next time.
  await github.setBoardPrefs(issue.repo, { boards: picked.map((b) => b?.projectId), values: Object.fromEntries(picked.map((b) => [b?.projectId, b?.values])) }).catch(() => {});
  const saved = await storage.updateWith(record.id, (r) => {
    r.github = [issue, ...(r.github || [])].slice(0, 10);
  });
  if (saved.drive?.status === 'done' && drive.connected) queueManifestRefresh(saved.id);
  return { ...issue, boards };
}

app.post('/api/recordings/:id/github', localOrToken, express.json({ limit: '128kb' }), async (req, res, next) => {
  try {
    res.status(201).json(await createIssueFor(req.params.id, req.body || {}));
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- Replay (see src/replay.js)

// The test made from the recording's steps: saved from the player's Replay tab.
app.put('/api/recordings/:id/replay', localOrToken, express.json({ limit: '2mb' }), async (req, res, next) => {
  try {
    const test = cleanTest(req.body?.test);
    const record = await storage.updateWith(req.params.id, (r) => {
      r.replay = { ...(r.replay || {}), test, testSavedAt: new Date().toISOString() };
    });
    res.json(record.replay);
  } catch (err) {
    next(err);
  }
});

// A finished replay, sent by the extension (with a screenshot of the page at the end).
app.post('/api/recordings/:id/replay/runs', requireUploadToken, express.json({ limit: '8mb' }), async (req, res, next) => {
  try {
    const run = cleanRun(req.body?.run);
    const shot = typeof req.body?.shot === 'string' ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(req.body.shot) : null;
    if (shot) {
      await storage.get(req.params.id); // 404 before writing a file
      await fsp.writeFile(storage.file(req.params.id, `replay-${run.id}.jpg`), Buffer.from(shot[1], 'base64'));
      run.hasShot = true;
    }
    let dropped = [];
    const record = await storage.updateWith(req.params.id, (r) => {
      const runs = [run, ...(r.replay?.runs || []).filter((x) => x.id !== run.id)];
      dropped = runs.slice(MAX_RUNS);
      r.replay = { ...(r.replay || {}), runs: runs.slice(0, MAX_RUNS) };
    });
    for (const old of dropped) if (old.hasShot) fsp.rm(storage.file(record.id, `replay-${old.id}.jpg`), { force: true }).catch(() => {});
    res.status(201).json(run);
  } catch (err) {
    next(err);
  }
});

app.get('/api/recordings/:id/replay/runs/:run/shot', (req, res) => {
  if (!RUN_ID.test(req.params.run)) return res.sendStatus(404);
  const p = storage.file(req.params.id, `replay-${req.params.run}.jpg`);
  if (!existsSync(p)) return res.sendStatus(404);
  res.sendFile(p, { headers: { 'Cache-Control': 'private, max-age=86400' } });
});

// "Verified fixed" (or "still failing") as a comment on the recording's GitHub issue.
app.post('/api/recordings/:id/replay/runs/:run/github', localOrToken, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const record = await withPublicLink(await storage.get(req.params.id));
    const run = (record.replay?.runs || []).find((x) => x.id === req.params.run);
    if (!run) return res.status(404).json({ error: 'Replay run not found' });
    const issues = record.github || [];
    const issue = issues.find((i) => i.url === req.body?.issueUrl) || issues[0];
    if (!issue) return res.status(400).json({ error: 'This recording has no GitHub issue yet' });
    const comment = await github.comment({ repo: issue.repo, number: issue.number, body: runComment(record.replay?.test, run, `${linkOf(record)}#replay`) });
    await storage.updateWith(record.id, (r) => {
      const x = (r.replay?.runs || []).find((y) => y.id === run.id);
      if (x) x.github = { url: comment.url, issue: issue.url };
    });
    res.status(201).json({ ...comment, issue: issue.url });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- Jira, GitLab, Slack, Notion

app.get('/api/integrations', localOrToken, (req, res) => res.json(integrations.status()));

app.put('/api/integrations/:tool', adminOnly, express.json({ limit: '16kb' }), async (req, res, next) => {
  try {
    const { defaults, ...creds } = req.body || {};
    const status = Object.keys(creds).length ? await integrations.connect(req.params.tool, creds) : integrations.status()[req.params.tool];
    if (defaults) await integrations.setDefaults(req.params.tool, defaults);
    res.json(defaults ? integrations.status()[req.params.tool] : status);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/integrations/:tool', adminOnly, async (req, res, next) => {
  try {
    await integrations.disconnect(req.params.tool);
    res.json(integrations.status()[req.params.tool]);
  } catch (err) {
    next(err);
  }
});

app.get('/api/integrations/:tool/targets', localOrToken, async (req, res, next) => {
  try {
    res.json(await integrations.targets(req.params.tool, req.query.q));
  } catch (err) {
    next(err);
  }
});

app.get('/api/integrations/:tool/meta', localOrToken, async (req, res, next) => {
  try {
    res.json(await integrations.meta(req.params.tool, req.query.target));
  } catch (err) {
    next(err);
  }
});

// Settings: "Send a test message" for Slack (a webhook can't be checked any other way).
app.post('/api/integrations/slack/test', localOnly, async (req, res, next) => {
  try {
    await integrations.send('slack', { title: 'BugSnap is connected', markdown: 'Bug reports sent from BugSnap will show up here.', link: '', images: [] });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Screenshot files on this computer for a capture: the screenshot itself, or a recording's frames. */
async function localImages(record) {
  if (record.type === 'screenshot') {
    const p = await cloud.restore(record.id);
    return p ? [{ name: 'screenshot', path: p }] : [];
  }
  const out = [];
  for (const f of record.frames?.length ? await frameShotsOf(record) : []) {
    const p = await cloud.restore(f.id);
    if (p) out.push({ name: `frame-${clock(f.at).replace(/:/g, 'm')}s`, path: p });
  }
  return out;
}

// Title and description to start from: the AI report when there is one, plus the share link.
app.get('/api/recordings/:id/draft', localOrToken, async (req, res, next) => {
  try {
    const record = await withPublicLink(await storage.get(req.params.id));
    const link = linkOf(record);
    const { title, body } = splitReport(record.report?.markdown, record.meta?.title);
    const label = record.type === 'link' ? 'Attachment' : record.type === 'screenshot' ? 'Screenshot' : 'Recording';
    res.json({ title, body: withCustomerLink(body.includes(link) ? body : [body, `**${label}:** ${link}`].filter(Boolean).join('\n\n'), record), link, hasReport: Boolean(record.report?.markdown), sent: record.sent || [], integrations: integrations.status() });
  } catch (err) {
    next(err);
  }
});

/** Send a recording to Jira, GitLab, Slack or Notion (also run by a background job). */
async function sendFor(id, tool, payload = {}) {
  const record = await withPublicLink(await storage.get(id));
  const link = linkOf(record);
  // A description written before the public link existed still has the local one: swap it in.
  let markdown = String(payload.body || '').split(viewerUrl(record.id)).join(link);
  // Notion shows images from their address in the bucket; Jira and GitLab get the files themselves.
  if (tool === 'notion') markdown = withImages(markdown, await issueImages(record, { wait: true }));
  const images = tool === 'jira' || tool === 'gitlab' ? await localImages(record) : [];
  const title = String(payload.title || '').trim() || record.meta?.title || 'Bug report';
  const result = await integrations.send(tool, { target: String(payload.target || ''), title, markdown, images, link, extra: payload.extra || {} });
  const entry = { tool, ...result, title, at: new Date().toISOString() };
  await storage.updateWith(record.id, (r) => {
    r.sent = [entry, ...(r.sent || [])].slice(0, 20);
  });
  return { ...entry, link };
}

app.post('/api/recordings/:id/send/:tool', localOrToken, express.json({ limit: '128kb' }), async (req, res, next) => {
  try {
    res.status(201).json(await sendFor(req.params.id, req.params.tool, req.body || {}));
  } catch (err) {
    next(err);
  }
});

// Upload every ready recording that is not in the bucket yet.
app.post('/api/drive/upload-all', adminOnly, async (req, res, next) => {
  try {
    if (!drive.connected) return res.status(409).json({ error: 'S3 storage is not set up' });
    const list = await storage.list();
    const todo = list.filter((r) => r.status === 'ready' && r.drive?.status !== 'done');
    todo.forEach((r) => queueDriveUpload(r.id));
    res.status(202).json({ queued: todo.length });
  } catch (err) {
    next(err);
  }
});

app.get('/api/recordings', async (req, res, next) => {
  if (config.disableList) return res.status(404).json({ error: 'Listing is disabled on this server' });
  try {
    const list = await storage.list();
    res.json(
      list.map((r) => ({
        id: r.id,
        status: r.status,
        createdAt: r.createdAt,
        durationMs: r.durationMs,
        title: r.meta?.title || r.meta?.startUrl || null,
        mode: r.meta?.mode,
        reporter: r.meta?.reporter || null,
        eventCounts: r.eventCounts || null,
        hasPoster: !!storage.posterPath(r.id),
        type: r.type || 'recording',
        github: r.github?.[0] ? { number: r.github[0].number, url: r.github[0].url, repo: r.github[0].repo } : null,
        shareUrl: shareUrlOf(r),
        driveStatus: r.drive?.status || null,
        viewerUrl: viewerUrl(r.id),
        folderId: r.folderId || null,
      })),
    );
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- frames from recordings

const clock = (sec) => {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Screenshots captured from a recording, oldest moment first (deleted ones are skipped). */
async function frameShotsOf(record) {
  const out = [];
  for (const fid of record?.frames || []) {
    const r = await storage.get(fid).catch(() => null);
    if (!r || r.type !== 'screenshot') continue;
    out.push({ id: r.id, at: r.meta?.fromRecording?.at || 0, title: r.meta?.title, fileId: r.drive?.videoId || null, imageUrl: r.drive?.backend === 's3' ? r.drive.imageUrl || null : undefined, driveStatus: r.drive?.status || null, viewerUrl: viewerUrl(r.id) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Where a frame screenshot came from: its recording and the moment. */
async function fromRecordingOf(record) {
  const from = record?.meta?.fromRecording;
  if (!from?.id) return null;
  const parent = await storage.get(from.id).catch(() => null);
  if (!parent) return null;
  return { id: parent.id, at: from.at || 0, title: parent.meta?.title || 'Recording', shareUrl: shareUrlOf(parent), viewerUrl: viewerUrl(parent.id) };
}

// Start a screenshot from the current frame of a recording. The player then uploads the image
// (PUT /image and /original) and finalizes it like any screenshot.
/** The screenshot record for a frame at `at` seconds, listed under its recording. */
async function createFrame(parent, at, pageUrlRaw) {
  const pm = parent.meta || {};
  const pageUrl = typeof pageUrlRaw === 'string' && pageUrlRaw ? pageUrlRaw.slice(0, 2000) : undefined;
  const meta = sanitizeMeta({
    ...pm,
    title: `${pm.title || 'Recording'} · ${clock(at)}`,
    startUrl: pageUrl && /^https?:\/\//.test(pageUrl) ? pageUrl : pm.startUrl,
    description: '',
    capturedAt: new Date((parent.startedAt || Date.parse(parent.createdAt)) + at * 1000).toISOString(),
    fromRecording: { id: parent.id, at },
  });
  const id = newId();
  await storage.create(id, meta);
  // "Captured" is when that moment happened in the recording, not when the frame was grabbed.
  await storage.updateWith(id, (r) => {
    r.startedAt = Date.parse(meta.capturedAt) || r.startedAt;
    if (parent.folderId) r.folderId = parent.folderId;
    else delete r.folderId;
  });
  await storage.updateWith(parent.id, (r) => {
    r.frames = [...(r.frames || []), id].slice(-30);
  });
  return id;
}

const frameParent = async (id) => {
  const parent = await storage.get(id);
  const ok = parent.type !== 'screenshot' && !parent.meta?.fromRecording && (storage.videoPath(parent.id) || cloudUrl(parent));
  return ok ? parent : null;
};
const frameAt = (v) => Math.max(0, Math.min(Number(v) || 0, 24 * 3600));

app.post('/api/recordings/:id/frames', requireUploadToken, express.json({ limit: '64kb' }), async (req, res, next) => {
  try {
    const parent = await frameParent(req.params.id);
    if (!parent) return res.status(400).json({ error: 'Frames come from finished recordings' });
    const id = await createFrame(parent, frameAt(req.body?.at), req.body?.pageUrl);
    res.status(201).json({ id, viewerUrl: viewerUrl(id) });
    if (drive.connected) reserveDriveLink(await storage.get(id));
  } catch (err) {
    next(err);
  }
});

// A frame chosen on the public share player (through the extension, so only the owner can). The
// page can't read the shared video's pixels, so the frame is cut from this computer's copy.
app.post('/api/recordings/:id/frames/extract', requireUploadToken, express.json({ limit: '64kb' }), async (req, res, next) => {
  try {
    const parent = await frameParent(req.params.id);
    if (!parent) return res.status(400).json({ error: 'Frames come from finished recordings' });
    const at = frameAt(req.body?.at);
    const tmp = storage.file(parent.id, `frame-${Date.now()}.png`);
    let shot;
    try {
      shot = await extractFrame({ ffmpegPath: config.ffmpegPath, videoPath: await cloud.restore(parent.id), at, outPath: tmp });
    } finally {
      fsp.rm(tmp, { force: true }).catch(() => {});
    }
    const id = await createFrame(parent, at, req.body?.pageUrl);
    await fsp.writeFile(storage.file(id, 'original.png'), shot.png);
    await storage.writeImage(id, shot.png);
    const pm = parent.meta || {};
    await storage.updateWith(id, (r) => {
      r.type = 'screenshot';
      r.status = 'ready';
      r.durationMs = null;
      r.eventCounts = null;
      r.image = { width: shot.width, height: shot.height };
      r.meta = { ...r.meta, type: 'screenshot', kind: parent.report?.kind || pm.kind || 'bug' };
    });
    schedulePoster(id, storage.imagePath(id));
    res.status(201).json({ id, viewerUrl: viewerUrl(id), at, width: shot.width, height: shot.height });
    if (drive.connected) {
      await reserveDriveLink(await storage.get(id));
      scheduleDriveRefresh(id, 0);
    }
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- trim (recordings)
// Keep [start, end] seconds of the video. Steps, logs and captured frames move with it, so the
// player, the AI report and the public link all show the trimmed recording.

const trimming = new Set();

/** Seconds into the video for an event, with paused stretches removed (same as the player). */
function videoOffset(record, ev) {
  const ts = ev.type === 'network' && ev.startedAt ? ev.startedAt : ev.ts;
  let paused = 0;
  for (const p of record.pauses || []) {
    if (p.start >= ts) break;
    paused += Math.min(ts, p.end) - p.start;
  }
  return Math.max(0, (ts - record.startedAt - paused) / 1000);
}

/** Cut a recording to start–end seconds (also run by a background job). */
async function trimRecording(id, { start: from, end: to } = {}) {
  if (trimming.has(id)) throw Object.assign(new Error('Already trimming this recording'), { status: 409 });
  trimming.add(id);
  const tmp = storage.file(id, 'video.trim.webm');
  try {
    const record = await storage.get(id);
    const inPath = record.status === 'ready' && record.type !== 'screenshot' ? await cloud.restore(id) : null;
    if (record.type === 'screenshot' || record.status !== 'ready' || !inPath) throw Object.assign(new Error('Only finished recordings can be trimmed'), { status: 409 });
    const total = (record.durationMs || 0) / 1000;
    const start = Math.max(0, Number(from) || 0);
    const end = Math.min(total || Infinity, Number(to) || total);
    if (!(end - start >= 0.5)) throw Object.assign(new Error('Keep at least half a second'), { status: 400 });
    if (start < 0.05 && end > total - 0.05) return { id, durationMs: record.durationMs, trimmed: false };

    await trimVideo({ ffmpegPath: config.ffmpegPath, inPath, outPath: tmp, posterPath: storage.file(id, 'poster.jpg'), start, end });
    // Windows may refuse to replace a file that is being streamed: retry briefly.
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.rename(tmp, storage.file(id, 'video.webm'));
        break;
      } catch (err) {
        if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    // New clock: the recording now "starts" at the cut and has no pauses.
    const startedAt = (record.startedAt || Date.parse(record.createdAt)) + Math.round(start * 1000);
    const durationMs = Math.round((end - start) * 1000);
    const events = await storage.getEvents(id);
    const kept = [];
    let lastNav = null;
    for (const ev of events) {
      if (!ev || typeof ev.ts !== 'number') continue;
      const off = videoOffset(record, ev);
      if (off < start) {
        // The page open when the trimmed video starts still matters ("Starts on …").
        if (ev.type === 'navigation') lastNav = ev;
        continue;
      }
      if (off > end) continue;
      const shift = startedAt + Math.round((off - start) * 1000) - (ev.type === 'network' && ev.startedAt ? ev.startedAt : ev.ts);
      kept.push({ ...ev, ts: ev.ts + shift, ...(ev.startedAt ? { startedAt: ev.startedAt + shift } : {}) });
    }
    if (lastNav && !kept.some((e) => e.type === 'navigation' && e.ts <= startedAt + 50)) kept.unshift({ ...lastNav, ts: startedAt });
    await fsp.writeFile(storage.file(id, 'events.json'), JSON.stringify(kept));

    // Frames captured from the cut-away parts no longer belong to this recording.
    const frames = [];
    for (const fid of record.frames || []) {
      const shot = await storage.get(fid).catch(() => null);
      const at = shot?.meta?.fromRecording?.at;
      if (!shot || typeof at !== 'number' || at < start || at > end) continue;
      await storage.updateWith(fid, (r) => (r.meta = { ...r.meta, fromRecording: { ...r.meta.fromRecording, at: at - start } }));
      frames.push(fid);
    }

    const saved = await storage.updateWith(id, (r) => {
      r.trims = [...(r.trims || []), { start, end, ofMs: r.durationMs, at: new Date().toISOString() }].slice(-10);
      r.startedAt = startedAt;
      r.endedAt = startedAt + durationMs;
      r.durationMs = durationMs;
      r.pauses = [];
      r.eventCounts = countEvents(kept);
      r.frames = frames;
      if (r.notes?.length) r.notes = trimNotes(r.notes, start, end);
      r.videoRev = (r.videoRev || 0) + 1;
      r.processing = { ...(r.processing || {}), trimmed: true };
    });
    console.log(`[trim ${id}] kept ${clock(start)}–${clock(end)} (${(durationMs / 1000).toFixed(1)}s)`);
    // The share link stays the same; the bucket gets the new video.
    if (drive.connected && saved.drive?.videoId) queueDriveUpload(id);
    return { id, durationMs, trimmed: true };
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  } finally {
    trimming.delete(id);
  }
}

app.post('/api/recordings/:id/trim', localOrToken, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    res.json(await trimRecording(req.params.id, req.body || {}));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});


// ---------------------------------------------------------------- background "Create"
// The create dialog hands its work here and closes at once: cut the video, then create the issue
// or send it. The extension watches the job and shows a notification when it is done.

/** A recording is cut only once its video is ready (right after recording it may still be saving). */
async function untilReady(id, ms = 10 * 60 * 1000) {
  const until = Date.now() + ms;
  for (;;) {
    const r = await storage.get(id);
    if (r.status === 'ready' || r.status === 'failed' || Date.now() > until) return r;
    await new Promise((res) => setTimeout(res, 1000));
  }
}

/** Job errors are shown to the person: keep paths on this computer out of them. */
const plainError = (err) =>
  typeof err?.code === 'string' && /^E[A-Z]+$/.test(err.code) ? new Error('Something went wrong on the server. The details are in its log.') : err;

const jobs = new Jobs({
  storage,
  trim: async (id, cut) => {
    await untilReady(id);
    await trimRecording(id, cut).catch((err) => {
      throw plainError(err);
    });
  },
  deliver: async (id, kind, payload) => {
    try {
      if (kind === 'github') {
        const issue = await createIssueFor(id, payload);
        const failed = (issue.boards || []).filter((b) => !b.ok);
        return { url: issue.url, number: issue.number, label: issue.repo, warning: failed.length ? `Not added to ${failed.length === 1 ? 'a project board' : `${failed.length} project boards`}: ${failed[0].error}` : '' };
      }
      const sent = await sendFor(id, kind, payload);
      return { url: sent.url || '', label: sent.label || '', number: null };
    } catch (err) {
      throw plainError(err);
    }
  },
});

const JOB_KINDS = () => new Set(['trim', 'github', ...Object.keys(integrations.status())]);

app.post('/api/recordings/:id/jobs', localOrToken, express.json({ limit: '160kb' }), async (req, res, next) => {
  try {
    const { kind, trim, payload, title } = req.body || {};
    if (typeof kind !== 'string' || !JOB_KINDS().has(kind)) return res.status(400).json({ error: 'Unknown kind of job' });
    if (kind === 'trim' && !trim) return res.status(400).json({ error: 'Nothing to do' });
    const job = await jobs.add(req.params.id, { kind, trim: trim && typeof trim === 'object' ? trim : null, payload: payload && typeof payload === 'object' ? payload : null, title });
    res.status(202).json(publicJob(job));
  } catch (err) {
    next(err);
  }
});

app.get('/api/recordings/:id/jobs', localOrToken, async (req, res, next) => {
  try {
    await storage.get(req.params.id);
    res.json((await jobs.list(req.params.id)).map(publicJob));
  } catch (err) {
    next(err);
  }
});

// ?wait=20 holds the answer until the job is done or failed (up to 25 seconds).
app.get('/api/recordings/:id/jobs/:job', localOrToken, async (req, res, next) => {
  try {
    const wait = Math.min(25, Math.max(0, Number(req.query.wait) || 0)) * 1000;
    let gone = false;
    req.on('close', () => (gone = true));
    const job = await jobs.wait(req.params.id, req.params.job, wait);
    if (gone) return;
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(publicJob(job));
  } catch (err) {
    next(err);
  }
});

app.post('/api/recordings/:id/jobs/:job/retry', localOrToken, async (req, res, next) => {
  try {
    const job = await jobs.retry(req.params.id, req.params.job);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.status(202).json(publicJob(job));
  } catch (err) {
    next(err);
  }
});

app.delete('/api/recordings/:id/jobs/:job', localOrToken, async (req, res, next) => {
  try {
    await jobs.remove(req.params.id, req.params.job);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

app.get('/api/recordings/:id', async (req, res, next) => {
  try {
    const record = await storage.get(req.params.id);
    const events = req.query.events === '0' ? undefined : await storage.getEvents(req.params.id);
    res.json({
      ...record,
      viewerUrl: viewerUrl(record.id),
      shareUrl: shareUrlOf(record),
      driveConnected: drive.connected,
      hasPoster: !!storage.posterPath(record.id),
      frameShots: record.frames?.length ? await frameShotsOf(record) : undefined,
      fromRecordingInfo: record.meta?.fromRecording ? await fromRecordingOf(record) : undefined,
      events,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/recordings/:id/video', async (req, res, next) => {
  const p = storage.videoPath(req.params.id);
  if (!p) return fromCloud(req, res, next);
  if (await cloud.streamFirst(req, res)) return;
  // sendFile handles HTTP Range requests, which is what makes streaming and seeking work.
  res.sendFile(p, { headers: { 'Content-Type': 'video/webm', 'Cache-Control': 'private, max-age=60' } });
});

app.get('/api/recordings/:id/poster', (req, res) => {
  const p = storage.posterPath(req.params.id);
  if (!p) return res.sendStatus(404);
  res.sendFile(p);
});

// Viewer pages
// ---------------------------------------------------------------- Android phones (Wi-Fi)
// Recordings made with the floating button on the phone land here like any other recording.

const phone = new PhoneManager({
  dataDir: config.dataDir,
  ffmpegPath: config.ffmpegPath,
  baseUrl: config.publicBaseUrl,
  run: runFfmpeg,
  fakePort: process.env.BUGSNAP_PHONE_FAKE_PORT,
  hooks: {
    async create(meta) {
      const id = newId();
      let record = await storage.create(id, sanitizeMeta(meta));
      if (folderOf(folders.lastUsed)) record = await storage.updateWith(id, (r) => (r.folderId = folders.lastUsed));
      if (drive.connected) reserveDriveLink(record || (await storage.get(id)));
      return id;
    },
    dir: (id) => storage.dir(id),
    async finalize(id, { events, startedAt, endedAt, durationMs, env }) {
      await storage.finalize(id, { events: redactEvents(events), pauses: [], startedAt, endedAt, durationMs, mimeType: 'video/webm', env: sanitizeMeta(env) });
      if (drive.connected) await patchDrive(id, { status: 'pending' });
      processInBackground(id);
    },
    async screenshot(meta, png) {
      const id = newId();
      await storage.create(id, sanitizeMeta(meta));
      if (folderOf(folders.lastUsed)) await storage.updateWith(id, (r) => (r.folderId = folders.lastUsed));
      await storage.writeImage(id, png);
      await storage.updateWith(id, (r) => {
        r.type = 'screenshot';
        r.status = 'ready';
        r.startedAt = Date.parse(r.createdAt);
        r.durationMs = null;
        r.eventCounts = null;
        r.image = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
        r.meta = { ...r.meta, type: 'screenshot', description: '', kind: 'bug' };
      });
      schedulePoster(id, storage.imagePath(id));
      if (drive.connected) {
        reserveDriveLink(await storage.get(id));
        scheduleDriveRefresh(id, 4000);
      }
      return id;
    },
    remove: (id) => storage.remove(id),
  },
});
phone.init().catch((err) => console.error('[phone] start failed:', err.message));

app.get('/api/phone', localOnly, (req, res) => res.json(phone.status()));
app.post('/api/phone/tools', adminOnly, async (req, res, next) => {
  try {
    await phone.installTools();
    res.json(phone.status());
  } catch (err) {
    next(err);
  }
});
app.post('/api/phone/pair/qr', adminOnly, async (req, res, next) => {
  try {
    res.json(await phone.pairQr());
  } catch (err) {
    next(err);
  }
});
app.post('/api/phone/pair/code', adminOnly, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    res.json(await phone.pairCode(req.body?.code, String(req.body?.address || '').trim() || undefined));
  } catch (err) {
    next(err);
  }
});
app.post('/api/phone/pair/cancel', adminOnly, (req, res) => {
  phone.cancelPair();
  res.json(phone.status());
});
app.post('/api/phone/connect', adminOnly, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    res.json(await phone.connect(String(req.body?.address || '').trim()));
  } catch (err) {
    next(err);
  }
});
app.put('/api/phone/prefs', localOnly, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    await phone.setPrefs(req.body || {});
    res.json(phone.status());
  } catch (err) {
    next(err);
  }
});
// Opened on this computer after a phone screenshot: hands over to the extension's editor
// (a web page may open an extension page that the extension lists as web-accessible).
app.get('/phone/open/:id', localOnly, async (req, res) => {
  const id = ID_PATTERN.test(req.params.id) ? req.params.id : null;
  const record = id && (await storage.get(id).catch(() => null));
  if (!record) return res.status(404).type('text').send('Not found');
  const ext = phone.prefs.extensionId;
  const viewer = `/r/${id}?create=1`;
  if (record.type !== 'screenshot' || !ext) return res.redirect(viewer);
  const editor = `chrome-extension://${ext}/snap.html?id=${id}`;
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Opening the screenshot…</title>
<style>body{font:15px system-ui,sans-serif;display:grid;place-items:center;height:90vh;color:#444}a{color:inherit}</style>
<p>Opening the screenshot editor… <a href="${viewer}">Open it in the player instead</a></p>
<script>location.replace(${JSON.stringify(editor)});setTimeout(function(){location.replace(${JSON.stringify(viewer)})},2500);</script>`);
});

app.delete('/api/phone/devices/:serial', adminOnly, async (req, res, next) => {
  try {
    res.json(await phone.forget(req.params.serial));
  } catch (err) {
    next(err);
  }
});

app.get('/r/:id', (req, res) => res.sendFile(path.join(config.publicDir, 'viewer.html')));
app.get('/settings', localOnly, (req, res) => res.sendFile(path.join(config.publicDir, 'settings.html')));
app.use(express.static(config.publicDir, {
  index: 'index.html',
  // Fonts and icons never change under the same name: no need to ask again on every page.
  // Scripts and styles are still checked each load (a quick 304), so updates show at once.
  setHeaders: (res, file) => {
    if (/\.(woff2|png|ico)$/i.test(file)) res.set('Cache-Control', 'public, max-age=604800');
  },
}));

app.use((err, req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  // File system errors name paths on this computer (and your user name): keep those in the log.
  const system = status >= 500 && typeof err.code === 'string' && /^E[A-Z]+$/.test(err.code);
  res.status(status).json({ error: system ? 'Something went wrong on the server. The details are in its log.' : err.message, ...(err.details || {}) });
});

// Uploads with no activity for 6 hours were abandoned (crash, closed window).
const SWEEP_AGE_MS = 6 * 60 * 60 * 1000;
const sweep = () =>
  storage
    .sweepAbandoned(SWEEP_AGE_MS)
    .then((ids) => ids.length && console.log(`Removed ${ids.length} abandoned upload(s)`))
    .catch((err) => console.error('sweep failed', err.message));
sweep();
setInterval(sweep, 60 * 60 * 1000).unref();

// With "only in the cloud" on, uploaded recordings leave this computer after an hour without changes.
const cloudSweep = () => cloud.sweep().catch((err) => console.error('[cloud]', err.message));
setTimeout(cloudSweep, 60 * 1000).unref();
setInterval(cloudSweep, 10 * 60 * 1000).unref();

// Uploads cut short by a restart start again.
if (drive.connected) {
  storage
    .list()
    .then((list) => list.filter((r) => r.status === 'ready' && ['pending', 'uploading'].includes(r.drive?.status)).forEach((r) => queueDriveUpload(r.id)))
    .catch(() => {});
}

// Open to other machines without sign-in, anyone on the network could read, change and delete
// every recording and use your connected accounts. Don't start like that.
if (!loopbackBind && !auth.enabled) {
  console.error(`BugSnap refuses to listen on ${config.host} without sign-in: anyone on the network could use it.`);
  console.error('Turn sign-in on: set REQUIRE_LOGIN=1 in server/.env and add a user (npm run user add <name>). Or remove HOST to keep it on this computer.');
  process.exit(1);
}

// Links from the old Google Drive sharing no longer open: forget them, so the recording can get a
// link in the bucket instead.
async function forgetDriveLinks(all) {
  for (const r of all) {
    if (r.drive && r.drive.backend !== 's3') await storage.updateWith(r.id, (x) => delete x.drive).catch(() => {});
  }
}

// Phone videos made before 1.14 were tagged full-range, which Chrome refuses to play. Fix them once,
// in the background; a shared one gets the fixed video under the same link.
async function repairPhoneVideos() {
  for (const r of await storage.list()) {
    if (!String(r.meta?.mode || '').startsWith('phone') || r.type === 'screenshot' || r.status !== 'ready') continue;
    const video = storage.videoPath(r.id);
    if (!video || (await videoColorRange(config.ffmpegPath, video)) !== 'pc') continue;
    const tmp = storage.file(r.id, 'video.fix.webm');
    try {
      await toNormalRange({ ffmpegPath: config.ffmpegPath, inPath: video, outPath: tmp });
      await fsp.copyFile(tmp, video);
      const raw = storage.file(r.id, 'video.raw.webm');
      if (existsSync(raw)) await fsp.copyFile(tmp, raw);
      const saved = await storage.updateWith(r.id, (x) => (x.videoRev = (x.videoRev || 0) + 1));
      console.log(`[phone ${r.id}] video fixed so browsers can play it`);
      if (saved.drive?.status === 'done' && saved.drive.videoId && storeOf(saved).connected) queueDriveUpload(r.id);
    } catch (err) {
      console.warn(`[phone ${r.id}] could not fix the video:`, err.message);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }
}

const server = app.listen(config.port, config.host, () => {
  // Jobs left from before a restart run again (or are marked failed if they were mid-send).
  storage
    .list()
    .then((all) => jobs.resume(all.map((r) => r.id)).then(() => forgetDriveLinks(all)))
    .then(() => repairPhoneVideos())
    .catch((err) => console.warn('[jobs] resume failed:', err.message));
  console.log(`BugSnap server on ${config.publicBaseUrl} (data: ${config.dataDir})`);
  if (auth.enabled) console.log(auth.users.length ? `Sign-in: on (${auth.users.length} user${auth.users.length === 1 ? '' : 's'})` : 'Sign-in: on, but no users yet. Add one: npm run user add <name>');
  const d = drive.status();
  if (d.provider === 's3') console.log(d.configured ? `S3 storage: ${d.bucket}, links open at ${d.viewerUrl}` : `S3 storage: not finished. Set it up at ${config.publicBaseUrl}/setup`);
  else console.log(`Share links: off, recordings stay on this computer. Set up S3 storage at ${config.publicBaseUrl}/setup`);
});
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use. Stop the other server or set PORT, e.g. PORT=4801 npm start`);
    process.exit(1);
  }
  throw err;
});
// Keep idle connections open a minute (Node's default is 5 s): autosaves and status checks reuse
// them instead of connecting again.
const keepAlive = (srv) => {
  srv.keepAliveTimeout = 65 * 1000;
  srv.headersTimeout = 70 * 1000;
};
keepAlive(server);
// "localhost" tries IPv6 (::1) first. With only 127.0.0.1 open, every new connection waited
// ~200-300 ms for that to fail. Listen on ::1 too (still only this computer can connect).
if (config.host === '127.0.0.1') {
  const v6 = http.createServer(app);
  keepAlive(v6);
  v6.on('error', () => {}); // no IPv6 on this computer, or ::1 taken: 127.0.0.1 still works
  v6.listen(config.port, '::1');
}
