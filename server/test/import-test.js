// Bugs from a customer's link (attached as it is) or a video file: run against a server started with
// BUGSNAP_IMPORT_ALLOW_PRIVATE=1 (it fetches from the little site this test serves on 127.0.0.1).
//   BASE_URL=http://localhost:4813 node test/import-test.js
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanLink, previewLink, ImportError } from '../src/importer.js';

const BASE = process.env.BASE_URL || 'http://localhost:4813';
const TOKEN = process.env.UPLOAD_TOKEN || '';
const auth = TOKEN ? { 'X-Upload-Token': TOKEN } : {};
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
let passed = 0;
const ok = (name) => (passed++, console.log(`ok - ${name}`));

// ---- links as people paste them
assert.equal(cleanLink(' www.example.com/a.png '), 'https://www.example.com/a.png');
assert.throws(() => cleanLink('javascript:alert(1)'), ImportError);
assert.throws(() => cleanLink('hello'), ImportError);
ok('links are cleaned');

// ---- never this computer or the local network
for (const url of ['http://127.0.0.1:4800/api/recordings', 'http://localhost/x.png', 'http://192.168.1.1/x.png', 'http://[::1]/x']) {
  const p = await previewLink(url);
  assert.match(p.note, /local network/, url);
  assert.equal(p.image, null);
}
ok('local addresses are never opened');

// ---- a little site with an image, a video and pages about them
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugsnap-import-'));
const mp4 = path.join(dir, 'bug clip.mp4');
const gen = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', mp4]);
assert.equal(gen.status, 0, String(gen.stderr));
const png = path.join(dir, 'shot.png');
assert.equal(spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x200', '-frames:v', '1', png]).status, 0);

const site = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${site.address().port}`;
  if (req.url === '/shot.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(fs.readFileSync(png));
  if (req.url.startsWith('/files/clip')) return res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Disposition': 'attachment; filename="bug clip.mp4"' }).end(fs.readFileSync(mp4));
  if (req.url === '/go') return res.writeHead(302, { Location: '/shot.png' }).end();
  if (req.url === '/share/loomish') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<html><head><meta property="og:title" content="Checkout button does nothing &amp; spins"><meta property="og:site_name" content="Loomish"><meta property="og:video" content="${base}/embed/1"><meta property="og:image" content="${base}/shot.png"></head></html>`);
  if (req.url === '/share/plain') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><head><title>Private video</title></head></html>');
  if (req.url === '/hang') return; // never answers
  if (req.url === '/private') return res.writeHead(403).end();
  if (req.url === '/notes.pdf') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('%PDF-1.4');
  res.writeHead(404).end();
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;
const importLink = (url) => fetch(`${BASE}/api/import/link`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });

const get = async (rid) => (await fetch(`${BASE}/api/recordings/${rid}?events=0`, { headers: auth })).json();
const made = [];
async function linkBug(url) {
  const res = await importLink(url);
  assert.equal(res.status, 201, res.status === 201 ? '' : await res.text());
  const out = await res.json();
  made.push(out.id);
  return get(out.id);
}

try {
  // A link is the attachment: a "link" record, never a downloaded copy.
  let rec = await linkBug(`${SITE}/files/clip?token=abc123secret`);
  assert.equal(rec.type, 'link');
  assert.equal(rec.status, 'ready');
  assert.equal(rec.meta.sourceUrl, `${SITE}/files/clip?token=abc123secret`);
  assert.equal(rec.meta.linkKind, 'video');
  assert.equal(rec.meta.title, 'bug clip.mp4');
  assert.equal(rec.shareUrl, rec.meta.sourceUrl);
  assert.equal((await fetch(`${BASE}/api/recordings/${rec.id}/video`, { headers: auth })).status, 404);
  ok('a video link is attached as it is (nothing downloaded)');

  const draft = await (await fetch(`${BASE}/api/recordings/${rec.id}/github/draft`, { headers: auth })).json();
  assert.equal(draft.link, rec.meta.sourceUrl);
  assert.ok(draft.body.includes(`**Attachment:** ${rec.meta.sourceUrl}`), draft.body);
  assert.ok(!draft.body.includes('/r/'), 'no BugSnap link in the issue');
  const share = await (await fetch(`${BASE}/api/recordings/${rec.id}/share`, { method: 'POST', headers: auth })).json();
  assert.equal(share.shareUrl, rec.meta.sourceUrl);
  ok("the issue and the share link are the customer's link");

  rec = await linkBug(`${SITE}/share/loomish`);
  assert.equal(rec.meta.title, 'Checkout button does nothing & spins');
  assert.equal(rec.meta.site, 'Loomish');
  assert.equal(rec.meta.linkKind, 'video');
  assert.ok(rec.image?.width === 320, JSON.stringify(rec.image));
  assert.equal((await fetch(`${BASE}/api/recordings/${rec.id}/image`)).status, 200);
  ok("a video page's title and preview picture make the card");

  rec = await linkBug(`${SITE}/go`);
  assert.equal(rec.meta.linkKind, 'image');
  assert.ok(rec.image?.width === 320);
  ok('an image link (after a redirect) shows the image on the card');

  rec = await linkBug(`${SITE}/share/plain`);
  assert.equal(rec.meta.title, 'Private video');
  assert.equal(rec.image, null);
  ok('a page without a picture still makes a card');

  for (const url of [`${SITE}/private`, `${SITE}/notes.pdf`]) {
    rec = await linkBug(url);
    assert.equal(rec.type, 'link');
    assert.equal(rec.meta.sourceUrl, url);
  }
  ok('private links and other files are still attached');

  const t0 = Date.now();
  rec = await linkBug(`${SITE}/hang`);
  assert.equal(rec.type, 'link');
  assert.ok(Date.now() - t0 < 30000);
  ok("a link that doesn't answer is attached after 20 seconds at most");

  const bad = await importLink('not a link');
  assert.equal(bad.status, 400);
  ok('text that is not a link is refused');

  // A video file dropped in.
  let res = await fetch(`${BASE}/api/import/video?name=${encodeURIComponent('From customer.mp4')}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'video/mp4' }, body: fs.readFileSync(mp4) });
  assert.equal(res.status, 201);
  const file = await res.json();
  const fileRec = await (await fetch(`${BASE}/api/recordings/${file.id}?events=0`, { headers: auth })).json();
  assert.equal(fileRec.meta.title, 'From customer');
  assert.equal(fileRec.meta.source, 'file');
  ok('a video file uploads and converts');

  res = await fetch(`${BASE}/api/import/video?name=x.mp4`, { method: 'POST', headers: { ...auth, 'Content-Type': 'video/mp4' }, body: 'this is not a video at all' });
  assert.equal(res.status, 415);
  ok('a file that is not a video is refused');

  for (const rid of [...made, file.id]) await fetch(`${BASE}/api/recordings/${rid}`, { method: 'DELETE', headers: auth });
} finally {
  site.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`${passed} import tests passed`);
