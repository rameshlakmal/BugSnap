// Android Debug Bridge (adb), the tool Google ships to talk to Android phones. BugSnap uses it
// over Wi-Fi ("Wireless debugging", Android 11+) to reach the phone's browser, the same way
// chrome://inspect does. Found on PATH, or downloaded once into <dataDir>/tools on request.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const ZIP = {
  win32: 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip',
  darwin: 'https://dl.google.com/android/repository/platform-tools-latest-darwin.zip',
  linux: 'https://dl.google.com/android/repository/platform-tools-latest-linux.zip',
};
const EXE = process.platform === 'win32' ? 'adb.exe' : 'adb';

/** Run a program; resolves { code, stdout, stderr }. Never rejects on a non-zero exit. */
export function exec(cmd, args, { timeout = 15000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-200000)));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-20000)));
    child.on('error', (err) => (clearTimeout(timer), reject(err)));
    child.on('close', (code) => (clearTimeout(timer), resolve({ code, stdout, stderr })));
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

// ---------------------------------------------------------------- parsers (tested on their own)

/** `adb devices -l` → [{ serial, state, model, product, device }] */
export function parseDevices(out) {
  const list = [];
  for (const line of String(out).split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting|no permissions)\b(.*)$/);
    if (!m) continue;
    const extra = Object.fromEntries([...m[3].matchAll(/(\w+):(\S+)/g)].map((x) => [x[1], x[2]]));
    list.push({ serial: m[1], state: m[2], model: extra.model?.replace(/_/g, ' '), product: extra.product, device: extra.device });
  }
  return list;
}

/** `adb mdns services` → [{ name, type: 'connect'|'pairing', address }] */
export function parseMdns(out) {
  const list = [];
  for (const line of String(out).split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+_adb-tls-(connect|pairing)\._tcp\.?\s+(\S+:\d+)\s*$/);
    if (m) list.push({ name: m[1], type: m[2], address: m[3] });
  }
  return list;
}

/** `cat /proc/net/unix` → DevTools socket names of browsers (not app WebViews). */
export function parseDevtoolsSockets(out) {
  const names = new Set();
  for (const m of String(out).matchAll(/@([\w.]*devtools_remote[\w.]*)\s*$/gm)) {
    if (!/^webview_devtools_remote/.test(m[1])) names.add(m[1]);
  }
  return [...names];
}

/** Which app a socket belongs to: chrome_devtools_remote → Chrome, com.brave.browser_devtools_remote → that package. */
export function socketApp(socket) {
  if (socket === 'chrome_devtools_remote') return 'com.android.chrome';
  return socket.replace(/_devtools_remote.*$/, '') || socket;
}

// ---------------------------------------------------------------- the tool

export class Adb {
  constructor({ dataDir }) {
    this.toolsDir = path.join(dataDir, 'tools');
    this.local = path.join(this.toolsDir, 'platform-tools', EXE);
    this.path = null; // resolved adb path, or null when not installed
    this.version = null;
    this.installing = null;
  }

  /** Look for adb (ours first, then PATH). */
  async find() {
    for (const candidate of [this.local, EXE]) {
      if (candidate === this.local && !existsSync(candidate)) continue;
      try {
        const r = await exec(candidate, ['version'], { timeout: 8000 });
        const v = r.stdout.match(/Version (\S+)/);
        if (r.code === 0 && v) {
          this.path = candidate;
          this.version = v[1];
          return true;
        }
      } catch {
        /* not this one */
      }
    }
    this.path = null;
    this.version = null;
    return false;
  }

  get installed() {
    return Boolean(this.path);
  }

