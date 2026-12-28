// Full page screenshot: scroll the page one screen at a time, capture each screen, join them.
//
// Works on normal pages and on apps where the page itself doesn't scroll but its main area does
// (dashboards, dialogs). Things that stay in place while scrolling (headers, chat buttons, cookie
// bars) would repeat on every screen, so each is kept once: at the top, or at the end for those at
// the bottom. Everything changed on the page is put back afterwards.

// Chrome allows two captures a second.
const CAPTURE_GAP = 520;
// Very long pages stop here (image pixels, about 20 screens). Graphics cards handle images up to
// 16384 px; above that, drawing in the editor becomes several times slower.
const MAX_SIDE = 16000;
const MAX_PIXELS = 60e6;
// The server accepts images up to 40 MB.
const MAX_BYTES = 38 * 2 ** 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- inside the page

/** Runs in the page: find what scrolls and get it ready. Leaves its helpers on window.__bugsnapFull. */
function preparePage() {
  window.__bugsnapFull?.restore();
  const doc = document.scrollingElement || document.documentElement;

  /** Every element, open shadow roots included. */
  const all = (root = document, out = []) => {
    for (const el of root.querySelectorAll('*')) {
      out.push(el);
      if (el.shadowRoot) all(el.shadowRoot, out);
    }
    return out;
  };

  // Changes are inline styles (the page's CSP doesn't block them), remembered so they can be undone.
  const undo = [];
  const set = (el, prop, value) => {
    undo.push([el, prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
    el.style.setProperty(prop, value, 'important');
  };

  /** The big scrolling area inside the page, when the page itself doesn't scroll. */
  function innerScroller() {
    let best = null;
    let bestArea = innerWidth * innerHeight * 0.25;
    for (const el of all()) {
      if (el === doc || el === document.body || el.scrollHeight - el.clientHeight < 40) continue;
      const cs = getComputedStyle(el);
      if (!/auto|scroll|overlay/.test(cs.overflowY) || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      const w = Math.min(innerWidth, r.right) - Math.max(0, r.left);
      const h = Math.min(innerHeight, r.bottom) - Math.max(0, r.top);
      if (w > 0 && h > 0 && w * h > bestArea) {
        best = el;
        bestArea = w * h;
      }
    }
    return best;
  }

  const htmlFlow = getComputedStyle(document.documentElement).overflowY;
  const viewFlow = htmlFlow === 'visible' && document.body ? getComputedStyle(document.body).overflowY : htmlFlow;
  const locked = /hidden|clip/.test(viewFlow); // e.g. a dialog is open
  const docRoom = doc.scrollHeight - innerHeight;
  const inner = locked || docRoom < innerHeight * 0.25 ? innerScroller() : null;
  const scroller = inner || doc;
  const before = { x: scrollX, y: scrollY, top: scroller.scrollTop };

  if (inner) inner.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  for (const el of new Set([scroller, document.documentElement])) {
    set(el, 'scrollbar-width', 'none');
    set(el, 'scroll-snap-type', 'none');
    set(el, 'overflow-anchor', 'none'); // shifts are followed below instead
  }

  // ---- things that stay in place while the rest scrolls
  const fixed = new Map(); // element -> { top, at }: where it was first seen
  const hidden = new Set();
  const flowing = new Set();
  function settlePinned(first, last) {
    for (const el of all()) {
      if (flowing.has(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.position === 'sticky') {
        // Back to its own place in the page: it then shows once, where it belongs.
        flowing.add(el);
        set(el, 'position', 'relative');
        for (const side of ['top', 'right', 'bottom', 'left']) set(el, side, 'auto');
        continue;
      }
      if (cs.position !== 'fixed' || el.contains(scroller)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const seen = fixed.get(el);
      if (!seen) fixed.set(el, { top: r.top, at: scroller.scrollTop });
      // "Fixed" inside a transformed parent scrolls along with the page: leave it.
      else if (scroller.scrollTop !== seen.at && Math.abs(r.top - seen.top + (scroller.scrollTop - seen.at)) < 2) continue;
      // An empty layer over everything is a background or a dialog's shade: keep it throughout.
      const covers = r.width >= innerWidth * 0.95 && r.height >= innerHeight * 0.95;
      if (covers && !el.textContent.trim()) continue;
      const atBottom = r.height < innerHeight * 0.5 && r.top + r.height / 2 > innerHeight * 0.6;
      const show = atBottom ? last : first;
      if (show === !hidden.has(el)) continue;
      if (show) {
        hidden.delete(el);
        el.style.setProperty('opacity', '1', 'important');
      } else {
        hidden.add(el);
        set(el, 'transition', 'none');
        set(el, 'opacity', '0');
      }
    }
  }

  // ---- the user's own scrolling would spoil the picture; Esc cancels
  let cancelled = false;
  const block = (e) => {
    if (!e.isTrusted) return;
    if (e.type === 'keydown' && e.key === 'Escape') cancelled = true;
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();
  };
  const BLOCKED = ['wheel', 'touchmove', 'keydown', 'pointerdown', 'mousedown', 'click'];
  for (const type of BLOCKED) addEventListener(type, block, { capture: true, passive: false });

  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), pause(300)]);
  const imagesLoading = () =>
    [...document.images].some((img) => {
      if (img.complete) return false;
      const r = img.getBoundingClientRect();
      return r.width > 0 && r.bottom > 0 && r.top < innerHeight;
    });

  /** What part of the screen scrolls (CSS px), and how far down it is. */
  function measure() {
    const box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight, offset: 0 };
    if (inner) {
      const r = inner.getBoundingClientRect();
      const top = r.top + inner.clientTop;
      const left = r.left + inner.clientLeft;
      box.left = Math.max(0, left);
      box.top = Math.max(0, top);
      box.right = Math.min(innerWidth, left + inner.clientWidth);
      box.bottom = Math.min(innerHeight, top + inner.clientHeight);
      box.offset = box.top - top;
    }
    return { box, inner: !!inner, scrollTop: scroller.scrollTop, pos: scroller.scrollTop - shift, view: inner ? inner.clientHeight : innerHeight, total: scroller.scrollHeight, vw: innerWidth, vh: innerHeight, cancelled };
  }

  // ---- pages that change height above the view while scrolling (GitHub adds a title bar) move the
  // content, so the scroll position alone doesn't say which part of the page is on screen. Remember
  // where some elements low on this screen are, and see how far they moved by the next one.
  let marks = []; // { el, y, text, weight }
  let shift = 0; // how far the content has moved down since the first screen
  const placeOf = (el) => el.getBoundingClientRect().top + scroller.scrollTop;
  const textOf = (el) => el.textContent.slice(0, 200);
  const staysPut = (el) => {
    for (let e = el; e && e !== scroller; e = e.parentElement) if (getComputedStyle(e).position === 'fixed') return true;
    return false;
  };
  function mark() {
    const { box } = measure();
    const found = new Set();
    for (let i = 1; i < 12; i++) {
      for (let j = 6; j < 20; j++) {
        const x = box.left + ((box.right - box.left) * i) / 12;
        const y = box.top + ((box.bottom - box.top) * j) / 20;
        for (const el of document.elementsFromPoint(x, y)) {
          // Something starting on this screen: a wrapper from further up wouldn't move.
          if (el !== scroller && scroller.contains(el) && el.getBoundingClientRect().top > box.top) found.add(el);
        }
      }
    }
    marks = [...found].filter((el) => !staysPut(el)).map((el) => ({ el, y: placeOf(el), text: textOf(el), weight: el.getBoundingClientRect().width }));
  }
  /** How far the marked elements moved within the page: what most of them agree on. */
  function moved() {
    const votes = new Map();
    for (const { el, y, text, weight } of marks) {
      // Long lists reuse their rows for other content: those say nothing.
      if (!el.isConnected || !el.getClientRects().length || textOf(el) !== text) continue;
      const by = Math.round(placeOf(el) - y);
      votes.set(by, (votes.get(by) || 0) + weight);
    }
    return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || 0;
  }

  window.__bugsnapFull = {
    /** Has the page held still since go()? */
    still: () => moved() === 0,
    async go(top, first) {
      scroller.scrollTo({ top, behavior: 'instant' });
      await frame();
      const isLast = () => scroller.scrollTop + (inner ? inner.clientHeight : innerHeight) >= scroller.scrollHeight - 1;
      settlePinned(first, isLast());
      // Pictures that load as they come into view.
      await pause(120);
      for (let i = 0; i < 12 && imagesLoading(); i++) await pause(100);
      // Loading may have made the page longer, or the page may have pinned something new.
      settlePinned(first, isLast());
      await frame();
      let by = 0;
      for (let i = 0; i < 4 && moved() !== by; i++) {
        by = moved();
        scroller.scrollTo({ top: top + by, behavior: 'instant' });
        await frame();
        settlePinned(first, isLast());
        await frame();
      }
      shift += by;
      mark();
      return measure();
    },
    restore() {
      for (const type of BLOCKED) removeEventListener(type, block, { capture: true });
      for (const [el, prop, value, priority] of undo.reverse()) {
        if (value) el.style.setProperty(prop, value, priority);
        else el.style.removeProperty(prop);
        if (!el.getAttribute('style')) el.removeAttribute('style');
      }
      scroller.scrollTo({ top: before.top, behavior: 'instant' });
      scrollTo({ left: before.x, top: before.y, behavior: 'instant' });
      delete window.__bugsnapFull;
    },
  };
}

const goInPage = (top, first) => window.__bugsnapFull?.go(top, first);
const stillInPage = () => window.__bugsnapFull?.still();
const restoreInPage = () => window.__bugsnapFull?.restore();

// ---------------------------------------------------------------- in the background

let lastCapture = 0;

/** Wait until Chrome allows the next capture. */
const captureTurn = () => sleep(Math.max(0, lastCapture + CAPTURE_GAP - Date.now()));

/** Capture the tab, only while it is the one on screen (never another tab the user switched to). */
async function captureTab(tabId, windowId) {
  const onScreen = async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || tab.windowId !== windowId) throw new Error('The full page screenshot stopped because you switched to another tab. Stay on the page until it is done.');
  };
  for (let tries = 0; ; tries++) {
    await captureTurn();
    await onScreen();
    lastCapture = Date.now();
    try {
      const url = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      await onScreen();
      return await (await fetch(url)).blob();
    } catch (err) {
      if (tries >= 3 || !/MAX_CAPTURE_VISIBLE_TAB/.test(err.message)) throw err;
    }
  }
}

