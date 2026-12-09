// Updates from GitHub releases. Anyone running BugSnap (from the release ZIP, a template copy or a
// git clone) gets new versions in one click: Settings, About, Update now.
//
// The maintainer publishes an update by pushing a version tag (see .github/workflows/release.yml).
// Here the server asks GitHub for the latest release of the update repository, and when its
// version is newer than extension/manifest.json on disk it can:
//   1. download bugsnap-<version>.zip and check it against the release's SHA256SUMS.txt,
//   2. copy the files that changed over this folder (never server/data, server/.env or node_modules),
//      and remove files an earlier update put here that the new version no longer has,
//   3. run npm ci when the server's packages changed,
//   4. restart: the background service (Windows task, launchd, systemd) starts it again.
// The extension notices the new version on disk and reloads itself (background.js).
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
// Tests point this at a fake GitHub.
const API = (process.env.BUGSNAP_UPDATE_API || 'https://api.github.com').replace(/\/+$/, '');
const UA = { 'User-Agent': 'BugSnap-updater', Accept: 'application/vnd.github+json' };

/** Where updates come from: UPDATE_REPO, else "bugsnap.updates" in server/package.json. */
export function updateRepo() {
  if (process.env.UPDATE_REPO !== undefined) return process.env.UPDATE_REPO.trim();
  try {
    return JSON.parse(readFileSync(path.join(repoRoot, 'server', 'package.json'), 'utf8')).bugsnap?.updates || '';
  } catch {
    return '';
  }
}

