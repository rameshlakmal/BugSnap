// Replay window: runs a recording's steps in a new browser window and checks that the bug is gone.
//
// Opened by background.js ("replay:open") with the test the player made. Two ways to click:
//  - Real clicks: Chrome's debugger sends mouse and keyboard input the page can't tell from a
//    person's. Chrome shows "BugSnap started debugging this browser" while it runs.
//  - Simple clicks: events sent from inside the page. No bar, but a few sites ignore them.
// Nothing touches the debugger unless Real clicks is chosen. The result goes back to the server
// (POST /api/recordings/:id/replay/runs) and shows in the player's Replay tab.
import { describeCheck, rebase, riskySteps, normalizeTest, pathFits, readStyles, styleMismatches, checkAlign } from './lib/replay-model.js';

const $ = (id) => document.getElementById(id);
const ICONS = globalThis.ScreenRecIcons || {};
const FIND_TIMEOUT = 10000;
const CHECK_TIMEOUT = 5000;
const NAV_WAIT = 8000; // at least; a click that took longer in the recording gets more
const LOAD_TIMEOUT = 30000;

const params = new URLSearchParams(location.search);
const key = params.get('k') || '';

let job = null; // { recordingId, test, issues, title }
let test = null;
let mode = null; // 'real' | 'simple'
// Real clicks in use right now. Falls back to simple clicks when Chrome blocks the debugger on a page.
let realNow = false;
// Chrome refuses debugger commands on a page that holds another extension's frame
// (password managers, Grammarly, AI sidebars...): "Cannot access a chrome-extension:// URL of different extension".
const blockedByOtherExtension = (err) => /chrome-extension:\/\/|different extension|Cannot access contents of/i.test(String(err?.message || err));
let serverUrl = 'http://localhost:4800';
let run = null; // the run in progress or just finished
let stopRequested = false;

// ---------------------------------------------------------------- small helpers

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false || c === '') continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
function icon(name, cls = 'icon') {
  const s = h('span', { class: cls, 'aria-hidden': 'true' });
  s.innerHTML = ICONS[name] || '';
  return s;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const originOf = (u) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};
class StepError extends Error {
  constructor(message, code = 'failed') {
    super(message);
    this.code = code;
  }
}
class Stopped extends Error {}

// ---------------------------------------------------------------- start

async function init() {
  const all = await chrome.storage.session.get(`replay:${key}`);
  job = all[`replay:${key}`];
  const { settings, replayMode } = await chrome.storage.local.get(['settings', 'replayMode']);
  serverUrl = String(settings?.serverUrl || 'http://localhost:4800').replace(/\/+$/, '');
  if (!job) {
    $('setup').hidden = true;
    $('gone').hidden = false;
    return;
  }
  test = normalizeTest(job.test);
  mode = replayMode === 'real' || replayMode === 'simple' ? replayMode : null;
  document.title = `Replay · ${test.title}`;
  $('title').textContent = test.title;
  renderSetup();
}

function targetOrigin() {
  return originOf(rebase(test.startUrl, test.baseUrl));
}

function renderSetup() {
  const where = targetOrigin();
  $('where').textContent = where || 'the recorded site';
  $('recordedOn').hidden = !test.baseUrl || originOf(test.startUrl) === where;
  $('recordedOn').textContent = `Recorded on ${originOf(test.startUrl)}`;

  for (const b of document.querySelectorAll('[name=mode]')) {
    b.checked = b.value === mode;
    b.onchange = () => {
      mode = b.value;
      chrome.storage.local.set({ replayMode: mode });
      updateStart();
    };
  }

  // Hidden values (passwords…) are asked every time and never saved.
  const secrets = test.steps.filter((s) => s.on && s.secret);
  $('secrets').hidden = !secrets.length;
  $('secretList').replaceChildren(
    ...secrets.map((s, i) =>
      h('label', { class: 'field' }, h('span', {}, s.text || `Hidden value ${i + 1}`), h('input', { type: 'password', autocomplete: 'off', 'data-step': s.id, placeholder: 'Value to type' })),
    ),
  );

  const risky = riskySteps(test);
  $('risk').hidden = !risky.length;
  if (risky.length) {
    $('riskText').textContent = `${risky.length === 1 ? 'A step' : `${risky.length} steps`} may pay, delete or send something for real (${risky.map((s) => `“${s.text}”`).slice(0, 2).join(', ')}). Replay on a test or staging copy if you can.`;
    $('riskOk').onchange = updateStart;
  }

  const steps = test.steps;
  $('stepCount').textContent = `${steps.filter((s) => s.on).length} steps`;
  $('steps').replaceChildren(...steps.map((s, i) => stepRow(s, i)));
  const checks = test.checks.filter((c) => c.on);
  $('checksHead').hidden = !checks.length;
  $('checks').replaceChildren(...checks.map((c) => checkRow(c)));
  updateStart();
}

function updateStart() {
  const riskOk = $('risk').hidden || $('riskOk').checked;
  $('start').disabled = !mode || !riskOk;
  $('startHint').textContent = !mode ? 'Choose how to click first.' : !riskOk ? 'Tick the box above to go on.' : '';
}

