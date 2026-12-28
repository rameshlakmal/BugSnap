// Background service worker: starts and stops recordings, gathers metadata,
// tracks navigation, and routes page events to whichever recorder is active.
//
// Recording state lives in chrome.storage.session (survives worker restarts, and
// content scripts react to it). Status flow:
//   starting -> countdown -> recording <-> paused -> stopping -> (cleared)

import { captureFullPage } from './full-page.js';

export const DEFAULT_SETTINGS = {
  serverUrl: 'http://localhost:4800',
  uploadToken: '',
  reporterName: '',
  captureLocation: false,
};

const HOOK_SCRIPT_ID = 'screenrec-page-hook';
// The recorder window opens straight into Chrome's screen picker (drawn inside it), so it starts
// at the picker's size; once sharing starts it shrinks to the live controls (see recorder.js).
const RECORDER_WINDOW = { width: 820, height: 680 };
const LIBRARY_WINDOW = { width: 1200, height: 800 };
const REPLAY_WINDOW = { width: 460, height: 760 };

// Let content scripts read the recording state.
chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }).catch(() => {});

/** This session's key for frames BugSnap opens on web pages (see lib/frame-guard.js). */
async function frameKey() {
  let { frameKey: key } = await chrome.storage.session.get('frameKey');
  if (!key) {
    key = crypto.randomUUID();
    await chrome.storage.session.set({ frameKey: key });
  }
  return key;
}
const withFrameKey = async (pagePath) => `${pagePath}${pagePath.includes('?') ? '&' : '?'}k=${await frameKey()}`;

// ---------------------------------------------------------------- state

let recCache; // undefined = not loaded yet in this worker lifetime

async function getRec() {
  if (recCache === undefined) {
    recCache = (await chrome.storage.session.get('rec')).rec || null;
    watchBrowser(recCache);
  }
  return recCache;
}

async function setRec(rec) {
  recCache = rec || null;
  watchBrowser(recCache);
  if (rec) await chrome.storage.session.set({ rec });
  else await chrome.storage.session.remove('rec');
}

async function patchRec(patch) {
  const rec = await getRec();
  if (!rec) return null;
  const next = { ...rec, ...patch };
  await setRec(next);
  return next;
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

/**
 * Public share link for a recording. The server reserves it in your bucket when recording
 * starts; for a very short recording that may still be in flight, so try a few times.
 */
async function shareUrlOf(id) {
  const { serverUrl } = await getSettings();
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(`${serverUrl}/api/recordings/${encodeURIComponent(id)}?events=0`).then((res) => res.json());
      if (r.shareUrl || !r.driveConnected) return r.shareUrl || null;
    } catch {
      return null;
    }
    await new Promise((res) => setTimeout(res, 800));
  }
  return null;
}

/**
 * Public link for any recording, asking the server to reserve one (and start the upload)
 * when it has none yet. Returns { url, isPublic, error }. Remembered in lastResult/recent.
 */
async function publicLinkFor(id) {
  const { serverUrl } = await getSettings();
  const local = `${serverUrl}/r/${id}`;
  try {
    const res = await fetch(`${serverUrl}/api/recordings/${encodeURIComponent(id)}/share`, { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.shareUrl) return { url: body.viewerUrl || local, isPublic: false, error: body.error || `Server answered ${res.status}` };
    const { lastResult, recent = [] } = await chrome.storage.local.get(['lastResult', 'recent']);
    const patch = (e) => (e && e.id === id ? { ...e, shareUrl: body.shareUrl } : e);
    await chrome.storage.local.set({ lastResult: patch(lastResult), recent: recent.map(patch) });
    return { url: body.shareUrl, isPublic: true };
  } catch {
    return { url: local, isPublic: false, error: `Can't reach the server (${serverUrl})` };
  }
}

function badge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

/** Sends to the active recorder page. Resolves false when no recorder is alive to receive it. */
async function toRecorder(msg) {
  try {
    await chrome.runtime.sendMessage({ target: 'recorder', ...msg });
    return true;
  } catch {
    return false; // "Receiving end does not exist"
  }
}

/**
 * Finish a recording whose recorder got stuck: tell the server it ended, with the video it
 * already has (no logs). Listed in Recordings like any other. Returns the entry, or null.
 */
async function salvageRecording(rec) {
  const s = await getSettings();
  const headers = { 'Content-Type': 'application/json', ...(s.uploadToken ? { 'X-Upload-Token': s.uploadToken } : {}) };
  const server = await fetch(`${s.serverUrl}/api/recordings/${encodeURIComponent(rec.id)}?events=0`, { headers }).then((r) => (r.ok ? r.json() : null));
  // Already saved, or nothing of the video arrived: nothing to rescue.
  if (!server || server.status !== 'recording' || !server.chunks) return null;
  const endedAt = rec.pausedAt || rec.stoppedAt || Date.now();
  const startedAt = rec.startedAt || Date.parse(server.createdAt);
  const res = await fetch(`${s.serverUrl}/api/recordings/${encodeURIComponent(rec.id)}/finalize`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ events: [], pauses: [], startedAt, endedAt, durationMs: Math.max(0, endedAt - startedAt - (rec.pausedMs || 0)), mimeType: 'video/webm' }),
  });
  if (!res.ok) return null;
  const { recent = [] } = await chrome.storage.local.get('recent');
  const entry = { id: rec.id, viewerUrl: `${s.serverUrl}/r/${rec.id}`, shareUrl: null, title: rec.pending?.meta?.title || 'Recording', mode: rec.mode, createdAt: new Date().toISOString() };
  await chrome.storage.local.set({ recent: [entry, ...recent.filter((r) => r.id !== rec.id)].slice(0, 50), lastResult: entry });
  return entry;
}

/** Removes a half-made recording from the server (best effort). */
async function discardRemote(rec) {
  if (!rec?.id) return;
  const s = await getSettings();
  await fetch(`${s.serverUrl}/api/recordings/${rec.id}`, { method: 'DELETE', headers: s.uploadToken ? { 'X-Upload-Token': s.uploadToken } : {} }).catch(() => {});
}

/** The recorder page died (crash, reload, window closed): reset so the user can record again. */
async function recorderLost(rec, message) {
  await chrome.storage.local.set({ lastError: { message, at: Date.now() } });
  await discardRemote(rec);
  await cleanup(rec);
}

// ---------------------------------------------------------------- page hook (console + network)

// page-hook.js wraps console/fetch/XHR. It is registered only while recording so
// that pages which are never recorded keep their original console call sites.
async function enablePageHook(rec) {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [HOOK_SCRIPT_ID] }).catch(() => {});
    await chrome.scripting.registerContentScripts([
      { id: HOOK_SCRIPT_ID, js: ['page-hook.js'], matches: ['<all_urls>'], runAt: 'document_start', world: 'MAIN', persistAcrossSessions: false },
    ]);
  } catch (err) {
    console.warn('Could not register page hook', err);
  }
  const tabs = rec.mode === 'tab' ? [{ id: rec.tabId }] : await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file://*/*'] });
  await Promise.all(
    tabs.map((t) => chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['page-hook.js'], world: 'MAIN', injectImmediately: true }).catch(() => {})),
  );
}

