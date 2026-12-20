// Phone recording: Android phones on the same Wi-Fi, through Wireless debugging.
//
// Once paired, the server keeps every connected phone's browser tabs attached over the
// DevTools protocol. Each web page shows the floating BugSnap button; tapping Record starts a
// recording here on the computer:
//   page:   the page itself, streamed as frames (Page.startScreencast), no time limit
//   screen: the whole phone screen (Android's screenrecord), up to 3 minutes
// and in both cases network, console and taps are captured with the extension's own scripts.
// When it stops, the recording becomes a normal BugSnap recording and opens on this computer.
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import { Adb, socketApp } from './adb.js';
import { Cdp, listTargets, browserVersion } from './cdp.js';
import { WORLD, BINDING, uiScript, pageHook, pageHookOff } from './inject.js';

const TICK_MS = 3000;
const MAX_TABS = 30;
const SCREEN_LIMIT_MS = 180_000; // screenrecord's own limit
const PAIR_TIMEOUT_MS = 3 * 60_000;
const APPS = {
  'com.android.chrome': 'Chrome',
  'com.chrome.beta': 'Chrome Beta',
  'com.chrome.dev': 'Chrome Dev',
  'com.chrome.canary': 'Chrome Canary',
  'com.brave.browser': 'Brave',
  'com.microsoft.emmx': 'Edge',
  'com.sec.android.app.sbrowser': 'Samsung Internet',
  'com.opera.browser': 'Opera',
  'com.vivaldi.browser': 'Vivaldi',
};
const NET_SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-amz-security-token)$/i;
const NET_SECRET_PARAM = /passw|pwd|secret|token|api[-_]?key|auth|session|signature|^sig$|^code$|^state$|credential/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n, chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789') => [...randomBytes(n)].map((b) => chars[b % chars.length]).join('');

function shortUrl(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url || '';
  }
}
function redactUrl(raw) {
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) if (NET_SECRET_PARAM.test(key)) url.searchParams.set(key, '[redacted]');
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return String(raw);
  }
}
const headerList = (obj) => {
  const entries = Object.entries(obj || {});
  return entries.length ? entries.slice(0, 100).map(([k, v]) => [k, NET_SECRET_HEADER.test(k) ? '••••' : String(v).slice(0, 1000)]) : undefined;
};

/** Width and height of a JPEG (from its SOF marker). */
export function jpegSize(buf) {
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

/** ffconcat list for frames shown from `start` to `end` (ms, this computer's clock). */
export function concatList(frames, start, end) {
  const lines = ['ffconcat version 1.0'];
  frames.forEach((f, i) => {
    const from = i === 0 ? start : f.at;
    const to = i + 1 < frames.length ? frames[i + 1].at : end;
    lines.push(`file '${f.file}'`, `duration ${Math.max(0.001, (to - from) / 1000).toFixed(3)}`);
  });
  // The concat demuxer drops the last duration unless the last file is listed once more.
  if (frames.length) lines.push(`file '${frames[frames.length - 1].file}'`);
  return lines.join('\n') + '\n';
}

function openOnComputer(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' }).unref();
  } catch {
    /* no browser to open: it is in Recordings anyway */
  }
}

export class PhoneManager {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {string} o.ffmpegPath
   * @param {string} o.baseUrl  this server's address, for "open on this computer"
   * @param {object} o.hooks    { create(meta), dir(id), finalize(id, data), screenshot(meta, png), remove(id) }
   * @param {(fn: Function) => Promise<void>} o.run  runs ffmpeg: run(cmd, args)
   */
  constructor({ dataDir, ffmpegPath, baseUrl, hooks, run, fakePort }) {
    this.dataDir = dataDir;
    this.ffmpegPath = ffmpegPath;
    this.baseUrl = baseUrl;
    this.hooks = hooks;
    this.runFfmpeg = run;
    this.fakePort = Number(fakePort) || 0; // tests: a desktop Chromium stands in for a phone
    this.adb = new Adb({ dataDir });
    this.file = path.join(dataDir, 'phone.json');
    this.prefs = { enabled: false, openOnPc: true, showButton: true, reporter: '' };
    this.devices = new Map(); // serial -> device
    this.pairing = null;
    this.session = null;
    this.toolsError = null;
    this.failedConnects = new Map(); // address -> time of last failure
    this.hwSerials = new Map(); // adb serial -> the phone's own serial number
    this.timer = null;
    this.ticking = false;
    this.mdnsOk = null;
  }

  async init() {
    try {
      this.prefs = { ...this.prefs, ...JSON.parse(await fsp.readFile(this.file, 'utf8')) };
    } catch {
      /* not set up yet */
    }
    if (this.fakePort) this.prefs.enabled = true;
    else if (await this.adb.find()) await this.adb.removeDevtoolsForwards().catch(() => {});
    if (this.prefs.enabled) this.start();
  }

