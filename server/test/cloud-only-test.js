// "Keep recordings only in the cloud" end to end: a throwaway BugSnap server and the fake S3
// server. Files leave this computer only when the bucket surely has them, and everything still
// works from there. Needs ffmpeg. Run: node test/cloud-only-test.js
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeS3 } from './fake-s3.js';
import { SetupStore } from '../src/setup.js';

const PORT = Number(process.env.PORT || 4818);
if (PORT === 4800) throw new Error('Port 4800 is the real BugSnap server: use another port.');
const BASE = `http://127.0.0.1:${PORT}`;
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const creds = { accessKeyId: 'AKIDBUGSNAPTEST', secretAccessKey: 'fake/secret+Key=0123456789abcdef', region: 'us-east-1', bucket: 'bugsnap-e2e' };
const ok = (m) => console.log(`  ok  ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fake = await startFakeS3(creds);
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-cloudonly-'));
// The default covers only recordings made after it started. A date ahead makes every one here "older".
await fs.writeFile(path.join(dataDir, 'setup.json'), JSON.stringify({ cloudOnlySince: '2999-01-01' }));
const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, BUGSNAP_CLOUD_ONLY_GRACE_MS: '0' };
for (const k of Object.keys(env)) if (/^(GOOGLE_|DRIVE_|VIEWER_URL|ANTHROPIC_|GITHUB_TOKEN|UPLOAD_TOKEN|HOST$|REQUIRE_LOGIN)/.test(k)) delete env[k];
const server = spawn(process.execPath, ['src/index.js'], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));

const raw = (method, p, body, headers = {}) => fetch(`${BASE}${p}`, { method, body, headers });
const api = async (method, p, body) => {
  const res = await raw(method, p, body ? JSON.stringify(body) : undefined, body ? { 'Content-Type': 'application/json' } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${data.error || ''}`);
  return data;
};
async function waitFor(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n--- server log ---\n${log}`);
    await sleep(150);
  }
}
const has = (id, name) => existsSync(path.join(dataDir, id, name));
const get = (id) => api('GET', `/api/recordings/${id}?events=0`);
const uploaded = (id) => waitFor(async () => { const r = await get(id); return r.drive?.status === 'done' ? r : null; }, `the upload of ${id}`);
const sweep = () => api('POST', '/api/drive/prefs', { cloudOnly: true });
const gone = (id, name) => waitFor(async () => { await sweep(); return !has(id, name); }, `${name} to leave this computer`);
const bytesOf = async (res) => Buffer.from(await res.arrayBuffer());
const manifest = async (r) => (await fetch(`${fake.url}/${creds.bucket}/d/${r.drive.manifestId}/m.json`)).json();

const ffmpeg = (...a) => assert.equal(spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a]).status, 0, 'ffmpeg');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-cloudonly-src-'));
async function record(title) {
  const { id } = await api('POST', '/api/recordings', { meta: { mode: 'tab', title, startUrl: 'https://example.com' } });
  const t0 = Date.now();
  assert.ok((await raw('PUT', `/api/recordings/${id}/chunks/0`, video, { 'Content-Type': 'application/octet-stream' })).ok);
  await api('POST', `/api/recordings/${id}/finalize`, { events: [{ type: 'click', ts: t0 + 2500, text: 'Buy', selector: '#buy', tag: 'button' }], startedAt: t0, endedAt: t0 + 6000, durationMs: 6000, mimeType: 'video/webm' });
  return id;
}

let video;
try {
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=6', '-c:v', 'libvpx-vp9', '-b:v', '1M', '-deadline', 'realtime', '-cpu-used', '8', path.join(tmp, 'v.webm'));
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=640x360', '-frames:v', '1', path.join(tmp, 'a.png'));
  ffmpeg('-f', 'lavfi', '-i', 'smptebars=size=640x360', '-frames:v', '1', path.join(tmp, 'b.png'));
  video = await fs.readFile(path.join(tmp, 'v.webm'));
  const [original, marked] = await Promise.all(['a.png', 'b.png'].map((f) => fs.readFile(path.join(tmp, f))));
  await waitFor(() => fetch(`${BASE}/api/version`).then((r) => r.ok), 'the server');
  await api('PUT', '/api/setup', { storage: 's3', s3Endpoint: fake.url, s3Bucket: creds.bucket, s3KeyId: creds.accessKeyId, s3SecretKey: creds.secretAccessKey });

  // ---- on by default, for new recordings only
  const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-setup-'));
  const store = new SetupStore({ dataDir: fresh });
  await store.load();
  await store.startCloudOnly();
  assert.ok(store.cloudOnly && Date.now() - Date.parse(store.saved.cloudOnlySince) < 5000);
  await store.update({ cloudOnly: false });
  await store.startCloudOnly();
  assert.ok(!store.cloudOnly && !store.saved.cloudOnlySince, 'turned off stays off');
  await fs.rm(fresh, { recursive: true, force: true });
  const id = await record('Main');
  const before = await uploaded(id);
  assert.equal((await api('GET', '/api/drive')).cloudOnly, true);
  await sleep(2000); // a round runs a second after the upload
  assert.ok(has(id, 'video.webm') && has(id, 'video.raw.webm'));
  ok('on by default, but files from before it stay');

  // ---- opened from the bucket while the file is still here; from here if the bucket fails
  const reads = () => fake.log.filter((l) => l.method === 'GET' && l.key === before.drive.videoId).length;
  const n = reads();
  assert.equal((await raw('GET', `/api/recordings/${id}/video`)).status, 200);
  assert.equal(reads(), n + 1, 'streamed from the bucket');
  const held = fake.objects.get(before.drive.videoId);
  fake.objects.delete(before.drive.videoId);
  const local = await raw('GET', `/api/recordings/${id}/video`);
  assert.equal(local.status, 200);
  assert.ok((await fs.readFile(path.join(dataDir, id, 'video.webm'))).equals(await bytesOf(local)));
  fake.objects.set(before.drive.videoId, held);
  ok('opening streams from the cloud, with the local file as a fallback');

  // ---- a bad copy in the bucket: nothing is removed
  const key = before.drive.videoId;
  const good = fake.objects.get(key);
  fake.objects.set(key, { ...good, body: good.body.subarray(0, 100) });
  await sweep();
  await waitFor(async () => /different size/.test(log), 'the size warning');
  assert.ok(has(id, 'video.webm') && has(id, 'video.raw.webm'));
  fake.objects.delete(key);
  await sweep();
  await waitFor(async () => /not readable \(404\)/.test(log), 'the missing warning');
  assert.ok(has(id, 'video.webm') && has(id, 'video.raw.webm'));
  fake.objects.set(key, good);
  ok('a damaged or missing cloud copy: the local file is kept');

  // ---- removed, and still plays
  const localBytes = await fs.readFile(path.join(dataDir, id, 'video.webm'));
  await gone(id, 'video.webm');
  assert.ok(!has(id, 'video.raw.webm'));
  for (const f of ['record.json', 'events.json', 'poster.jpg']) assert.ok(has(id, f), `${f} stays`);
  const full = await raw('GET', `/api/recordings/${id}/video`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/webm');
  assert.ok(localBytes.equals(await bytesOf(full)), 'the same video');
  const part = await raw('GET', `/api/recordings/${id}/video`, undefined, { Range: 'bytes=100-299' });
  assert.equal(part.status, 206);
  assert.ok(localBytes.subarray(100, 300).equals(await bytesOf(part)), 'seeking works');
  assert.ok(!has(id, 'video.webm'), 'playing does not bring it back');
  assert.equal((await api('GET', '/api/recordings')).find((r) => r.id === id).hasPoster, true);
  ok('uploaded video removed; it plays and seeks from the bucket');

  // ---- edits keep the logs in the share link
  await api('PATCH', `/api/recordings/${id}`, { title: 'Renamed' });
  await waitFor(async () => (await manifest(before)).record.meta.title === 'Renamed', 'the new title');
  assert.ok((await manifest(before)).events.some((e) => e.type === 'click'));
  ok('renaming keeps the steps on the share link');

  // ---- a frame, then a trim
  const frame = await api('POST', `/api/recordings/${id}/frames/extract`, { at: 1 });
  assert.equal(frame.width, 640);
  const frameRec = await uploaded(frame.id);
  await gone(id, 'video.webm');
  await api('POST', `/api/recordings/${id}/trim`, { start: 1, end: 4 });
  const trimmed = await waitFor(async () => { const r = await get(id); return r.drive?.status === 'done' && r.drive.videoId !== key ? r : null; }, 'the trimmed upload');
  assert.equal(trimmed.shareUrl, before.shareUrl, 'the link stays');
  await gone(id, 'video.webm');
  assert.ok(!localBytes.equals(await bytesOf(await raw('GET', `/api/recordings/${id}/video`))), 'the trimmed video is served');
  ok('frames and trimming work from the cloud copy, same link');

  // ---- stop sharing with the only copy in the bucket
  await gone(frame.id, 'image.png');
  await api('POST', `/api/recordings/${id}/sharing`, { shared: false });
  assert.ok(has(id, 'video.webm') && has(frame.id, 'image.png'), 'brought back first');
  assert.ok(!fake.objects.has(trimmed.drive.videoId) && !fake.objects.has(frameRec.drive.videoId));
  await sweep();
  await sleep(700);
  assert.ok(has(id, 'video.webm'), 'an unshared recording is never removed');
  await api('POST', `/api/recordings/${id}/sharing`, { shared: true });
  await waitFor(async () => (await fetch(`${fake.url}/${creds.bucket}/d/${before.drive.manifestId}/m.json`)).ok, 'sharing again');
  ok('stop sharing brings the file back first; share again works');

  // ---- stop sharing when the bucket can't give it back: nothing is deleted
  const id2 = await record('Second');
  const second = await uploaded(id2);
  await gone(id2, 'video.webm');
  const saved = fake.objects.get(second.drive.videoId);
  fake.objects.delete(second.drive.videoId);
  assert.equal((await raw('POST', `/api/recordings/${id2}/sharing`, '{"shared":false}', { 'Content-Type': 'application/json' })).status, 502);
  assert.ok(fake.objects.has(`d/${second.drive.manifestId}/m.json`), 'still shared');
  assert.equal((await raw('GET', `/api/recordings/${id2}/video`)).status, 404);
  fake.objects.set(second.drive.videoId, saved);
  ok('if it cannot be brought back, stop sharing refuses');

  // ---- screenshots
  const { id: shot } = await api('POST', '/api/recordings', { meta: { type: 'screenshot', title: 'Shot' } });
  const png = { 'Content-Type': 'image/png' };
  await raw('PUT', `/api/recordings/${shot}/original`, original, png);
  await raw('PUT', `/api/recordings/${shot}/image`, marked, png);
  await api('PUT', `/api/recordings/${shot}/annotations`, { shapes: [{ type: 'blur' }] });
  await api('POST', `/api/recordings/${shot}/finalize-shot?now=1`, { width: 640, height: 360 });
  await uploaded(shot);
  await gone(shot, 'image.png');
  assert.ok(!has(shot, 'original.png') && !has(shot, 'annotations.json'));
  for (const name of ['image', 'original']) assert.ok(marked.equals(await bytesOf(await raw('GET', `/api/recordings/${shot}/${name}`))), `${name} is the marked image`);
  assert.deepEqual((await api('GET', `/api/recordings/${shot}/annotations`)).shapes, []);
  assert.ok(![...fake.objects.values()].some((o) => original.equals(o.body)), 'the unmarked original never went to the bucket');
  // Edit it again: marks on top of the flattened image must not be drawn twice next time.
  await raw('PUT', `/api/recordings/${shot}/image`, original, png);
  await api('PUT', `/api/recordings/${shot}/annotations`, { shapes: [{ type: 'arrow' }] });
  await api('POST', `/api/recordings/${shot}/finalize-shot?now=1`, { width: 640, height: 360 });
  assert.deepEqual((await api('GET', `/api/recordings/${shot}/annotations`)).shapes, []);
  ok('screenshots: opened and edited again from the cloud copy, marks not doubled');

  // ---- turned off again, and delete
  await uploaded(shot);
  await api('POST', '/api/drive/prefs', { cloudOnly: false });
  const id3 = await record('Third');
  await uploaded(id3);
  await sleep(500);
  assert.ok(has(id3, 'video.webm'));
  assert.equal((await raw('DELETE', `/api/recordings/${id2}`)).status, 204);
  assert.ok(!fake.objects.has(second.drive.videoId) && !existsSync(path.join(dataDir, id2)));
  ok('turned off: new files stay. Delete removes the cloud copy too');
  console.log('Cloud only: all checks passed');
} catch (err) {
  console.error(log.slice(-3000));
  throw err;
} finally {
  server.kill();
  await fake.close();
  await sleep(300);
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
}