async function disablePageHook() {
  await chrome.scripting.unregisterContentScripts({ ids: [HOOK_SCRIPT_ID] }).catch(() => {});
}

// ---------------------------------------------------------------- metadata

async function pageInfo(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'content:viewport' });
  } catch {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({
          viewport: { width: innerWidth, height: innerHeight },
          devicePixelRatio,
          title: document.title,
          url: location.href,
        }),
      });
      return res?.result || {};
    } catch {
      return {}; // chrome:// pages and the Web Store cannot be scripted
    }
  }
}

async function buildMeta(mode, tabId) {
  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  const [win, platform, page] = await Promise.all([chrome.windows.get(tab.windowId), chrome.runtime.getPlatformInfo(), pageInfo(tabId)]);
  return {
    mode,
    reporter: settings.reporterName || undefined,
    title: tab.title,
    startUrl: tab.url,
    recordedAt: new Date().toISOString(),
    window: { width: win.width, height: win.height, state: win.state },
    viewport: page.viewport,
    devicePixelRatio: page.devicePixelRatio,
    referrer: page.referrer,
    platform: { os: platform.os, arch: platform.arch },
    extensionVersion: chrome.runtime.getManifest().version,
  };
}

// ---------------------------------------------------------------- screenshots

/** base64 of an ArrayBuffer without blowing the call stack on large images. */
function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Screenshot images wait in the extension's own cache, not in chrome.storage: every storage change
// is copied to every open tab (several MB per capture, several times), and the session store is
// capped at 10 MB. Only small details go into session storage.
const SNAP_CACHE = 'bugsnap-snap';
const snapUrl = (name) => `https://bugsnap.invalid/${name}`;
async function putSnapImage(name, blob) {
  const cache = await caches.open(SNAP_CACHE);
  await cache.put(snapUrl(name), new Response(blob, { headers: { 'Content-Type': blob.type || 'image/png' } }));
}
async function takeSnapImage(name, { keep = false } = {}) {
  const cache = await caches.open(SNAP_CACHE);
  const res = await cache.match(snapUrl(name));
  if (!keep) await cache.delete(snapUrl(name));
  return res ? res.blob() : null;
}

/**
 * Capture the visible tab first (so nothing of ours is in it), then let the user pick an area
 * on the page. The capture waits in the extension's cache until the selection comes back.
 */
async function startSnap(tabId, mode = 'shot', { fromShortcut = false } = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^(https?|file):/.test(tab.url || '')) throw new Error("This page can't be captured. Open a website first.");
  // The bar is already up (shortcut pressed twice): capturing again would photograph the bar.
  const [{ result: open } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: () => !!window.__bugsnapSnip }).catch(() => []);
  if (open || fullPageBusy) return;
  // Give the panel a moment to close so it isn't in the picture (the shortcut opens no panel).
  if (!fromShortcut) await new Promise((r) => setTimeout(r, 220));
  const [image, meta] = await Promise.all([
    chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }),
    buildMeta('screenshot', tabId),
  ]);
  await putSnapImage('pending', await (await fetch(image)).blob());
  await chrome.storage.session.set({ snapPending: { tabId, windowId: tab.windowId, meta: { ...meta, type: 'screenshot', takenAt: new Date().toISOString() } } });
  await chrome.scripting.executeScript({ target: { tabId }, func: (m) => (window.__bugsnapSnipMode = m), args: [mode] });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/icons.js', 'snip.js'] });
}

/** The capture bar asked to record: an area of the tab, the whole tab, or the screen. */
async function startFromBar(msg, tabId) {
  await chrome.storage.session.remove('snapPending');
  await takeSnapImage('pending').catch(() => {});
  try {
    if (!tabId) throw new Error('No tab to record.');
    if (msg.target === 'desktop') return await startRecording({ mode: 'desktop', tabId });
    // Allowed because the user invoked the extension on this tab (toolbar or shortcut).
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    const r = msg.rect;
    const crop = r && r.w >= 8 && r.h >= 8 ? { x: r.x, y: r.y, w: r.w, h: r.h, vw: msg.vw, vh: msg.vh, dpr: msg.dpr || 1 } : null;
    return await startRecording({ mode: 'tab', tabId, streamId, crop });
  } catch (err) {
    await chrome.storage.local.set({ lastError: { message: err.message, at: Date.now() } });
    throw err;
  }
}

// A full page screenshot is being taken (the page scrolls by itself meanwhile).
let fullPageBusy = false;

/** The capture bar asked for the full page, including what is below the screen. */
async function finishFullPage(tabId) {
  const { snapPending: p } = await chrome.storage.session.get('snapPending');
  await chrome.storage.session.remove('snapPending');
  await takeSnapImage('pending').catch(() => {});
  if (!p || p.tabId !== tabId || fullPageBusy) return;
  fullPageBusy = true;
  // Progress goes on the toolbar icon: anything shown on the page would be in the picture.
  const showProgress = !(await getRec());
  try {
    if (showProgress) badge('…', '#e5484d');
    const shot = await captureFullPage(tabId, p.windowId, (pct) => showProgress && badge(`${pct}%`));
    if (showProgress) badge('');
    if (!shot) return; // Esc
    const { png, width, height, scale, vw, vh, truncated } = shot;
    await putSnapImage('draft', png);
    await chrome.storage.session.set({
      snapDraft: { width, height, meta: { ...p.meta, fullPage: true, ...(truncated ? { truncated } : {}), viewport: p.meta.viewport || { width: vw, height: vh }, scale } },
    });
    await showCreateDialog('snap.html?embed=1', tabId, 'snap.html');
  } catch (err) {
    await chrome.storage.local.set({ lastError: { message: err.message, at: Date.now() } });
    if (showProgress) {
      badge('!', '#e5484d');
      setTimeout(() => badge(''), 6000);
    }
    throw err;
  } finally {
    fullPageBusy = false;
  }
}

async function finishSnap({ rect, vw, vh }, tabId) {
  const { snapPending: p } = await chrome.storage.session.get('snapPending');
  await chrome.storage.session.remove('snapPending');
  const captured = await takeSnapImage('pending');
  if (!p || p.tabId !== tabId || !captured) return;
  const bitmap = await createImageBitmap(captured);
  // The capture is in device pixels; the selection is in CSS pixels.
  const scale = bitmap.width / vw;
  const sx = Math.max(0, Math.round(rect.x * scale));
  const sy = Math.max(0, Math.round(rect.y * scale));
  const sw = Math.min(bitmap.width - sx, Math.round(rect.w * scale));
  const sh = Math.min(bitmap.height - sy, Math.round(rect.h * scale));
  let png = captured;
  // The whole view selected: the capture is the image as it is, with no crop and no re-encode.
  if (sx > 0 || sy > 0 || sw < bitmap.width || sh < bitmap.height) {
    const canvas = new OffscreenCanvas(sw, sh);
    canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    png = await canvas.convertToBlob({ type: 'image/png' });
  }
  bitmap.close();
  await putSnapImage('draft', png);
  await chrome.storage.session.set({
    snapDraft: { width: sw, height: sh, meta: { ...p.meta, selection: rect, viewport: p.meta.viewport || { width: vw, height: vh }, scale } },
  });
  // The editor opens over the page it was taken from (as its own tab where that isn't possible).
  await showCreateDialog('snap.html?embed=1', tabId, 'snap.html');
}