  savePrefs() {
    return fsp.writeFile(this.file, JSON.stringify(this.prefs, null, 2));
  }

  start() {
    if (this.timer) return;
    const loop = async () => {
      await this.tick().catch((err) => console.error('[phone]', err.message));
      this.timer = setTimeout(loop, TICK_MS);
      this.timer.unref?.();
    };
    loop();
  }

  // ---------------------------------------------------------------- status for Settings

  status() {
    return {
      tools: { installed: this.fakePort ? true : this.adb.installed, version: this.adb.version, installing: Boolean(this.adb.installing), error: this.toolsError },
      enabled: this.prefs.enabled,
      mdns: this.mdnsOk,
      prefs: { openOnPc: this.prefs.openOnPc, showButton: this.prefs.showButton },
      pairing: this.pairing && { kind: this.pairing.kind, status: this.pairing.status, message: this.pairing.message, svg: this.pairing.svg, name: this.pairing.name },
      devices: [...this.devices.values()].map((d) => ({
        serial: d.serial,
        name: d.name,
        android: d.android,
        browsers: [...d.browsers.values()].map((b) => ({ app: b.app, name: b.name, version: b.version, tabs: b.tabs.size, error: b.error || undefined })),
      })),
      recording: this.session ? { serial: this.session.device.serial, mode: this.session.mode, startedAt: this.session.startedAt, saving: this.session.saving } : null,
    };
  }

  async installTools() {
    this.toolsError = null;
    try {
      await this.adb.install();
    } catch (err) {
      this.toolsError = err.message;
      throw err;
    }
  }

  async setPrefs(p) {
    for (const k of ['openOnPc', 'showButton']) if (typeof p[k] === 'boolean') this.prefs[k] = p[k];
    if (typeof p.reporter === 'string') this.prefs.reporter = p.reporter.slice(0, 100);
    // The extension's id: phone screenshots open in its editor (see /phone/open/:id).
    if (typeof p.extensionId === 'string' && /^[a-p]{32}$/.test(p.extensionId)) this.prefs.extensionId = p.extensionId;
    await this.savePrefs();
    this.pushAll();
  }

  // ---------------------------------------------------------------- pairing

  async enable() {
    if (!this.prefs.enabled) {
      this.prefs.enabled = true;
      await this.savePrefs();
    }
    this.start();
  }