/** The installed version: the extension's manifest on disk (the release tag must match it). */
export function installedVersion(root = repoRoot) {
  try {
    return JSON.parse(readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** -1, 0 or 1, comparing dotted numbers ("1.10.0" is newer than "1.9.2"). */
export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

/** Started by the background service, which starts the server again when it exits? */
export function supervised() {
  const e = process.env;
  return Boolean(e.BS_PORT /* run-server.cmd */ || e.INVOCATION_ID /* systemd */ || /bugsnap/i.test(e.XPC_SERVICE_NAME || '') /* launchd */);
}

// Never replaced or removed by an update: your recordings, settings and installed packages.
const KEEP = [/^server\/data(\/|$)/, /^server\/\.env$/, /(^|\/)node_modules(\/|$)/, /^\.git(\/|$)/, /^viewer-site(\/|$)/, /^_site(\/|$)/];
const kept = (rel) => KEEP.some((re) => re.test(rel));

// ---------------------------------------------------------------- zip reading (no packages)

/** Files in a ZIP (stored or deflated, as git archive writes them): [{ name, data }]. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('The download is not a ZIP file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The ZIP file is damaged.');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`The ZIP file uses an unsupported compression (${method}).`);
    files.push({ name, data });
  }
  return files;
}

/** "bugsnap-1.10.0/server/src/index.js" → "server/src/index.js", refusing anything outside the folder. */
function relName(name) {
  const rel = name.replace(/\\/g, '/').split('/').slice(1).join('/');
  if (!rel || rel.startsWith('/') || rel.split('/').some((part) => part === '..' || part === '') || /^[a-z]:/i.test(rel)) return null;
  return rel;
}

// ---------------------------------------------------------------- the updater

export class Updater {
  constructor({ dataDir, root = repoRoot, repo = updateRepo(), allowInstall = true, fetchImpl = fetch }) {
    this.root = root;
    this.repo = repo;
    this.dataDir = dataDir;
    this.allowInstall = allowInstall; // false on a hosted server (it updates with deploy/update.sh)
    this.fetch = fetchImpl;
    this.latest = null; // { version, notes, url, publishedAt, zipUrl, sumsUrl, zipName }
    this.checkedAt = 0;
    this.error = null;
    this.state = { status: 'idle' }; // idle | installing | restarting | failed
  }

  /** What Settings shows. Asks GitHub at most every 6 hours unless force. */
  async status({ force = false } = {}) {
    if (this.repo && (force || Date.now() - this.checkedAt > CHECK_EVERY_MS)) await this.check();
    const current = installedVersion(this.root);
    const available = Boolean(this.latest && compareVersions(this.latest.version, current) > 0);
    return {
      current,
      repo: this.repo || null,
      latest: this.latest ? { version: this.latest.version, notes: this.latest.notes, url: this.latest.url, publishedAt: this.latest.publishedAt } : null,
      available,
      canInstall: available && this.allowInstall && Boolean(this.latest?.zipUrl),
      installNote: !this.allowInstall ? 'This server is hosted: update it with server/deploy/update.sh.' : available && !this.latest?.zipUrl ? 'This release has no download yet. Try again in a few minutes.' : null,
      restartsItself: supervised(),
      checkedAt: this.checkedAt ? new Date(this.checkedAt).toISOString() : null,
      error: this.error,
      state: this.state,
    };
  }

  async check() {
    this.checkedAt = Date.now();
    try {
      const res = await this.fetch(`${API}/repos/${this.repo}/releases/latest`, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (res.status === 404) {
        this.latest = null;
        this.error = null; // no release published yet
        return;
      }
      if (!res.ok) throw new Error(res.status === 403 ? 'GitHub is limiting update checks. Try again in an hour.' : `GitHub answered ${res.status}.`);
      const r = await res.json();
      const version = String(r.tag_name || '').replace(/^v/, '');
      const zipName = `bugsnap-${version}.zip`;
      const asset = (name) => (r.assets || []).find((a) => a.name === name)?.browser_download_url || null;
      this.latest = { version, notes: String(r.body || '').slice(0, 4000), url: r.html_url, publishedAt: r.published_at, zipName, zipUrl: asset(zipName), sumsUrl: asset('SHA256SUMS.txt') };
      this.error = null;
    } catch (err) {
      this.error = err.name === 'TimeoutError' || err.name === 'TypeError' ? "Can't reach GitHub to check for updates." : err.message;
    }
  }

  /** Download, check and copy the new version. Resolves when the files are in place. */
  async install() {
    if (this.state.status === 'installing') throw Object.assign(new Error('An update is already running.'), { status: 409 });
    await this.check();
    const s = await this.status();
    if (!s.canInstall) throw Object.assign(new Error(s.installNote || (s.available ? 'This update cannot be installed here.' : 'BugSnap is up to date.')), { status: 400 });
    const { version, zipUrl, sumsUrl, zipName } = this.latest;
    this.state = { status: 'installing', version };
    try {
      const zip = await this.download(zipUrl);
      if (!sumsUrl) throw new Error('The release has no checksum file, so the download cannot be checked.');
      const sums = (await this.download(sumsUrl)).toString('utf8');
      const want = sums.split('\n').map((l) => l.trim().split(/\s+\*?/)).find(([, name]) => name === zipName)?.[0];
      const got = crypto.createHash('sha256').update(zip).digest('hex');
      if (!want || want.toLowerCase() !== got) throw new Error('The download does not match its checksum. Nothing was changed.');

      const files = [];
      for (const f of readZip(zip)) {
        const rel = relName(f.name);
        if (rel && !kept(rel)) files.push({ rel, data: f.data });
      }
      if (!files.some((f) => f.rel === 'extension/manifest.json') || !files.some((f) => f.rel === 'server/src/index.js')) {
        throw new Error("The download doesn't look like BugSnap. Nothing was changed.");
      }
      const lockBefore = await fs.readFile(path.join(this.root, 'server', 'package-lock.json')).catch(() => null);
      const changed = [];
      for (const f of files) {
        const dest = path.join(this.root, ...f.rel.split('/'));
        const now = await fs.readFile(dest).catch(() => null);
        if (now && now.equals(f.data)) continue; // unchanged: not rewritten (a running script stays intact)
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(`${dest}.bsupdate`, f.data);
        await fs.rename(`${dest}.bsupdate`, dest);
        changed.push(f.rel);
      }
      // Files an earlier update put here that this version no longer has.
      const listFile = path.join(this.dataDir, 'update-files.json');
      const before = await fs.readFile(listFile, 'utf8').then(JSON.parse).catch(() => []);
      const after = new Set(files.map((f) => f.rel));
      const removed = [];
      for (const rel of before) {
        if (after.has(rel) || kept(rel) || !relName(`x/${rel}`)) continue;
        await fs.rm(path.join(this.root, ...rel.split('/')), { force: true }).then(() => removed.push(rel), () => {});
      }
      await fs.writeFile(listFile, JSON.stringify([...after].sort(), null, 1));

      const lockAfter = await fs.readFile(path.join(this.root, 'server', 'package-lock.json')).catch(() => null);
      if (!lockBefore || !lockAfter || !lockBefore.equals(lockAfter)) await this.npmCi();
      this.state = { status: 'restarting', version, changed: changed.length, removed: removed.length };
      await fs.writeFile(path.join(this.dataDir, 'update-last.json'), JSON.stringify({ version, at: new Date().toISOString(), changed, removed }, null, 1)).catch(() => {});
      return { version, changed: changed.length, removed: removed.length, restartsItself: supervised(), windowsScripts: changed.some((rel) => rel.startsWith('server/scripts/windows/')) };
    } catch (err) {
      this.state = { status: 'failed', version, error: err.message };
      throw err;
    }
  }

  async download(url) {
    const res = await this.fetch(url, { headers: { 'User-Agent': UA['User-Agent'] }, redirect: 'follow', signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`Download failed (${res.status}). Try again later.`);
    return Buffer.from(await res.arrayBuffer());
  }

  npmCi() {
    return new Promise((resolve, reject) => {
      const child = spawn('npm ci --omit=dev --no-audit --no-fund', { cwd: path.join(this.root, 'server'), shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Installing the server's packages failed: ${out.trim().split('\n').slice(-2).join(' ')}`))));
    });
  }
}

/** After a successful install: start again with the new code. */
export function restartSoon({ windowsScripts = false } = {}) {
  setTimeout(() => {
    // cmd.exe reads a batch file as it runs it: a changed run-server.cmd must not be picked up
    // by the loop already running. Stop that loop and start the Windows task again instead.
    if (process.platform === 'win32' && windowsScripts && process.env.BS_PORT) {
      const cmd =
        "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | Where-Object { $_.CommandLine -like '*run-server.cmd*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; " +
        "Start-Sleep -Seconds 2; Start-ScheduledTask -TaskName 'BugSnap Server'";
      spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    process.exit(0);
  }, 800);
}

export const _test = { relName, kept };