const STEP_ICON = { goto: 'compass', reload: 'arrow-clockwise', click: 'cursor-click', fill: 'keyboard', select: 'list-checks', press: 'keyboard', submit: 'check', upload: 'folder-open', assert: 'shield-check' };
const STATUS_ICON = { passed: 'check-circle', failed: 'warning-circle', skipped: 'circle-dashed', running: 'spinner-gap', 'not-run': 'circle' };

function stepRow(s, i, result) {
  const st = result?.status || (s.on ? 'not-run' : 'skipped');
  return h(
    'li',
    { class: `row st-${st}${s.on ? '' : ' off'}`, id: `${result ? 'run' : 'row'}-${s.id}` },
    h('span', { class: 'n' }, String(i + 1)),
    icon(result ? STATUS_ICON[st] : STEP_ICON[s.kind] || 'cursor-click', `glyph${st === 'running' ? ' spin' : ''}`),
    h('div', { class: 'body' }, h('div', { class: 'text' }, s.text || s.kind), result?.error ? h('div', { class: 'err' }, result.error) : null, result?.note ? h('div', { class: 'sub' }, result.note) : null, !s.on && !result ? h('div', { class: 'sub' }, s.note || 'Turned off in the player') : null),
  );
}

function checkRow(c, result) {
  const st = result?.status || 'not-run';
  return h(
    'li',
    { class: `row st-${st}`, id: `${result ? 'runchk' : 'chk'}-${c.id}` },
    icon(result ? STATUS_ICON[st] : 'shield-check', `glyph${st === 'running' ? ' spin' : ''}`),
    h('div', { class: 'body' }, h('div', { class: 'text' }, describeCheck(c)), result?.error ? h('div', { class: 'err' }, result.error) : null),
  );
}

// ---------------------------------------------------------------- the tab being driven

const tab = {
  windowId: null,
  id: null,
  attached: false,
  lastNavAt: 0,
  inflight: new Map(), // requestId -> started
  requests: [], // finished { method, url, status, type, ts }
  log: [], // console errors { level, message, ts }
  origins: new Set(),
  leftTo: '',
  // Tabs the replay uses, in the order they appeared (0: the one it started in), and tabs they
  // opened that no step has used yet.
  all: [],
  index: 0,
  opened: [],
  firstWindowId: null,
};
const ourTab = (id) => tab.all.includes(id);

function onCommitted(d) {
  if (!ourTab(d.tabId) || d.frameId !== 0) return;
  if (d.tabId === tab.id) tab.lastNavAt = Date.now();
  if (/^https?:/.test(d.url)) {
    chrome.scripting.executeScript({ target: { tabId: d.tabId }, files: ['replay-hook.js'], world: 'MAIN', injectImmediately: true }).catch(() => {});
    if (!tab.origins.has(originOf(d.url))) tab.leftTo ||= d.url;
  }
}
function onHistory(d) {
  if (d.tabId === tab.id && d.frameId === 0) tab.lastNavAt = Date.now();
}
function onReqStart(d) {
  if (d.tabId === tab.id && d.type !== 'websocket' && d.type !== 'ping') tab.inflight.set(d.requestId, Date.now());
}
function onReqDone(d) {
  if (!ourTab(d.tabId)) return;
  tab.inflight.delete(d.requestId);
  if (tab.requests.length < 3000) tab.requests.push({ method: d.method, url: d.url, status: d.statusCode ?? 0, type: d.type, error: d.error, ts: Date.now() });
}
/** A tab a step opened (a link with target=_blank, a pop-up). */
function onTabCreated(d) {
  if (ourTab(d.sourceTabId) && !tab.all.includes(d.tabId) && !tab.opened.includes(d.tabId)) tab.opened.push(d.tabId);
}
function onTabRemoved(id) {
  // A tab it opened was closed (a pop-up closing itself): carry on in the others.
  const i = tab.all.indexOf(id);
  if (i > 0) {
    tab.all[i] = null;
    if (id === tab.id) tab.gone = true;
    return;
  }
  if (id === tab.id || i === 0) {
    tab.id = null;
    stopRequested = true;
    decide?.('stop');
  }
}
function onDetach(source, reason) {
  if (source.tabId !== tab.id) return;
  tab.attached = false;
  // "Cancel" on Chrome's debugging bar stops the replay.
  if (reason === 'canceled_by_user') {
    stopRequested = true;
    decide?.('stop');
  }
}

function listen(on) {
  const pairs = [
    [chrome.webNavigation.onCommitted, onCommitted],
    [chrome.webNavigation.onHistoryStateUpdated, onHistory],
    [chrome.tabs.onRemoved, onTabRemoved],
    [chrome.webNavigation.onCreatedNavigationTarget, onTabCreated],
  ];
  for (const [ev, fn] of pairs) on ? ev.addListener(fn) : ev.removeListener(fn);
  // Every tab: the handlers keep the replay's own (it may open more).
  const filter = { urls: ['<all_urls>'] };
  if (on) {
    chrome.webRequest.onBeforeRequest.addListener(onReqStart, filter);
    chrome.webRequest.onCompleted.addListener(onReqDone, filter);
    chrome.webRequest.onErrorOccurred.addListener(onReqDone, filter);
    if (mode === 'real') chrome.debugger.onDetach.addListener(onDetach);
  } else {
    chrome.webRequest.onBeforeRequest.removeListener(onReqStart);
    chrome.webRequest.onCompleted.removeListener(onReqDone);
    chrome.webRequest.onErrorOccurred.removeListener(onReqDone);
    chrome.debugger.onDetach?.removeListener(onDetach);
  }
}

