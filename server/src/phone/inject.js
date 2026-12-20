// What BugSnap puts into web pages on the phone.
//
// - The floating BugSnap button (record page / record whole screen / screenshot / stop), in its
//   own isolated JavaScript world, so the website cannot see or change it.
// - The extension's own content.js in that same world (taps, typing, selections as steps, with
//   the targets replay needs), given a tiny stand-in for the chrome.* calls it makes.
// - The extension's page-hook.js in the page's world while recording (console, errors, fetch and
//   XHR with bodies), exactly as on the desktop.
// Everything talks back to the server through one DevTools binding.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORLD = 'bugsnap';
export const BINDING = '__bugsnapPhone';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '..', '..', '..', 'extension');
const read = (name) => {
  try {
    return fs.readFileSync(path.join(extensionDir, name), 'utf8');
  } catch {
    return '';
  }
};

/** page-hook.js, run in the page's own world while a recording is on. */
export const pageHook = () => read('page-hook.js');

/** Turn the page hook off again after a recording (its wrappers stay but go quiet). */
export const pageHookOff = `window.postMessage({ source: '__screenrec_ext__', cmd: 'disable' }, '*');`;

const UI = String.raw`
(() => {
  if (window.__bugsnapPhoneUi) return;
  window.__bugsnapPhoneUi = true;
  const top = window.top === window;
  const send = (msg) => { try { ${BINDING}(JSON.stringify(msg)); } catch {} };

  // ---- stand-in for the chrome.* calls content.js makes ----
  let rec = null;
  const storageListeners = new Set();
  const fakeChrome = {
    runtime: {
      sendMessage: async (msg) => {
        if (msg?.type === 'content:hello') return { result: { tabId: 1, rec } };
        if (msg?.type === 'page:events') send({ t: 'events', events: msg.events });
        return null;
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      session: { get: async () => ({ rec }) },
      onChanged: { addListener: (f) => storageListeners.add(f), removeListener: (f) => storageListeners.delete(f) },
    },
  };
  const setRec = (next) => {
    const before = rec;
    rec = next;
    if (JSON.stringify(before) !== JSON.stringify(next)) for (const f of storageListeners) f({ rec: { oldValue: before, newValue: next } }, 'session');
  };
  try {
    (function (chrome) {
      /*CONTENT_JS*/
    })(fakeChrome);
  } catch (err) {
    send({ t: 'log', message: 'content.js: ' + (err && err.message) });
  }

  // ---- state from the server ----
  let state = { recording: false };
  window.__bugsnapPhoneState = (next) => {
    state = next || {};
    setRec(state.recording ? { status: 'recording', mode: 'desktop' } : null);
    if (top) render();
  };
  const hello = () => send({ t: 'hello', top, visible: document.visibilityState === 'visible', url: location.href, title: document.title });
  document.addEventListener('visibilitychange', hello);
  hello();
  if (!top) return;

  // ---- the floating button ----
  const host = document.createElement('div');
  host.id = 'screenrec-overlay-host'; // content.js ignores taps on this element
  host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; right: 14px; bottom: 90px; touch-action: none;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' +
    '*{box-sizing:border-box;margin:0;font-family:Manrope,"Segoe UI",Roboto,system-ui,sans-serif;-webkit-tap-highlight-color:transparent}' +
    '.fab{width:52px;height:52px;border-radius:50%;border:0;background:#16161a;color:#fff;display:grid;place-items:center;box-shadow:0 6px 20px rgb(0 0 0/.35),0 0 0 1px rgb(255 255 255/.1) inset;padding:0}' +
    '.fab svg{width:24px;height:24px}' +
    '.fab .dot{width:12px;height:12px;border-radius:50%;background:#ff4747;position:absolute;top:9px;right:9px;box-shadow:0 0 0 2px #16161a}' +
    '.pill{display:flex;align-items:center;gap:7px;height:32px;padding:0 12px 0 10px;border-radius:16px;background:rgb(22 22 26/.92);color:#fff;box-shadow:0 4px 14px rgb(0 0 0/.3);font:700 13px/1 Manrope,Roboto,sans-serif;font-variant-numeric:tabular-nums;touch-action:none;user-select:none;transition:opacity .35s ease,padding .2s ease}' +
    '.pill.dim{opacity:.35}' +
    '.pill.open{padding-right:4px}' +
    '.pill .rec{width:8px;height:8px;border-radius:50%;background:#ff4747;animation:b 1.4s infinite;flex:none}' +
    '@keyframes b{50%{opacity:.35}}' +
    '.stop{height:26px;margin-left:3px;padding:0 10px 0 9px;border-radius:13px;border:0;background:#ff4747;color:#fff;font:700 12.5px/1 Manrope,Roboto,sans-serif;display:flex;align-items:center;gap:6px}' +
    '.stop i{width:8px;height:8px;border-radius:2px;background:#fff}' +
    '.sheet{position:fixed;left:0;right:0;bottom:0;background:#1c1c21;color:#fff;border-radius:20px 20px 0 0;padding:10px 14px calc(16px + env(safe-area-inset-bottom));box-shadow:0 -10px 40px rgb(0 0 0/.4)}' +
    '.grab{width:40px;height:4px;border-radius:2px;background:rgb(255 255 255/.2);margin:0 auto 12px}' +
    '.head{display:flex;align-items:center;gap:10px;padding:0 4px 12px;font:700 16px/1.2 Manrope,Roboto,sans-serif}' +
    '.head small{margin-left:auto;font:600 12px/1 Manrope,Roboto,sans-serif;color:rgb(255 255 255/.5)}' +
    '.item{width:100%;display:flex;align-items:center;gap:14px;padding:13px 12px;border:0;border-radius:14px;background:transparent;color:#fff;text-align:left;font:600 15px/1.3 Manrope,Roboto,sans-serif}' +
    '.item:active{background:rgb(255 255 255/.08)}' +
    '.item .ic{width:38px;height:38px;border-radius:11px;background:rgb(255 255 255/.08);display:grid;place-items:center;flex:none}' +
    '.item .ic svg{width:20px;height:20px}' +
    '.item .ic.red{background:rgb(255 71 71/.16);color:#ff6b6b}' +
    '.item small{display:block;font:500 12.5px/1.35 Manrope,Roboto,sans-serif;color:rgb(255 255 255/.55);margin-top:2px}' +
    '.note{display:flex;gap:10px;margin:4px 4px 14px;padding:12px;border-radius:12px;background:rgb(255 255 255/.06);font:500 13.5px/1.45 Manrope,Roboto,sans-serif;color:rgb(255 255 255/.85)}' +
    '.note svg{width:20px;height:20px;flex:none;color:#9ecbff}' +
    '.row{display:flex;gap:8px;margin:0 4px}' +
    '.btn{flex:1;height:46px;border-radius:13px;border:0;font:700 15px/1 Manrope,Roboto,sans-serif;background:rgb(255 255 255/.1);color:#fff}' +
    '.btn.primary{background:#ff4747}' +
    '.toast{position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom));transform:translateX(-50%);max-width:calc(100vw - 32px);padding:12px 16px;border-radius:14px;background:#16161a;color:#fff;font:600 14px/1.4 Manrope,Roboto,sans-serif;box-shadow:0 8px 28px rgb(0 0 0/.35);text-align:center}' +
    '.scrim{position:fixed;inset:0;background:rgb(0 0 0/.35)}' +
    '</style><div id="ui"></div>';
  const ui = root.getElementById('ui');
  const ICON = {
    bug: '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M144 92a12 12 0 1 1 12 12 12 12 0 0 1-12-12Zm-44-12a12 12 0 1 0 12 12 12 12 0 0 0-12-12Zm116 64a87.8 87.8 0 0 1-3 23l22.24 9.72A8 8 0 0 1 232 192a7.9 7.9 0 0 1-3.2-.67L207.38 182a88 88 0 0 1-158.76 0L27.2 191.33A7.9 7.9 0 0 1 24 192a8 8 0 0 1-3.2-15.33L43 167a87.8 87.8 0 0 1-3-23v-8H16a8 8 0 0 1 0-16h24v-8a87.8 87.8 0 0 1 3-23l-22.2-9.67a8 8 0 1 1 6.4-14.66L48.62 74a88 88 0 0 1 158.76 0l21.42-9.36a8 8 0 0 1 6.4 14.66L213 89.05a87.8 87.8 0 0 1 3 23v8h24a8 8 0 0 1 0 16h-24ZM56 120h144v-8a72 72 0 0 0-144 0Zm64 95.54V136H56v8a72.08 72.08 0 0 0 64 71.54ZM200 144v-8h-64v79.54A72.08 72.08 0 0 0 200 144Z"/></svg>',
    page: '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M216 40H40a16 16 0 0 0-16 16v144a16 16 0 0 0 16 16h176a16 16 0 0 0 16-16V56a16 16 0 0 0-16-16Zm0 16v32H40V56Zm0 144H40v-96h176Z"/></svg>',
    phone: '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M176 16H80a24 24 0 0 0-24 24v176a24 24 0 0 0 24 24h96a24 24 0 0 0 24-24V40a24 24 0 0 0-24-24Zm8 200a8 8 0 0 1-8 8H80a8 8 0 0 1-8-8V40a8 8 0 0 1 8-8h96a8 8 0 0 1 8 8ZM140 60a12 12 0 1 1-12-12 12 12 0 0 1 12 12Z"/></svg>',
    camera: '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M208 56h-27.72l-13.63-20.44A8 8 0 0 0 160 32H96a8 8 0 0 0-6.65 3.56L75.71 56H48a24 24 0 0 0-24 24v112a24 24 0 0 0 24 24h160a24 24 0 0 0 24-24V80a24 24 0 0 0-24-24Zm8 136a8 8 0 0 1-8 8H48a8 8 0 0 1-8-8V80a8 8 0 0 1 8-8h32a8 8 0 0 0 6.66-3.56L100.28 48h55.43l13.63 20.44A8 8 0 0 0 176 72h32a8 8 0 0 1 8 8ZM128 88a44 44 0 1 0 44 44 44.05 44.05 0 0 0-44-44Zm0 72a28 28 0 1 1 28-28 28 28 0 0 1-28 28Z"/></svg>',
    info: '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M128 24a104 104 0 1 0 104 104A104.11 104.11 0 0 0 128 24Zm0 192a88 88 0 1 1 88-88 88.1 88.1 0 0 1-88 88Zm16-40a8 8 0 0 1-8 8 16 16 0 0 1-16-16v-40a8 8 0 0 1 0-16 16 16 0 0 1 16 16v40a8 8 0 0 1 8 8Zm-32-92a12 12 0 1 1 12 12 12 12 0 0 1-12-12Z"/></svg>',
    hide: '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M53.92 34.62a8 8 0 1 0-11.84 10.76l19.24 21.17C25 88.84 9.38 123.2 8.69 124.76a8 8 0 0 0 0 6.5c.35.79 8.82 19.57 27.65 38.4C61.43 194.74 93.12 208 128 208a127.1 127.1 0 0 0 52.07-10.83l22 24.21a8 8 0 1 0 11.84-10.76Zm47.33 75.84 41.67 45.85a32 32 0 0 1-41.67-45.85ZM128 192c-30.78 0-57.67-11.19-79.93-33.25A133.2 133.2 0 0 1 25 128c4.69-8.79 19.66-33.39 47.35-49.38l18 19.75a48 48 0 0 0 63.66 70l14.73 16.2A112 112 0 0 1 128 192Zm119.31-60.74c-.35.79-8.82 19.58-27.65 38.41a8 8 0 1 1-11.32-11.32A133.6 133.6 0 0 0 231 128a133.2 133.2 0 0 0-23.07-30.75C185.67 75.19 158.78 64 128 64a118.4 118.4 0 0 0-19.36 1.57A8 8 0 1 1 106 49.79 134 134 0 0 1 128 48c34.88 0 66.57 13.26 91.66 38.35 18.83 18.83 27.3 37.62 27.65 38.41a8 8 0 0 1 0 6.5Z"/></svg>',
  };
  let open = null; // null | 'menu' | 'screen'
  let tick = null;
  let toastTimer = null;
  let toastText = '';
  let hidden = false;
  let expanded = false; // recording bubble: Stop shown, full opacity
  let collapseTimer = null;
  let startedFor = null;
  let placedFrom = null; // the remembered place last applied
  const fmt = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const clock = () => Date.now() - (state.clockOffset || 0); // the computer's time, as the server sees it

  // Recording: the bubble opens (Stop, full opacity) when tapped, and fades again after a moment.
  function expand(ms = 3000) {
    expanded = true;
    clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => { expanded = false; render(); }, ms);
    render();
  }

  function render() {
    clearInterval(tick);
    if (state.hidden || hidden || state.showButton === false) { host.style.display = 'none'; return; }
    host.style.display = '';
    // The place the bubble was last dragged to (on any page of this phone).
    const pos = state.pos;
    if (pos && !drag && placedFrom !== pos.right + ',' + pos.bottom) {
      placedFrom = pos.right + ',' + pos.bottom;
      host.style.right = Math.min(innerWidth - 60, Math.max(4, pos.right)) + 'px';
      host.style.bottom = Math.min(innerHeight - 50, Math.max(4, pos.bottom)) + 'px';
    }
    let html = '';
    if (state.saving) {
      html = '<div class="pill">Saving…</div>';
    } else if (state.recording) {
      const limit = state.mode === 'screen' && state.limitMs ? ' / ' + fmt(state.limitMs) : '';
      if (startedFor !== state.startedAt) {
        startedFor = state.startedAt;
        return expand(2500); // shown fully for a moment when recording starts, then it fades
      }
      html = '<div class="pill' + (expanded ? ' open' : ' dim') + '" data-a="pill"><span class="rec"></span><span id="t">' + fmt(clock() - state.startedAt) + limit + '</span>' +
        (expanded ? '<button class="stop" data-a="stop"><i></i>Stop</button>' : '') + '</div>';
      tick = setInterval(() => { const t = root.getElementById('t'); if (t) t.textContent = fmt(clock() - state.startedAt) + limit; }, 500);
    } else {
      html = '<button class="fab" data-a="menu" aria-label="BugSnap">' + ICON.bug + '</button>';
    }
    if (open === 'menu' && !state.recording && !state.saving) {
      html += '<div class="scrim" data-a="close"></div><div class="sheet"><div class="grab"></div>' +
        '<div class="head">BugSnap<small>' + (state.pc ? 'Saves to ' + state.pc : '') + '</small></div>' +
        '<button class="item" data-a="page"><span class="ic red">' + ICON.page + '</span><span>Record this page<small>Network, console and taps. Smooth video of the page.</small></span></button>' +
        '<button class="item" data-a="screen-ask"><span class="ic">' + ICON.phone + '</span><span>Record whole screen<small>Includes the keyboard and other apps.</small></span></button>' +
        '<button class="item" data-a="shot"><span class="ic">' + ICON.camera + '</span><span>Screenshot</span></button>' +
        '<button class="item" data-a="hide"><span class="ic">' + ICON.hide + '</span><span>Hide button<small>Comes back when you open another page.</small></span></button>' +
        '</div>';
    }
    if (open === 'screen' && !state.recording) {
      html += '<div class="scrim" data-a="close"></div><div class="sheet"><div class="grab"></div>' +
        '<div class="head">Record whole screen</div>' +
        '<div class="note">' + ICON.info + '<span>Everything on the phone screen is recorded: the keyboard, notifications and other apps. ' +
        'It stops by itself after 3 minutes. The video is less smooth than “Record this page”. Network, console and taps are still saved for this browser.</span></div>' +
        '<div class="row"><button class="btn" data-a="close">Cancel</button><button class="btn primary" data-a="screen">Start</button></div></div>';
    }
    if (toastText) html += '<div class="toast">' + toastText + '</div>';
    ui.innerHTML = html;
  }

  function toast(text, ms = 3500) {
    toastText = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastText = ''; render(); }, ms);
    render();
  }
  window.__bugsnapPhoneToast = toast;

  // Drag the round button or the recording bubble anywhere; a short tap opens it.
  let drag = null;
  root.addEventListener('pointerdown', (e) => {
    const el = e.target.closest && e.target.closest('.fab, .pill');
    if (!el || e.target.closest('.stop')) return; // Stop is a plain tap
    const r = host.getBoundingClientRect();
    drag = { x: e.clientX, y: e.clientY, right: innerWidth - r.right, bottom: innerHeight - r.bottom, moved: false };
    el.setPointerCapture(e.pointerId);
  });
  root.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 8) return;
    drag.moved = true;
    const pill = root.querySelector('.pill');
    if (pill) pill.classList.remove('dim'); // fully visible while moving it
    host.style.right = Math.min(innerWidth - 60, Math.max(4, drag.right - dx)) + 'px';
    host.style.bottom = Math.min(innerHeight - 50, Math.max(4, drag.bottom - dy)) + 'px';
  });
  root.addEventListener('pointerup', () => {
    if (drag && drag.moved) {
      const right = parseInt(host.style.right, 10), bottom = parseInt(host.style.bottom, 10);
      placedFrom = right + ',' + bottom;
      send({ t: 'pos', right, bottom });
      if (state.recording && !expanded) setTimeout(render, 600); // fade again
    }
    setTimeout(() => (drag = null), 0);
  });
  root.addEventListener('click', (e) => {
    const el = e.target.closest && e.target.closest('[data-a]');
    if (!el) return;
    e.stopPropagation();
    const a = el.dataset.a;
    if (a === 'menu') { if (drag && drag.moved) return; open = 'menu'; return render(); }
    if (a === 'pill') { if (drag && drag.moved) return; return expanded ? expand() : expand(); }
    if (a === 'close') { open = null; return render(); }
    if (a === 'screen-ask') { open = 'screen'; return render(); }
    if (a === 'hide') { open = null; hidden = true; return render(); }
    open = null;
    if (a === 'page') send({ t: 'record', mode: 'page' });
    if (a === 'screen') send({ t: 'record', mode: 'screen' });
    if (a === 'shot') send({ t: 'screenshot' });
    if (a === 'stop') { expanded = false; clearTimeout(collapseTimer); send({ t: 'stop' }); }
    render();
  });

  const mount = () => {
    if (!document.documentElement) return setTimeout(mount, 50);
    (document.body || document.documentElement).appendChild(host);
    render();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
  // Single-page apps sometimes replace <body>: put the button back.
  setInterval(() => { if (!host.isConnected && document.body) document.body.appendChild(host); }, 2000);
})();
`;

/** The isolated-world script: content.js inside the button script. */
export function uiScript() {
  return UI.replace('/*CONTENT_JS*/', () => read('content.js'));
}
