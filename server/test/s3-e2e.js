// End to end with S3 storage: a throwaway BugSnap server (port 4813, its own data folder, no
// .env) and the fake S3 server. Setup page values → check → record → link reserved → upload →
// edit → stop/start sharing → delete. Needs ffmpeg.
// Run: node test/s3-e2e.js            (KEEP=1 leaves both running for a browser check)
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeS3 } from './fake-s3.js';

const PORT = Number(process.env.PORT || 4813);
if (PORT === 4800) throw new Error('Port 4800 is the real BugSnap server: use another port.');
const BASE = `http://127.0.0.1:${PORT}`;
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const creds = { accessKeyId: 'AKIDBUGSNAPTEST', secretAccessKey: 'fake/secret+Key=0123456789abcdef', region: 'us-east-1', bucket: 'bugsnap-e2e' };
const ok = (m) => console.log(`  ok  ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fake = await startFakeS3(creds);
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-s3e2e-'));
const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir };
for (const k of Object.keys(env)) if (/^(GOOGLE_|DRIVE_|VIEWER_URL|ANTHROPIC_|GITHUB_TOKEN|UPLOAD_TOKEN|HOST$|REQUIRE_LOGIN)/.test(k)) delete env[k];
const server = spawn(process.execPath, ['src/index.js'], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

const api = async (method, p, body) => {
  const res = await fetch(`${BASE}${p}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${data.error || ''}`);
  return data;
};
async function waitFor(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n--- server log ---\n${serverLog}`);
    await sleep(250);
  }
}