  /** Download Google's platform-tools (about 7 MB) into <dataDir>/tools. */
  install() {
    this.installing ||= (async () => {
      const url = ZIP[process.platform];
      if (!url) throw new Error(`No phone tools for ${process.platform}.`);
      await fsp.mkdir(this.toolsDir, { recursive: true });
      const zip = path.join(this.toolsDir, 'platform-tools.zip');
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Could not download the phone tools (HTTP ${res.status}).`);
      await fsp.writeFile(zip, Buffer.from(await res.arrayBuffer()));
      await fsp.rm(path.join(this.toolsDir, 'platform-tools'), { recursive: true, force: true });
      // Windows 10+ and macOS ship bsdtar, which opens zip files; Linux has unzip.
      let r;
      if (process.platform === 'linux') r = await exec('unzip', ['-q', '-o', zip, '-d', this.toolsDir], { timeout: 120000 });
      else if (process.platform === 'win32') {
        // Windows' own tar.exe by full path: a Git for Windows tar earlier on PATH reads "C:" as a host name.
        const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        r = existsSync(tar) ? await exec(tar, ['-xf', zip, '-C', this.toolsDir], { timeout: 120000 }) : { code: 1 };
        if (r.code !== 0) r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${this.toolsDir.replace(/'/g, "''")}' -Force`], { timeout: 120000 });
      } else r = await exec('tar', ['-xf', zip, '-C', this.toolsDir], { timeout: 120000 });
      await fsp.rm(zip, { force: true });
      if (r.code !== 0) throw new Error(`Could not unpack the phone tools: ${r.stderr.trim() || r.code}`);
      if (process.platform !== 'win32') await fsp.chmod(this.local, 0o755).catch(() => {});
      if (!(await this.find())) throw new Error('The phone tools were downloaded but do not start.');
    })().finally(() => (this.installing = null));
    return this.installing;
  }

  async run(args, opts) {
    if (!this.path) throw new Error('The phone tools are not installed.');
    return exec(this.path, args, opts);
  }

  async devices() {
    const r = await this.run(['devices', '-l']);
    return parseDevices(r.stdout);
  }

  async mdns() {
    const r = await this.run(['mdns', 'services'], { timeout: 8000 });
    return parseMdns(r.stdout);
  }

  /** True when adb can look for phones on the Wi-Fi by itself. */
  async mdnsWorks() {
    const r = await this.run(['mdns', 'check'], { timeout: 8000 }).catch(() => null);
    // e.g. 'mdns daemon version [adb discovery 0.0.0]' (adb's own '* daemon not running; starting now' lines go to stderr)
    return Boolean(r && r.code === 0 && /mdns daemon version/i.test(r.stdout) && !/unavailable/i.test(r.stdout));
  }

  async pair(address, code) {
    const r = await this.run(['pair', address, code], { timeout: 20000 });
    const text = (r.stdout + r.stderr).trim();
    if (!/Successfully paired/i.test(text)) throw new Error(text.replace(/^error:\s*/i, '') || 'Pairing failed.');
    return text;
  }

  async connect(address) {
    const r = await this.run(['connect', address], { timeout: 12000 });
    const text = (r.stdout + r.stderr).trim();
    if (!/connected to/i.test(text) || /failed|cannot|unable/i.test(text)) throw new Error(text || 'Could not connect.');
    return text;
  }

  disconnect(serial) {
    return this.run(['disconnect', serial]).catch(() => null);
  }

  shell(serial, command, opts) {
    return this.run(['-s', serial, 'shell', command], opts);
  }

  async prop(serial, name) {
    return (await this.shell(serial, `getprop ${name}`)).stdout.trim();
  }

  async sockets(serial) {
    return parseDevtoolsSockets((await this.shell(serial, 'cat /proc/net/unix')).stdout);
  }

  /** Forward a free port on this computer to a socket on the phone; returns the port. */
  async forward(serial, socket) {
    const r = await this.run(['-s', serial, 'forward', 'tcp:0', `localabstract:${socket}`]);
    const port = Number(r.stdout.trim());
    if (!port) throw new Error((r.stderr || r.stdout).trim() || 'Could not reach the browser on the phone.');
    return port;
  }

  /** Remove forwards to browser DevTools sockets left from an earlier run. */
  async removeDevtoolsForwards() {
    const r = await this.run(['forward', '--list'], { timeout: 8000 });
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+tcp:(\d+)\s+localabstract:\S*devtools_remote/);
      if (m) await this.unforward(m[1], Number(m[2]));
    }
  }

  unforward(serial, port) {
    return this.run(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => null);
  }
}