/**
 * Capture the whole page of a tab. Returns { png, width, height, scale, vw, vh, truncated },
 * or null when the user pressed Esc.
 */
export async function captureFullPage(tabId, windowId, onProgress = () => {}) {
  lastCapture = Date.now(); // the capture bar has just taken one
  const run = async (func, ...args) => (await chrome.scripting.executeScript({ target: { tabId }, func, args }))[0]?.result;
  const shots = []; // { blob, m }
  let truncated = false;
  await run(preparePage);
  try {
    let limit = Infinity; // how far down to go (CSS px)
    for (let top = 0; ; ) {
      // Wait first, then measure: the less time before the capture, the less the page can move.
      if (shots.length) await captureTurn();
      let m = await run(goInPage, top, shots.length === 0);
      if (!m) throw new Error('The page changed while it was being captured. Try again.');
      if (m.cancelled) return null;
      const prev = shots.at(-1)?.m;
      if (prev && m.pos <= prev.pos) break; // it won't scroll further
      let blob = await captureTab(tabId, windowId);
      // The page moved between measuring and capturing: take this screen again.
      for (let i = 0; i < 4 && (await run(stillInPage)) === false; i++) {
        await captureTurn();
        const again = await run(goInPage, m.scrollTop, shots.length === 0);
        if (!again) break;
        if (again.cancelled) return null;
        m = again;
        blob = await captureTab(tabId, windowId);
      }
      if (!prev) {
        const dpr = await createImageBitmap(blob).then((b) => (b.close(), b.width / m.vw));
        // Feeds that load more for ever stop at about twice the length the page had at first.
        limit = Math.min(MAX_SIDE / dpr, MAX_PIXELS / (m.vw * dpr * dpr), m.total * 2 + m.view * 2);
      }
      shots.push({ blob, m });
      const bottom = m.scrollTop + m.view;
      onProgress(Math.min(99, Math.round((bottom / Math.min(m.total, limit)) * 100)));
      if (bottom >= m.total - 1) break;
      if (bottom >= limit) {
        truncated = true;
        break;
      }
      top = m.scrollTop + Math.floor(m.box.bottom - m.box.top);
    }
  } finally {
    await run(restoreInPage).catch(() => {}); // the tab may be gone
  }
  return { ...(await joinShots(shots)), vw: shots[0].m.vw, vh: shots[0].m.vh, truncated };
}