async function cdp(method, params = {}) {
  // The page in a frame measures from the frame's corner; the mouse moves on the whole tab.
  if (tab.frame && method === 'Input.dispatchMouseEvent') {
    const o = await frameOffset(tab.frame.id);
    params = { ...params, x: params.x + o.x, y: params.y + o.y };
  }
  return chrome.debugger.sendCommand({ tabId: tab.id }, method, params);
}

// ---------------------------------------------------------------- frames

const pathOfUrl = (u) => {
  try {
    const x = new URL(u);
    return x.origin + x.pathname;
  } catch {
    return '';
  }
};
/** Run the step in the frame it was recorded in (by its address), or in the page when it has none. */
async function useFrame(fr) {
  tab.frame = null;
  if (!fr || typeof fr !== 'object' || !fr.url) return;
  // A frame from the site itself moves with "Run on"; one from another site (a widget) does not.
  const want = (originOf(fr.url) === originOf(test.startUrl) ? rebase(fr.url, test.baseUrl) : fr.url).split('#')[0];
  const end = Date.now() + FIND_TIMEOUT;
  while (Date.now() < end) {
    guard();
    const frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null)) || [];
    const sub = frames.filter((f) => f.frameId !== 0);
    const hit = sub.find((f) => f.url.split('#')[0] === want) || sub.find((f) => pathOfUrl(f.url) === pathOfUrl(want)) || (sub.length === 1 ? sub[0] : null);
    if (hit) {
      tab.frame = { id: hit.frameId };
      return;
    }
    await sleep(250);
  }
  throw new StepError('This step was inside a frame on the page (an embedded form or widget), and that frame is not there');
}
/** Where a frame's corner is on the tab: add up each frame element's place in its parent. */
async function frameOffset(frameId) {
  const frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null)) || [];
  const by = new Map(frames.map((f) => [f.frameId, f]));
  let x = 0;
  let y = 0;
  for (let f = by.get(frameId), i = 0; f && f.frameId !== 0 && i < 6; f = by.get(f.parentFrameId), i++) {
    const [res] = await chrome.scripting
      .executeScript({
        target: { tabId: tab.id, frameIds: [f.parentFrameId] },
        func: (url) => {
          const path = (u) => {
            try {
              const p = new URL(u, location.href);
              return p.origin + p.pathname;
            } catch {
              return '';
            }
          };
          const all = [...document.querySelectorAll('iframe,frame')];
          const el = all.find((e) => e.src && e.src.split('#')[0] === url.split('#')[0]) || all.find((e) => e.src && path(e.src) === path(url)) || (all.length === 1 ? all[0] : null);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + el.clientLeft, y: r.top + el.clientTop };
        },
        args: [f.url],
      })
      .catch(() => [null]);
    if (!res?.result) break;
    x += res.result.x;
    y += res.result.y;
  }
  return { x: Math.round(x), y: Math.round(y) };
}

function guard() {
  if (stopRequested) throw new Stopped(tab.id ? 'Stopped' : 'The replay window was closed');
}

/** Run a helper from replay-page.js in the tab (injecting it first on a new page). */
const pageTarget = () => (tab.frame ? { tabId: tab.id, frameIds: [tab.frame.id] } : { tabId: tab.id });

/** A design check: the element's styles against the design, or two elements' boxes against a rule. */
async function designCheck(c) {
  const r = await page('check', c);
  if (!r?.ok) return r;
  if (c.kind === 'element-align') {
    const m = checkAlign(c.rule, r.rects[0], r.rects[1], c.value);
    return m.ok ? { ok: true } : { ok: false, error: `Measured: ${m.found}${c.rule.startsWith('gap-') ? ` (should be ${Number(c.value) || 0}px)` : ''}` };
  }
  const props = (c.styles || []).map((x) => x.prop);
  const [res] = await chrome.scripting.executeScript({ target: pageTarget(), func: readStyles, args: [null, props] });
  if (!res?.result) return { ok: false, error: 'Could not read the element' };
  const bad = styleMismatches(c.styles, res.result);
  return bad.length ? { ok: false, error: bad.join('; ') } : { ok: true };
}

async function page(name, ...args) {
  guard();
  // A step inside a frame (an embedded form or widget) runs in that frame.
  const target = pageTarget();
  await chrome.scripting.executeScript({ target, files: ['replay-page.js'] });
  const [res] = await chrome.scripting.executeScript({ target, func: (n, a) => window.__bsReplay[n](...a), args: [name, args] });
  return res?.result;
}