  /** Pair by QR code: the phone scans it in Wireless debugging → "Pair device with QR code". */
  async pairQr() {
    if (!this.adb.installed) await this.installTools();
    await this.enable();
    this.mdnsOk = await this.adb.mdnsWorks();
    const name = `bugsnap-${rand(6, 'abcdefghijklmnopqrstuvwxyz0123456789')}`;
    const password = rand(10);
    const qr = qrcode(0, 'M');
    qr.addData(`WIFI:T:ADB;S:${name};P:${password};;`);
    qr.make();
    const job = { kind: 'qr', name, status: 'waiting', svg: qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true }), started: Date.now() };
    this.pairing = job;
    (async () => {
      while (this.pairing === job && Date.now() - job.started < PAIR_TIMEOUT_MS) {
        const svc = (await this.adb.mdns().catch(() => [])).find((s) => s.type === 'pairing' && s.name === name);
        if (svc) {
          job.status = 'pairing';
          await this.finishPair(job, svc.address, password);
          return;
        }
        await sleep(1000);
      }
      if (this.pairing === job && job.status === 'waiting') Object.assign(job, { status: 'failed', message: 'The phone did not show up. Check that it is on the same Wi-Fi as this computer, then try again, or pair with a code instead.' });
    })().catch((err) => this.pairing === job && Object.assign(job, { status: 'failed', message: err.message }));
    return this.status();
  }

  /** Pair with the 6-digit code from "Pair device with pairing code". address is optional when Wi-Fi discovery works. */
  async pairCode(code, address) {
    if (!/^\d{6}$/.test(String(code || '').trim())) throw Object.assign(new Error('Type the 6-digit code shown on the phone.'), { status: 400 });
    if (address && !/^[\w.:[\]-]+:\d{2,5}$/.test(address)) throw Object.assign(new Error('The address looks like 192.168.1.23:37099 (IP address and port).'), { status: 400 });
    if (!this.adb.installed) await this.installTools();
    await this.enable();
    const job = { kind: 'code', status: 'pairing', started: Date.now() };
    this.pairing = job;
    let target = address;
    if (!target) {
      for (let i = 0; i < 8 && !target; i++) {
        target = (await this.adb.mdns().catch(() => [])).find((s) => s.type === 'pairing')?.address;
        if (!target) await sleep(1000);
      }
    }
    if (!target) {
      Object.assign(job, { status: 'failed', message: 'Could not find the phone on the Wi-Fi. Type the IP address and port shown under the code too.' });
      return this.status();
    }
    await this.finishPair(job, target, String(code).trim());
    return this.status();
  }

  async finishPair(job, address, secret) {
    try {
      await this.adb.pair(address, secret);
    } catch (err) {
      Object.assign(job, { status: 'failed', message: `Pairing failed: ${err.message}` });
      return;
    }
    job.status = 'connecting';
    const ip = address.replace(/:\d+$/, '');
    // After pairing the phone announces its connection port; adb often connects by itself.
    for (let i = 0; i < 15; i++) {
      const devices = await this.adb.devices().catch(() => []);
      if (devices.some((d) => d.state === 'device' && (d.serial.startsWith(`${ip}:`) || /_adb-tls-connect/.test(d.serial)))) break;
      const svc = (await this.adb.mdns().catch(() => [])).find((s) => s.type === 'connect' && s.address.startsWith(`${ip}:`));
      if (svc) await this.adb.connect(svc.address).catch(() => {});
      await sleep(1000);
    }
    Object.assign(job, { status: 'done', message: 'Paired. Open a website in Chrome on the phone: the BugSnap button appears on the page.' });
    this.tick().catch(() => {});
  }

  cancelPair() {
    this.pairing = null;
  }

  async connect(address) {
    if (!/^[\w.:[\]-]+:\d{2,5}$/.test(address || '')) throw Object.assign(new Error('The address looks like 192.168.1.23:41235 (IP address and port).'), { status: 400 });
    if (!this.adb.installed) await this.installTools();
    await this.enable();
    await this.adb.connect(address);
    await this.tick();
    return this.status();
  }

  async forget(serial) {
    const d = this.devices.get(serial);
    if (d) this.dropDevice(d);
    if (!this.fakePort) await this.adb.disconnect(serial);
    return this.status();
  }

  // ---------------------------------------------------------------- the loop

  /** One sync at a time: a second caller waits for the running one, then runs again. */
  tick() {
    const next = (this.ticking || Promise.resolve()).catch(() => {}).then(() => this.syncOnce());
    this.ticking = next.finally(() => this.ticking === next && (this.ticking = null));
    return next;
  }

  async syncOnce() {
    if (!this.fakePort && !this.adb.installed) return;
    let found;
    if (this.fakePort) {
      found = [{ serial: 'fake', state: 'device', model: 'Test phone' }];
    } else {
      found = (await this.adb.devices()).filter((d) => d.state === 'device');
      await this.autoConnect(found);
      found = (await this.adb.devices()).filter((d) => d.state === 'device');
    }
    const serials = new Set(found.map((d) => d.serial));
    for (const d of this.devices.values()) if (!serials.has(d.serial)) this.dropDevice(d);
    for (const s of this.hwSerials.keys()) if (!serials.has(s)) this.hwSerials.delete(s);
    for (const f of found) {
      let d = this.devices.get(f.serial);
      if (!d) {
        if (!this.hwSerials.has(f.serial)) this.hwSerials.set(f.serial, this.fakePort ? f.serial : (await this.adb.prop(f.serial, 'ro.serialno').catch(() => '')) || f.serial);
        const hw = this.hwSerials.get(f.serial);
        if ([...this.devices.values()].some((x) => x.hw === hw)) continue; // already connected another way
        d = await this.describeDevice(f);
        d.hw = hw;
        this.devices.set(f.serial, d);
      }
      await this.syncBrowsers(d).catch((err) => console.error(`[phone ${d.serial}]`, err.message));
    }
  }

  /** Phones paired before announce themselves on the Wi-Fi with a new port each time: connect. */
  async autoConnect(found) {
    const services = await this.adb.mdns().catch(() => []);
    for (const s of services) {
      if (s.type !== 'connect') continue;
      if (found.some((d) => d.serial === s.address || d.serial.startsWith(s.name))) continue;
      const failed = this.failedConnects.get(s.address);
      if (failed && Date.now() - failed < 60_000) continue;
      await this.adb.connect(s.address).catch(() => this.failedConnects.set(s.address, Date.now()));
    }
  }

  async describeDevice(f) {
    const d = { serial: f.serial, name: f.model || f.serial, android: '', manufacturer: '', model: f.model || '', browsers: new Map() };
    if (this.fakePort) return d;
    const [manufacturer, model, release] = await Promise.all(['ro.product.manufacturer', 'ro.product.model', 'ro.build.version.release'].map((p) => this.adb.prop(f.serial, p).catch(() => '')));
    d.manufacturer = manufacturer;
    d.model = model || d.model;
    d.android = release;
    d.name = [manufacturer && !model.toLowerCase().startsWith(manufacturer.toLowerCase()) ? manufacturer[0].toUpperCase() + manufacturer.slice(1) : '', model].filter(Boolean).join(' ') || d.name;
    return d;
  }

  async syncBrowsers(d) {
    const sockets = this.fakePort ? ['chrome_devtools_remote'] : await this.adb.sockets(d.serial);
    for (const [socket, b] of d.browsers) if (!sockets.includes(socket)) this.dropBrowser(d, b);
    d.dead ||= new Map(); // socket -> when it last failed to answer
    for (const socket of sockets) {
      let b = d.browsers.get(socket);
      if (!b) {
        if (Date.now() - (d.dead.get(socket) || 0) < 30_000) continue;
        const port = this.fakePort || (await this.adb.forward(d.serial, socket));
        const v = await browserVersion(port).catch(() => null);
        if (!v || !v.Browser) {
          d.dead.set(socket, Date.now());
          if (!this.fakePort) this.adb.unforward(d.serial, port);
          continue;
        }
        const app = v['Android-Package'] || socketApp(socket);
        if ([...d.browsers.values()].some((x) => x.app === app)) {
          d.dead.set(socket, Date.now()); // the same browser through another socket
          if (!this.fakePort) this.adb.unforward(d.serial, port);
          continue;
        }
        d.dead.delete(socket);
        b = { socket, port, app, name: APPS[app] || app, version: String(v.Browser || '').split('/')[1] || '', tabs: new Map(), error: null };
        d.browsers.set(socket, b);
      }
      await this.syncTabs(d, b);
      // A browser that stopped answering: let its socket be tried again later.
      if (b.error && !b.tabs.size) {
        this.dropBrowser(d, b);
        d.dead.set(socket, Date.now());
      }
    }
  }

  async syncTabs(d, b) {
    let targets;
    try {
      targets = (await listTargets(b.port)).filter((t) => t.type === 'page' && /^https?:/.test(t.url));
      b.error = null;
    } catch (err) {
      b.error = err.message;
      return;
    }
    const ids = new Set(targets.map((t) => t.id));
    for (const [id, tab] of b.tabs) if (!ids.has(id) || tab.cdp.closed) this.dropTab(b, tab);
    for (const t of targets.slice(0, MAX_TABS)) {
      const tab = b.tabs.get(t.id);
      if (tab) {
        tab.url = t.url;
        tab.title = t.title;
        continue;
      }
      await this.attach(d, b, t).catch((err) => console.error(`[phone] attach ${shortUrl(t.url)}:`, err.message));
    }
  }

  async attach(d, b, t) {
    const cdp = new Cdp(`ws://127.0.0.1:${b.port}/devtools/page/${t.id}`);
    await cdp.open();
    const tab = { id: t.id, url: t.url, title: t.title, cdp, ctx: null, visible: false, device: d, browser: b };
    b.tabs.set(t.id, tab);
    cdp.onClose = () => b.tabs.get(t.id) === tab && b.tabs.delete(t.id);
    cdp.on('Runtime.bindingCalled', (p) => p.name === BINDING && this.onMessage(tab, p.executionContextId, p.payload));
    cdp.on('Runtime.executionContextsCleared', () => (tab.ctx = null));
    cdp.on('Page.screencastFrame', (p) => this.onFrame(tab, p));
    cdp.on('Page.frameNavigated', (p) => !p.frame.parentId && this.onNavigated(tab, p.frame));
    cdp.on('Page.navigatedWithinDocument', (p) => this.onHistory(tab, p));
    cdp.on('Network.requestWillBeSent', (p) => this.onRequest(tab, p));
    cdp.on('Network.responseReceived', (p) => this.onResponse(tab, p));
    cdp.on('Network.loadingFinished', (p) => this.onNetDone(tab, p, false));
    cdp.on('Network.loadingFailed', (p) => this.onNetDone(tab, p, true));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Runtime.addBinding', { name: BINDING, executionContextName: WORLD });
    const source = uiScript();
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: WORLD });
    // The page that is already open gets it now too.
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: WORLD });
    await cdp.send('Runtime.evaluate', { expression: source, contextId: executionContextId }).catch(() => {});
    if (this.session && this.session.browser === b) await this.joinSession(tab).catch(() => {});
  }

  dropTab(b, tab) {
    b.tabs.delete(tab.id);
    tab.cdp.close();
  }

  dropBrowser(d, b) {
    for (const tab of b.tabs.values()) tab.cdp.close();
    d.browsers.delete(b.socket);
    if (!this.fakePort) this.adb.unforward(d.serial, b.port);
  }

  dropDevice(d) {
    if (this.session?.device === d) this.stop('The phone disconnected. Saved what was recorded.').catch(() => {});
    for (const b of d.browsers.values()) this.dropBrowser(d, b);
    this.devices.delete(d.serial);
  }

  // ---------------------------------------------------------------- talking to the page

  state(tab) {
    const s = this.session;
    return {
      recording: Boolean(s && !s.saving && s.browser === tab.browser),
      saving: Boolean(s?.saving && s.browser === tab.browser),
      mode: s?.mode,
      startedAt: s?.startedAt,
      limitMs: s?.mode === 'screen' ? SCREEN_LIMIT_MS : 0,
      clockOffset: tab.device.clockOffset || 0,
      showButton: this.prefs.showButton,
      hidden: Boolean(tab.hideForShot),
      pos: tab.device.pos || null,
      pc: 'this computer',
    };
  }

  push(tab) {
    if (!tab.ctx) return Promise.resolve();
    return tab.cdp.send('Runtime.evaluate', { contextId: tab.ctx, expression: `window.__bugsnapPhoneState && window.__bugsnapPhoneState(${JSON.stringify(this.state(tab))})` }, 4000).catch(() => {});
  }

  pushAll() {
    for (const d of this.devices.values()) for (const b of d.browsers.values()) for (const tab of b.tabs.values()) this.push(tab);
  }

  toast(tab, text) {
    if (!tab?.ctx) return;
    tab.cdp.send('Runtime.evaluate', { contextId: tab.ctx, expression: `window.__bugsnapPhoneToast && window.__bugsnapPhoneToast(${JSON.stringify(text)}, 5000)` }, 4000).catch(() => {});
  }

  onMessage(tab, contextId, payload) {
    let msg;
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    if (msg.t === 'hello') {
      if (msg.top) {
        tab.ctx = contextId;
        tab.url = msg.url || tab.url;
        tab.title = msg.title || tab.title;
        const was = tab.visible;
        tab.visible = Boolean(msg.visible);
        this.push(tab);
        if (tab.visible && !was && this.session?.browser === tab.browser && this.session.tab !== tab) this.session.switchTo(tab);
      }
      return;
    }
    if (msg.t === 'events') return this.session?.addPageEvents(tab, msg.events);
    if (msg.t === 'record') return void this.record(tab, msg.mode === 'screen' ? 'screen' : 'page').catch((err) => this.toast(tab, `Could not start: ${err.message}`));
    if (msg.t === 'stop') return void this.stop().catch((err) => this.toast(tab, `Could not save: ${err.message}`));
    if (msg.t === 'screenshot') return void this.screenshot(tab).catch((err) => this.toast(tab, `Could not take the screenshot: ${err.message}`));
    if (msg.t === 'pos' && Number.isFinite(msg.right) && Number.isFinite(msg.bottom)) {
      // Dragged somewhere: the same place on every page of this phone.
      tab.device.pos = { right: Math.round(msg.right), bottom: Math.round(msg.bottom) };
      return;
    }
    if (msg.t === 'log') console.warn('[phone page]', msg.message);
  }

  /** Phone clock minus computer clock, in ms (events carry the phone's time). */
  async measureClock(tab) {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const r = await tab.cdp.send('Runtime.evaluate', { expression: 'Date.now()', returnByValue: true }, 4000);
      const t1 = Date.now();
      samples.push({ rtt: t1 - t0, offset: r.result.value - (t0 + t1) / 2 });
    }
    samples.sort((a, b) => a.rtt - b.rtt);
    tab.device.clockOffset = Math.round(samples[0].offset);
    return tab.device.clockOffset;
  }

  async pageEnv(tab) {
    const r = await tab.cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `({
        userAgent: navigator.userAgent, language: navigator.language, languages: navigator.languages,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, utcOffsetMinutes: -new Date().getTimezoneOffset(),
        screen: { width: screen.width, height: screen.height, colorDepth: screen.colorDepth },
        devicePixelRatio: devicePixelRatio, hardwareConcurrency: navigator.hardwareConcurrency, deviceMemoryGb: navigator.deviceMemory,
        connection: navigator.connection ? { effectiveType: navigator.connection.effectiveType, downlinkMbps: navigator.connection.downlink } : undefined,
        viewport: { width: innerWidth, height: innerHeight }, title: document.title, url: location.href, referrer: document.referrer || undefined
      })`,
    });
    return r.result.value || {};
  }

  // ---------------------------------------------------------------- recording

  async record(tab, mode) {
    if (this.session) throw new Error('Already recording.');
    if (mode === 'screen' && this.fakePort) throw new Error('Whole-screen recording needs a real phone.');
    const offset = await this.measureClock(tab);
    const page = await this.pageEnv(tab).catch(() => ({}));
    const d = tab.device;
    const b = tab.browser;
    const env = {
      ...page,
      viewport: undefined,
      title: undefined,
      url: undefined,
      referrer: undefined,
      os: d.android ? `Android ${d.android}` : 'Android',
      browser: [b.name, b.version].filter(Boolean).join(' '),
      device: d.name,
    };
    const meta = {
      mode: mode === 'screen' ? 'phone-screen' : 'phone',
      reporter: this.prefs.reporter || undefined,
      title: page.title || tab.title,
      startUrl: page.url || tab.url,
      recordedAt: new Date().toISOString(),
      viewport: page.viewport,
      devicePixelRatio: page.devicePixelRatio,
      referrer: page.referrer,
      platform: { os: 'android' },
      device: { name: d.name, model: d.model, manufacturer: d.manufacturer, android: d.android },
      env,
    };
    const id = await this.hooks.create(meta);
    const dir = path.join(this.hooks.dir(id), 'phone');
    await fsp.mkdir(dir, { recursive: true });
    const s = new Session({ manager: this, id, dir, mode, tab, offset, env });
    this.session = s;
    try {
      await s.begin();
    } catch (err) {
      this.session = null;
      await this.hooks.remove(id).catch(() => {});
      this.pushAll();
      throw err;
    }
    this.pushAll();
  }

  async stop(message) {
    const s = this.session;
    if (!s || s.saving) return;
    s.saving = true;
    this.pushAll();
    let id = null;
    try {
      id = await s.finish();
    } finally {
      this.session = null;
      this.pushAll();
    }
    const tab = s.tab;
    this.toast(tab, message || 'Saved. It opened on your computer: write the report there.');
    if (id && this.prefs.openOnPc) openOnComputer(`${this.baseUrl}/r/${id}?create=1`);
    return id;
  }

  async screenshot(tab) {
    tab.hideForShot = true;
    await this.push(tab);
    await sleep(120);
    let png;
    try {
      png = Buffer.from((await tab.cdp.send('Page.captureScreenshot', { format: 'png' }, 15000)).data, 'base64');
    } finally {
      tab.hideForShot = false;
      this.push(tab);
    }
    const page = await this.pageEnv(tab).catch(() => ({}));
    const d = tab.device;
    const id = await this.hooks.screenshot(
      {
        type: 'screenshot',
        mode: 'phone',
        reporter: this.prefs.reporter || undefined,
        title: page.title || tab.title,
        startUrl: page.url || tab.url,
        takenAt: new Date().toISOString(),
        viewport: page.viewport,
        devicePixelRatio: page.devicePixelRatio,
        platform: { os: 'android' },
        device: { name: d.name, model: d.model, manufacturer: d.manufacturer, android: d.android },
        env: { ...page, viewport: undefined, title: undefined, url: undefined, referrer: undefined, os: d.android ? `Android ${d.android}` : 'Android', browser: [tab.browser.name, tab.browser.version].filter(Boolean).join(' '), device: d.name },
      },
      png,
    );
    this.toast(tab, 'Screenshot saved. It opened on your computer.');
    if (this.prefs.openOnPc) openOnComputer(`${this.baseUrl}/phone/open/${id}`);
    return id;
  }

  async joinSession(tab) {
    await this.session?.hookTab(tab);
  }

  // Network rows from the DevTools protocol (every request: documents, scripts, images…), like
  // the extension's webRequest rows. page-hook.js adds fetch/XHR bodies; the player merges them.
  onRequest(tab, p) {
    const s = this.session;
    if (!s || !s.wants(tab) || !/^(https?|wss?):/.test(p.request.url)) return;
    s.net.set(p.requestId, { ts: p.wallTime * 1000 - s.offset, method: p.request.method, url: p.request.url, type: p.type, headers: headerList(p.request.headers), initiator: p.initiator?.url });
    if (s.net.size > 5000) s.net.delete(s.net.keys().next().value);
  }

  onResponse(tab, p) {
    const r = this.session?.net.get(p.requestId);
    if (!r) return;
    r.status = p.response.status;
    r.statusLine = p.response.statusText ? `${p.response.protocol || 'HTTP'} ${p.response.status} ${p.response.statusText}` : undefined;
    r.ip = p.response.remoteIPAddress;
    r.fromCache = p.response.fromDiskCache || p.response.fromServiceWorker || undefined;
    r.responseHeaders = headerList(p.response.headers);
  }

  onNetDone(tab, p, failed) {
    const s = this.session;
    const r = s?.net.get(p.requestId);
    if (!r) return;
    s.net.delete(p.requestId);
    const now = Date.now();
    s.events.push({
      type: 'network',
      ts: now,
      via: 'web',
      reqId: `w${p.requestId}`,
      resourceType: String(r.type || 'other').toLowerCase().replace('xhr', 'xmlhttprequest'),
      method: r.method,
      url: redactUrl(r.url),
      status: failed ? 0 : r.status || 0,
      statusLine: r.statusLine,
      error: failed ? p.errorText : undefined,
      ip: r.ip || undefined,
      fromCache: r.fromCache,
      initiator: r.initiator || undefined,
      requestHeaders: r.headers,
      responseHeaders: r.responseHeaders,
      startedAt: Math.round(r.ts),
      durationMs: Math.max(0, Math.round(now - r.ts)),
    });
  }

  async onNavigated(tab, frame) {
    const s = this.session;
    if (!s || !s.wants(tab)) return;
    const ts = Date.now();
    let transition = 'link';
    try {
      const h = await tab.cdp.send('Page.getNavigationHistory', {}, 4000);
      transition = h.entries[h.currentIndex]?.transitionType || 'link';
    } catch {
      /* keep "link" */
    }
    await sleep(600); // the title arrives a moment later
    const title = await tab.cdp
      .send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, 3000)
      .then((r) => r.result.value || '')
      .catch(() => '');
    const where = title ? `the "${title}" page` : shortUrl(frame.url);
    const text = transition === 'reload' ? 'Reloads the page' : transition === 'typed' ? `Opens ${shortUrl(frame.url)} from the address bar` : transition === 'form_submit' ? `Is taken to ${where} after submitting the form` : `Navigates to ${where}`;
    s.events.push({ type: 'navigation', ts, url: frame.url, title, transition, text });
  }

  onHistory(tab, p) {
    const s = this.session;
    if (!s || !s.wants(tab) || !p.url) return;
    const ts = Date.now();
    setTimeout(async () => {
      const title = await tab.cdp
        .send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, 3000)
        .then((r) => r.result.value || '')
        .catch(() => '');
      s.events.push({ type: 'navigation', ts, url: p.url, title, transition: 'history', text: `Navigates to ${shortUrl(p.url)}${title ? ` ("${title}")` : ''}` });
    }, 400);
  }

  onFrame(tab, p) {
    tab.cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
    this.session?.addFrame(tab, p.data);
  }
}

