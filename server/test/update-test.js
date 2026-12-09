// Updates (src/update.js) without GitHub: a release ZIP made with git archive (as the Release
// workflow does), served by a fake fetch, installed into a temporary copy of BugSnap.
//   node test/update-test.js
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Updater, compareVersions, readZip, _test } from '../src/update.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bugsnap-update-'));
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const manifest = (v) => JSON.stringify({ manifest_version: 3, name: 'BugSnap', version: v });

// ---- versions and paths
assert.equal(compareVersions('1.10.0', '1.9.2'), 1);
assert.equal(compareVersions('v1.9.0', '1.9.0'), 0);
assert.equal(compareVersions('1.9.0', '1.9.1'), -1);
assert.equal(_test.relName('bugsnap-1.10.0/server/src/index.js'), 'server/src/index.js');
assert.equal(_test.relName('bugsnap-1.10.0/../evil.js'), null);
assert.equal(_test.relName('bugsnap-1.10.0/a/../../evil.js'), null);
assert.equal(_test.relName('bugsnap-1.10.0/C:/evil.js'), null);
assert.ok(_test.kept('server/data/setup.json') && _test.kept('server/.env') && _test.kept('server/node_modules/x/y.js'));
assert.ok(!_test.kept('server/src/data.js'));

// ---- the release: a git repository with version 1.10.0, archived like the Release workflow
const rel = path.join(tmp, 'release');
write(rel, 'extension/manifest.json', manifest('1.10.0'));
write(rel, 'extension/background.js', '// new background\n');
write(rel, 'server/src/index.js', '// new server\n');
write(rel, 'server/package-lock.json', '{"lockfileVersion":3}\n');
write(rel, 'server/data/should-not-ship.txt', 'release data\n');
write(rel, 'server/.env', 'SECRET=from-release\n');
write(rel, 'README.md', 'unchanged readme\n');
write(rel, 'docs/new.md', 'a new file\n');
const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: rel, stdio: 'pipe' });
git('init', '-q');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'release');
const zipPath = path.join(tmp, 'bugsnap-1.10.0.zip');
git('archive', '--format=zip', '--prefix=bugsnap-1.10.0/', '-o', zipPath, 'HEAD');
const zip = fs.readFileSync(zipPath);
assert.ok(readZip(zip).some((f) => f.name === 'bugsnap-1.10.0/server/src/index.js'), 'git archive ZIP is readable');
let sums = `${crypto.createHash('sha256').update(zip).digest('hex')}  bugsnap-1.10.0.zip\n`;

// ---- the installed copy (1.9.0) with its own data and settings
const inst = path.join(tmp, 'install');
write(inst, 'extension/manifest.json', manifest('1.9.0'));
write(inst, 'extension/background.js', '// old background\n');
write(inst, 'server/src/index.js', '// old server\n');
write(inst, 'server/package-lock.json', '{"lockfileVersion":3}\n');
write(inst, 'server/.env', 'SECRET=mine\n');
write(inst, 'server/data/setup.json', '{"mine":true}\n');
write(inst, 'README.md', 'unchanged readme\n');
write(inst, 'old/removed-upstream.js', '// was in the last release\n');
write(inst, 'my-own-notes.txt', 'not from any release\n');
// The last update installed these files; old/removed-upstream.js is gone from the new release.
write(inst, 'server/data/update-files.json', JSON.stringify(['README.md', 'old/removed-upstream.js', 'server/src/index.js']));

let calls = [];
const fakeFetch = async (url) => {
  calls.push(url);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.endsWith('/releases/latest')) {
    return json({
      tag_name: 'v1.10.0',
      body: '## What changed\n- Paste an image to make a ticket',
      html_url: 'https://github.com/o/r/releases/tag/v1.10.0',
      published_at: '2026-12-09T00:00:00Z',
      assets: [
        { name: 'bugsnap-1.10.0.zip', browser_download_url: 'https://dl/bugsnap-1.10.0.zip' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://dl/SHA256SUMS.txt' },
      ],
    });
  }
  if (url === 'https://dl/bugsnap-1.10.0.zip') return new Response(zip);
  if (url === 'https://dl/SHA256SUMS.txt') return new Response(sums);
  return new Response('not found', { status: 404 });
};

const up = new Updater({ root: inst, dataDir: path.join(inst, 'server', 'data'), repo: 'o/r', fetchImpl: fakeFetch });
let s = await up.status();
assert.equal(s.current, '1.9.0');
assert.equal(s.latest.version, '1.10.0');
assert.ok(s.available && s.canInstall, 'update offered');
assert.match(s.latest.notes, /Paste an image/);

// ---- a damaged download changes nothing
sums = `${'0'.repeat(64)}  bugsnap-1.10.0.zip\n`;
await assert.rejects(up.install(), /checksum/);
assert.equal(read(inst, 'server/src/index.js'), '// old server\n', 'nothing written after a bad checksum');
sums = `${crypto.createHash('sha256').update(zip).digest('hex')}  bugsnap-1.10.0.zip\n`;

// ---- the real install
const done = await up.install();
assert.equal(done.version, '1.10.0');
assert.equal(read(inst, 'extension/manifest.json'), manifest('1.10.0'));
assert.equal(read(inst, 'server/src/index.js'), '// new server\n');
assert.equal(read(inst, 'docs/new.md'), 'a new file\n');
assert.equal(read(inst, 'server/.env'), 'SECRET=mine\n', '.env kept');
assert.equal(read(inst, 'server/data/setup.json'), '{"mine":true}\n', 'data kept');
assert.ok(!exists(inst, 'server/data/should-not-ship.txt'), 'nothing written into data/');
assert.ok(!exists(inst, 'old/removed-upstream.js'), 'file removed upstream is removed');
assert.ok(exists(inst, 'my-own-notes.txt'), 'files no release installed are left alone');
assert.equal(done.changed, 4, 'only changed files rewritten (manifest, background, index, new doc)');
assert.ok(!fs.readdirSync(path.join(inst, 'server', 'src')).some((f) => f.endsWith('.bsupdate')), 'no temp files left');
s = await up.status();
assert.equal(s.current, '1.10.0');
assert.ok(!s.available, 'up to date afterwards');

// ---- no release published yet / hosted server
const none = new Updater({ root: inst, dataDir: tmp, repo: 'o/none', fetchImpl: async () => new Response('{}', { status: 404 }) });
s = await none.status();
assert.equal(s.latest, null);
assert.equal(s.error, null);
const hosted = new Updater({ root: path.join(tmp, 'release'), dataDir: tmp, repo: 'o/r', fetchImpl: fakeFetch, allowInstall: false });
write(path.join(tmp, 'release'), 'extension/manifest.json', manifest('1.0.0'));
s = await hosted.status({ force: true });
assert.ok(s.available && !s.canInstall && /hosted/.test(s.installNote));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('update test passed');