async function readLog() {
  if (!tab.id) return;
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => (window.__bsReplayLog ? window.__bsReplayLog.splice(0) : []) });
    if (Array.isArray(res?.result)) tab.log.push(...res.result.slice(0, 300 - tab.log.length));
  } catch {
    /* page is changing */
  }
}

async function waitForComplete(timeout = LOAD_TIMEOUT) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    guard();
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    if (!t) throw new Stopped('The replay window was closed');
    if (t.status === 'complete') return t;
    await sleep(150);
  }
  throw new StepError('The page took more than 30 seconds to load', 'timeout');
}

/** After a step: let navigation start, the page load, requests finish and the page stop changing. */
async function settle(since, { expectNav = false, navAfterMs = 0 } = {}) {
  if (expectNav) {
    const end = Date.now() + Math.max(NAV_WAIT, Math.min(45000, navAfterMs * 2 + 2000));
    while (tab.lastNavAt < since && Date.now() < end) {
      guard();
      await sleep(100);
    }
  } else await sleep(120);
  await waitForComplete();
  const end = Date.now() + 5000;
  let idleSince = 0;
  while (Date.now() < end) {
    guard();
    const now = Date.now();
    for (const [id, at] of tab.inflight) if (now - at > 10000) tab.inflight.delete(id); // long polls
    if (!tab.inflight.size) {
      idleSince ||= now;
      if (now - idleSince >= 300) break;
    } else idleSince = 0;
    await sleep(100);
  }
  try {
    await page('quiet', 350, 3000);
  } catch {
    /* navigated meanwhile */
    await waitForComplete().catch(() => {});
  }
  await readLog();
}

/**
 * An item of a hover menu is not visible until its menu is hovered: hover the recorded menu, or
 * the nearest visible parent of the hidden item, and give it a moment to open.
 */
async function revealByHover(s) {
  const quick = await page('locate', s).catch(() => null);
  if (quick?.ok) return;
  let at = s.hoverFirst ? await page('hoverPoint', s.hoverFirst).catch(() => null) : null;
  if (!at?.ok) at = await page('hiddenTrigger', s).catch(() => null);
  if (!at?.ok) return;
  if (realNow) await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
  else await page('simpleHover', at.x, at.y);
  await sleep(400);
}

let stepNote = ''; // something worth saying about the step that just ran
async function locate(step) {
  const started = Date.now();
  let end = started + FIND_TIMEOUT;
  let last = null;
  let scrolls = 0; // long lists: scroll to look further, after a moment of waiting
  let listEnd = false;
  while (Date.now() < end) {
    guard();
    if (last && last.code === 'not-found' && !listEnd && Date.now() - started > 1500 && scrolls < 40) {
      const sc = await page('scrollSearch', step, scrolls++).catch(() => null);
      listEnd = !sc || sc.end;
      // Still scrolling through the list: keep looking (up to 30 s in all).
      if (!listEnd) end = Math.min(started + 30000, Math.max(end, Date.now() + 1500));
      if (scrolls > 1 && !listEnd) stepNote = 'Scrolled the list to find it.';
    }
    try {
      last = await page('locate', step);
      if (last?.ok) {
        // Found by a near match: the name changed ("Inbox (3)" is now "Inbox (5)").
        if (last.renamed) stepNote = `Found by ${last.how}; it is now called "${last.renamed}".`;
        return last;
      }
    } catch (err) {
      last = { ok: false, error: /Frame with ID|No tab|navigat/i.test(err.message) ? 'The page changed while looking for the element' : err.message };
    }
    await sleep(250);
  }
  // Simple clicks cannot hover a menu that opens with CSS :hover; real clicks can.
  const hint = !realNow && last?.code === 'hidden' ? '. If it is in a menu that opens on hover, replay with Real clicks.' : '';
  throw new StepError(`${last?.error || 'Could not find the element on the page'}${hint}`, last?.code || 'not-found');
}

function checkOrigin() {
  if (tab.leftTo) {
    const to = tab.leftTo;
    tab.leftTo = '';
    throw new StepError(`The page went to another site (${originOf(to)}). Replays stay on ${[...tab.origins].join(', ')}, so it stopped here.`, 'left-site');
  }
}

// ---------------------------------------------------------------- one step

/** Chrome blocked real clicks on this page: carry on with simple clicks, and say why on the step. */
async function fallBackToSimple(result) {
  realNow = false;
  run.mode = 'simple';
  chrome.debugger.onDetach.removeListener(onDetach);
  if (tab.attached) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
  tab.attached = false;
  // Which extension put a frame in the page (best effort: frames inside closed shadow roots are not seen).
  let ids = [];
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const found = new Set();
        const scan = (root) => {
          for (const el of root.querySelectorAll('*')) {
            const src = el.src || el.data || '';
            if (typeof src === 'string' && src.startsWith('chrome-extension://')) found.add(src.split('/')[2]);
            if (el.shadowRoot) scan(el.shadowRoot);
          }
        };
        scan(document);
        return [...found];
      },
    });
    ids = (res?.result || []).filter((id) => id !== chrome.runtime.id).slice(0, 3);
  } catch {
    /* page not readable: the note still explains it */
  }
  result.note = `Switched to simple clicks from here: another extension${ids.length ? ` (${ids.join(', ')})` : ''} added its own frame to this page, and Chrome then blocks real clicks. Turn that extension off for this site to use real clicks.`;
  $('runMode').textContent = 'Simple clicks (real clicks were blocked)';
}