/**
 * A ticket from an image taken some other way (Snipping Tool, Print Screen, a phone): the editor
 * opens in its own tab, takes the image from the clipboard, and works as for a screenshot.
 */
async function openPasteEditor() {
  const [win] = await chrome.windows.getAll({ windowTypes: ['normal'] }).then((all) => all.sort((a, b) => Number(b.focused) - Number(a.focused)));
  const url = chrome.runtime.getURL('snap.html?paste=1');
  if (win) {
    await chrome.tabs.create({ windowId: win.id, url, active: true });
    await chrome.windows.update(win.id, { focused: true });
  } else {
    await chrome.windows.create({ url, focused: true });
  }
}

// ---------------------------------------------------------------- create dialog
// After a recording or screenshot: a large dialog over the page (like a lightbox) with the
// video or editor on the left and "Create a [Link to share | GitHub issue]" on the right.

/** Runs inside the page: an isolated (shadow DOM) backdrop + card holding the extension page. */
function mountCreateOverlay(src, themePref) {
  const dark = themePref === 'dark' || (themePref !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.getElementById('bugsnap-create')?.remove();
  const host = document.createElement('div');
  host.id = 'bugsnap-create';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    :host { all: initial; }
    .back { position: fixed; inset: 0; z-index: 2147483646; display: grid; place-items: center; padding: 12px; box-sizing: border-box;
      background: rgb(24 24 27 / 0.45); backdrop-filter: blur(2px); animation: in .18s ease-out; }
    .card { width: min(1760px, 100%); height: min(1080px, 100%); border-radius: 20px; overflow: hidden; background: ${dark ? '#141417' : '#fff'};
      box-shadow: 0 30px 80px rgb(0 0 0 / 0.3); animation: rise .26s cubic-bezier(0.16, 1, 0.3, 1); }
    iframe { display: block; width: 100%; height: 100%; border: 0; background: transparent; }
    .back.out { animation: out .16s ease-in forwards; }
    @keyframes in { from { opacity: 0; } }
    @keyframes out { to { opacity: 0; } }
    @keyframes rise { from { opacity: 0; transform: translateY(12px) scale(0.985); } }
  </style><div class="back"><div class="card"><iframe allow="clipboard-write; clipboard-read; autoplay; fullscreen" title="BugSnap"></iframe></div></div>`;
  const frame = root.querySelector('iframe');
  frame.src = src;
  const html = document.documentElement;
  const overflow = html.style.overflow;
  html.style.overflow = 'hidden';
  html.append(host);
  const onMessage = (e) => {
    if (e.source !== frame.contentWindow || e.data?.source !== 'bugsnap-overlay' || e.data.type !== 'close') return;
    window.removeEventListener('message', onMessage);
    root.querySelector('.back').classList.add('out');
    setTimeout(() => {
      host.remove();
      html.style.overflow = overflow;
    }, 160);
  };
  window.addEventListener('message', onMessage);
  frame.focus();
}

/** Show pagePath over the tab the user is looking at; fallbackPath opens as a tab instead. */
async function showCreateDialog(pagePath, preferTabId, fallbackPath = pagePath) {
  let tab = preferTabId ? await chrome.tabs.get(preferTabId).catch(() => null) : null;
  if (!tab?.active) {
    const [win] = await chrome.windows.getAll({ windowTypes: ['normal'] }).then((all) => all.sort((a, b) => Number(b.focused) - Number(a.focused)));
    if (win) [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  }
  try {
    if (!tab || !/^(https?|file):/.test(tab.url || '')) throw new Error('This page does not allow extensions');
    const { theme = 'system' } = await chrome.storage.local.get('theme');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: mountCreateOverlay, args: [chrome.runtime.getURL(await withFrameKey(pagePath)), theme] });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  } catch {
    await chrome.tabs.create({ url: fallbackPath, windowId: tab?.windowId, index: tab ? tab.index + 1 : undefined });
  }
}

// ---------------------------------------------------------------- start / stop

async function closeOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) await chrome.offscreen.closeDocument();
}

/** Bounds of a window of the given size, centred on the last focused browser window. */
async function centredBounds({ width, height }) {
  const anchor = await chrome.windows.getLastFocused().catch(() => null);
  if (!anchor || anchor.left === undefined) return { width, height };
  return {
    width,
    height,
    left: Math.max(0, Math.round(anchor.left + (anchor.width - width) / 2)),
    top: Math.max(0, Math.round(anchor.top + (anchor.height - height) / 2)),
  };
}

async function openRecorderWindow() {
  return chrome.windows.create({ url: 'recorder.html', type: 'popup', focused: true, ...(await centredBounds(RECORDER_WINDOW)) });
}

/** One Recordings window: focus it if it is already open. */
async function openLibrary() {
  const url = chrome.runtime.getURL('library.html');
  const [existing] = await chrome.tabs.query({ url });
  if (existing) {
    await chrome.windows.update(existing.windowId, { focused: true, state: 'normal' });
    return;
  }
  await chrome.windows.create({ url, type: 'popup', focused: true, ...(await centredBounds(LIBRARY_WINDOW)) });
}

/** Open a recording in a normal browser window (the library window has no tab strip). */
async function openInBrowser(url) {
  if (!String(url || '').startsWith('http://') && !String(url || '').startsWith('https://')) throw new Error('Invalid link');
  const [win] = await chrome.windows.getAll({ windowTypes: ['normal'] }).then((all) => all.sort((a, b) => Number(b.focused) - Number(a.focused)));
  if (!win) return chrome.windows.create({ url, focused: true });
  await chrome.tabs.create({ windowId: win.id, url, active: true });
  await chrome.windows.update(win.id, { focused: true });
}

async function startRecording({ mode, tabId, streamId, crop = null }) {
  const existing = await getRec();
  if (existing) throw new Error('Already recording');

  const meta = await buildMeta(mode, tabId);
  // Area recording: the part of the viewport (CSS pixels) that ends up in the video.
  if (crop) meta.area = crop;
  // `rec` is readable by content scripts, so settings (upload token) are NOT stored here;
  // the recorder fetches them in recorder:hello.
  const rec = {
    status: 'starting',
    mode,
    tabId,
    recorderKind: mode === 'tab' ? 'offscreen' : 'window',
    crop, // the page outlines this area while recording
    pending: { mode, streamId, meta, crop },
  };
  await setRec(rec);
  await chrome.storage.local.remove(['lastError', 'lastResult']);

  try {
    if (mode === 'tab') {
      await closeOffscreen();
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['USER_MEDIA', 'GEOLOCATION'],
        justification: 'Record the selected tab with MediaRecorder and stamp the recording with location.',
      });
    } else {
      const win = await openRecorderWindow();
      await patchRec({ windowId: win.id });
    }
  } catch (err) {
    await cleanup(await getRec());
    throw err;
  }
}

async function control(action) {
  const rec = await getRec();
  if (!rec) return;
  if (action === 'toggle-pause') action = rec.status === 'paused' ? 'resume' : 'pause';

  // Before capture exists (desktop picker still open) there is nothing to save.
  if (rec.status === 'starting') {
    if (action === 'stop' || action === 'discard') await cleanup(rec);
    return;
  }
  if (rec.status === 'countdown' && action !== 'discard' && action !== 'stop') return;
  // The recorder decides what Stop means (during its countdown it discards).
  const delivered = await toRecorder({ type: action });
  if (!delivered) await recorderLost(rec, 'Recording stopped unexpectedly and was not saved.');
}

async function cleanup(rec) {
  await setRec(null);
  badge('');
  await disablePageHook();
  if (rec?.recorderKind === 'offscreen') await closeOffscreen().catch(() => {});
  if (rec?.recorderKind === 'window' && rec.windowId) chrome.windows.remove(rec.windowId).catch(() => {});
}

// ---------------------------------------------------------------- events

/** A tab of a tab recording: the one recorded, or one it opened. */
const recordedTab = (rec, tabId) => tabId === rec.tabId || (rec.extraTabs || []).includes(tabId);

async function forward(events) {
  const rec = await getRec();
  // Paused/stopping still accepted: batches flushed at that moment carry events from before it,
  // and the recorder keeps only those timestamped before the pause or stop.
  if (!rec || !['recording', 'paused', 'stopping'].includes(rec.status)) return;
  // Screen recordings: only the tab you are looking at (the active tab of the focused window).
  // Background tabs (webmail, banking, admin pages polling) never end up in the report.
  // A tab recording also keeps what happens in tabs it opened (a link with target=_blank), so a
  // replay can follow; the video stays on the recorded tab.
  const shown = rec.mode === 'tab' ? null : await shownTab();
  const relevant = events.filter((e) => e.tabId === undefined || (rec.mode === 'tab' ? recordedTab(rec, e.tabId) : e.tabId === shown));
  if (relevant.length) toRecorder({ type: 'events', events: relevant });
}

let shownTabCache = null; // { id, at }
async function shownTab() {
  if (shownTabCache && Date.now() - shownTabCache.at < 500) return shownTabCache.id;
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const [tab] = win ? await chrome.tabs.query({ active: true, windowId: win.id }).catch(() => []) : [];
  shownTabCache = { id: tab?.id ?? -1, at: Date.now() };
  return shownTabCache.id;
}
chrome.tabs.onActivated.addListener(() => (shownTabCache = null));
chrome.windows.onFocusChanged.addListener(() => (shownTabCache = null));

const emit = (event) => forward([event]);

// ---- Every request of the recorded tab (scripts, styles, images, fonts, the page itself, API
// calls): status, headers, server IP and cache, like the browser's Network panel. The page hook
// adds bodies (fetch/XHR) and timing; the player merges the rows. Headers that carry secrets are
// hidden. BugSnap's own requests (uploads) have no tab and are never included.
const NET_SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-amz-security-token)$/i;
const NET_SECRET_PARAM = /passw|pwd|secret|token|api[-_]?key|auth|session|signature|^sig$|^code$|^state$|credential/i;
const netStarts = new Map(); // requestId -> { ts, headers }

function netRedactUrl(raw) {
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

const netHeaders = (list) =>
  Array.isArray(list) && list.length ? list.slice(0, 100).map((h) => [h.name, NET_SECRET_HEADER.test(h.name) ? '••••' : String(h.value ?? (h.binaryValue ? '[binary]' : '')).slice(0, 1000)]) : undefined;

const netWanted = (d) => d.tabId >= 0 && /^(https?|wss?):/.test(d.url) && recCache && ['recording', 'paused', 'stopping'].includes(recCache.status) && (recCache.mode !== 'tab' || recordedTab(recCache, d.tabId));

function netStart(d) {
  if (!netWanted(d)) return;
  netStarts.set(d.requestId, { ts: d.timeStamp, headers: netHeaders(d.requestHeaders) });
  if (netStarts.size > 5000) netStarts.delete(netStarts.keys().next().value);
}

function netDone(d, failed) {
  const start = netStarts.get(d.requestId);
  netStarts.delete(d.requestId);
  if (!netWanted(d)) return;
  const startedAt = Math.round(start?.ts || d.timeStamp);
  emit({
    type: 'network',
    ts: Date.now(),
    tabId: d.tabId,
    via: 'web',
    reqId: `w${d.requestId}`,
    resourceType: d.type,
    method: d.method,
    url: netRedactUrl(d.url),
    status: failed ? 0 : d.statusCode,
    statusLine: d.statusLine || undefined,
    error: failed ? d.error : undefined,
    ip: d.ip || undefined,
    fromCache: d.fromCache || undefined,
    initiator: d.initiator || undefined,
    frame: d.frameId || undefined,
    requestHeaders: start?.headers,
    responseHeaders: netHeaders(d.responseHeaders),
    startedAt,
    durationMs: Math.max(0, Math.round(d.timeStamp - startedAt)),
  });
}
const netOk = (d) => netDone(d, false);
const netFailed = (d) => netDone(d, true);

const pendingTransitions = new Map();

function navCommitted(d) {
  if (d.frameId !== 0) return;
  pendingTransitions.set(d.tabId, { type: d.transitionType, qualifiers: d.transitionQualifiers || [], ts: Date.now() });
}

function shortUrl(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url || '';
  }
}

// ---- Frames (embedded forms, editors, widgets): recorded too, only while recording ----
async function recordInFrame(tabId, frameId) {
  const rec = await getRec();
  if (!rec || (rec.mode === 'tab' && !recordedTab(rec, tabId))) return;
  chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content.js'] }).catch(() => {});
}
async function recordInFrames(tabId) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  for (const f of frames || []) if (f.frameId !== 0 && /^https?:/.test(f.url)) recordInFrame(tabId, f.frameId);
}

async function navCompleted(d) {
  if (d.frameId !== 0) {
    if (/^https?:/.test(d.url)) recordInFrame(d.tabId, d.frameId);
    return;
  }
  const t = pendingTransitions.get(d.tabId) || { type: 'link', qualifiers: [], ts: Date.now() };
  pendingTransitions.delete(d.tabId);
  const rec = await getRec();
  if (!rec || rec.status !== 'recording') return;
  const tab = await chrome.tabs.get(d.tabId).catch(() => null);
  const title = tab?.title && tab.title !== d.url ? tab.title : '';
  const where = title ? `the "${title}" page` : shortUrl(d.url);
  let text;
  if (t.type === 'reload') text = 'Reloads the page';
  else if (t.qualifiers.includes('forward_back')) text = `Goes back to ${where}`;
  else if (t.type === 'typed' || t.qualifiers.includes('from_address_bar')) text = `Opens ${shortUrl(d.url)} from the address bar`;
  else if (t.type === 'form_submit') text = `Is taken to ${where} after submitting the form`;
  else if (t.qualifiers.includes('server_redirect') || t.qualifiers.includes('client_redirect')) text = `Is redirected to ${where}`;
  else text = `Navigates to ${where}`;
  emit({ type: 'navigation', ts: t.ts, tabId: d.tabId, url: d.url, title, transition: t.type, text });
}

async function navHistory(d) {
  if (d.frameId !== 0) return;
  const rec = await getRec();
  if (!rec || rec.status !== 'recording') return;
  const ts = Date.now();
  // Single-page apps usually update document.title just after the route change.
  setTimeout(async () => {
    const tab = await chrome.tabs.get(d.tabId).catch(() => null);
    const title = tab?.title && tab.title !== d.url ? tab.title : '';
    emit({ type: 'navigation', ts, tabId: d.tabId, url: d.url, title, transition: 'history', text: `Navigates to ${shortUrl(d.url)}${title ? ` ("${title}")` : ''}` });
  }, 400);
}

/**
 * A recorded tab opened another (a link with target=_blank, window.open): say so, and in a tab
 * recording keep recording there too. (Such links open without an opener, so tabs.onCreated
 * cannot tell; the navigation that made the tab can.)
 */
async function tabOpened({ sourceTabId, tabId: newTabId, url }) {
  const rec = await getRec();
  if (!rec || rec.status !== 'recording') return;
  if (rec.mode === 'tab' && !recordedTab(rec, sourceTabId)) return;
  const tab = { id: newTabId, openerTabId: sourceTabId };
  if (rec.mode === 'tab') await patchRec({ extraTabs: [...(rec.extraTabs || []), tab.id].slice(-10) });
  // Sent as the opener's event, so a screen recording (which keeps the shown tab) keeps it too.
  emit({ type: 'navigation', ts: Date.now(), tabId: tab.openerTabId, newTabId: tab.id, url, transition: 'tab_open', text: `Opens a new tab${url && !/^(about|chrome):/.test(url) ? ` (${shortUrl(url)})` : ''}` });
}

async function tabActivated({ tabId }) {
  const rec = await getRec();
  if (!rec || rec.status !== 'recording' || rec.mode !== 'desktop') return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  emit({ type: 'navigation', ts: Date.now(), tabId, url: tab.url, title: tab.title, transition: 'tab_switch', text: `Switches to the "${tab.title || shortUrl(tab.url)}" tab` });
}

/**
 * Listen to the browser's requests and navigations only while a recording exists. Registered all
 * the time, they woke this worker for every request in every tab, all day. (While recording, the
 * recorder page pings every 20 s so the worker stays awake; listeners added later do not wake it.)
 */
let watching = null; // the tab filter in use, or null when not listening
function watchBrowser(rec) {
  // One tab: the browser filters for it. With tabs it opened: every tab, filtered in the handlers.
  const want = rec ? (rec.mode === 'tab' && rec.tabId && !rec.extraTabs?.length ? { tabId: rec.tabId } : {}) : null;
  if (JSON.stringify(want) === JSON.stringify(watching)) return;
  if (watching) {
    chrome.webRequest.onSendHeaders.removeListener(netStart);
    chrome.webRequest.onCompleted.removeListener(netOk);
    chrome.webRequest.onErrorOccurred.removeListener(netFailed);
    chrome.webNavigation.onCommitted.removeListener(navCommitted);
    chrome.webNavigation.onCompleted.removeListener(navCompleted);
    chrome.webNavigation.onHistoryStateUpdated.removeListener(navHistory);
    chrome.tabs.onActivated.removeListener(tabActivated);
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(tabOpened);
    pendingTransitions.clear();
    netStarts.clear();
  }
  const starting = !watching;
  watching = want;
  if (!want) return;
  // Frames already on the page when the recording starts.
  if (starting && rec.mode === 'tab' && rec.tabId) recordInFrames(rec.tabId);
  else if (starting) chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([t]) => t && recordInFrames(t.id)).catch(() => {});
  const filter = { urls: ['<all_urls>'], ...want };
  chrome.webRequest.onSendHeaders.addListener(netStart, filter, ['requestHeaders']);
  chrome.webRequest.onCompleted.addListener(netOk, filter, ['responseHeaders']);
  chrome.webRequest.onErrorOccurred.addListener(netFailed, filter);
  chrome.webNavigation.onCommitted.addListener(navCommitted);
  chrome.webNavigation.onCompleted.addListener(navCompleted);
  chrome.webNavigation.onHistoryStateUpdated.addListener(navHistory);
  chrome.tabs.onActivated.addListener(tabActivated);
  chrome.webNavigation.onCreatedNavigationTarget.addListener(tabOpened);
}
getRec(); // after a restart mid-recording, listen again

// ---------------------------------------------------------------- messages

const handlers = {
  'popup:start': async (msg) => {
    try {
      // The in-page panel may not be allowed to call tabCapture itself; the toolbar click
      // already granted it for this tab, so ask from here instead.
      if (msg.mode === 'tab' && !msg.streamId) msg.streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: msg.tabId });
      return await startRecording(msg);
    } catch (err) {
      // The popup has already closed; the page's control bar shows this.
      await chrome.storage.local.set({ lastError: { message: err.message, at: Date.now() } });
      throw err;
    }
  },
  'library:open': () => openLibrary(),
  // Replay a recording's steps (the player's Replay tab, on your own server only): the test is
  // handed to replay.html, which asks how to click, then runs it in a new window.
  'replay:open': async (msg, sender) => {
    const { serverUrl } = await getSettings();
    const fromServer = (() => {
      try {
        return new URL(sender.url).origin === new URL(serverUrl).origin;
      } catch {
        return false;
      }
    })();
    const fromExtension = String(sender.url || '').startsWith(EXTENSION_ORIGIN);
    if (!fromServer && !fromExtension) throw new Error('Replays start from the BugSnap player on your own server.');
    const id = String(msg.recordingId || '');
    if (!/^[A-Za-z0-9]{6,20}$/.test(id) || !msg.test || typeof msg.test !== 'object') throw new Error('Nothing to replay');
    const key = crypto.randomUUID();
    await chrome.storage.session.set({ [`replay:${key}`]: { recordingId: id, test: msg.test, issues: Array.isArray(msg.issues) ? msg.issues.slice(0, 10) : [], title: String(msg.title || '').slice(0, 200), at: Date.now() } });
    await chrome.windows.create({ url: `replay.html?k=${key}`, type: 'popup', focused: true, ...(await centredBounds(REPLAY_WINDOW)) });
    return true;
  },
  // Settings installed an update and the server is back: load the new extension files.
  'update:reload': () => checkUpdates(),
  'snap:paste': () => openPasteEditor(),
  // Create was clicked: the server makes the issue in the background; say when it is done.
  'job:watch': (msg) => watchJob(msg.job),
  'open:url': (msg) => openInBrowser(msg.url),
  'share:link': (msg) => publicLinkFor(msg.id),
  // A share link was made from the create dialog: show it in Recordings.
  'recording:shared': async (msg) => {
    const { recent = [] } = await chrome.storage.local.get('recent');
    await chrome.storage.local.set({ recent: recent.map((r) => (r.id === msg.id ? { ...r, shareUrl: msg.url || r.shareUrl } : r)) });
  },
  'snap:start': async (msg) => {
    try {
      await startSnap(msg.tabId, msg.mode);
    } catch (err) {
      await chrome.storage.local.set({ lastError: { message: err.message, at: Date.now() } });
      throw err;
    }
  },
  // Open the editor for a saved screenshot (from Recordings, the player, or the popup).
  'snap:edit': async (msg) => {
    if (!/^[A-Za-z0-9]{6,20}$/.test(String(msg.id || ''))) throw new Error('Unknown screenshot');
    const url = chrome.runtime.getURL(`snap.html?id=${msg.id}`);
    const [open] = await chrome.tabs.query({ url });
    if (open) {
      await chrome.tabs.update(open.id, { active: true });
      await chrome.windows.update(open.windowId, { focused: true });
      return;
    }
    const [win] = await chrome.windows.getAll({ windowTypes: ['normal'] }).then((all) => all.sort((x, y) => Number(y.focused) - Number(x.focused)));
    if (win) {
      await chrome.tabs.create({ windowId: win.id, url, active: true });
      await chrome.windows.update(win.id, { focused: true });
    } else {
      await chrome.windows.create({ url, focused: true });
    }
  },
  // Optionally at a section (e.g. "tools" from the create dialog's Connect button).
  'settings:open': (msg) =>
    /^[a-z]{2,20}$/.test(msg?.section || '') ? chrome.tabs.create({ url: chrome.runtime.getURL(`settings.html#${msg.section}`) }) : chrome.runtime.openOptionsPage(),
  'snip:done': (msg, sender) => finishSnap(msg, sender.tab?.id),
  'snip:full': (_msg, sender) => finishFullPage(sender.tab?.id),
  'snip:cancel': async () => {
    await chrome.storage.session.remove('snapPending');
    await takeSnapImage('pending').catch(() => {});
  },
  // The capture bar's frozen view of the page: sent to that tab only, as a data URL.
  'snip:image': async (_msg, sender) => {
    const { snapPending: p } = await chrome.storage.session.get('snapPending');
    if (!p || p.tabId !== sender.tab?.id) return null;
    const blob = await takeSnapImage('pending', { keep: true });
    return blob ? `data:${blob.type || 'image/png'};base64,${toBase64(await blob.arrayBuffer())}` : null;
  },
  'snip:record': (msg, sender) => startFromBar(msg, sender.tab?.id),
  // The editor saved a screenshot: list it with the recordings.
  'snap:saved': async (msg) => {
    const { recent = [] } = await chrome.storage.local.get('recent');
    const entry = { id: msg.id, viewerUrl: msg.viewerUrl, shareUrl: msg.shareUrl || null, title: msg.title || 'Screenshot', mode: 'screenshot', type: 'screenshot', createdAt: new Date().toISOString() };
    await chrome.storage.local.set({ recent: [entry, ...recent.filter((r) => r.id !== msg.id)].slice(0, 50), lastResult: entry });
  },
  control: (msg) => control(msg.action),

  'content:hello': async (_msg, sender) => {
    const rec = await getRec();
    const { pending, ...publicRec } = rec || {};
    return { tabId: sender.tab?.id ?? null, rec: rec ? publicRec : null };
  },

  'page:events': async (msg, sender) => {
    if (!sender.tab || !Array.isArray(msg.events)) return;
    const tabId = sender.tab.id;
    await forward(msg.events.map((e) => ({ ...e, tabId })));
  },

  'recorder:hello': async () => {
    const rec = await getRec();
    if (!rec?.pending) return null;
    if (rec.status !== 'starting') {
      // The recorder page reloaded mid-recording; its capture is gone.
      await recorderLost(rec, 'Recorder was reloaded. Recording lost.');
      return null;
    }
    // Hand over the one-time tab capture id and drop it from shared state.
    await patchRec({ pending: { ...rec.pending, streamId: undefined } });
    return { ...rec.pending, settings: await getSettings() };
  },

  'recorder:countdown': async (msg) => {
    const rec = await patchRec({ status: 'countdown', countdownEndsAt: msg.endsAt, id: msg.id, viewerUrl: msg.viewerUrl });
    badge('...', '#5b616e');
    if (rec) await enablePageHook(rec);
    // The recorder window has done its job (the picker); get it out of the way.
    if (rec?.recorderKind === 'window' && rec.windowId) chrome.windows.update(rec.windowId, { state: 'minimized' }).catch(() => {});
  },

  'recorder:started': async (msg) => {
    const rec = await patchRec({ status: 'recording', startedAt: msg.startedAt, pausedMs: 0, pausedAt: null, countdownEndsAt: null });
    badge('REC', '#e5484d');
    if (!rec) return;
    const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
    emit({
      type: 'navigation',
      ts: msg.startedAt,
      tabId: rec.tabId,
      url: tab?.url,
      title: tab?.title,
      transition: 'start',
      text: `Starts on ${tab?.title ? `the "${tab.title}" page` : shortUrl(tab?.url)}`,
    });
  },

  'recorder:paused': async (msg) => {
    await patchRec({ status: 'paused', pausedAt: msg.pausedAt });
    badge('II', '#b26b00');
  },

  'recorder:resumed': async (msg) => {
    await patchRec({ status: 'recording', pausedAt: null, pausedMs: msg.pausedMs });
    badge('REC', '#e5484d');
  },

  'recorder:stopping': async () => {
    await patchRec({ status: 'stopping', stoppedAt: Date.now() });
    badge('...', '#5b616e');
  },

  'recorder:done': async (msg) => {
    const rec = await getRec();
    const { recent = [] } = await chrome.storage.local.get('recent');
    const entry = {
      id: msg.id,
      viewerUrl: msg.viewerUrl,
      shareUrl: null, // filled in below, once the server has it (the dialog doesn't wait for it)
      title: rec?.pending?.meta?.title || 'Recording',
      mode: rec?.mode,
      durationMs: msg.durationMs || null,
      createdAt: new Date().toISOString(),
    };
    // The create dialog opens over the page (no "Saved" bar).
    entry.dialog = true;
    await chrome.storage.local.set({ recent: [entry, ...recent.filter((r) => r.id !== msg.id)].slice(0, 50), lastResult: entry });
    const valid = /^[A-Za-z0-9]{6,20}$/.test(String(msg.id || ''));
    await Promise.all([
      cleanup(rec),
      valid ? showCreateDialog(`review.html?id=${msg.id}`, rec?.tabId).catch(() => {}) : null,
    ]);
    const shareUrl = await shareUrlOf(msg.id);
    if (shareUrl) {
      const stored = await chrome.storage.local.get(['recent', 'lastResult']);
      const patch = (e) => (e && e.id === msg.id ? { ...e, shareUrl } : e);
      await chrome.storage.local.set({ recent: (stored.recent || []).map(patch), lastResult: patch(stored.lastResult) });
    }
  },

  'recorder:discarded': async () => {
    await cleanup(await getRec());
  },

  // The address of this user's public share player (asked by the page bridge in overlay.js, so
  // the owner's own player can capture frames). Remembered; asked of the server again hourly.
  'player:origin': async () => {
    const { playerOrigin } = await chrome.storage.local.get('playerOrigin');
    if (playerOrigin && Date.now() - playerOrigin.at < 60 * 60 * 1000) return playerOrigin.origin;
    const { serverUrl, uploadToken } = await getSettings();
    try {
      const d = await fetch(`${serverUrl}/api/drive`, { headers: uploadToken ? { 'X-Upload-Token': uploadToken } : {} }).then((r) => (r.ok ? r.json() : null));
      const origin = d?.viewerUrl ? new URL(d.viewerUrl).origin : null;
      await chrome.storage.local.set({ playerOrigin: { origin, at: Date.now() } });
      return origin;
    } catch {
      return playerOrigin?.origin || null;
    }
  },
  // A frame chosen on the share player: the server cuts it from its own copy of the video.
  'frame:capture': async (msg) => {
    const rid = String(msg.id || '');
    if (!/^[A-Za-z0-9]{6,20}$/.test(rid)) throw new Error('Unknown recording');
    const { serverUrl, uploadToken } = await getSettings();
    let res;
    try {
      res = await fetch(`${serverUrl}/api/recordings/${rid}/frames/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(uploadToken ? { 'X-Upload-Token': uploadToken } : {}) },
        body: JSON.stringify({ at: Number(msg.at) || 0, pageUrl: typeof msg.pageUrl === 'string' ? msg.pageUrl : undefined }),
      });
    } catch {
      throw new Error(`Can't reach the BugSnap server (${serverUrl}). Is it running?`);
    }
    const body = await res.json().catch(() => ({}));
    if (res.status === 404) throw new Error('This recording is not on this computer’s BugSnap server.');
    if (!res.ok) throw new Error(body.error || `Server answered ${res.status}`);
    return { id: body.id, viewerUrl: body.viewerUrl };
  },

  // The popup's restart button: get out of any stuck state. A recording that never finished
  // saving keeps the video that already reached the server (its logs live in the recorder page
  // and can't be recovered). Then everything is reset and the extension starts fresh.
  'extension:restart': async () => {
    const rec = await getRec();
    let saved = null;
    if (rec?.id && ['recording', 'paused', 'stopping'].includes(rec.status)) saved = await salvageRecording(rec).catch(() => null);
    await cleanup(rec).catch(() => {});
    await chrome.storage.session.clear().catch(() => {});
    await caches.delete(SNAP_CACHE).catch(() => {});
    badge('');
    // Reply first; the reload closes this popup, the recorder window and the offscreen page.
    setTimeout(() => chrome.runtime.reload(), 300);
    return { saved };
  },

  // Sent every 20 s while recording: receiving it is all it takes to keep this worker awake.
  'recorder:alive': () => true,

  'recorder:error': async (msg) => {
    const rec = await getRec();
    await chrome.storage.local.set({ lastError: { message: msg.message, at: Date.now() } });
    await cleanup(rec);
    badge('!', '#e5484d');
    setTimeout(() => badge(''), 6000);
  },
};

// Content scripts run inside web pages, so treat what they send as untrusted: they may only ask for
// the few things the page UI needs. Everything else (start a recording, settings, the recorder's
// own messages) must come from one of BugSnap's own pages.
const FROM_PAGES = new Set(['replay:open', 'content:hello', 'page:events', 'control', 'frame:capture', 'open:url', 'player:origin', 'share:link', 'snap:edit', 'snip:cancel', 'snip:done', 'snip:full', 'snip:image', 'snip:record']);
const EXTENSION_ORIGIN = chrome.runtime.getURL('');

// ---- Background "Create": the dialog closes as soon as Create is clicked. The server trims the
// video and creates the issue (or sends to Jira, Slack…); this follows the job and shows a
// notification with the result. Jobs being watched are kept in storage, so a restart of this
// worker picks them up again (an alarm wakes it while any are left).

const JOB_NAME = { github: 'GitHub issue', jira: 'Jira issue', gitlab: 'GitLab issue', slack: 'Slack message', notion: 'Notion page' };
let followingJobs = false;

async function watchJob(job) {
  if (!job?.id || !/^[A-Za-z0-9]{6,20}$/.test(String(job.recording || '')) || !/^[a-f0-9]{8,32}$/.test(job.id)) throw new Error('Unknown job');
  const { jobs = {} } = await chrome.storage.local.get('jobs');
  jobs[job.id] = { recording: job.recording, kind: job.kind, title: job.title || '', at: Date.now() };
  await chrome.storage.local.set({ jobs });
  chrome.alarms.create('bs-jobs', { periodInMinutes: 0.5 });
  followJobs();
}

async function followJobs() {
  if (followingJobs) return;
  followingJobs = true;
  try {
    for (;;) {
      const { jobs = {} } = await chrome.storage.local.get('jobs');
      const ids = Object.keys(jobs);
      if (!ids.length) {
        chrome.alarms.clear('bs-jobs');
        return;
      }
      const { serverUrl, uploadToken } = await getSettings();
      const headers = uploadToken ? { 'X-Upload-Token': uploadToken } : {};
      // Ask about all of them together; each answer waits (up to 20 s) for its job to finish.
      const answers = await Promise.all(
        ids.map(async (jid) => {
          const j = jobs[jid];
          const res = await fetch(`${serverUrl}/api/recordings/${j.recording}/jobs/${jid}?wait=20`, { headers }).catch(() => null);
          if (res?.status === 404) return [jid, { status: 'gone' }];
          return [jid, res?.ok ? await res.json().catch(() => null) : null];
        }),
      );
      const { jobs: now = {} } = await chrome.storage.local.get('jobs');
      let unreachable = true;
      for (const [jid, job] of answers) {
        if (job) unreachable = false;
        if (!job || !now[jid]) continue;
        // Give up on a job nobody could reach for a day.
        if (job.status === 'gone' || Date.now() - now[jid].at > 864e5) {
          delete now[jid];
          continue;
        }
        if (job.status !== 'done' && job.status !== 'failed') continue;
        await notifyJob({ ...now[jid], ...job }, serverUrl);
        delete now[jid];
      }
      await chrome.storage.local.set({ jobs: now });
      // The server is not answering: let the alarm try again later instead of spinning.
      if (unreachable) return;
    }
  } finally {
    followingJobs = false;
  }
}

async function notifyJob(job, serverUrl) {
  const what = JOB_NAME[job.kind] || 'issue';
  const done = job.status === 'done';
  const title = done
    ? job.kind === 'github' && job.result?.number
      ? `Issue #${job.result.number} created`
      : job.kind === 'slack'
        ? 'Sent to Slack'
        : `${what[0].toUpperCase()}${what.slice(1)} created`
    : `Couldn't create the ${what}`;
  const message = done ? [job.result?.label, job.title].filter(Boolean).join(' · ') + (job.result?.warning ? `\n${job.result.warning}` : '') : job.error || 'Something went wrong.';
  // Clicking it opens the issue, or (after a failure) the recording, where Try again is offered.
  const url = done ? job.result?.url || `${serverUrl}/r/${job.recording}` : `${serverUrl}/r/${job.recording}`;
  const { notes = {} } = await chrome.storage.session.get('notes');
  notes[job.id] = url;
  await chrome.storage.session.set({ notes });
  await chrome.notifications.create(job.id, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message: message || ' ',
    priority: done ? 0 : 2,
    requireInteraction: !done,
  });
}

chrome.notifications.onClicked.addListener(async (nid) => {
  const { notes = {} } = await chrome.storage.session.get('notes');
  if (notes[nid]) openInBrowser(notes[nid]);
  chrome.notifications.clear(nid);
});

chrome.alarms.onAlarm.addListener((alarm) => alarm.name === 'bs-jobs' && followJobs());

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !msg.type || msg.target === 'recorder') return;
  const handler = handlers[msg.type];
  if (!handler) return;
  if (sender.id !== chrome.runtime.id) return;
  const fromExtension = typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
  if (!fromExtension && !FROM_PAGES.has(msg.type)) {
    reply({ ok: false, error: 'Not allowed' });
    return;
  }
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then((result) => reply({ ok: true, result }), (err) => reply({ ok: false, error: err.message }));
  return true; // async reply
});

