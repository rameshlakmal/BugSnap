// Floating recording controls, bottom-centre of the page.
// Lives in a closed shadow root so page CSS cannot touch it and page scripts cannot read it.
// One pill for the whole flow: Starting… → 3-2-1 → timer with stop/pause/discard → Saving…
(() => {
  // A fresh copy (after an extension reload) replaces the orphaned one.
  const REPLACED = '__screenrec_overlay_replaced__';
  window.dispatchEvent(new CustomEvent(REPLACED));
  let retired = false;
  window.addEventListener(REPLACED, () => {
    retired = true;
    destroy();
    document.getElementById('screenrec-area-host')?.remove();
    try {
      chrome.storage.onChanged.removeListener(onStorage);
    } catch {
      /* context already invalid */
    }
  }, { once: true });

  const HOST_ID = 'screenrec-overlay-host';
  const I = globalThis.ScreenRecIcons || {};
  const icon = (name) => I[name] || '';

  let rec = null;
  let myTabId = null;
  let host, root, els;
  let tick;
  let collapsed = false;
  let offset = { x: 0, y: 0 };
  let confirmTimer;
  let toast = null; // { message, until }
  let saved = null; // { entry, until, copied } after a recording is saved
  let savedHover = false;

  // Drawing on the page while recording. The ink is part of the page, so the video shows it.
  // Shapes are kept in page coordinates, so they stay on the right spot when the page scrolls.
  const INKS = [
    { name: 'Red', value: '#ff4747' },
    { name: 'Yellow', value: '#ffd60a' },
    { name: 'White', value: '#ffffff' },
  ];
  const draw = { on: false, tool: 'pen', color: INKS[0].value, shapes: [], current: null, canvas: null, ctx: null };

  const control = (action) => {
    try {
      chrome.runtime.sendMessage({ type: 'control', action }).catch(() => {});
    } catch {
      destroy(); // extension was reloaded; this copy is orphaned
    }
  };

  function visibleFor(r) {
    if (toast && toast.until > Date.now()) return true;
    if (saved && (saved.until > Date.now() || savedHover) && !isActive(r)) return true;
    if (!r || myTabId === null) return false;
    const mine = r.mode === 'desktop' || r.tabId === myTabId;
    if (!mine) return false;
    // While a screen recording waits on Chrome's picker there is nothing to show yet.
    if (r.status === 'starting') return r.mode === 'tab';
    return ['countdown', 'recording', 'paused', 'stopping'].includes(r.status);
  }

  const isActive = (r) => r && ['starting', 'countdown', 'recording', 'paused', 'stopping'].includes(r.status);

  function elapsedMs(r) {
    if (!r.startedAt) return 0;
    const end = r.status === 'paused' && r.pausedAt ? r.pausedAt : Date.now();
    return Math.max(0, end - r.startedAt - (r.pausedMs || 0));
  }

  const fmt = (ms) => {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap {
      position: fixed; left: 50%; bottom: 24px; z-index: 2147483647;
      transform: translate(calc(-50% + var(--dx, 0px)), var(--dy, 0px));
      font: 600 13.5px/1 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
      color: #fafafa; -webkit-font-smoothing: antialiased;
    }
    .wrap.leaving .bar { animation: leave .16s ease-in forwards; }
    @keyframes leave { to { opacity: 0; transform: translateY(8px) scale(.97); } }
    .ok { color: #4ade80; display: inline-grid; }
    .ok svg { width: 18px; height: 18px; fill: currentColor; }
    .saved .label { padding: 0 6px 0 4px; }
    .linkbtn { background: #fafafa; color: #18181b; padding: 0 12px; }
    .linkbtn:hover { background: #fff; }
    .bar {
      position: relative; display: flex; align-items: center; gap: 2px; height: 48px; padding: 0 6px;
      border-radius: 14px; background: rgb(21 21 24 / .96);
      border: 1px solid rgb(255 255 255 / .08);
      box-shadow: 0 12px 32px rgb(0 0 0 / .28), 0 2px 6px rgb(0 0 0 / .18);
      user-select: none; animation: enter .24s cubic-bezier(.16,1,.3,1);
    }
    @keyframes enter { from { opacity: 0; transform: translateY(10px) scale(.98); } }
    .grip { width: 18px; height: 32px; display: grid; place-items: center; color: rgb(255 255 255 / .35); cursor: grab; border-radius: 6px; touch-action: none; }
    .grip:active { cursor: grabbing; }
    .grip svg { width: 14px; height: 14px; fill: currentColor; }
    .clock { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; padding: 0 10px; min-width: 64px; text-align: center; }
    .clock.paused { color: #f5b544; }
    .sep { width: 1px; height: 20px; background: rgb(255 255 255 / .14); margin: 0 4px; }
    .label { padding: 0 12px 0 8px; white-space: nowrap; }
    .muted { color: rgb(255 255 255 / .62); font-weight: 500; }
    button {
      all: unset; box-sizing: border-box; cursor: pointer; height: 36px; min-width: 36px;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      border-radius: 10px; color: #fafafa; padding: 0 10px; font: inherit;
      transition: background .15s ease, transform .12s ease;
    }
    button svg { width: 18px; height: 18px; fill: currentColor; flex: none; }
    button:hover { background: rgb(255 255 255 / .1); }
    button:active { transform: scale(.95); }
    button:focus-visible { box-shadow: 0 0 0 2px rgb(255 255 255 / .6); }
    .iconbtn { padding: 0; width: 36px; }
    .stop .sq { width: 16px; height: 16px; border-radius: 4px; background: #ff4747; }
    .stop:hover .sq { background: #ff6b6f; }
    .danger:hover { color: #ff8a8e; }
    .confirm { background: rgb(242 85 90 / .2); color: #ffb0b3; }
    .confirm:hover { background: rgb(242 85 90 / .3); }
    .spin { display: inline-grid; width: 18px; height: 18px; animation: spin .9s linear infinite; }
    .spin svg { width: 100%; height: 100%; fill: currentColor; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .num {
      width: 30px; height: 30px; margin-left: 4px; border-radius: 50%; display: grid; place-items: center;
      background: #ff4747; color: #fff; font-size: 15px; font-variant-numeric: tabular-nums;
      animation: pop .9s cubic-bezier(.16,1,.3,1);
    }
    @keyframes pop { from { transform: scale(1.35); } }
    .mini { width: 48px; padding: 0; justify-content: center; }
    .dot { width: 12px; height: 12px; border-radius: 50%; background: #ff4747; animation: pulse 1.4s ease-in-out infinite; }
    .dot.paused { background: #f5b544; animation: none; }
    @keyframes pulse { 50% { opacity: .4; } }
    .toast { max-width: min(520px, calc(100vw - 32px)); height: auto; min-height: 48px; padding: 10px 8px 10px 14px; gap: 10px; }
    .toast .ic { color: #ff8a8e; display: inline-grid; }
    .toast .ic svg { width: 18px; height: 18px; fill: currentColor; }
    .toast .msg { line-height: 1.4; font-weight: 500; }
    .tip {
      position: absolute; bottom: calc(100% + 10px); left: 0; transform: translateX(-50%);
      padding: 6px 9px; border-radius: 8px; background: #151518; color: #fff; white-space: nowrap;
      font-size: 12.5px; font-weight: 500; box-shadow: 0 6px 18px rgb(0 0 0 / .25); pointer-events: none;
      display: flex; gap: 8px; align-items: center; opacity: 0; transition: opacity .12s ease;
    }
    .tip.on { opacity: 1; }
    .ink {
      position: fixed; inset: 0; z-index: 2147483646; width: 100vw; height: 100vh;
      cursor: crosshair; touch-action: none; transition: opacity .25s ease;
    }
    .ink.off { pointer-events: none; opacity: 0; }
    .tool.on { background: rgb(255 255 255 / .16); }
    .swatch { width: 28px; min-width: 28px; padding: 0; }
    .swatch i { width: 16px; height: 16px; border-radius: 50%; box-shadow: inset 0 0 0 1px rgb(0 0 0 / .25); }
    .swatch.on i { box-shadow: 0 0 0 2px rgb(21 21 24), 0 0 0 4px currentColor; }
    .done { background: #fafafa; color: #18181b; padding: 0 12px; }
    .pickbox { position: fixed; z-index: 2147483646; pointer-events: none; border: 2px solid #ff4747; border-radius: 4px; background: rgb(255 71 71 / .08); transition: all .06s linear; }
    .pickpop {
      position: fixed; z-index: 2147483647; width: 300px; padding: 12px; border-radius: 14px;
      background: rgb(21 21 24 / .97); border: 1px solid rgb(255 255 255 / .1); color: #fafafa;
      box-shadow: 0 12px 32px rgb(0 0 0 / .3); display: grid; gap: 8px;
      font: 500 13px/1.35 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    .pickpop strong { font-weight: 650; }
    .pickpop .what { color: rgb(255 255 255 / .62); overflow-wrap: anywhere; }
    .pickpop label { display: flex; gap: 8px; align-items: flex-start; cursor: pointer; padding: 6px; border-radius: 8px; }
    .pickpop label:hover { background: rgb(255 255 255 / .06); }
    .pickpop input[type=radio] { margin: 2px 0 0; accent-color: #ff4747; }
    .pickpop input[type=text] { all: unset; box-sizing: border-box; width: 100%; height: 30px; padding: 0 8px; border-radius: 8px; background: rgb(255 255 255 / .08); border: 1px solid rgb(255 255 255 / .12); color: #fff; font: inherit; margin-top: 6px; }
    .pickpop .row { display: flex; justify-content: flex-end; gap: 6px; }
    .pickpop button { height: 32px; }
    .pickpop .primary { background: #fafafa; color: #18181b; padding: 0 12px; }
    /* Room left at the bottom for the recording bar; the buttons stay in view while the list scrolls. */
    .pickpop { max-height: calc(100vh - 100px); overflow: auto; }
    .pickpop > .row { position: sticky; bottom: -12px; margin: 0 -12px -12px; padding: 8px 12px 12px; background: rgb(21 21 24); border-top: 1px solid rgb(255 255 255 / .08); }
    .pickpop.wide { width: 400px; }
    .pickbox.first { border-style: dashed; background: rgb(255 71 71 / .04); }
    .pickpop .hint { color: rgb(255 255 255 / .6); font-size: 12px; }
    .pickpop .hint:empty { display: none; }
    .pickpop textarea { all: unset; box-sizing: border-box; width: 100%; min-height: 58px; padding: 6px 8px; border-radius: 8px; background: rgb(255 255 255 / .08); border: 1px solid rgb(255 255 255 / .12); color: #fff; font: 12px/1.4 ui-monospace, Consolas, monospace; white-space: pre-wrap; margin: 6px 0 4px; }
    .pickpop .design { display: grid; gap: 2px; }
    .pickpop .srow { display: grid; grid-template-columns: 92px 1fr 1fr 16px; gap: 6px; align-items: center; font-size: 12px; }
    .pickpop .srow.head { color: rgb(255 255 255 / .5); font-size: 11px; }
    .pickpop .srow .name { color: rgb(255 255 255 / .72); }
    .pickpop .srow .now { font-family: ui-monospace, Consolas, monospace; color: rgb(255 255 255 / .62); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pickpop .srow input { margin: 0; height: 24px; font: 12px ui-monospace, Consolas, monospace; }
    .pickpop .mark { font-weight: 700; text-align: center; }
    .pickpop .same { color: #7ad48a; }
    .pickpop .diff { color: #ff7a7a; }
    .pickpop .nowline { display: block; font-size: 12px; margin-top: 2px; }
    .pickpop .gapwrap { display: inline-flex; gap: 4px; align-items: center; margin-left: 8px; }
    .pickpop input.gapin { all: unset; box-sizing: border-box; width: 64px; height: 24px; padding: 0 6px; border-radius: 6px; background: rgb(255 255 255 / .08); border: 1px solid rgb(255 255 255 / .12); color: #fff; font: 12px ui-monospace, Consolas, monospace; }
    .done:hover { background: #fff; }
    .tip .k { font-size: 11px; font-weight: 600; padding: 3px 5px; border-radius: 5px; background: rgb(255 255 255 / .14); color: rgb(255 255 255 / .85); }
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
  `;

  function build() {
    host = document.createElement('div');
    host.id = HOST_ID;
    root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.append(style);
    els = { wrap: document.createElement('div') };
    els.wrap.className = 'wrap';
    els.wrap.setAttribute('role', 'toolbar');
    els.wrap.setAttribute('aria-label', 'Recording controls');
    root.append(els.wrap);
    (document.body || document.documentElement).append(host);
    applyOffset();
  }

  /** Remove the pill; fades out unless it must vanish at once (end of countdown). */
  function destroy(immediate = true) {
    clearInterval(tick);
    stopDrawing(true);
    stopPick(true);
    if (!immediate && els?.wrap && host) {
      const old = host;
      els.wrap.classList.add('leaving');
      host = root = els = null;
      setTimeout(() => old.remove(), 170);
      return;
    }
    host?.remove();
    host = root = els = null;
  }

  function applyOffset() {
    if (!els) return;
    els.wrap.style.setProperty('--dx', `${offset.x}px`);
    els.wrap.style.setProperty('--dy', `${offset.y}px`);
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  // Tooltip above the pill (page-level tooltips can't reach into the shadow root).
  function attachTip(b, label, kbd) {
    b.setAttribute('aria-label', label);
    let t;
    let timer;
    const show = () => {
      const bar = b.closest('.bar');
      if (!bar) return;
      t = el('div', 'tip', label);
      if (kbd) t.append(el('span', 'k', kbd));
      bar.append(t);
      const br = bar.getBoundingClientRect();
      const r = b.getBoundingClientRect();
      t.style.left = `${r.left - br.left + r.width / 2}px`;
      requestAnimationFrame(() => t?.classList.add('on'));
    };
    const hide = () => {
      clearTimeout(timer);
      t?.remove();
      t = null;
    };
    b.addEventListener('pointerenter', () => (timer = setTimeout(show, 350)));
    b.addEventListener('pointerleave', hide);
    b.addEventListener('focus', () => b.matches(':focus-visible') && show());
    b.addEventListener('blur', hide);
    b.addEventListener('click', hide);
  }

  function btn({ cls = '', label, kbd, iconName, text, onClick, html }) {
    const b = document.createElement('button');
    b.className = cls;
    if (html) b.append(html);
    else if (iconName) b.innerHTML = icon(iconName); // trusted, bundled SVG
    if (text) b.append(document.createTextNode(text));
    attachTip(b, label, kbd);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  function spinner() {
    const s = el('span', 'spin');
    s.innerHTML = icon('spinner-gap');
    return s;
  }

  function grip() {
    const g = el('div', 'grip');
    g.innerHTML = icon('dots-six-vertical');
    g.title = 'Drag to move';
    enableDrag(g);
    return g;
  }

  function cancelBtn() {
    return btn({ cls: 'iconbtn', label: 'Cancel', iconName: 'x', onClick: () => control('discard') });
  }

  function renderToast(bar) {
    bar.classList.add('toast');
    const ic = el('span', 'ic');
    ic.innerHTML = icon('warning-circle');
    bar.append(ic, el('span', 'msg', toast.message), btn({ cls: 'iconbtn', label: 'Close', iconName: 'x', onClick: () => { toast = null; render(); } }));
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // http:// pages have no async clipboard; a selected textarea + copy still works on a click.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      root.append(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  function renderSaved(bar) {
    bar.classList.add('saved');
    const e = saved.entry;
    const ok = el('span', 'ok');
    ok.innerHTML = icon('check');
    const link = e.shareUrl || e.viewerUrl;
    const copy = btn({
      cls: 'linkbtn',
      label: e.shareUrl ? 'Copy the share link' : 'Copy link (only you can open it until S3 storage is set up)',
      iconName: saved.copied ? 'check' : 'link-simple',
      text: saved.copied ? 'Copied' : 'Copy link',
      onClick: async () => {
        let url = link;
        if (!e.shareUrl) {
          // No public link yet (the bucket was slow, or just set up): ask for one now.
          try {
            const r = await chrome.runtime.sendMessage({ type: 'share:link', id: e.id });
            if (r?.result?.url) url = r.result.url;
            if (r?.result?.isPublic) e.shareUrl = r.result.url;
          } catch {
            /* extension reloaded: fall back to the link we have */
          }
        }
        if (await copyText(url)) {
          saved.copied = true;
          saved.until = Math.max(saved.until, Date.now() + 4000);
          render();
        }
      },
    });
    const open = btn({
      cls: '',
      label: 'Open to add a title or description',
      iconName: 'arrow-square-out',
      text: 'Open',
      onClick: () => {
        try {
          chrome.runtime.sendMessage({ type: 'open:url', url: `${e.viewerUrl}?review=1` }).catch(() => {});
        } catch {
          /* extension reloaded */
        }
        saved = null;
        render();
      },
    });
    bar.append(el('span', 'label'), ok, el('span', 'label', 'Saved'), el('span', 'sep'), copy, open, el('span', 'sep'),
      btn({ cls: 'iconbtn', label: 'Close', iconName: 'x', onClick: () => { saved = null; render(); } }));
    bar.firstChild.style.padding = '0 2px';
    // Hovering keeps it open; it fades away on its own otherwise.
    bar.addEventListener('pointerenter', () => (savedHover = true));
    bar.addEventListener('pointerleave', () => {
      savedHover = false;
      saved && (saved.until = Math.max(saved.until, Date.now() + 2500));
    });
  }

  function renderBar() {
    const bar = el('div', 'bar');
    const status = rec?.status;

    if (saved && !isActive(rec) && !(toast && toast.until > Date.now())) {
      renderSaved(bar);
      els.wrap.replaceChildren(bar);
      return;
    }

    if (toast && toast.until > Date.now() && !['countdown', 'recording', 'paused', 'stopping'].includes(status)) {
      renderToast(bar);
      els.wrap.replaceChildren(bar);
      return;
    }

    if (status === 'starting') {
      bar.append(el('span', 'label'), spinner(), el('span', 'label', 'Starting…'), el('span', 'sep'), cancelBtn());
      bar.firstChild.style.padding = '0 2px';
      els.wrap.replaceChildren(bar);
      return;
    }

    if (status === 'countdown') {
      const left = Math.max(1, Math.ceil((rec.countdownEndsAt - Date.now()) / 1000));
      const num = el('span', 'num', String(left));
      bar.append(num, el('span', 'label', 'Recording in'), el('span', 'sep'), cancelBtn());
      els.num = num;
      els.wrap.replaceChildren(bar);
      return;
    }

    if (status !== 'recording' && status !== 'paused') {
      stopDrawing(true);
      stopPick(true);
    }

    if (status === 'stopping') {
      bar.append(el('span', 'label'), spinner(), el('span', 'label', 'Saving…'));
      bar.firstChild.style.padding = '0 2px';
      els.wrap.replaceChildren(bar);
      return;
    }

    if (collapsed) {
      stopDrawing(true);
      bar.classList.add('mini');
      bar.append(btn({ cls: 'iconbtn', label: 'Show controls', html: el('span', `dot${status === 'paused' ? ' paused' : ''}`), onClick: () => { collapsed = false; render(); } }));
      els.wrap.replaceChildren(bar);
      return;
    }

    if (pick.on) {
      const pausedTip = el('span', 'dot paused');
      pausedTip.title = 'Recording is paused while you add a check';
      bar.append(grip(), pausedTip, el('span', 'label', pick.el ? 'Choose what to check' : pick.first ? 'Click the element it should line up with' : 'Click the part of the page to check'), el('span', 'sep'),
        btn({ cls: '', label: 'Stop adding a check', kbd: 'Esc', iconName: 'x', text: 'Cancel', onClick: () => stopPick() }));
      els.wrap.replaceChildren(bar);
      return;
    }

    if (draw.on) {
      drawBar(bar);
      els.wrap.replaceChildren(bar);
      return;
    }

    const sq = el('span', 'sq');
    bar.append(grip(), btn({ cls: 'iconbtn stop', label: 'Stop and save', kbd: 'Alt+Shift+X', html: sq, onClick: () => control('stop') }));
    bar.append(
      status === 'paused'
        ? btn({ cls: 'iconbtn', label: 'Resume', kbd: 'Alt+Shift+P', iconName: 'play-fill', onClick: () => control('resume') })
        : btn({ cls: 'iconbtn', label: 'Pause', kbd: 'Alt+Shift+P', iconName: 'pause-fill', onClick: () => control('pause') }),
    );
    els.clock = el('span', `clock${status === 'paused' ? ' paused' : ''}`, fmt(elapsedMs(rec)));
    bar.append(els.clock);
    if (checkNote && checkNote.until > Date.now()) bar.append(el('span', 'label muted', checkNote.text));
    bar.append(el('span', 'sep'));

    const discard = btn({
      cls: 'iconbtn danger',
      label: 'Discard',
      iconName: 'trash',
      onClick: () => {
        // Two-step confirm without a blocking dialog.
        const confirm = btn({ cls: 'confirm', label: 'Click to discard the recording', iconName: 'trash', text: 'Discard?', onClick: () => control('discard') });
        discard.replaceWith(confirm);
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => confirm.isConnected && confirm.replaceWith(discard), 3000);
      },
    });
    bar.append(
      btn({ cls: 'iconbtn', label: 'Draw on the page', iconName: 'pen-nib', onClick: startDrawing }),
      btn({ cls: 'iconbtn', label: 'Add a check (what should be on the page once the bug is fixed)', iconName: 'check-circle', onClick: startPick }),
      discard,
      btn({ cls: 'iconbtn', label: 'Minimise', iconName: 'minus', onClick: () => { collapsed = true; render(); } }),
    );
    els.wrap.replaceChildren(bar);
  }

  // ---------------------------------------------------------------- checks
  // "Add a check": click an element, then choose "is visible" or "shows this text". It becomes
  // a step of the recording that a replay (and the Playwright test) checks at the same point.

  // The recording pauses while a check is being added (no dead time in the video) and resumes
  // after; pausedByPick: it was recording when the check started, so we resume it.
  const pick = { on: false, box: null, pop: null, el: null, pausedByPick: false, first: null, firstBox: null };
  let checkNote = null; // "Check added", shown next to the clock for a moment
  const fromBar = (e) => e.composedPath().includes(host);

  function startPick() {
    if (pick.on || !root) return;
    if (draw.on) stopDrawing(true);
    pick.on = true;
    pick.el = null;
    pick.pausedByPick = rec?.status === 'recording';
    if (pick.pausedByPick) control('pause');
    pick.box = el('div', 'pickbox');
    pick.box.hidden = true;
    root.insertBefore(pick.box, els.wrap);
    window.addEventListener('pointermove', pickMove, true);
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu']) window.addEventListener(t, pickClick, true);
    window.addEventListener('keydown', pickKeys, true);
    render();
  }

  /** quiet: the recording is ending (or the pill is going away), so it is not resumed. */
  function stopPick(quiet = false) {
    if (!pick.on) return;
    pick.on = false;
    if (pick.pausedByPick && !quiet && rec?.status === 'paused') control('resume');
    pick.pausedByPick = false;
    pick.el = null;
    pick.first = null;
    pick.box?.remove();
    pick.pop?.remove();
    pick.firstBox?.remove();
    pick.box = pick.pop = pick.firstBox = null;
    window.removeEventListener('pointermove', pickMove, true);
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu']) window.removeEventListener(t, pickClick, true);
    window.removeEventListener('keydown', pickKeys, true);
    if (els && !quiet) render();
  }

  function outline(target) {
    if (!pick.box) return;
    const r = target.getBoundingClientRect();
    Object.assign(pick.box.style, { left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` });
    pick.box.hidden = false;
  }

  function pickMove(e) {
    if (pick.el || fromBar(e)) return;
    const t = e.target instanceof Element ? e.target : null;
    if (t && t !== document.documentElement && t !== document.body) outline(t);
    else if (pick.box) pick.box.hidden = true;
  }

  function pickClick(e) {
    if (fromBar(e)) return;
    // The page must not react: this click only chooses what to check.
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type !== 'click' || pick.el) return;
    const t = e.target instanceof Element ? e.target : null;
    if (!t || t === document.documentElement || t === document.body) return;
    if (t === pick.first) return; // the other element, not the same one
    pick.el = t;
    outline(t);
    if (pick.first) showAlignPop(pick.first, t);
    else showPickPop(t);
    render();
  }

  function pickKeys(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (pick.el) {
      pick.el = null;
      pick.pop?.remove();
      pick.pop = null;
      render();
    } else if (pick.first) {
      pick.first = null;
      pick.firstBox?.remove();
      pick.firstBox = null;
      render();
    } else stopPick();
  }

  // The model (lib/replay-model.js) reads Figma's CSS and compares styles; loaded when first needed.
  let modelLoad = null;
  const loadModel = () => (modelLoad ||= import(chrome.runtime.getURL('lib/replay-model.js')).catch(() => null));

  function placePop(pop, target) {
    const r = target.getBoundingClientRect();
    const pw = pop.offsetWidth || 300;
    const ph = pop.offsetHeight || 190;
    const left = Math.min(window.innerWidth - pw - 12, Math.max(12, r.left));
    const below = r.bottom + 10 + ph < window.innerHeight;
    const topY = below ? r.bottom + 10 : Math.max(12, r.top - ph - 10);
    pop.style.left = `${Math.max(12, left)}px`;
    pop.style.top = `${Math.max(12, Math.min(topY, window.innerHeight - ph - 88))}px`;
  }

  function addedNote(ok) {
    checkNote = { text: ok ? 'Check added' : 'Not added', until: Date.now() + 2500 };
    setTimeout(() => els && render(), 2600);
  }

  function showPickPop(target) {
    pick.pop?.remove();
    const isField = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
    const shown = String(isField ? target.value : target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const pop = el('div', 'pickpop');
    pop.append(el('strong', '', 'Once the bug is fixed, this should…'));
    const opt = (value, title, extra) => {
      const l = el('label');
      const r = document.createElement('input');
      r.type = 'radio';
      r.name = 'bs-check';
      r.value = value;
      const body = el('span');
      body.append(el('span', '', title));
      if (extra) body.append(extra);
      l.append(r, body);
      return { l, r, body };
    };
    const vis = opt('element-visible', 'be visible');
    const input = document.createElement('input');
    input.type = 'text';
    input.value = shown;
    input.placeholder = 'Text it should show';
    const txt = opt('element-text', 'show this text', input);
    const design = opt('element-style', 'look like the design');
    const align = opt('element-align', 'line up with another element');
    (shown ? txt.r : vis.r).checked = true;
    input.addEventListener('focus', () => (txt.r.checked = true));

    // ---- look like the design: paste Figma's CSS, or type the values
    const panel = el('div', 'design');
    panel.hidden = true;
    const rows = new Map(); // prop -> { input, now }
    let model = null;
    let ctx = { fontSize: 16 };
    const paste = document.createElement('textarea');
    paste.placeholder = 'Paste CSS from Figma (Dev Mode → Code → CSS), or type the values below';
    paste.rows = 3;
    const ignoredNote = el('div', 'hint');
    const table = el('div', 'rows');
    function mark(row) {
      const want = row.input.value.trim();
      row.mark.textContent = '';
      row.mark.className = 'mark';
      if (!want || !model) return;
      const r = model.checkStyle(row.prop, row.now, want, ctx);
      row.mark.textContent = r.ok ? '✓' : '≠';
      row.mark.classList.add(r.ok ? 'same' : 'diff');
      row.mark.title = r.ok ? 'Already looks like this' : `Now ${r.found}: different from the design`;
    }
    function addRow(prop) {
      if (rows.has(prop)) return rows.get(prop);
      const read = model.readStyles(target, [prop]);
      const now = read?.values[prop] ?? '';
      const nowShown = model.checkStyle(prop, now, now, ctx).found;
      const line = el('div', 'srow');
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = 'design value';
      inp.setAttribute('aria-label', `${model.styleLabel(prop)}: design value`);
      const row = { prop, input: inp, now, nowShown, mark: el('span', 'mark') };
      inp.addEventListener('input', () => mark(row));
      const nowEl = el('span', 'now', nowShown);
      nowEl.title = `Now: ${nowShown}`;
      line.append(el('span', 'name', model.styleLabel(prop)), nowEl, inp, row.mark);
      table.append(line);
      rows.set(prop, row);
      return row;
    }
    paste.addEventListener('input', () => {
      if (!model) return;
      const { styles, ignored } = model.parseDesignCss(paste.value);
      for (const s of styles) {
        const row = addRow(s.prop);
        row.input.value = s.want;
        mark(row);
      }
      ignoredNote.textContent = ignored.length ? `Not checked (layout and pictures): ${ignored.join(', ')}` : '';
    });
    const head = el('div', 'srow head');
    head.append(el('span', 'name', ''), el('span', 'now', 'Now'), el('span', '', 'Design'), el('span', 'mark', ''));
    panel.append(paste, ignoredNote, head, table);
    design.body.append(panel);
    const showPanel = async () => {
      const on = design.r.checked;
      pop.classList.toggle('wide', on);
      panel.hidden = !on;
      if (on && !model) {
        model = await loadModel();
        if (!model) {
          panel.replaceChildren(el('div', 'hint', 'Design checks could not load on this page.'));
          return;
        }
        ctx = { fontSize: model.readStyles(target, ['font-size'])?.fontSize || 16 };
        for (const [p] of model.STYLE_PROPS) addRow(p);
      }
      placePop(pop, target);
      if (on) paste.focus();
    };
    for (const o of [vis, txt, design, align]) o.r.addEventListener('change', showPanel);

    const add = btn({ cls: 'primary', label: 'Add the check', text: 'Add check', onClick: () => {
      if (align.r.checked) return startSecondPick(target);
      if (design.r.checked) {
        const styles = [...rows.values()].filter((r) => r.input.value.trim()).map((r) => ({ prop: r.prop, want: r.input.value.trim(), was: r.nowShown }));
        if (!styles.length) return paste.focus();
        addedNote(globalThis.__bugsnapAddCheck?.(target, { kind: 'element-style', styles }));
        return stopPick();
      }
      const kind = txt.r.checked ? 'element-text' : 'element-visible';
      if (kind === 'element-text' && !input.value.trim()) return input.focus();
      addedNote(globalThis.__bugsnapAddCheck?.(target, { kind, text: input.value.trim() }));
      stopPick();
    } });
    const cancel = btn({ cls: '', label: 'Choose another element', text: 'Back', onClick: () => { pick.el = null; pick.pop?.remove(); pick.pop = null; render(); } });
    const row = el('div', 'row');
    row.append(cancel, add);
    pop.append(vis.l, txt.l, design.l, align.l, row);
    root.append(pop);
    pick.pop = pop;
    placePop(pop, target);
    // Enter adds the check, except in the pasted CSS (several lines).
    pop.addEventListener('keydown', (e) => e.key === 'Enter' && e.target !== paste && add.click());
  }

  // ---- line up with another element: pick the second one, then the rule
  function startSecondPick(first) {
    pick.pop?.remove();
    pick.pop = null;
    pick.first = first;
    pick.el = null;
    pick.firstBox?.remove();
    pick.firstBox = el('div', 'pickbox first');
    const r = first.getBoundingClientRect();
    Object.assign(pick.firstBox.style, { left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` });
    root.insertBefore(pick.firstBox, els.wrap);
    render();
  }

  async function showAlignPop(first, second) {
    pick.pop?.remove();
    const model = await loadModel();
    const pop = el('div', 'pickpop wide');
    if (!model) {
      pop.append(el('div', 'hint', 'Line-up checks could not load on this page.'));
      root.append(pop);
      pick.pop = pop;
      return placePop(pop, second);
    }
    const box = (n) => {
      const r = n.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    };
    const a = box(first);
    const b = box(second);
    pop.append(el('strong', '', 'These two should…'));
    const gapNow = (rule) => Math.round(model.checkAlign(rule, a, b, 0).found.match(/-?[\d.]+/)?.[0] || 0);
    const choices = [];
    for (const [rule, words] of Object.entries(model.ALIGN_RULES)) {
      const l = el('label');
      const r = document.createElement('input');
      r.type = 'radio';
      r.name = 'bs-align';
      r.value = rule;
      const body = el('span');
      body.append(el('span', '', words));
      let gap = null;
      if (rule.startsWith('gap-')) {
        gap = document.createElement('input');
        gap.type = 'number';
        gap.className = 'gapin';
        gap.value = String(gapNow(rule));
        gap.setAttribute('aria-label', 'Space in px, from the design');
        gap.addEventListener('focus', () => (r.checked = true));
        const wrap = el('span', 'gapwrap');
        wrap.append(gap, el('span', '', 'px'));
        body.append(wrap);
      }
      const now = el('span', 'nowline');
      const update = () => {
        const m = model.checkAlign(rule, a, b, gap ? Number(gap.value) : 0);
        now.textContent = `Now: ${m.found} ${m.ok ? '✓' : '≠'}`;
        now.className = `nowline ${m.ok ? 'same' : 'diff'}`;
      };
      gap?.addEventListener('input', update);
      update();
      body.append(now);
      l.append(r, body);
      choices.push({ r, gap, rule, words });
      pop.append(l);
    }
    choices[0].r.checked = true;
    const add = btn({ cls: 'primary', label: 'Add the check', text: 'Add check', onClick: () => {
      const c = choices.find((x) => x.r.checked);
      addedNote(globalThis.__bugsnapAddCheck?.(first, { kind: 'element-align', rule: c.rule, ruleText: c.words.toLowerCase(), value: c.gap ? Number(c.gap.value) || 0 : undefined, with: second }));
      stopPick();
    } });
    const back = btn({ cls: '', label: 'Choose another element', text: 'Back', onClick: () => { pick.el = null; pick.pop?.remove(); pick.pop = null; render(); } });
    const row = el('div', 'row');
    row.append(back, add);
    pop.append(row);
    root.append(pop);
    pick.pop = pop;
    placePop(pop, second);
    pop.addEventListener('keydown', (e) => e.key === 'Enter' && add.click());
  }

  // ---------------------------------------------------------------- drawing

  function drawBar(bar) {
    const sq = el('span', 'sq');
    bar.append(grip(), btn({ cls: 'iconbtn stop', label: 'Stop and save', kbd: 'Alt+Shift+X', html: sq, onClick: () => control('stop') }));
    els.clock = el('span', `clock${rec?.status === 'paused' ? ' paused' : ''}`, fmt(elapsedMs(rec)));
    bar.append(els.clock, el('span', 'sep'));
    const tools = [
      { tool: 'pen', label: 'Pen', iconName: 'pencil-simple' },
      { tool: 'arrow', label: 'Arrow', iconName: 'arrow-up-right' },
      { tool: 'box', label: 'Box', iconName: 'square' },
    ];
    for (const t of tools) {
      bar.append(btn({ cls: `iconbtn tool${draw.tool === t.tool ? ' on' : ''}`, label: t.label, iconName: t.iconName, onClick: () => { draw.tool = t.tool; render(); } }));
    }
    bar.append(el('span', 'sep'));
    for (const c of INKS) {
      const dot = el('i');
      dot.style.background = c.value;
      const b = btn({ cls: `swatch${draw.color === c.value ? ' on' : ''}`, label: c.name, html: dot, onClick: () => { draw.color = c.value; render(); } });
      b.style.color = c.value;
      bar.append(b);
    }
    bar.append(
      el('span', 'sep'),
      btn({ cls: 'iconbtn', label: 'Undo', kbd: 'Ctrl+Z', iconName: 'arrow-u-up-left', onClick: undoInk }),
      btn({ cls: 'iconbtn', label: 'Clear the drawing', iconName: 'trash', onClick: () => { draw.shapes = []; paint(); } }),
      btn({ cls: 'done', label: 'Stop drawing (clears it)', kbd: 'Esc', iconName: 'check', text: 'Done', onClick: () => stopDrawing() }),
    );
  }

  function startDrawing() {
    if (draw.on || !root) return;
    draw.on = true;
    if (!draw.canvas) {
      draw.canvas = document.createElement('canvas');
      draw.canvas.className = 'ink';
      draw.canvas.addEventListener('pointerdown', inkDown);
      draw.canvas.addEventListener('pointermove', inkMove);
      draw.canvas.addEventListener('pointerup', inkUp);
      draw.canvas.addEventListener('pointercancel', inkUp);
      draw.ctx = draw.canvas.getContext('2d');
    }
    // Under the pill (same stacking level, earlier in the tree), over everything on the page.
    root.insertBefore(draw.canvas, els.wrap);
    draw.canvas.classList.remove('off');
    sizeInk();
    window.addEventListener('resize', sizeInk);
    window.addEventListener('scroll', paint, { passive: true });
    window.addEventListener('keydown', inkKeys, true);
    render();
  }

  /** Leave drawing mode; the ink fades away (or goes at once when the pill is removed). */
  function stopDrawing(immediate = false) {
    if (!draw.on) return;
    draw.on = false;
    draw.current = null;
    window.removeEventListener('resize', sizeInk);
    window.removeEventListener('scroll', paint);
    window.removeEventListener('keydown', inkKeys, true);
    const c = draw.canvas;
    const clear = () => {
      if (draw.on) return; // drawing again before the fade ended
      draw.shapes = [];
      c?.remove();
    };
    if (immediate || !c) clear();
    else {
      c.classList.add('off');
      setTimeout(clear, 260);
    }
    if (!immediate) render();
  }

  function inkKeys(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stopDrawing();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.stopPropagation();
      undoInk();
    }
  }

  function undoInk() {
    draw.shapes.pop();
    paint();
  }

  function sizeInk() {
    const c = draw.canvas;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(window.innerWidth * dpr);
    c.height = Math.round(window.innerHeight * dpr);
    paint();
  }

  const pagePoint = (e) => ({ x: e.clientX + window.scrollX, y: e.clientY + window.scrollY });

  function inkDown(e) {
    if (e.button > 0) return;
    e.preventDefault();
    draw.canvas.setPointerCapture(e.pointerId);
    const p = pagePoint(e);
    draw.current = { tool: draw.tool, color: draw.color, points: [p, p] };
    paint();
  }

  function inkMove(e) {
    if (!draw.current) return;
    const p = pagePoint(e);
    if (draw.current.tool === 'pen') draw.current.points.push(p);
    else draw.current.points[1] = p;
    paint();
  }

  function inkUp() {
    const s = draw.current;
    draw.current = null;
    if (!s) return;
    const [a, b] = [s.points[0], s.points[s.points.length - 1]];
    // A tap with the arrow or box tool draws nothing; a pen tap leaves a dot.
    if (s.tool === 'pen' || Math.hypot(b.x - a.x, b.y - a.y) > 6) draw.shapes.push(s);
    paint();
  }

  function paint() {
    const { canvas: c, ctx } = draw;
    if (!c || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(dpr, 0, 0, dpr, -window.scrollX * dpr, -window.scrollY * dpr);
    for (const s of draw.current ? [...draw.shapes, draw.current] : draw.shapes) paintShape(ctx, s);
  }

  function paintShape(ctx, s) {
    const pts = s.points;
    const a = pts[0];
    const b = pts[pts.length - 1];
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // A thin dark edge keeps the ink readable on light and dark pages.
    for (const pass of [0, 1]) {
      ctx.strokeStyle = pass ? s.color : 'rgb(0 0 0 / .35)';
      ctx.lineWidth = pass ? 4 : 7;
      ctx.beginPath();
      if (s.tool === 'pen') {
        ctx.moveTo(a.x, a.y);
        for (let i = 1; i < pts.length - 1; i++) {
          const m = { x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2 };
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, m.x, m.y);
        }
        ctx.lineTo(b.x, b.y);
      } else if (s.tool === 'box') {
        const x = Math.min(a.x, b.x);
        const y = Math.min(a.y, b.y);
        ctx.roundRect(x, y, Math.abs(b.x - a.x), Math.abs(b.y - a.y), 6);
      } else {
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        const head = Math.min(22, Math.max(12, Math.hypot(b.x - a.x, b.y - a.y) / 3));
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.moveTo(b.x - head * Math.cos(ang - 0.45), b.y - head * Math.sin(ang - 0.45));
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(b.x - head * Math.cos(ang + 0.45), b.y - head * Math.sin(ang + 0.45));
      }
      ctx.stroke();
    }
  }

  function enableDrag(handle) {
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const start = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
      const move = (ev) => {
        const maxX = window.innerWidth / 2 - 120;
        offset.x = Math.max(-maxX, Math.min(maxX, start.ox + ev.clientX - start.x));
        offset.y = Math.max(-(window.innerHeight - 90), Math.min(16, start.oy + ev.clientY - start.y));
        applyOffset();
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        chrome.storage.local.set({ overlayOffset: offset }).catch(() => {});
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up, { once: true });
      handle.addEventListener('pointercancel', up, { once: true });
    });
  }

  // Area recording: a red outline just outside the recorded area (so it is never in the video).
  let areaHost = null;
  function syncArea() {
    const c = rec?.crop;
    const show = !retired && c && rec.mode === 'tab' && rec.tabId === myTabId && ['countdown', 'recording', 'paused'].includes(rec.status);
    if (!show) {
      areaHost?.remove();
      areaHost = null;
      return;
    }
    if (!areaHost || !areaHost.isConnected) {
      areaHost = document.createElement('div');
      areaHost.id = 'screenrec-area-host';
      const r = areaHost.attachShadow({ mode: 'closed' });
      r.innerHTML = '<style>:host{all:initial}div{position:fixed;z-index:2147483646;pointer-events:none;border:2px dashed #ff4747;border-radius:6px;box-shadow:0 0 0 1px rgb(255 255 255 / .6)}</style><div></div>';
      areaHost.frame = r.querySelector('div');
      (document.body || document.documentElement).append(areaHost);
    }
    // 4 px of air keeps the dashes clear of the crop, even after rounding to device pixels.
    Object.assign(areaHost.frame.style, { left: `${c.x - 6}px`, top: `${c.y - 6}px`, width: `${c.w + 12}px`, height: `${c.h + 12}px`, opacity: rec.status === 'paused' ? '.5' : '1' });
  }

  function render() {
    syncArea();
    if (retired || !visibleFor(rec)) return destroy(false);
    if (!host || !host.isConnected) build();
    clearInterval(tick);
    renderBar();
    if (rec?.status === 'countdown') {
      tick = setInterval(() => {
        if (!rec || rec.status !== 'countdown') return;
        const left = Math.max(1, Math.ceil((rec.countdownEndsAt - Date.now()) / 1000));
        // Remove the pill just before capture starts so the countdown is never in the video.
        if (rec.countdownEndsAt - Date.now() <= 0) return destroy();
        if (els?.num && els.num.textContent !== String(left)) {
          const n = el('span', 'num', String(left));
          els.num.replaceWith(n);
          els.num = n;
        }
      }, 100);
    } else if (rec?.status === 'recording') {
      tick = setInterval(() => {
        // Written only when the shown second changes (the page's own observers see every write).
        const text = fmt(elapsedMs(rec));
        if (els?.clock && els.clock.textContent !== text) els.clock.textContent = text;
      }, 250);
    } else if (toast || saved) {
      tick = setInterval(() => {
        if (toast && toast.until <= Date.now()) {
          toast = null;
          render();
        } else if (saved && saved.until <= Date.now() && !savedHover) {
          saved = null;
          render();
        }
      }, 400);
    }
  }

  /** Which tab this is: content.js asks the background once, and only while a recording exists. */
  async function learnTab() {
    if (myTabId === null && globalThis.__bugsnapWhoAmI) myTabId = await globalThis.__bugsnapWhoAmI();
  }

  async function init() {
    try {
      const [session, stored] = await Promise.all([
        chrome.storage.session.get('rec').catch(() => null),
        chrome.storage.local.get('overlayOffset'),
      ]);
      if (session) {
        rec = session.rec || null;
        if (rec) await learnTab();
      } else {
        // Session state not readable here yet: ask the background.
        const hello = await chrome.runtime.sendMessage({ type: 'content:hello' });
        myTabId = hello?.result?.tabId ?? null;
        rec = hello?.result?.rec || null;
      }
      if (stored.overlayOffset) offset = stored.overlayOffset;
      render();
    } catch {
      /* extension reloaded or unavailable */
    }
  }

  function onStorage(changes, area) {
    if (retired) return;
    // A recording that failed to start: say why where the user is looking.
    const forMe = rec ? rec.mode === 'desktop' || rec.tabId === myTabId : document.hasFocus();
    if (area === 'local' && changes.lastError?.newValue && document.visibilityState === 'visible' && forMe) {
      toast = { message: changes.lastError.newValue.message, until: Date.now() + 7000 };
    }
    // Recording saved: offer the link right here instead of opening a new tab.
    const fresh = changes.lastResult?.newValue;
    if (area === 'local' && fresh && !fresh.dialog && fresh.id !== changes.lastResult?.oldValue?.id && rec && forMe && (rec.mode === 'tab' || document.visibilityState === 'visible')) {
      saved = { entry: fresh, until: Date.now() + 10000, copied: false };
    }
    if (area === 'session' && changes.rec) {
      const next = changes.rec.newValue || null;
      if (!next || next.status === 'countdown') collapsed = false;
      rec = next;
      // A recording is starting: learn which tab this is, then draw again.
      if (rec && myTabId === null) learnTab().then(() => !retired && render());
    } else if (!(area === 'local' && (changes.lastError || changes.lastResult))) {
      return;
    }
    render();
  }
  chrome.storage.onChanged.addListener(onStorage);

  // The BugSnap player and Recordings page (on the configured server only) can ask the
  // extension to open a screenshot in the editor. Your own public share player (its address comes
  // from your server) can also capture frames. Anything else posting this is ignored.
  window.addEventListener('message', async (e) => {
    if (retired || e.source !== window || e.data?.source !== 'bugsnap-page') return;
    try {
      const { settings } = await chrome.storage.local.get('settings');
      const serverOrigin = new URL(settings?.serverUrl || 'http://localhost:4800').origin;
      if (location.origin !== serverOrigin) {
        const reply = await chrome.runtime.sendMessage({ type: 'player:origin' });
        if (!reply?.result || location.origin !== reply.result) return;
        // Your share player: it may find out the extension is here, capture frames and open the editor.
        if (e.data.type === 'ping') return window.postMessage({ source: 'bugsnap-ext', type: 'pong', owner: true }, location.origin);
        if (e.data.type === 'frame') {
          const r = await chrome.runtime.sendMessage({ type: 'frame:capture', id: e.data.id, at: e.data.at, pageUrl: e.data.pageUrl });
          return window.postMessage({ source: 'bugsnap-ext', type: 'frame-done', req: e.data.req, ...(r?.ok ? { result: r.result } : { error: r?.error || 'The extension did not answer.' }) }, location.origin);
        }
        if (e.data.type === 'annotate') {
          await chrome.runtime.sendMessage({ type: 'snap:edit', id: String(e.data.id || '') });
          window.postMessage({ source: 'bugsnap-ext', type: 'annotate-ack', id: e.data.id }, location.origin);
        }
        return;
      }
      if (e.data.type === 'ping') return window.postMessage({ source: 'bugsnap-ext', type: 'pong', replay: true }, location.origin);
      if (e.data.type === 'replay') {
        const r = await chrome.runtime.sendMessage({ type: 'replay:open', recordingId: e.data.id, test: e.data.test, issues: e.data.issues, title: e.data.title });
        return window.postMessage({ source: 'bugsnap-ext', type: 'replay-ack', req: e.data.req, ...(r?.ok ? {} : { error: r?.error || 'The extension did not answer.' }) }, location.origin);
      }
      if (e.data.type === 'theme' && ['light', 'dark', 'system'].includes(e.data.theme)) return chrome.storage.local.set({ theme: e.data.theme });
      if (e.data.type === 'annotate') {
        await chrome.runtime.sendMessage({ type: 'snap:edit', id: String(e.data.id || '') });
        window.postMessage({ source: 'bugsnap-ext', type: 'annotate-ack', id: e.data.id }, location.origin);
      }
    } catch {
      /* extension reloaded */
    }
  });

  // Light/dark: the BugSnap pages on the server follow the extension's choice (and set it).
  (async () => {
    try {
      const { settings, theme } = await chrome.storage.local.get(['settings', 'theme']);
      if (location.origin !== new URL(settings?.serverUrl || 'http://localhost:4800').origin) return;
      const tell = (t) => t && window.postMessage({ source: 'bugsnap-ext', type: 'theme', theme: t }, location.origin);
      tell(theme);
      chrome.storage.onChanged.addListener((c, area) => area === 'local' && c.theme && !retired && tell(c.theme.newValue));
    } catch {
      /* extension reloaded */
    }
  })();

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