async function mouseClick(x, y) {
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

const KEYS = { Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Escape: { code: 'Escape', keyCode: 27 }, Backspace: { code: 'Backspace', keyCode: 8 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 }, ArrowUp: { code: 'ArrowUp', keyCode: 38 }, Tab: { code: 'Tab', keyCode: 9 } };
async function pressKey(key) {
  const k = KEYS[key];
  await cdp('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode });
}

async function doStep(s, secrets) {
  const started = Date.now();
  if (s.kind !== 'goto') checkOrigin();
  switch (s.kind) {
    case 'goto': {
      const url = rebase(s.url, test.baseUrl);
      tab.origins.add(originOf(url));
      await chrome.tabs.update(tab.id, { url });
      await settle(started, { expectNav: true });
      return;
    }
    case 'reload':
      await chrome.tabs.reload(tab.id);
      await settle(started, { expectNav: true });
      return;
    case 'click': {
      await revealByHover(s);
      const at = await locate(s);
      // A checkbox or switch is set to how the recording left it, not flipped: it may start
      // the other way (often because the recording changed it).
      if (typeof s.checked === 'boolean') {
        const now = await page('isChecked');
        if (now === s.checked) return { note: `Already ${s.checked ? 'on' : 'off'}, so it was not clicked.` };
      }
      if (realNow) await mouseClick(at.x, at.y);
      else {
        const r = await page('simpleClick', at.x, at.y);
        if (!r?.ok) throw new StepError(r?.error || 'Could not click');
      }
      break;
    }
    case 'fill': {
      const at = await locate(s);
      const value = s.secret ? secrets.get(s.id) ?? '' : s.value;
      if (realNow) {
        await mouseClick(at.x, at.y);
        const prep = await page('prepareFill');
        if (!prep?.ok) throw new StepError(prep?.error || 'Could not type into the field');
        if (!prep.editable) await page('setValue', value);
        else if (value) await cdp('Input.insertText', { text: value });
        else await pressKey('Backspace');
        await page('commitChange');
      } else {
        const r = await page('setValue', value);
        if (!r?.ok) throw new StepError(r?.error || 'Could not type into the field');
      }
      break;
    }
    case 'select': {
      await locate(s);
      const r = await page('selectOptions', s.secret ? [secrets.get(s.id) ?? ''] : s.value, s.labels || []);
      if (!r?.ok) throw new StepError(r?.error || 'Could not choose the option');
      break;
    }
    case 'press': {
      const hasTarget = s.target && !s.target.legacy && s.target.tag !== 'body';
      if (hasTarget) await locate(s);
      if (realNow && hasTarget) await page('focusTarget');
      // ↓ ↓ ↓ through suggestions: pressed as often as in the recording, with a moment between.
      for (let n = 0; n < Math.max(1, s.repeat || 1); n++) {
        if (n) await sleep(120);
        if (realNow) await pressKey(s.key);
        else await page('simplePress', s.key);
      }
      break;
    }
    case 'dblclick': {
      await revealByHover(s);
      const at = await locate(s);
      if (realNow) {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
        for (const clickCount of [1, 2]) {
          await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount });
          await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount });
        }
      } else {
        const r = await page('simpleDblClick', at.x, at.y);
        if (!r?.ok) throw new StepError(r?.error || 'Could not double-click');
      }
      break;
    }
    case 'submit': {
      await locate(s);
      const r = await page('submitForm');
      if (!r?.ok) throw new StepError(r?.error || 'Could not submit the form');
      break;
    }
    case 'assert': {
      const r = await evalCheck({ ...s.check, target: s.check?.target || s.target });
      if (!r.ok) throw new StepError(r.error || 'The check failed', 'check');
      return;
    }
    default:
      return;
  }
  await settle(started, { expectNav: !!s.waitsForNav, navAfterMs: s.navAfterMs || 0 });
  checkOrigin();
}

// ---------------------------------------------------------------- checks

const pathMatches = (url, path) => {
  try {
    return pathFits(new URL(url).pathname, path);
  } catch {
    return false;
  }
};