// The plain-popup fallback is per tab; popup.js removes it when it opens, so the next click on a
// normal page shows the in-page panel again. (A tabs.onUpdated listener did this before, but it
// woke this worker for every title and loading change in every tab.)

// Toolbar click: show the rounded in-page panel. Pages that block extensions (chrome://,
// the Web Store, PDFs) fall back to Chrome's regular popup.
chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (!/^(https?|file):/.test(tab.url || '')) throw new Error('restricted page');
    await frameKey(); // panel.js reads it for the popup frame
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['panel.js'] });
  } catch {
    await chrome.action.setPopup({ tabId: tab.id, popup: 'popup.html' });
    // openPopup needs Chrome 127+; on older versions the next click opens the popup.
    chrome.action.openPopup?.({ windowId: tab.windowId }).catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'capture-screenshot') {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) startSnap(tab.id, 'shot', { fromShortcut: true }).catch((err) => chrome.storage.local.set({ lastError: { message: err.message, at: Date.now() } }));
    return;
  }
  if (command === 'paste-image') return openPasteEditor();
  if (command === 'stop-recording') control('stop');
  if (command === 'toggle-pause') control('toggle-pause');
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const rec = await getRec();
  if (!rec || rec.recorderKind !== 'window' || rec.windowId !== windowId) return;
  const closed = { ...rec, windowId: null };
  if (rec.status === 'starting') return cleanup(closed);
  await recorderLost(
    closed,
    rec.status === 'stopping'
      ? 'Recorder window closed while saving. Recording lost.'
      : 'Recorder window closed. Recording lost. Minimise it next time.',
  );
});

