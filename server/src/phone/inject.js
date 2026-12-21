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
    '.fab{position:relative;width:48px;height:48px;border-radius:15px;border:0;padding:0;background:#151518;display:grid;place-items:center;box-shadow:0 8px 22px rgb(0 0 0/.32),0 0 0 1px rgb(255 255 255/.12) inset;transition:transform .15s ease}' +
    '.fab:active{transform:scale(.93)}' +
    '.fab svg{width:48px;height:48px;display:block}' +
    '.fab .pulse{transform-origin:94px 34px;animation:p 2.6s ease-out infinite}' +
    '@keyframes p{0%{opacity:.55;transform:scale(1)}70%,100%{opacity:0;transform:scale(2.1)}}' +
    '.pill{display:flex;align-items:center;gap:7px;height:32px;padding:0 12px 0 10px;border-radius:16px;background:rgb(22 22 26/.92);color:#fff;box-shadow:0 4px 14px rgb(0 0 0/.3);font:700 13px/1 Manrope,Roboto,sans-serif;font-variant-numeric:tabular-nums;touch-action:none;user-select:none;transition:opacity .35s ease,padding .2s ease}' +
    '.pill.dim{opacity:.35}' +
    '.pill.open{padding-right:4px}' +
    '.pill .rec{width:8px;height:8px;border-radius:50%;background:#ff4747;animation:b 1.4s infinite;flex:none}' +
    '@keyframes b{50%{opacity:.35}}' +
    '.stop{height:26px;margin-left:3px;padding:0 10px 0 9px;border-radius:13px;border:0;background:#ff4747;color:#fff;font:700 12.5px/1 Manrope,Roboto,sans-serif;display:flex;align-items:center;gap:6px}' +
    '.stop i{width:8px;height:8px;border-radius:2px;background:#fff}' +
    '.sheet{position:fixed;left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom));background:#17171b;color:#f4f4f5;border-radius:24px;padding:8px 14px 14px;box-shadow:0 18px 50px rgb(0 0 0/.45),0 0 0 1px rgb(255 255 255/.08) inset;animation:up .24s cubic-bezier(.2,.8,.2,1)}' +
    '@keyframes up{from{transform:translateY(24px);opacity:0}}' +
    '.grab{width:36px;height:4px;border-radius:2px;background:rgb(255 255 255/.18);margin:0 auto 12px}' +
    '.head{display:flex;align-items:center;gap:10px;padding:0 2px 14px}' +
    '.head .mark{width:30px;height:30px;flex:none;display:block}' +
    '.head b{font:800 16px/1.1 Manrope,Roboto,sans-serif;letter-spacing:-.01em}' +
    '.head .x{margin-left:auto;width:32px;height:32px;border-radius:50%;border:0;background:rgb(255 255 255/.07);color:rgb(255 255 255/.7);display:grid;place-items:center;padding:0}' +
    '.head .x svg{width:16px;height:16px}' +
    '.chip{display:flex;align-items:center;gap:6px;margin-top:3px;font:600 11.5px/1 Manrope,Roboto,sans-serif;color:rgb(255 255 255/.55)}' +
    '.chip i{width:6px;height:6px;border-radius:50%;background:#3ddc84}' +
    '.main{width:100%;display:flex;align-items:center;gap:14px;padding:16px;border:0;border-radius:18px;background:#e63535;color:#fff;text-align:left;box-shadow:inset 0 1px 0 rgb(255 255 255/.15);transition:transform .12s ease}' +
    '.main:active{transform:scale(.98);background:#d22e2e}' +
    '.main .ic{width:42px;height:42px;border-radius:50%;background:rgb(255 255 255/.18);display:grid;place-items:center;flex:none}' +
    '.main .ic i{width:14px;height:14px;border-radius:50%;background:#fff}' +
    '.main b{display:block;font:800 16px/1.2 Manrope,Roboto,sans-serif}' +
    '.main small{display:block;margin-top:3px;font:500 12.5px/1.35 Manrope,Roboto,sans-serif;color:rgb(255 255 255/.82)}' +
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px}' +
    '.tile{display:flex;flex-direction:column;align-items:flex-start;gap:10px;padding:14px;border:0;border-radius:18px;background:rgb(255 255 255/.06);color:#f4f4f5;text-align:left;box-shadow:inset 0 0 0 1px rgb(255 255 255/.06)}' +
    '.tile:active{background:rgb(255 255 255/.11)}' +
    '.tile svg{width:22px;height:22px;color:rgb(255 255 255/.85)}' +
    '.tile b{font:700 14px/1.2 Manrope,Roboto,sans-serif}' +
    '.tile small{display:block;margin-top:2px;font:500 11.5px/1.3 Manrope,Roboto,sans-serif;color:rgb(255 255 255/.5)}' +
    '.link{display:flex;align-items:center;justify-content:center;gap:7px;width:100%;margin-top:10px;padding:10px;border:0;background:transparent;color:rgb(255 255 255/.5);font:600 13px/1 Manrope,Roboto,sans-serif}' +
    '.link svg{width:16px;height:16px}' +
    '.note{display:flex;gap:10px;margin:0 0 14px;padding:13px;border-radius:16px;background:rgb(255 255 255/.06);font:500 13.5px/1.45 Manrope,Roboto,sans-serif;color:rgb(255 255 255/.85)}' +
    '.note svg{width:20px;height:20px;flex:none;color:#9ecbff}' +
    '.row{display:flex;gap:8px}' +
    '.btn{flex:1;height:48px;border-radius:15px;border:0;font:700 15px/1 Manrope,Roboto,sans-serif;background:rgb(255 255 255/.08);color:#fff}' +
    '.btn.primary{background:#e63535}' +
    '.toast{position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom));transform:translateX(-50%);max-width:calc(100vw - 32px);padding:12px 16px;border-radius:14px;background:#16161a;color:#fff;font:600 14px/1.4 Manrope,Roboto,sans-serif;box-shadow:0 8px 28px rgb(0 0 0/.35);text-align:center}' +
    '.scrim{position:fixed;inset:0;background:rgb(0 0 0/.4);animation:f .2s ease}' +
    '@keyframes f{from{opacity:0}}' +
    '</style><div id="ui"></div>';
  const ui = root.getElementById('ui');
  const ICON = {
    mark: '<svg class="mark" viewBox="0 0 128 128"><rect width="128" height="128" rx="30" fill="#151518"/><path d="M98 58.2V78a20 20 0 0 1-20 20H50a20 20 0 0 1-20-20V50a20 20 0 0 1 20-20h19.8" fill="none" stroke="#fff" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/><circle cx="94" cy="34" r="12" fill="#ff4747"/></svg>',
    fab: '<svg viewBox="0 0 128 128"><path d="M98 58.2V78a20 20 0 0 1-20 20H50a20 20 0 0 1-20-20V50a20 20 0 0 1 20-20h19.8" fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/><circle class="pulse" cx="94" cy="34" r="12" fill="#ff4747"/><circle cx="94" cy="34" r="12" fill="#ff4747"/></svg>',
    x: '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M205.66 194.34a8 8 0 0 1-11.32 11.32L128 139.31l-66.34 66.35a8 8 0 0 1-11.32-11.32L116.69 128 50.34 61.66a8 8 0 0 1 11.32-11.32L128 116.69l66.34-66.35a8 8 0 0 1 11.32 11.32L139.31 128Z"/></svg>',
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
      html = '<button class="fab" data-a="menu" aria-label="BugSnap">' + ICON.fab + '</button>';
    }
    if (open === 'menu' && !state.recording && !state.saving) {
      html += '<div class="scrim" data-a="close"></div><div class="sheet"><div class="grab"></div>' +
        '<div class="head">' + ICON.mark + '<div><b>BugSnap</b>' + (state.pc ? '<div class="chip"><i></i>Saves to ' + state.pc + '</div>' : '') + '</div>' +
        '<button class="x" data-a="close" aria-label="Close">' + ICON.x + '</button></div>' +
        '<button class="main" data-a="page"><span class="ic"><i></i></span><span><b>Record this page</b><small>Video, network, console and taps</small></span></button>' +
        '<div class="grid">' +
        '<button class="tile" data-a="screen-ask">' + ICON.phone + '<span><b>Whole screen</b><small>Keyboard and other apps too</small></span></button>' +
        '<button class="tile" data-a="shot">' + ICON.camera + '<span><b>Screenshot</b><small>Mark it up on your PC</small></span></button>' +
        '</div>' +
        '<button class="link" data-a="hide">' + ICON.hide + 'Hide button on this page</button>' +
        '</div>';
    }
    if (open === 'screen' && !state.recording) {
      html += '<div class="scrim" data-a="close"></div><div class="sheet"><div class="grab"></div>' +
        '<div class="head">' + ICON.mark + '<b>Record whole screen</b><button class="x" data-a="close" aria-label="Close">' + ICON.x + '</button></div>' +
        '<div class="note">' + ICON.info + '<span>Everything on the phone screen is recorded: the keyboard, notifications and other apps. ' +
        'It stops by itself after 3 minutes. The video is less smooth than “Record this page”. Network, console and taps are still saved for this browser.</span></div>' +
        '<div class="row"><button class="btn" data-a="close">Cancel</button><button class="btn primary" data-a="screen">Start recording</button></div></div>';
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
