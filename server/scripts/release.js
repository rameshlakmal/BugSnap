// Publish a new BugSnap version in one command (for the maintainer):
//
//   npm run release 1.12.0              checks, tests, bumps, commits, tags and pushes
//   npm run release 1.12.0 -- --dry-run shows what it would do, changes nothing
//
// Pushing the v<version> tag starts .github/workflows/release.yml, which builds the release ZIP
// and its checksums. Every installed BugSnap then shows "BugSnap <version> is out" and installs
// it with Update now (server/src/update.js).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions } from '../src/update.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(serverDir, '..');
const manifestPath = path.join(root, 'extension', 'manifest.json');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipTests = args.includes('--skip-tests');
const version = (args.find((a) => !a.startsWith('--')) || '').replace(/^v/, '');

const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const fail = (msg) => {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
};
const step = (msg) => console.log(`• ${msg}`);

if (!/^\d+\.\d+\.\d+$/.test(version)) fail('Give the new version, e.g.  npm run release 1.12.0');
const current = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version;
if (compareVersions(version, current) <= 0) fail(`${version} must be newer than the current version ${current}.`);

// ---- the repository must be ready
const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
if (!['master', 'main'].includes(branch)) fail(`Releases are made from master. You are on "${branch}".`);
if (git('status', '--porcelain')) fail('There are uncommitted changes. Commit or stash them first.');
step('Checking GitHub for newer commits…');
git('fetch', '--quiet', '--tags', 'origin');
const behind = Number(git('rev-list', '--count', `HEAD..origin/${branch}`));
if (behind) fail(`origin/${branch} has ${behind} commit(s) you don't have. Run git pull first.`);
if (git('tag', '--list', `v${version}`)) fail(`The tag v${version} already exists.`);

// ---- tests (offline, a few seconds each)
if (!skipTests) {
  const tests = ['test/s3-mock.js', 'test/integrations-mock.js', 'test/update-test.js', 'test/notes-test.js', 'test/replay-test.js', 'test/phone-test.js', 'test/s3-e2e.js', 'test/cloud-only-test.js'];
  for (const t of tests) {
    step(`Test ${t}`);
    const r = spawnSync(process.execPath, [t], { cwd: serverDir, encoding: 'utf8', env: { ...process.env, PORT: '4817' } });
    if (r.status !== 0) {
      console.error(r.stdout.slice(-2000), r.stderr.slice(-2000));
      fail(`${t} failed. Nothing was changed.`);
    }
  }
}

// ---- bump, commit, tag, push
if (dryRun) {
  console.log(`\nDry run: would set ${current} → ${version} in extension/manifest.json, commit "release: v${version}", tag v${version}, and push ${branch} and the tag.`);
  process.exit(0);
}
const text = fs.readFileSync(manifestPath, 'utf8');
const bumped = text.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`);
if (bumped === text) fail('Could not find "version" in extension/manifest.json.');
fs.writeFileSync(manifestPath, bumped);
step(`extension/manifest.json: ${current} → ${version}`);
git('add', 'extension/manifest.json');
git('commit', '--quiet', '-m', `release: v${version}`);
git('tag', '-a', `v${version}`, '-m', `BugSnap ${version}`);
step(`Committed and tagged v${version}`);
git('push', '--quiet', 'origin', branch);
git('push', '--quiet', 'origin', `v${version}`);
const remote = git('remote', 'get-url', 'origin').replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/');
console.log(`\n✓ v${version} is on its way. GitHub builds the release in about a minute:`);
console.log(`  ${remote}/actions/workflows/release.yml`);
console.log(`  ${remote}/releases/tag/v${version}`);
console.log('Installed copies show the update within a few hours, or right away with Settings → About → Check now.');