class Session {
  constructor({ manager, id, dir, mode, tab, offset, env }) {
    this.m = manager;
    this.id = id;
    this.dir = dir;
    this.mode = mode;
    this.tab = tab;
    this.device = tab.device;
    this.browser = tab.browser;
    this.offset = offset;
    this.env = env;
    this.events = [];
    this.net = new Map();
    this.frames = [];
    this.frameWrites = [];
    this.hooks = new Map(); // tab -> page-hook script identifier
    this.saving = false;
    this.startedAt = 0;
    this.screenrec = null;
    this.remoteFile = `/data/local/tmp/bugsnap-${id}.mp4`;
  }

  wants(tab) {
    return tab === this.tab && !this.saving;
  }

  async hookTab(tab) {
    if (this.hooks.has(tab)) return;
    const source = pageHook();
    if (!source) return;
    const { identifier } = await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source });
    this.hooks.set(tab, identifier);
    await tab.cdp.send('Runtime.evaluate', { expression: source }).catch(() => {});
    await tab.cdp.send('Network.enable', { maxTotalBufferSize: 10_000_000 }).catch(() => {});
  }

  async unhookTab(tab) {
    const identifier = this.hooks.get(tab);
    this.hooks.delete(tab);
    if (identifier) await tab.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
    await tab.cdp.send('Runtime.evaluate', { expression: pageHookOff }).catch(() => {});
    await tab.cdp.send('Network.disable').catch(() => {});
  }

  async begin() {
    for (const t of this.browser.tabs.values()) await this.hookTab(t).catch(() => {});
    if (this.mode === 'screen') {
      const adb = this.m.adb;
      const child = spawn(adb.path, ['-s', this.device.serial, 'shell', 'screenrecord', '--time-limit', String(SCREEN_LIMIT_MS / 1000), '--bit-rate', '6000000', this.remoteFile], { windowsHide: true, stdio: 'ignore' });
      this.screenrec = new Promise((resolve) => child.on('close', resolve).on('error', resolve));
      this.startedAt = Date.now() + 300; // screenrecord needs a moment before its first frame
      // Stopped by its own 3-minute limit: save it.
      this.screenrec.then(() => {
        if (this.m.session === this && !this.saving) this.m.stop('Stopped after 3 minutes and saved. It opened on your computer.').catch(() => {});
      });
    } else {
      this.startedAt = Date.now();
      await this.startCast(this.tab);
    }
  }

  async startCast(tab) {
    // A first frame right away, in case the page does not change for a while.
    tab.cdp
      .send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }, 8000)
      .then((r) => this.addFrame(tab, r.data, true))
      .catch(() => {});
    await tab.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1080, maxHeight: 2400, everyNthFrame: 1 });
  }

  /** The person switched to another tab on the phone: follow it. */
  async switchTo(tab) {
    if (this.saving) return;
    const from = this.tab;
    this.tab = tab;
    this.events.push({ type: 'navigation', ts: Date.now(), url: tab.url, title: tab.title, transition: 'tab_switch', text: `Switches to the "${tab.title || shortUrl(tab.url)}" tab` });
    if (this.mode === 'page') {
      await from.cdp.send('Page.stopScreencast').catch(() => {});
      await this.startCast(tab).catch(() => {});
    }
  }

  addFrame(tab, base64, first = false) {
    if (this.saving || (this.mode !== 'page') || tab !== this.tab) return;
    if (first && this.frames.length) return;
    const n = this.frames.length;
    const file = `f${String(n).padStart(6, '0')}.jpg`;
    const buf = Buffer.from(base64, 'base64');
    this.frames.push({ file, at: Date.now(), size: n === 0 ? jpegSize(buf) : null });
    this.frameWrites.push(fsp.writeFile(path.join(this.dir, file), buf));
  }

  addPageEvents(tab, events) {
    if (!this.wants(tab) || !Array.isArray(events)) return;
    for (const e of events.slice(0, 500)) {
      if (!e || typeof e !== 'object') continue;
      // Events carry the phone's clock: move them onto this computer's.
      if (Number.isFinite(e.ts)) e.ts -= this.offset;
      if (Number.isFinite(e.startedAt)) e.startedAt -= this.offset;
      // A phone is tapped, not clicked.
      if (e.type === 'action' && typeof e.text === 'string') e.text = e.text.replace(/^Clicks /, 'Taps ').replace(/^Double-clicks /, 'Double-taps ');
      this.events.push(e);
    }
  }

  async finish() {
    const endedAt = Date.now();
    // Let the last batched page events arrive.
    await sleep(400);
    for (const t of [...this.hooks.keys()]) await this.unhookTab(t);
    const out = path.join(this.m.hooks.dir(this.id), 'video.raw.webm');
    const vp9 = ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-crf', '32', '-b:v', '0', '-color_range', 'tv', '-f', 'webm'];
    // Phone pictures are full-range (JPEG); Chrome won't play VP9 tagged full-range, so convert to normal range.
    let durationMs = endedAt - this.startedAt;
    if (this.mode === 'page') {
      await this.tab.cdp.send('Page.stopScreencast').catch(() => {});
      await Promise.all(this.frameWrites);
      if (!this.frames.length) throw new Error('No picture came from the phone.');
      await fsp.writeFile(path.join(this.dir, 'frames.ffconcat'), concatList(this.frames, this.startedAt, endedAt));
      const size = this.frames[0].size || { width: 720, height: 1600 };
      const w = Math.round(size.width / 2) * 2;
      const h = Math.round(size.height / 2) * 2;
      await this.m.runFfmpeg(this.m.ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'concat', '-safe', '0', '-i', path.join(this.dir, 'frames.ffconcat'),
        '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease:out_range=tv,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,fps=30,format=yuv420p`,
        ...vp9, out,
      ]);
    } else {
      const adb = this.m.adb;
      await adb.shell(this.device.serial, 'pkill -2 screenrecord').catch(() => {});
      await Promise.race([this.screenrec, sleep(10_000)]);
      await sleep(500); // the file is finished a moment after the process ends
      const local = path.join(this.dir, 'screen.mp4');
      const pulled = await adb.run(['-s', this.device.serial, 'pull', this.remoteFile, local], { timeout: 300_000 });
      adb.shell(this.device.serial, `rm -f ${this.remoteFile}`).catch(() => {});
      if (pulled.code !== 0) throw new Error(`Could not copy the video from the phone: ${(pulled.stderr || pulled.stdout).trim()}`);
      durationMs = Math.min(durationMs, SCREEN_LIMIT_MS);
      await this.m.runFfmpeg(this.m.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', local, '-an', '-vf', "scale='min(1080,iw)':-2:out_range=tv,format=yuv420p", ...vp9, out]);
    }
    await fsp.rm(this.dir, { recursive: true, force: true }).catch(() => {});
    const events = this.events.filter((e) => e.ts >= this.startedAt - 500 && e.ts <= endedAt + 500).sort((a, b) => a.ts - b.ts);
    await this.m.hooks.finalize(this.id, { events, startedAt: this.startedAt, endedAt, durationMs, env: this.env });
    return this.id;
  }
}