async function joinShots(shots) {
  const first = shots[0].m;
  const last = shots.at(-1).m;
  let bitmap = await createImageBitmap(shots[0].blob);
  let scale = bitmap.width / first.vw;
  const s = (v) => Math.round(v * scale);
  const { box } = first;
  // An app's main area keeps the header, sidebar and footer around it. A narrow one (a dialog, a
  // column) is shown on its own.
  const framed = first.inner && box.right - box.left >= first.vw * 0.6;
  const cropped = first.inner && !framed;
  const x0 = cropped ? s(box.left) : 0;
  const y0 = cropped ? s(box.top) : 0;
  const w = cropped ? s(box.right) - x0 : bitmap.width;
  const start = first.pos + box.offset;
  /** Where a shot's scrolling part goes in the joined image. */
  const place = (m) => s(m.pos + m.box.offset - start + box.top) - y0;
  const contentEnd = place(last) + s(last.box.bottom) - s(last.box.top);
  const footer = framed ? Math.max(0, bitmap.height - s(last.box.bottom)) : 0;
  const h = Math.min(contentEnd + footer, MAX_SIDE);

  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  for (const [i, { blob, m }] of shots.entries()) {
    if (i) bitmap = await createImageBitmap(blob);
    const bt = s(m.box.top);
    const bb = s(m.box.bottom);
    if (framed && i === 0) {
      ctx.drawImage(bitmap, 0, 0);
      // Beside the content, below the first screen: carry the sidebar's colour on down.
      if (h > bb) {
        ctx.imageSmoothingEnabled = false; // or the row below bleeds in
        ctx.drawImage(bitmap, 0, bb - 1, w, 1, 0, bb, w, h - bb);
      }
    }
    const bl = s(m.box.left);
    const bw = s(m.box.right) - bl;
    ctx.drawImage(bitmap, bl, bt, bw, bb - bt, bl - x0, place(m), bw, bb - bt);
    if (footer && i === shots.length - 1) ctx.drawImage(bitmap, 0, bb, w, footer, 0, contentEnd, w, footer);
    bitmap.close();
  }

  let png = await canvas.convertToBlob({ type: 'image/png' });
  let size = { width: w, height: h };
  // Photo-heavy pages can be too big to save: make them a little smaller until they fit.
  for (let k = 0.8; png.size > MAX_BYTES && k > 0.2; k *= 0.8) {
    const small = new OffscreenCanvas(Math.round(w * k), Math.round(h * k));
    const c = small.getContext('2d');
    c.imageSmoothingQuality = 'high';
    c.drawImage(canvas, 0, 0, small.width, small.height);
    png = await small.convertToBlob({ type: 'image/png' });
    size = { width: small.width, height: small.height };
  }
  scale *= size.width / w;
  return { png, ...size, scale };
}