async function evalCheck(c) {
  switch (c.kind) {
    case 'no-console-error': {
      await readLog();
      const bad = tab.log.filter((l) => l.level === 'error' && (!c.match || l.message.includes(c.match)));
      return bad.length ? { ok: false, error: `Console error: ${bad[0].message.slice(0, 200)}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''}` } : { ok: true };
    }
    case 'request-ok': {
      // * in the path stands for an id that changes every run (/api/orders/*).
      const sent = tab.requests.filter((r) => r.method === c.method && pathMatches(r.url, c.path));
      if (!sent.length) return { ok: false, error: `${c.method} ${c.path} was not sent` };
      const bad = sent.filter((r) => !r.status || r.status >= 400);
      return bad.length ? { ok: false, error: `${c.method} ${c.path} returned ${bad[0].status || bad[0].error || 'no response'}`, got: String(bad[0].status) } : { ok: true };
    }
    case 'no-server-errors': {
      // Only the site under test: an analytics or chat service having a bad moment is not this bug.
      const bad = tab.requests.filter((r) => r.status >= 500 && tab.origins.has(originOf(r.url)));
      return bad.length ? { ok: false, error: `${bad[0].method} ${new URL(bad[0].url).pathname} returned ${bad[0].status}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''}` } : { ok: true };
    }
    default: {
      // Page checks: retried for a few seconds while the page catches up.
      const end = Date.now() + CHECK_TIMEOUT;
      let r = null;
      while (Date.now() < end) {
        guard();
        try {
          r = c.kind === 'element-style' || c.kind === 'element-align' ? await designCheck(c) : await page('check', c);
          if (r?.ok) return r;
        } catch (err) {
          r = { ok: false, error: err.message };
        }
        await sleep(300);
      }
      return r || { ok: false, error: 'The check could not run' };
    }
  }
}

// ---------------------------------------------------------------- a run

async function openWindow() {
  const anchor = await chrome.windows.getCurrent().catch(() => null);
  const vp = test.viewport;
  const width = Math.min(screen.availWidth - 40, vp ? vp.width + 16 : 1280);
  const height = Math.min(screen.availHeight - 40, vp ? vp.height + 120 : 860);
  const win = await chrome.windows.create({ url: 'about:blank', type: 'normal', focused: true, width, height, left: Math.max(0, (anchor?.left ?? 0) + (anchor?.width ?? 0) + 8 > screen.availWidth - width ? 0 : (anchor?.left ?? 0) + (anchor?.width ?? 0) + 8), top: Math.max(0, anchor?.top ?? 0) });
  tab.windowId = win.id;
  tab.firstWindowId = win.id;
  tab.id = win.tabs[0].id;
  tab.all = [tab.id];
  tab.index = 0;
  tab.opened = [];
  tab.gone = false;
}

/** Wait for the i-th tab to have opened (from a step before). */
async function tabAt(i) {
  const end = Date.now() + FIND_TIMEOUT;
  while (tab.all.length <= i && Date.now() < end) {
    guard();
    if (tab.opened.length) tab.all.push(tab.opened.shift());
    else await sleep(150);
  }
  if (tab.all.length <= i) throw new StepError('This step was in a tab the page opens, but no new tab opened');
  if (!tab.all[i]) throw new StepError('This step was in a tab that has been closed');
  return tab.all[i];
}

/** Steps run in the tab they were recorded in: switch to it (and its debugger, for real clicks). */
async function useTab(i) {
  if (i === tab.index && !tab.gone) return;
  const id = await tabAt(i);
  if (tab.attached) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
  tab.attached = false;
  tab.id = id;
  tab.index = i;
  tab.gone = false;
  tab.inflight = new Map();
  const t = await chrome.tabs.update(id, { active: true }).catch(() => null);
  // A tab on another site is off limits, like a page that leaves the site.
  if (t?.url && /^https?:/.test(t.url) && !tab.origins.has(originOf(t.url))) {
    throw new StepError(`This step is in a tab on another site (${originOf(t.url)}). Replays stay on ${[...tab.origins].join(', ')}.`, 'left-site');
  }
  if (t) {
    tab.windowId = t.windowId;
    await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
  }
  if (realNow) {
    try {
      await chrome.debugger.attach({ tabId: id }, '1.3');
      tab.attached = true;
    } catch {
      realNow = false;
      run.mode = 'simple';
      stepNote = 'Chrome did not allow real clicks in this tab, so it used simple clicks from here.';
    }
  }
  await waitForComplete();
}

// Match the recorded page size (the window's frame differs between computers).
async function fitViewport() {
  if (!test.viewport) return;
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => [innerWidth, innerHeight] });
    const [w, hgt] = res.result;
    const win = await chrome.windows.get(tab.windowId);
    const width = Math.min(screen.availWidth, win.width + (test.viewport.width - w));
    const height = Math.min(screen.availHeight, win.height + (test.viewport.height - hgt));
    if (Math.abs(width - win.width) > 2 || Math.abs(height - win.height) > 2) await chrome.windows.update(tab.windowId, { width, height });
  } catch {
    /* not important */
  }
}