// ---- Access key for a hosted server. Chrome adds it (X-Upload-Token) to every request for the
// BugSnap server that comes from this extension or from the server's own pages: fetches,
// thumbnails, video previews and the GitHub window inside the screenshot editor alike.
// Requests started by any other website never get it.
const AUTH_RULE_ID = 1;
async function syncServerAuth() {
  const { serverUrl, uploadToken } = await getSettings();
  let url = null;
  try {
    url = new URL(serverUrl);
  } catch {
    url = null;
  }
  // Only the exact server (scheme, host and port), and never in clear text to another computer.
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const safe = url && (url.protocol === 'https:' || (local && url.protocol === 'http:'));
  const escaped = url ? url.origin.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') : '';
  const addRules = safe && uploadToken
    ? [{
        id: AUTH_RULE_ID,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'X-Upload-Token', operation: 'set', value: uploadToken }] },
        condition: {
          regexFilter: `^${escaped}/`,
          initiatorDomains: [chrome.runtime.id, url.hostname],
          resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'image', 'media', 'other', 'script', 'stylesheet', 'font'],
        },
      }]
    : [];
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [AUTH_RULE_ID], addRules }).catch((err) => console.warn('BugSnap: access key rule', err));
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) syncServerAuth();
});
// The rule is kept by the browser: set it when installed or updated, at browser start, and when
// settings change (not on every wake of this worker).
chrome.runtime.onInstalled.addListener(() => syncServerAuth());
chrome.runtime.onStartup.addListener(() => syncServerAuth());
chrome.runtime.onStartup.addListener(() => followJobs());

