// Offline test of the S3 storage publisher against the fake S3 server (test/fake-s3.js).
// Covers: the setup check, the player upload, reserving a link, single and multipart uploads,
// the forwarding page, manifest refresh, stopping and restarting sharing, trims, screenshots,
// delete, and readable errors for a wrong key, bucket or region.
// Run: node test/s3-mock.js
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { S3Store, regionOf, guessPublicUrl } from '../src/s3.js';
import { startFakeS3 } from './fake-s3.js';

const creds = { accessKeyId: 'AKIDBUGSNAPTEST', secretAccessKey: 'fake/secret+Key=0123456789abcdef', region: 'us-west-004', bucket: 'bugsnap-test' };
const fake = await startFakeS3(creds);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-s3-'));
const ok = (name) => console.log(`  ok  ${name}`);

try {
  // ---- helpers
  assert.equal(regionOf('https://s3.us-west-004.backblazeb2.com'), 'us-west-004');
  assert.equal(regionOf('https://s3.eu-central-003.backblazeb2.com'), 'eu-central-003');
  assert.equal(regionOf('https://abc123.r2.cloudflarestorage.com'), 'auto');
  assert.equal(regionOf('https://s3.ap-southeast-1.wasabisys.com'), 'ap-southeast-1');
  assert.equal(regionOf('http://127.0.0.1:9000'), 'us-east-1');
  assert.equal(guessPublicUrl('https://s3.us-west-004.backblazeb2.com', 'my-bugs'), 'https://my-bugs.s3.us-west-004.backblazeb2.com');
  assert.equal(guessPublicUrl('https://s3.us-west-004.backblazeb2.com', 'My_Bugs'), 'https://s3.us-west-004.backblazeb2.com/My_Bugs');
  assert.equal(guessPublicUrl('https://abc.r2.cloudflarestorage.com', 'x'), '');
  ok('region and public address from the endpoint');

  const video = path.join(dir, 'video.webm');
  const bigVideo = path.join(dir, 'big.webm');
  const shot = path.join(dir, 'shot.png');
  const poster = path.join(dir, 'poster.jpg');
  await fs.writeFile(video, Buffer.alloc(300_000, 1));
  await fs.writeFile(bigVideo, Buffer.alloc(40 * 1024 * 1024 + 777, 2)); // multipart: 16 + 16 + 8 MiB
  await fs.writeFile(shot, Buffer.from('png-v1'));
  await fs.writeFile(poster, Buffer.from('jpeg'));

  const store = new S3Store({ dataDir: dir });
  await store.load();
  assert.equal(store.configured, false);
  store.configure({ endpoint: fake.url, bucket: creds.bucket, accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, region: creds.region });
  assert.equal(store.publicBase, `${fake.url}/${creds.bucket}`);
  assert.equal(store.configured, true);

  // ---- setup check: wrong values give plain answers
  const wrong = async (patch, re) => {
    const s = new S3Store({ dataDir: dir });
    s.configure({ endpoint: fake.url, bucket: creds.bucket, accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, region: creds.region, ...patch });
    const r = await s.test();
    assert.equal(r.ok, false);
    assert.match(r.message, re);
  };
  await wrong({ secretAccessKey: 'nope' }, /key ID or secret key is wrong/);
  await wrong({ accessKeyId: 'AKIDOTHER' }, /key ID or secret key is wrong/);
  await wrong({ bucket: 'other-bucket' }, /no bucket called "other-bucket"/);
  await wrong({ region: 'eu-central-003' }, /region does not match/);
  await wrong({ publicUrl: `${fake.url}/elsewhere` }, /doesn't show the file/);
  ok('wrong key, bucket, region and public address are explained');

  const htmlAsText = await startFakeS3({ ...creds, servesHtmlAs: 'text/plain' });
  const s2 = new S3Store({ dataDir: dir });
  s2.configure({ endpoint: htmlAsText.url, bucket: creds.bucket, accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, region: creds.region });
  const r2 = await s2.test();
  assert.equal(r2.ok, false);
  assert.match(r2.message, /serves web pages as "text\/plain"/);
  await htmlAsText.close();
  ok('a storage that will not serve pages is caught');

  const check = await store.test();
  assert.equal(check.ok, true, check.message);
  assert.ok(![...fake.objects.keys()].some((k) => k.startsWith('bugsnap-check-')), 'the check file is removed');
  const index = fake.objects.get('p/index.html');
  assert.ok(index, 'player uploaded');
  assert.match(index.type, /text\/html/);
  assert.match(index.body.toString(), new RegExp(`"storageUrl":"${fake.url}/${creds.bucket}"`));
  assert.ok(fake.objects.get('p/viewer.js') && fake.objects.get('p/tokens.css'), 'player assets uploaded');
  assert.ok([...fake.objects.keys()].some((k) => k.startsWith('p/fonts/')), 'fonts uploaded');
  ok('setup check passes and uploads the share player');

  // The player is uploaded again only when it changed.
  const putsBefore = fake.log.filter((l) => l.method === 'PUT').length;
  await store.syncPlayer();
  assert.equal(fake.log.filter((l) => l.method === 'PUT').length, putsBefore, 'unchanged player is not uploaded again');
  const reloaded = new S3Store({ dataDir: dir });
  await reloaded.load();
  assert.ok(reloaded.saved.playerHash, 'player version remembered across restarts');
  ok('player upload happens once per version');

  // ---- reserve a link
  const record = { id: 'rec1', type: 'recording', createdAt: '2026-12-12T00:00:00Z', meta: { title: 'Login - button does nothing', description: 'secret details' }, drive: {}, github: [{ number: 1 }] };
  const reserved = await store.reserve(record);
  assert.equal(reserved.backend, 's3');
  assert.match(reserved.manifestId, /^[a-z0-9]{22}$/);
  assert.equal(reserved.shareUrl, `${fake.url}/${creds.bucket}/${reserved.manifestId}`);
  const slug = reserved.manifestId;
  // The link works at once (anyone, no signature) and forwards to the player.
  let res = await fetch(reserved.shareUrl);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const page = await res.text();
  assert.ok(page.includes(`p/index.html?id=${slug}`), 'forwards to the player');
  res = await fetch(`${store.publicBase}/d/${slug}/m.json`);
  assert.equal((await res.json()).status, 'processing');
  ok('a reserved link opens at once and says "uploading"');

  // ---- publish into the reserved link
  const events = [{ type: 'network', url: 'https://x', requestBody: 'password=1', responseBody: 'token' }, { type: 'click', text: 'Save' }];
  const done = await store.publish({ record, events, videoPath: video, posterPath: poster, reserved: { ...reserved } });
  assert.equal(done.manifestId, slug);
  assert.equal(done.shareUrl, reserved.shareUrl, 'the link handed out stays the same');
  assert.match(done.videoId, new RegExp(`^d/${slug}/video-[a-z0-9]+\\.webm$`));
  const m = await (await fetch(`${store.publicBase}/d/${slug}/m.json`)).json();
  assert.equal(m.status, 'ready');
  assert.equal(m.video.id, done.videoId);
  assert.equal(m.record.drive, undefined, 'upload bookkeeping stays out');
  assert.equal(m.record.github, undefined, 'issue list stays out');
  assert.equal(m.events[0].requestBody, undefined, 'bodies stay out by default');
  assert.ok(m.posterData.startsWith('data:image/jpeg;base64,'));
  res = await fetch(`${store.publicBase}/${done.videoId}`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(res.status, 206, 'video can be streamed in pieces');
  assert.equal(fake.objects.get(done.videoId).type, 'video/webm');
  ok('publish fills the reserved link (manifest, video, privacy)');

  // Publishing again without changes keeps the uploaded video.
  const uploadsBefore = fake.log.filter((l) => l.method === 'PUT' && l.key.endsWith('.webm')).length;
  const again = await store.publish({ record, events, videoPath: video, posterPath: poster, reserved: { ...reserved, ...done } });
  assert.equal(again.videoId, done.videoId);
  assert.equal(fake.log.filter((l) => l.method === 'PUT' && l.key.endsWith('.webm')).length, uploadsBefore);
  ok('a retry does not upload the video again');

  // Title change: manifest only.
  record.meta.title = 'Login - Save button does nothing';
  await store.refreshManifest({ record: { ...record, drive: { ...reserved, ...done } }, events, posterPath: poster });
  assert.equal((await (await fetch(`${store.publicBase}/d/${slug}/m.json`)).json()).record.meta.title, 'Login - Save button does nothing');
  ok('manifest refresh after an edit');

  // ---- trim: a big new video replaces the old one (multipart), same link
  const trimmed = await store.publish({ record, events, videoPath: bigVideo, posterPath: poster, reserved: { ...reserved, ...done, needsVideo: true } });
  assert.notEqual(trimmed.videoId, done.videoId);
  assert.equal(trimmed.shareUrl, reserved.shareUrl);
  assert.equal(fake.objects.get(trimmed.videoId).body.length, 40 * 1024 * 1024 + 777);
  assert.ok(!fake.objects.has(done.videoId), 'old video removed');
  assert.ok(fake.log.some((l) => l.query.includes('partNumber=3')), 'went up in three pieces');
  assert.equal(fake.uploads.size, 0, 'no unfinished multipart uploads left');
  ok('trim replaces the video with a multipart upload, link unchanged');

  // ---- stop sharing, edit meanwhile, share again
  const current = { ...reserved, ...trimmed };
  await store.unshare([current.manifestId, current.videoId]);
  assert.equal((await fetch(`${store.publicBase}/d/${slug}/m.json`)).status, 404, 'details gone');
  assert.equal((await fetch(`${store.publicBase}/${current.videoId}`)).status, 404, 'video gone');
  assert.equal((await fetch(reserved.shareUrl)).status, 200, 'the page stays, so the player can say "no longer shared"');
  await store.refreshManifest({ record: { ...record, drive: { ...current, unshared: true } }, events, posterPath: poster });
  const whileOff = await store.publish({ record, events, videoPath: bigVideo, posterPath: poster, reserved: { ...current, unshared: true } });
  assert.equal(whileOff.videoId, current.videoId);
  assert.equal((await fetch(`${store.publicBase}/d/${slug}/m.json`)).status, 404, 'edits while stopped do not share it again');
  const back = await store.publish({ record, events, videoPath: bigVideo, posterPath: poster, reserved: { ...current, unshared: false } });
  assert.equal(back.shareUrl, reserved.shareUrl);
  assert.equal((await fetch(`${store.publicBase}/d/${slug}/m.json`)).status, 200);
  assert.equal((await fetch(`${store.publicBase}/${back.videoId}`)).status, 200);
  ok('stop sharing removes the files; share again brings back the same link');

  // ---- screenshots: each edit is a new file, older ones stay for issues
  const shotRecord = { id: 'shot1', type: 'screenshot', createdAt: '2026-12-12T00:00:00Z', meta: { title: 'Shot' }, drive: {} };
  const sr = await store.reserve(shotRecord);
  const s1 = await store.publish({ record: shotRecord, events: [], videoPath: shot, posterPath: null, reserved: sr });
  assert.match(s1.videoId, /image-[a-z0-9]+\.png$/);
  assert.equal(s1.imageUrl, `${store.publicBase}/${s1.videoId}`);
  assert.equal((await fetch(s1.imageUrl)).headers.get('content-type'), 'image/png');
  await new Promise((r) => setTimeout(r, 5));
  await fs.writeFile(shot, Buffer.from('png-v2'));
  const s2b = await store.publish({ record: shotRecord, events: [], videoPath: shot, posterPath: null, reserved: { ...sr, ...s1 } });
  assert.notEqual(s2b.videoId, s1.videoId);
  assert.equal(await (await fetch(s2b.imageUrl)).text(), 'png-v2');
  assert.equal((await fetch(s1.imageUrl)).status, 200, 'the earlier image still opens');
  ok('screenshot edits get a new file; images already in issues keep working');

  // ---- delete
  await store.deleteFiles([back.manifestId, back.videoId]);
  assert.equal((await fetch(reserved.shareUrl)).status, 404);
  assert.equal((await fetch(`${store.publicBase}/d/${slug}/m.json`)).status, 404);
  assert.equal((await fetch(`${store.publicBase}/${back.videoId}`)).status, 404);
  ok('delete removes the page, details and video');

  // ---- a publish without a reservation (made before S3 was set up)
  const late = await store.publish({ record: { ...record, id: 'rec2' }, events, videoPath: video, posterPath: poster, reserved: { needsVideo: true } });
  assert.match(late.manifestId, /^[a-z0-9]{22}$/);
  assert.equal((await fetch(late.shareUrl)).status, 200);
  ok('older recordings get a fresh link');

  console.log('S3 storage: all checks passed');
} finally {
  await fake.close();
  await fs.rm(dir, { recursive: true, force: true });
}