async function startRun() {
  const secrets = new Map([...document.querySelectorAll('#secretList input')].map((i) => [i.dataset.step, i.value]));
  stopRequested = false;
  Object.assign(tab, { lastNavAt: 0, requests: [], log: [], origins: new Set(), leftTo: '' });
  tab.inflight.clear();
  const steps = test.steps;
  run = { id: Math.random().toString(36).slice(2, 12), at: Date.now(), mode, baseUrl: test.baseUrl || '', steps: steps.map((s) => ({ id: s.id, status: s.on ? 'not-run' : 'skipped' })), checks: test.checks.filter((c) => c.on).map((c) => ({ id: c.id, status: 'not-run' })), passed: false };
  for (const s of steps) if (s.kind === 'goto' && s.on) tab.origins.add(originOf(rebase(s.url, test.baseUrl)));
  showRun();

  const t0 = performance.now();
  let fatal = '';
  try {
    await openWindow();
    listen(true);
    realNow = false;
    if (mode === 'real') {
      try {
        await chrome.debugger.attach({ tabId: tab.id }, '1.3');
        tab.attached = true;
        realNow = true;
      } catch (err) {
        throw new StepError(`Chrome would not allow real clicks: ${err.message}. Try Simple clicks.`, 'debugger');
      }
    }
    let first = true;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const r = run.steps[i];
      if (!s.on) continue;
      if (s.kind === 'upload') {
        r.status = 'skipped';
        r.error = 'File uploads are not replayed';
        paintStep(i);
        continue;
      }
      r.status = 'running';
      paintStep(i);
      const st = Date.now();
      try {
        let done;
        stepNote = '';
        await useTab(s.tab || 0);
        await useFrame(s.target?.frame);
        try {
          done = await doStep(s, secrets);
        } catch (err) {
          if (!realNow || !blockedByOtherExtension(err)) throw err;
          await fallBackToSimple(r);
          done = await doStep(s, secrets);
        }
        if (done?.note && !r.note) r.note = done.note;
        if (stepNote && !r.note) r.note = stepNote;
        // This step opened a tab: it must really open (the next steps run there).
        if (s.opensTab) await tabAt(s.opensTab);
        r.status = 'passed';
        if (first && s.kind === 'goto') {
          first = false;
          await fitViewport();
        }
      } catch (err) {
        if (err instanceof Stopped) throw err;
        r.status = 'failed';
        r.error = err.message;
        r.ms = Date.now() - st;
        paintStep(i);
        // The page went to another site: nothing after this can run here.
        if (err.code === 'left-site') throw err;
        const choice = await askAfterFailure(i, err.message);
        if (choice === 'retry') {
          delete r.error;
          i--; // the loop runs this step again
          continue;
        }
        if (choice === 'stop') {
          guard(); // the Stop button or a closed window: report it as stopped
          throw err;
        }
        r.continued = true;
        r.note = 'Failed, then the replay carried on past it.';
        paintStep(i);
        continue;
      }
      r.ms = Date.now() - st;
      paintStep(i);
    }
    await readLog();
    const checks = test.checks.filter((c) => c.on);
    if (checks.length) {
      await settle(Date.now()).catch(() => {});
      for (let i = 0; i < checks.length; i++) {
        const r = run.checks[i];
        r.status = 'running';
        paintCheck(i);
        await useFrame(checks[i].target?.frame).catch(() => {});
        const res = await evalCheck(checks[i]);
        r.status = res.ok ? 'passed' : 'failed';
        if (!res.ok) r.error = res.error;
        if (res.got !== undefined) r.got = res.got;
        paintCheck(i);
      }
    }
    run.passed = run.steps.every((x) => x.status !== 'failed') && run.checks.every((x) => x.status === 'passed');
  } catch (err) {
    if (err instanceof Stopped) {
      run.stopped = true;
      fatal = err.message;
    } else if (!run.steps.some((x) => x.status === 'failed')) fatal = err.message;
    run.passed = false;
  }
  run.durationMs = Math.round(performance.now() - t0);
  run.finalUrl = tab.id ? (await chrome.tabs.get(tab.id).catch(() => null))?.url || '' : '';
  run.console = tab.log.slice(0, 20);
  run.failedRequests = tab.requests.filter((r) => !r.status || r.status >= 400).slice(0, 20).map(({ method, url, status }) => ({ method, url, status }));

  let shot = null;
  if (tab.id && tab.windowId) {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
      shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
    } catch {
      shot = null;
    }
  }
  if (tab.attached) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
  tab.attached = false;
  listen(false);
  // A passing run closes its window; a failing one stays open so you can look.
  if (run.passed) for (const w of new Set([tab.firstWindowId, tab.windowId])) if (w) chrome.windows.remove(w).catch(() => {});
  chrome.windows.update((await chrome.windows.getCurrent()).id, { focused: true }).catch(() => {});
  showResult(fatal);
  await saveRun(shot);
}

async function saveRun(shot) {
  $('saveNote').textContent = 'Saving the result…';
  try {
    const res = await fetch(`${serverUrl}/api/recordings/${encodeURIComponent(job.recordingId)}/replay/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run, shot }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Server error ${res.status}`);
    run.saved = true;
    $('saveNote').textContent = 'Saved to the recording. The player shows it in Replay.';
    $('postGithub').hidden = !job.issues?.length;
  } catch (err) {
    $('saveNote').textContent = `Could not save the result: ${err.message}`;
  }
}