// Inject the lightweight UI/action scripts into tabs that were open before install/update.
chrome.runtime.onInstalled.addListener(async () => {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const tab of tabs) {
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['lib/icons-page.js', 'content.js', 'overlay.js'] }).catch(() => {});
  }
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  await disablePageHook();
});

// ---- Updates. The server updates BugSnap's folder (Settings, About, Update now; server/src/update.js).
// This extension is loaded from that folder, so when the version on disk is newer than the one
// running it reloads itself, but never during a recording, and only once per version (a server
// whose folder isn't this extension's would otherwise reload it again and again).
const newer = (a, b) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};
async function checkUpdates({ reload = true } = {}) {
  const { serverUrl } = await getSettings();
  const base = serverUrl.replace(/\/$/, '');
  const running = chrome.runtime.getManifest().version;
  try {
    const disk = (await (await fetch(`${base}/api/version`, { cache: 'no-store' })).json()).version;
    const { reloadedFor } = await chrome.storage.local.get('reloadedFor');
    if (reload && disk && newer(disk, running) && reloadedFor !== disk && !(await getRec())) {
      await chrome.storage.local.set({ reloadedFor: disk, updatedFrom: running });
      chrome.runtime.reload();
      return;
    }
  } catch {
    /* server not running */
  }
  try {
    const u = await (await fetch(`${base}/api/update`, { cache: 'no-store' })).json();
    await chrome.storage.local.set({ update: u.available && u.latest ? { version: u.latest.version, at: Date.now() } : null });
  } catch {
    /* server not running, or a hosted server that keeps update details to itself */
  }
}
chrome.alarms.create('bs-update', { periodInMinutes: 60, delayInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => alarm.name === 'bs-update' && checkUpdates());
chrome.runtime.onStartup.addListener(() => checkUpdates());
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  // Just updated by "Update now": say so in Settings.
  const { updatedFrom } = await chrome.storage.local.get('updatedFrom');
  if (reason === 'update' && updatedFrom && updatedFrom !== chrome.runtime.getManifest().version) {
    await chrome.storage.local.remove('updatedFrom');
    chrome.tabs.create({ url: chrome.runtime.getURL('settings.html#about') }).catch(() => {});
  }
  checkUpdates({ reload: false });
});

// A browser restart ends any recording; clear state left behind.
chrome.runtime.onStartup.addListener(async () => {
  await setRec(null);
  badge('');
  await disablePageHook();
});