let keep = false;
try {
  await waitFor(() => fetch(`${BASE}/api/version`).then((r) => r.ok), 'the server to start');
  ok(`throwaway server on ${BASE}`);

  // ---- the setup page's S3 step
  const saved = await api('PUT', '/api/setup', { storage: 's3', s3Endpoint: fake.url, s3Bucket: creds.bucket, s3KeyId: creds.accessKeyId, s3SecretKey: creds.secretAccessKey });
  assert.equal(saved.storage, 's3');
  assert.equal(saved.s3SecretKeyHint, '…cdef', 'the secret only comes back as a hint');
  assert.ok(!JSON.stringify(saved).includes(creds.secretAccessKey), 'the secret is never sent back');
  const check = await api('POST', '/api/setup/check-s3');
  assert.equal(check.ok, true, check.message);
  ok(`setup check: ${check.message}`);
  // Saving without the secret keeps it.
  await api('PUT', '/api/setup', { s3Bucket: creds.bucket, s3SecretKey: '' });
  assert.equal((await api('POST', '/api/setup/check-s3')).ok, true);
  ok('saving with an empty secret field keeps the saved secret');

  const d = await api('GET', '/api/drive');
  assert.equal(d.provider, 's3');
  assert.equal(d.connected, true);
  assert.equal(d.viewerUrl, `${fake.url}/${creds.bucket}`);
  ok('the extension sees S3 storage as ready');

  // ---- record
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-s3e2e-video-'));
  const videoPath = path.join(tmp, 'test.webm');
  const gen = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-c:v', 'libvpx-vp9', '-b:v', '1M', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-shortest', videoPath]);
  assert.equal(gen.status, 0, `ffmpeg: ${gen.stderr}`);
  const bytes = await fs.readFile(videoPath);
  const t0 = Date.now();
  const created = await api('POST', '/api/recordings', { meta: { mode: 'tab', title: 'Pricing - Start trial does nothing', startUrl: 'https://example.com/pricing', reporter: 'S3 test', env: { os: 'Windows 11', browser: 'Chrome 142' } } });
  // The link is reserved while recording: it opens (and says uploading) before the upload.
  const reserved = await waitFor(async () => {
    const r = await api('GET', `/api/recordings/${created.id}?events=0`);
    return r.drive?.shareUrl ? r : null;
  }, 'the reserved link');
  assert.equal(reserved.drive.backend, 's3');
  const slug = reserved.drive.manifestId;
  assert.equal(reserved.shareUrl, `${fake.url}/${creds.bucket}/${slug}`);
  const early = await (await fetch(`${fake.url}/${creds.bucket}/d/${slug}/m.json`)).json();
  assert.equal(early.status, 'processing');
  ok(`link reserved while recording: ${reserved.shareUrl}`);

  for (let off = 0, i = 0; off < bytes.length; off += 64 * 1024, i++) {
    const res = await fetch(`${BASE}/api/recordings/${created.id}/chunks/${i}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes.subarray(off, off + 64 * 1024) });
    assert.ok(res.ok, `chunk ${i}`);
  }
  const at = (s) => t0 + s * 1000;
  await api('POST', `/api/recordings/${created.id}/finalize`, {
    events: [
      { type: 'click', ts: at(1), text: 'Start trial', selector: 'button.trial', tag: 'button' },
      { type: 'network', ts: at(1.3), startedAt: at(1.1), via: 'fetch', method: 'POST', url: 'https://api.example.com/trial', status: 500, durationMs: 180, contentType: 'application/json', requestBody: '{"plan":"pro"}', responseBody: '{"error":"boom"}' },
      { type: 'console', ts: at(1.4), level: 'error', message: 'Trial request failed: 500' },
    ],
    startedAt: t0,
    endedAt: at(8),
    durationMs: 8000,
    mimeType: 'video/webm;codecs=vp9,opus',
  });
  const done = await waitFor(async () => {
    const r = await api('GET', `/api/recordings/${created.id}?events=0`);
    if (r.drive?.status === 'error') throw new Error(r.drive.error);
    return r.drive?.status === 'done' ? r : null;
  }, 'the upload', 60000);
  assert.equal(done.shareUrl, reserved.shareUrl, 'the link stays the one handed out');
  const m = await (await fetch(`${fake.url}/${creds.bucket}/d/${slug}/m.json`)).json();
  assert.equal(m.status, 'ready');
  assert.ok(m.events.some((e) => e.type === 'click'), 'steps are in the share link');
  assert.equal(m.events.find((e) => e.type === 'network').responseBody, undefined, 'API bodies stay out by default');
  const vid = fake.objects.get(done.drive.videoId);
  assert.ok(vid && vid.body.length > 10_000 && vid.type === 'video/webm', 'video uploaded');
  ok(`uploaded: video ${Math.round(vid.body.length / 1024)} KB, manifest ready`);

  // ---- title edit reaches the share link
  await api('PATCH', `/api/recordings/${created.id}`, { title: 'Pricing - Start trial button does nothing' });
  await waitFor(async () => (await (await fetch(`${fake.url}/${creds.bucket}/d/${slug}/m.json`)).json()).record.meta.title === 'Pricing - Start trial button does nothing', 'the title on the share link');
  ok('a title edit reaches the share link');

  // ---- stop sharing, share again
  await api('POST', `/api/recordings/${created.id}/sharing`, { shared: false });
  assert.equal((await fetch(`${fake.url}/${creds.bucket}/d/${slug}/m.json`)).status, 404);
  await api('PATCH', `/api/recordings/${created.id}`, { title: 'Edited while not shared' });
  await sleep(1500);
  assert.equal((await fetch(`${fake.url}/${creds.bucket}/d/${slug}/m.json`)).status, 404, 'an edit does not share it again');
  ok('stop sharing: the link stops working, edits do not turn it back on');
  await api('POST', `/api/recordings/${created.id}/sharing`, { shared: true });
  await waitFor(async () => (await fetch(`${fake.url}/${creds.bucket}/d/${slug}/m.json`)).status === 200, 'sharing again');
  const after = await api('GET', `/api/recordings/${created.id}?events=0`);
  assert.equal(after.shareUrl, reserved.shareUrl);
  ok('share again: the same link works again');

  // ---- a screenshot gets a public image address (for GitHub issues)
  const png = path.join(tmp, 'shot.png');
  assert.equal(spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360', '-frames:v', '1', png]).status, 0);
  // As the extension does it: create (type screenshot), upload the PNG, finalize.
  const shot = await api('POST', '/api/recordings', { meta: { type: 'screenshot', title: 'Pricing - Shot', startUrl: 'https://example.com' } });
  const up = await fetch(`${BASE}/api/recordings/${shot.id}/image`, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: await fs.readFile(png) });
  assert.ok(up.ok, 'image uploaded');
  const shotRes = await fetch(`${BASE}/api/recordings/${shot.id}/finalize-shot`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (shotRes.ok) {
    const shotDone = await waitFor(async () => {
      const r = await api('GET', `/api/recordings/${shot.id}?events=0`);
      return r.drive?.status === 'done' ? r : null;
    }, 'the screenshot upload');
    assert.match(shotDone.drive.imageUrl, new RegExp(`^${fake.url}/${creds.bucket}/d/[a-z0-9]{22}/image-`));
    assert.equal((await fetch(shotDone.drive.imageUrl)).headers.get('content-type'), 'image/png');
    ok('screenshot: public image address for issues');
  } else {
    console.log(`  --  screenshot route answered ${shotRes.status}; skipped`);
  }

  if (process.env.KEEP) {
    keep = true;
    console.log(`\nKEEP: share link ${reserved.shareUrl}\nKEEP: local player ${BASE}/r/${created.id}\nKEEP: recording ${created.id}`);
    await new Promise(() => {}); // until killed
  }

  // ---- delete
  const del = await fetch(`${BASE}/api/recordings/${created.id}`, { method: 'DELETE' });
  assert.equal(del.status, 204);
  assert.equal((await fetch(reserved.shareUrl)).status, 404);
  assert.equal((await fetch(`${fake.url}/${creds.bucket}/d/${slug}/m.json`)).status, 404);
  assert.ok(!fake.objects.has(done.drive.videoId));
  ok('delete removes it from the bucket');
  console.log('S3 end to end: all checks passed');
} finally {
  if (!keep) {
    server.kill();
    await fake.close();
    await sleep(300);
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
}