async function postToGithub() {
  const btn = $('postGithub');
  btn.disabled = true;
  $('saveNote').textContent = 'Posting to GitHub…';
  try {
    const res = await fetch(`${serverUrl}/api/recordings/${encodeURIComponent(job.recordingId)}/replay/runs/${run.id}/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueUrl: job.issues[0]?.url }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Server error ${res.status}`);
    $('saveNote').replaceChildren('Posted. ', h('a', { href: data.url, target: '_blank', rel: 'noopener' }, 'Open the comment'));
  } catch (err) {
    $('saveNote').textContent = `Could not post: ${err.message}`;
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- run view

function showRun() {
  $('setup').hidden = true;
  $('runView').hidden = false;
  $('result').hidden = true;
  $('running').hidden = false;
  $('runMode').textContent = mode === 'real' ? 'Real clicks' : 'Simple clicks';
  $('runSteps').replaceChildren(...test.steps.map((s, i) => stepRow(s, i, run.steps[i])));
  const checks = test.checks.filter((c) => c.on);
  $('runChecksHead').hidden = !checks.length;
  $('runChecks').replaceChildren(...checks.map((c, i) => checkRow(c, run.checks[i])));
  $('stop').hidden = false;
  $('again').hidden = true;
  document.querySelector('.start-wrap').hidden = true;
  $('postGithub').hidden = true;
  $('saveNote').textContent = '';
}

function paintStep(i) {
  const s = test.steps[i];
  const row = stepRow(s, i, run.steps[i]);
  $(`run-${s.id}`)?.replaceWith(row);
  row.scrollIntoView({ block: 'nearest' });
}
function paintCheck(i) {
  const c = test.checks.filter((x) => x.on)[i];
  const row = checkRow(c, run.checks[i]);
  $(`runchk-${c.id}`)?.replaceWith(row);
  row.scrollIntoView({ block: 'nearest' });
}

/**
 * A step failed: wait for the user to try it again, carry on past it, or stop.
 * The replay window and the page stay as they are meanwhile, so they can look first.
 */
let decide = null; // resolve() of the open question
function askAfterFailure(i, message) {
  const s = test.steps[i];
  $('running').hidden = true;
  $('decide').hidden = false;
  $('decideTitle').textContent = `Step ${i + 1} failed`;
  $('decideText').textContent = message;
  $('decideHint').textContent = s.kind === 'assert'
    ? 'Continue runs the rest of the steps; this check still counts as failed.'
    : 'Continue skips this step and runs the rest; it still counts as failed. Or do it yourself in the replay window first, then press Continue.';
  $('decideRetry').focus();
  return new Promise((resolve) => {
    decide = (choice) => {
      decide = null;
      $('decide').hidden = true;
      $('running').hidden = false;
      resolve(choice);
    };
  });
}
$('decideRetry').addEventListener('click', () => decide?.('retry'));
$('decideSkip').addEventListener('click', () => decide?.('continue'));
$('decideStop').addEventListener('click', () => decide?.('stop'));

function showResult(fatal) {
  $('running').hidden = true;
  $('result').hidden = false;
  $('stop').hidden = true;
  $('again').hidden = false;
  const ok = run.passed;
  $('result').className = `result ${ok ? 'ok' : 'bad'}`;
  $('resultIcon').replaceChildren(icon(ok ? 'check-circle' : run.stopped ? 'circle-dashed' : 'warning-circle'));
  // A failed step the user did not carry on past is where the run stopped.
  const failedAt = run.steps.findIndex((x) => x.status === 'failed' && !x.continued);
  const failedSteps = run.steps.filter((x) => x.status === 'failed');
  const failedChecks = run.checks.filter((x) => x.status === 'failed').length;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const failedSummary = [failedSteps.length ? plural(failedSteps.length, 'step') : '', failedChecks ? plural(failedChecks, 'check') : ''].filter(Boolean).join(' and ');
  $('resultTitle').textContent = ok ? 'Fixed: every step and check passed' : run.stopped ? 'Stopped' : failedAt >= 0 ? `Stopped at step ${failedAt + 1}` : failedSummary ? `${failedSummary} failed` : 'Did not finish';
  const firstFailed = run.steps.findIndex((x) => x.status === 'failed');
  $('resultText').textContent = ok
    ? `Took ${(run.durationMs / 1000).toFixed(1)} s. The window it ran in was closed.`
    : fatal || (failedAt >= 0 ? run.steps[failedAt].error : failedSummary ? `${firstFailed >= 0 ? `Step ${firstFailed + 1}: ${run.steps[firstFailed].error}. ` : ''}The bug may still be there. The window it ran in is left open so you can look.` : '');
}

// ---------------------------------------------------------------- wiring

$('start').addEventListener('click', () => startRun());
$('again').addEventListener('click', () => {
  $('runView').hidden = true;
  $('setup').hidden = false;
  $('postGithub').hidden = true;
  document.querySelector('.start-wrap').hidden = false;
  renderSetup();
});
$('stop').addEventListener('click', () => {
  stopRequested = true;
  decide?.('stop');
  $('stop').disabled = true;
  setTimeout(() => ($('stop').disabled = false), 1500);
});
$('postGithub').addEventListener('click', postToGithub);
$('openRec').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'open:url', url: `${serverUrl}/r/${job.recordingId}#replay` }));
$('close').addEventListener('click', () => window.close());
window.addEventListener('beforeunload', () => {
  if (tab.attached) chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
});
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = ICONS[el.dataset.icon] || ''));

init();
