// Isolated-world content script.
// 1. Relays console and network events from page-hook.js to the background.
// 2. Records user actions (clicks, typing, selections, key presses) as readable sentences.
// Nothing is sent unless THIS tab is part of an active, unpaused recording.
(() => {
  // After an extension reload/update a fresh copy is injected next to the orphaned one.
  // The new copy tells the old one to remove its listeners, then takes over.
  const REPLACED = '__screenrec_content_replaced__';
  window.dispatchEvent(new CustomEvent(REPLACED));
  const ac = new AbortController();
  const on = (target, type, fn, capture = false) => target.addEventListener(type, fn, { capture, signal: ac.signal });
  window.addEventListener(REPLACED, () => teardown(), { once: true, signal: ac.signal });

  const PAGE_SOURCE = '__screenrec_page__';
  const CONTROL = '__screenrec_ext__';
  const OVERLAY_HOST = 'screenrec-overlay-host';
  const FLUSH_MS = 250;
  const MAX_BATCH = 50;
  const MAX_EARLY = 500;
  const CONSOLE_PER_SECOND = 100;

  let myTabId = null;
  let rec = null;
  let ready = false; // false until the background says which tab this is
  let active = false;
  let early = []; // events from page load, held until we know whether this tab is recorded

  // A tab recording also covers tabs the recorded tab opened (background.js adds them to extraTabs).
  const isMine = (r) => !!r && (r.mode === 'desktop' || r.tabId === myTabId || (myTabId !== null && (r.extraTabs || []).includes(myTabId)));

  function applyState(next) {
    rec = next;
    const was = active;
    active = !!rec && rec.status === 'recording' && isMine(rec);
    if (was && !active) flush();
    // Only the recorded tab(s) keep page-hook.js posting; every other page goes quiet.
    const hookOn = isMine(rec) && ['countdown', 'recording', 'paused'].includes(rec.status);
    window.postMessage({ source: CONTROL, cmd: hookOn ? 'enable' : 'disable' }, '*');
  }

  function safeSend(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch {
      teardown(); // extension context is gone (reloaded or removed)
      return Promise.resolve(null);
    }
  }

  // Which tab this page is in: asked of the background only while a recording exists (asking on
  // every page load woke it for every page). overlay.js, in this same world, shares the answer.
  let asked = null;
  function whoAmI() {
    asked ||= safeSend({ type: 'content:hello' }).then((reply) => {
      if (!reply) asked = null; // try again next time
      else myTabId = reply.result?.tabId ?? null;
      return myTabId;
    });
    return asked;
  }
  globalThis.__bugsnapWhoAmI = whoAmI;

  (async () => {
    let current = null;
    try {
      current = (await chrome.storage.session.get('rec')).rec || null;
    } catch {
      // Not readable here yet (the background has not started this session): ask it instead.
      const reply = await safeSend({ type: 'content:hello' });
      if (!reply) return;
      myTabId = reply.result?.tabId ?? null;
      asked = Promise.resolve(myTabId);
      current = reply.result?.rec || null;
    }
    if (current && myTabId === null) await whoAmI();
    ready = true;
    // A state change that landed while this was in flight is newer.
    applyState(latestWhileWaiting !== undefined ? latestWhileWaiting : current);
    const held = early;
    early = [];
    if (active) held.forEach(send);
  })();

  let latestWhileWaiting;
  let latest = null; // newest recording state seen
  const onStorage = (changes, area) => {
    if (area !== 'session' || !changes.rec) return;
    latest = changes.rec.newValue || null;
    if (!ready) latestWhileWaiting = latest;
    // A recording is starting and this page has not asked which tab it is yet: ask now.
    else if (latest && myTabId === null) whoAmI().then(() => applyState(latest));
    else applyState(latest);
  };
  chrome.storage.onChanged.addListener(onStorage);

  // ---- Batched delivery ----
  let queue = [];
  let flushTimer = null;
  let consoleWindowStart = 0;
  let consoleInWindow = 0;
  let consoleDropped = 0;

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (consoleDropped) {
      queue.push({ type: 'console', level: 'warn', ts: Date.now(), url: location.href, message: `${consoleDropped} console messages were not recorded (more than ${CONSOLE_PER_SECOND} per second)` });
      consoleDropped = 0;
    }
    if (!queue.length) return;
    const events = queue;
    queue = [];
    safeSend({ type: 'page:events', events });
  }

  function send(event) {
    if (!ready) {
      if (early.length < MAX_EARLY) early.push({ ...event, url: location.href });
      return;
    }
    if (!active) return;
    if (event.type === 'console') {
      const now = Date.now();
      if (now - consoleWindowStart > 1000) {
        consoleWindowStart = now;
        consoleInWindow = 0;
      }
      if (++consoleInWindow > CONSOLE_PER_SECOND) {
        consoleDropped++;
        return;
      }
    }
    queue.push({ url: location.href, ...event });
    // User actions go out promptly (a click may navigate away); logs are batched.
    if (event.type === 'action' || queue.length >= MAX_BATCH) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
  }

  function teardown() {
    ac.abort();
    clearTimeout(flushTimer);
    active = false;
    try {
      chrome.storage.onChanged.removeListener(onStorage);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      /* context already invalid */
    }
  }

  on(window, 'pagehide', flush);

  const fromOverlay = (e) => e.target instanceof Element && e.target.id === OVERLAY_HOST;
  /**
   * The element the event really happened on. Inside a web component (shadow DOM) the page only
   * sees the component itself as e.target; the composed path starts at the element inside it.
   */
  const realTarget = (e) => {
    const first = e.composedPath ? e.composedPath()[0] : null;
    if (first instanceof Element) return first;
    return e.target instanceof Element ? e.target : null;
  };
  /** The components el is inside, outermost first, as CSS paths (each within the one before). */
  function shadowHosts(el) {
    const hosts = [];
    for (let root = el.getRootNode(), i = 0; root instanceof ShadowRoot && i < 8; root = root.host.getRootNode(), i++) {
      // A component's tag is usually unique on the page (<buy-box>): that is steadier than a path.
      const tag = root.host.tagName.toLowerCase();
      const outer = root.host.getRootNode();
      hosts.unshift(outer.querySelectorAll(tag).length === 1 ? tag : cssPath(root.host));
    }
    return hosts;
  }

  // ---- Relay from the page world ----
  on(window, 'message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== PAGE_SOURCE) return;
    const { kind, data, ts } = e.data;
    if ((kind !== 'console' && kind !== 'network') || !data || typeof data !== 'object') return;
    // type and ts are set AFTER the page-supplied fields so a page cannot forge user steps.
    send({ ...data, type: kind, ts: typeof ts === 'number' ? ts : Date.now() });
  });

  // ---- Element description ----
  const clean = (s, max = 60) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };

  const INTERACTIVE =
    'a[href],button,input,select,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox],[role=treeitem],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';

  function isPrivate(el) {
    return !!el.closest('[data-private],[data-screenrec-mask]');
  }

  function isSecretInput(el) {
    if (!(el instanceof HTMLInputElement)) return false;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (el.type === 'password' || ac.startsWith('cc-') || ac === 'one-time-code' || ac.includes('password')) return true;
    // Fields named like secrets or payment details, even without the right autocomplete hint.
    const hint = `${el.name} ${el.id} ${el.getAttribute('aria-label') || ''} ${el.placeholder || ''}`;
    return /passw|secret|token|api.?key|otp|one.?time|verification.?code|pin\b|cvv|cvc|card.?num|cc.?num|iban|ssn|social.?security|tax.?id/i.test(hint);
  }

  // innerText respects CSS (hidden text is skipped); textContent is the fallback.
  // Big containers (a click on empty space can land on <body>) skip innerText: it lays out the
  // whole page and returns all of its text, of which only ~60 characters are kept.
  const textOf = (el) => {
    if (!el) return '';
    if (el.childElementCount > 20) return (el.textContent || '').slice(0, 300);
    return el.innerText || el.textContent || '';
  };

  // A <label> that wraps its control: its text without the control's own (a dropdown's options).
  const labelText = (label) => {
    if (!label.querySelector('input,select,textarea,button')) return textOf(label);
    const copy = label.cloneNode(true);
    copy.querySelectorAll('input,select,textarea,button').forEach((n) => n.remove());
    return copy.textContent || '';
  };

  function accessibleName(el, max = 60) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return clean(aria, max);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => textOf(document.getElementById(id)))
        .join(' ');
      if (text.trim()) return clean(text, max);
    }
    if (el.labels && el.labels.length) {
      const text = labelText(el.labels[0]);
      if (text && text.trim()) return clean(text, max);
    }
    if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type) && el.value) return clean(el.value, max);
    if (el instanceof HTMLImageElement && el.alt) return clean(el.alt, max);
    const isField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
    if (!isField) {
      const text = textOf(el);
      if (text.trim()) return clean(text, max);
    }
    const fallback =
      el.getAttribute('title') ||
      el.getAttribute('placeholder') ||
      el.querySelector?.('img[alt]')?.getAttribute('alt') ||
      el.querySelector?.('svg title')?.textContent ||
      el.getAttribute('name') ||
      (el.id && !/\d{3,}/.test(el.id) ? el.id.replace(/[-_]+/g, ' ') : '');
    return clean(fallback, max);
  }

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'dropdown';
    if (tag === 'textarea') return 'field';
    if (tag === 'img') return 'image';
    if (tag === 'label') return 'label';
    if (tag === 'input') {
      const type = (el.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'file') return 'file picker';
      return 'field';
    }
    if (el.isContentEditable) return 'editor';
    return 'element';
  }

  const ROLE_NOUN = {
    link: 'link',
    button: 'button',
    tab: 'tab',
    checkbox: 'checkbox',
    radio: 'option',
    switch: 'switch',
    option: 'option',
    menuitem: 'menu item',
    menuitemcheckbox: 'menu item',
    menuitemradio: 'menu item',
    treeitem: 'item',
    combobox: 'dropdown',
    dropdown: 'dropdown',
    field: 'field',
    editor: 'editor',
    image: 'image',
    label: 'label',
    slider: 'slider',
    'file picker': 'file picker',
  };

  function cssPath(el) {
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 4; depth++) {
      if (node.id && !/\d{3,}/.test(node.id)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.tagName.toLowerCase();
      const testId = node.getAttribute('data-testid') || node.getAttribute('data-test');
      if (testId) {
        parts.unshift(`${part}[data-testid="${testId}"]`);
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  }

  // ---- How to find the element again (replaying the steps, Playwright tests) ----
  // Several ways, strongest first. Ids that change on every page load (React useId, chart
  // libraries, long numbers or hashes) are left out: they would not match next time.
  const AUTO_ID = /\d{3,}|^:|^(radix|headlessui|mui|react-select|downshift|rc[-_]|ember|ext-gen|yui_)|[a-f0-9]{8,}|[A-Za-z0-9]{20,}/i;
  const stableId = (el) => (el.id && el.id.length < 80 && !AUTO_ID.test(el.id) ? el.id : '');
  const ARIA_ROLE = { link: 'link', button: 'button', checkbox: 'checkbox', radio: 'radio', switch: 'switch', tab: 'tab', option: 'option', menuitem: 'menuitem', menuitemcheckbox: 'menuitemcheckbox', menuitemradio: 'menuitemradio', treeitem: 'treeitem', combobox: 'combobox', dropdown: 'combobox', field: 'textbox', editor: 'textbox', slider: 'slider', image: 'img', listbox: 'listbox', textbox: 'textbox', searchbox: 'searchbox' };
  const TEST_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'];
  const upTo = (s, max = 120) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? { text: t.slice(0, max), partial: true } : { text: t, partial: false };
  };

  // ---- Telling apart elements that look the same (replay-page.js has the same rules) ----
  /** Elements with the same tag and name as el, in page order (el among them). */
  function samePeers(el, name) {
    const want = String(name).toLowerCase();
    const all = document.querySelectorAll(el.tagName);
    const out = [];
    for (let i = 0; i < all.length && i < 3000; i++) {
      const x = all[i];
      if (x === el || accessibleName(x, 1000).toLowerCase() === want) out.push(x);
    }
    return out;
  }
  /**
   * What names the card el sits in: the largest ancestor holding none of its look-alikes, then
   * its heading, or else its first line of text other than el's own ("Python Interview Crash Course").
   */
  function cardContext(el, name, peers) {
    let card = null;
    for (let n = el.parentElement, i = 0; n && n !== document.body && n !== document.documentElement && i < 12; n = n.parentElement, i++) {
      if (peers.some((p) => p !== el && n.contains(p))) break;
      card = n;
    }
    if (!card) return '';
    const own = String(name).replace(/\s+/g, ' ').trim().toLowerCase();
    const heading = [...card.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]')].find((h) => !h.contains(el) && !el.contains(h) && (h.textContent || '').trim());
    const line = heading
      ? (heading.innerText || heading.textContent || '').replace(/\s+/g, ' ').trim()
      : String(card.innerText || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l.length > 1 && l.toLowerCase() !== own) || '';
    return line.slice(0, 120);
  }

  function targetOf(el, e) {
    const t = { tag: el.tagName.toLowerCase(), css: cssPath(el) };
    // Inside web components: the replay looks inside these, in order.
    const hosts = shadowHosts(el);
    if (hosts.length) t.shadow = hosts;
    // Inside a frame (an embedded form or widget): which one, so a replay runs the step there.
    if (window.top !== window) {
      t.frame = { url: location.href.split('#')[0].slice(0, 500) };
      if (window.name) t.frame.name = window.name.slice(0, 100);
    }
    const type = el.getAttribute('type');
    if (type) t.type = type.toLowerCase();
    for (const attr of TEST_ATTRS) {
      const v = el.getAttribute(attr);
      if (v) {
        t.testId = { attr, value: v.slice(0, 120) };
        break;
      }
    }
    const id = stableId(el);
    if (id) t.id = id;
    const ariaRole = ARIA_ROLE[roleOf(el)];
    if (ariaRole) t.ariaRole = el instanceof HTMLSelectElement && el.multiple ? 'listbox' : ariaRole;
    if (el.getAttribute('name')) t.nameAttr = el.getAttribute('name').slice(0, 120);
    if (!isPrivate(el)) {
      const n = upTo(accessibleName(el, 1000));
      if (n.text) {
        t.name = n.text;
        if (n.partial) t.namePartial = true;
      }
      if (el.labels && el.labels.length) {
        const l = upTo(labelText(el.labels[0]));
        if (l.text && !l.partial) t.label = l.text;
      }
      if (el.getAttribute('placeholder')) t.placeholder = el.getAttribute('placeholder').slice(0, 120);
      const isField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
      if (!isField && el.childElementCount <= 20) {
        const x = upTo(el.innerText || el.textContent);
        if (x.text && !x.partial) t.text = x.text;
      }
      // Where a link goes: tells apart several "Resume Learning" links on one page.
      const link = el.closest('a[href]');
      if (link) {
        try {
          const u = new URL(link.href, location.href);
          if (/^https?:$/.test(u.protocol) && !(u.pathname === location.pathname && u.hash && !u.search)) t.href = (u.origin === location.origin ? u.pathname + u.search + u.hash : u.href).slice(0, 500);
        } catch {
          /* not a usable address */
        }
      }
      // No name (an icon-only ⋯ button): its classes are what tell it from other elements.
      const cls = typeof el.className === 'string' ? el.className.replace(/\s+/g, ' ').trim() : el.getAttribute('class') || '';
      if (!t.name && cls) t.cls = cls.slice(0, 200);
      // Several elements look the same (one button per card): which card, and which one in order.
      if (t.name || t.cls) {
        try {
          const peers = t.name ? samePeers(el, t.name) : [...document.getElementsByTagName(el.tagName)].filter((x) => x === el || (x.getAttribute('class') || '').replace(/\s+/g, ' ').trim() === cls).slice(0, 3000);
          if (peers.length > 1) {
            t.nth = peers.indexOf(el) + 1;
            t.of = peers.length;
            const c = cardContext(el, t.name || '', peers);
            if (c) t.context = c;
          }
        } catch {
          /* context is a bonus */
        }
      }
    }
    // In a scrolled list (long lists only keep what is on screen in the page): where it was.
    try {
      for (let n = el.parentElement, i = 0; n && n !== document.body && n !== document.documentElement && i < 15; n = n.parentElement, i++) {
        if (n.scrollHeight > n.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(n).overflowY)) {
          t.scroller = { css: cssPath(n), top: Math.round(n.scrollTop) };
          break;
        }
      }
      if (window.scrollY > 0) t.pageY = Math.round(window.scrollY);
    } catch {
      /* a bonus */
    }
    const r = el.getBoundingClientRect();
    t.rect = { w: Math.round(r.width), h: Math.round(r.height) };
    // Where inside the element the click landed (0..1), so a replay clicks the same spot.
    if (e && r.width > 0 && r.height > 0) {
      const clamp = (v) => Math.min(1, Math.max(0, Math.round(v * 1000) / 1000));
      t.fx = clamp((e.clientX - r.left) / r.width);
      t.fy = clamp((e.clientY - r.top) / r.height);
    }
    return t;
  }

  function describe(el) {
    const role = roleOf(el);
    const name = accessibleName(el);
    return { role, name, noun: ROLE_NOUN[role] || 'element', selector: cssPath(el), tag: el.tagName.toLowerCase() };
  }

  const quoted = (name) => (name ? `"${name}"` : '');

  // Last recorded click or Enter, used to drop the redundant "Submits the form" step.
  let lastTrigger = { el: null, ts: 0 };

  function action(kind, el, text, extra = {}, e = null) {
    if (kind === 'click' || kind === 'key') lastTrigger = { el, ts: Date.now() };
    const d = describe(el);
    let target;
    try {
      target = targetOf(el, e);
    } catch {
      target = undefined;
    }
    send({ type: 'action', action: kind, ts: Date.now(), text, role: d.role, name: d.name, selector: d.selector, target, ...extra });
  }

  // ---- Clicks ----
  /**
   * A click on a bare icon (an <svg> path, an <i>, an unlabeled image) in a <div> the page made
   * clickable: record the clickable thing, not the drawing. That is the outermost element of the
   * "pointer" area around it, within a few levels. Elements with their own name stay as they are.
   */
  function clickableAround(target) {
    let el = target;
    // Inside an <svg>: the <svg> itself.
    if (el instanceof SVGElement && el.ownerSVGElement) el = el.closest('svg') || el;
    const bare = (x) => !accessibleName(x, 80) && (x instanceof SVGElement || ['I', 'IMG', 'SPAN', 'EM', 'USE'].includes(x.tagName));
    if (!bare(el)) return el;
    let best = el;
    let node = el;
    for (let i = 0; i < 6 && node.parentElement && node.parentElement !== document.body; i++) {
      const parent = node.parentElement;
      if (getComputedStyle(parent).cursor !== 'pointer') break;
      if (accessibleName(parent, 80)) {
        // "✏️ Edit": the icon's own clickable label. But a clickable card around a ⋯ button that
        // was already found is not the ⋯ button.
        if (best === el) best = parent;
        break;
      }
      best = parent;
      node = parent;
    }
    return best;
  }

  // ---- Hover menus ----
  // Items that only show while a menu is hovered: remember what the mouse was on, so a click on
  // such an item records the menu to hover first.
  let hoverTrail = []; // [{ el, ts }] newest last
  on(
    document,
    'mouseover',
    (e) => {
      if (!active || !e.isTrusted || !(e.target instanceof Element) || fromOverlay(e)) return;
      const el = realTarget(e).closest(INTERACTIVE) || realTarget(e);
      if (hoverTrail.at(-1)?.el === el) return;
      hoverTrail.push({ el, ts: Date.now() });
      if (hoverTrail.length > 30) hoverTrail = hoverTrail.slice(-30);
    },
    { capture: true, passive: true },
  );
  const MENU = '[role=menu],[role=menubar],[role=listbox],[role=tree],nav,ul,ol,[class*=menu i],[class*=dropdown i],[class*=popover i],[class*=submenu i]';
  /**
   * The menu trigger that revealed el. Going back through what the mouse was on: moves inside el's
   * menu (or onto el's ancestors) are skipped; the first thing outside is the candidate. It counts
   * only when el is in its menu: right next to it in the page (li > button + ul), or the menu it
   * names with aria-controls. Hovered within the last 10 s.
   */
  function hoverTriggerFor(el) {
    const now = Date.now();
    const menu = el.closest(MENU);
    for (let i = hoverTrail.length - 1; i >= 0; i--) {
      const { el: h, ts } = hoverTrail[i];
      if (now - ts > 10000 || !h.isConnected) return null;
      if (h === el || el.contains(h) || h.contains(el) || (menu && menu.contains(h))) continue;
      const controls = h.getAttribute('aria-controls');
      const named = controls && controls.split(/\s+/).some((id) => document.getElementById(id)?.contains(el));
      const parent = h.parentElement;
      const nextTo = menu && parent && parent !== document.body && parent.contains(menu) && !menu.contains(h);
      return named || nextTo ? h : null;
    }
    return null;
  }

  /** "Clicks an icon in "Row B"" for something with no name (an icon-only ⋯ button). */
  function unnamedClick(el, d) {
    const what = el.matches('svg,img,i') || el.querySelector?.('svg,img,i') ? 'an icon' : `a ${d.tag}`;
    let where = '';
    try {
      const cls = (el.getAttribute('class') || '').replace(/\s+/g, ' ').trim();
      if (cls && !isPrivate(el)) {
        const peers = [...document.getElementsByTagName(el.tagName)].filter((x) => x === el || (x.getAttribute('class') || '').replace(/\s+/g, ' ').trim() === cls).slice(0, 3000);
        if (peers.length > 1) where = cardContext(el, '', peers);
      }
    } catch {
      /* the sentence is a bonus */
    }
    return where ? `Clicks ${what} in ${quoted(clean(where, 60))}` : `Clicks ${what} on the page`;
  }

  // A real double-click (edit a cell, open a file) is its own step. On buttons and links a second
  // click is usually impatience, so it stays one click there (replay-model.js merges those).
  on(
    document,
    'dblclick',
    (e) => {
      if (!active || !e.isTrusted || fromOverlay(e)) return;
      const target = realTarget(e);
      if (!target) return;
      const el = target.closest(INTERACTIVE) || clickableAround(target);
      const d = describe(el);
      if (['button', 'link', 'checkbox', 'radio', 'switch'].includes(d.role)) return;
      const name = isPrivate(el) ? '' : d.name;
      action('dblclick', el, name ? `Double-clicks on ${quoted(clean(name, 60))}` : `Double-clicks on the page (${d.tag})`, { x: e.clientX, y: e.clientY }, e);
    },
    true,
  );

  const TEXT_INPUT_TYPES = new Set(['text', 'email', 'search', 'url', 'tel', 'number', 'password', 'date', 'datetime-local', 'month', 'time', 'week', '']);

  on(
    document,
    'click',
    (e) => {
      if (!active || !e.isTrusted || fromOverlay(e)) return;
      const target = realTarget(e);
      if (!target) return;
      const el = target.closest(INTERACTIVE) || clickableAround(target);
      // Focusing a text field is noise; the typing itself is recorded on change.
      if ((el instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(el.type)) || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return;
      // A click on a <label> also fires a click on its control; record the control only.
      if (el.tagName === 'LABEL' && el.control) return;
      // Clicking into a text editor only puts the cursor there; the typing is recorded.
      if (editorOf(target)) return;

      const d = describe(el);
      const name = isPrivate(el) ? '' : d.name;
      let text;
      if (d.role === 'checkbox' || d.role === 'switch') {
        const checked = el instanceof HTMLInputElement ? el.checked : el.getAttribute('aria-checked') === 'true';
        text = `${checked ? 'Checks' : 'Unchecks'} the ${quoted(name)} ${d.noun}`.replace(/\s+/g, ' ');
      } else if (d.role === 'radio' || d.role === 'option' || d.role === 'menuitemradio') {
        text = `Selects the ${quoted(name)} option`;
      } else if (d.role === 'tab') {
        text = `Opens the ${quoted(name)} tab`;
      } else if (d.role.startsWith('menuitem')) {
        text = `Chooses ${quoted(name) || 'an item'} from the menu`;
      } else if (d.noun !== 'element') {
        text = name ? `Clicks the ${quoted(name)} ${d.noun}` : `Clicks a ${d.noun}`;
      } else {
        text = name ? `Clicks on ${quoted(name)}` : unnamedClick(el, d);
      }
      const state = d.role === 'checkbox' || d.role === 'switch' ? { checked: el instanceof HTMLInputElement ? el.checked : el.getAttribute('aria-checked') === 'true' } : {};
      // An item of a hover menu: the menu to hover first (a replay cannot see it otherwise).
      let hover;
      try {
        const h = hoverTriggerFor(el);
        if (h) hover = targetOf(h, null);
      } catch {
        /* a bonus */
      }
      action('click', el, text.replace(/\s+/g, ' ').replace(' the  ', ' the '), { x: e.clientX, y: e.clientY, ...state, ...(hover ? { hoverFirst: hover } : {}) }, e);
    },
    true,
  );

  // ---- Typing and selection (recorded once the value is committed) ----
  // Last value we reported per field, so Enter-then-change does not report twice.
  const reported = new WeakMap();
  const shadowWatched = new WeakSet(); // web components whose change events are listened to
  on(
    document,
    'focusin',
    (e) => {
      const el = realTarget(e);
      // change events stay inside a web component: listen there too.
      const root = el?.getRootNode();
      if (root instanceof ShadowRoot && !shadowWatched.has(root)) {
        shadowWatched.add(root);
        root.addEventListener('change', onChange, true);
      }
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) reported.set(el, el.value);
      const ed = editorOf(el);
      if (ed) reported.set(ed, editorText(ed));
    },
    true,
  );

  // ---- Rich text editors (contenteditable: comment boxes, chat inputs, docs) ----
  // They send no change event: what was typed is recorded on leaving the editor, or before Enter.
  /** The editable area el is in (the outermost one: editors nest editable blocks). */
  function editorOf(el) {
    if (!(el instanceof Element) || !el.isContentEditable) return null;
    let root = el;
    while (root.parentElement && root.parentElement.isContentEditable) root = root.parentElement;
    return root;
  }
  const editorText = (ed) => String(ed.innerText || '').replace(/\u00a0/g, ' ').replace(/\n+$/, '');
  function recordEditor(ed) {
    const text = editorText(ed);
    if (reported.get(ed) === text) return;
    reported.set(ed, text);
    const d = describe(ed);
    const field = d.name ? `the ${quoted(clean(d.name, 40))} ${d.noun === 'element' ? 'editor' : d.noun}` : 'an editor';
    if (isPrivate(ed)) action('input', ed, `Types a hidden value into ${field}`, { masked: true });
    else if (!text) action('input', ed, `Clears ${field}`, { value: '' });
    else action('input', ed, `Types ${quoted(clean(text, 80))} into ${field}`, { value: text.slice(0, 2000) });
  }
  on(
    document,
    'focusout',
    (e) => {
      if (!active || !e.isTrusted || fromOverlay(e)) return;
      const ed = editorOf(realTarget(e));
      // Still inside the same editor (focus moved between its blocks): not done yet.
      if (ed && !(e.relatedTarget instanceof Node && ed.contains(e.relatedTarget))) recordEditor(ed);
    },
    true,
  );

  // ---- Choosing from suggestions with the keyboard ----
  const CHOOSE_KEYS = { ArrowDown: '↓', ArrowUp: '↑', Tab: 'Tab' };
  const offersChoices = (el) =>
    el instanceof Element &&
    (el.getAttribute('role') === 'combobox' || el.hasAttribute('aria-autocomplete') || el.hasAttribute('aria-activedescendant') || el.getAttribute('aria-expanded') === 'true' || (el instanceof HTMLInputElement && !!el.list));
  // Fields where a choice was made with ↑/↓: their next value came from the widget, not typing.
  const choosing = new WeakSet();
  on(
    document,
    'input',
    (e) => {
      // Typing again (not a value the widget wrote) makes it typing once more.
      if (e.isTrusted && e.inputType && e.inputType !== 'insertReplacementText') choosing.delete(e.target);
    },
    true,
  );

  function recordTextValue(el) {
    if (choosing.has(el)) {
      reported.set(el, el.value);
      return;
    }
    if (reported.get(el) === el.value) return;
    reported.set(el, el.value);
    const d = describe(el);
    const field = d.name ? `the ${quoted(d.name)} ${d.noun}` : `a ${d.noun}`;
    if (isSecretInput(el) || isPrivate(el)) {
      action('input', el, `Enters a hidden value into ${field}`, { masked: true });
    } else if (!el.value) {
      action('input', el, `Clears ${field}`, { value: '' });
    } else {
      action('input', el, `Types ${quoted(clean(el.value, 80))} into ${field}`, { value: el.value.slice(0, 2000) });
    }
  }

  on(document, 'change', (e) => onChange(e), true);
  function onChange(e) {
    {
      if (!active || !e.isTrusted || fromOverlay(e)) return;
      // Seen inside a web component already (it is listened to there).
      if (e.eventPhase !== Event.AT_TARGET && e.currentTarget === document && realTarget(e)?.getRootNode() instanceof ShadowRoot) return;
      const el = realTarget(e);
      if (!(el instanceof Element)) return;
      const d = describe(el);
      const field = d.name ? `the ${quoted(d.name)} ${d.noun}` : `a ${d.noun}`;
      if (el instanceof HTMLSelectElement) {
        if (isPrivate(el)) {
          action('select', el, `Chooses a hidden value in ${field}`, { masked: true });
        } else {
          const label = clean([...el.selectedOptions].map((o) => o.text).join(', '));
          const opts = [...el.selectedOptions];
          action('select', el, `Selects ${quoted(label)} in ${field}`, { value: opts.map((o) => o.value).slice(0, 50), labels: opts.map((o) => clean(o.text, 120)).slice(0, 50) });
        }
      } else if (el instanceof HTMLInputElement && el.type === 'file') {
        const n = el.files ? el.files.length : 0;
        action('upload', el, `Chooses ${n} file${n === 1 ? '' : 's'} in ${field}`);
      } else if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        // Already recorded by the click handler.
      } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        recordTextValue(el);
      }
    }
  }

  // ---- Keys that change state ----
  on(
    document,
    'keydown',
    (e) => {
      if (!active || !e.isTrusted || fromOverlay(e) || e.repeat) return;
      const el = realTarget(e) || document.body;
      const nav = CHOOSE_KEYS[e.key];
      if (nav) {
        // Only where they choose something (search suggestions, a combobox), so moving around a
        // form or a text does not add steps.
        if (!offersChoices(el)) return;
      } else if (e.key !== 'Enter' && e.key !== 'Escape') return;
      // Report what was typed before the key that acts on it.
      if ((e.key === 'Enter' || nav) && el instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(el.type)) recordTextValue(el);
      // Enter in a chat box sends it: what was typed comes first.
      const ed = e.key === 'Enter' ? editorOf(el) : null;
      if (ed) recordEditor(ed);
      // What the widget writes into the field after a choice is not typing.
      if (nav) choosing.add(el);
      const kel = ed || el; // in an editor: the editor, not the paragraph the cursor is in
      const d = describe(kel);
      const where = d.noun === 'field' || d.noun === 'editor' || d.noun === 'dropdown' ? ` in the ${quoted(clean(d.name, 40))} ${d.noun}`.replace('the  ', 'the ') : ed ? ' in the editor' : '';
      action('key', kel, `Presses ${nav || e.key}${where}`, { key: e.key });
    },
    true,
  );

  // ---- Form submissions without a recorded click ----
  on(
    document,
    'submit',
    (e) => {
      if (!active || !e.isTrusted || fromOverlay(e)) return;
      const form = e.target;
      if (!(form instanceof HTMLFormElement)) return;
      // "Clicks the Sign in button" or "Presses Enter" already explains this submission.
      if (lastTrigger.el && Date.now() - lastTrigger.ts < 1500 && form.contains(lastTrigger.el)) return;
      const name = accessibleName(form) || form.getAttribute('name') || '';
      action('submit', form, name && name.length < 40 ? `Submits the ${quoted(name)} form` : 'Submits the form');
    },
    true,
  );

  // ---- Checks added while recording (overlay.js "Add a check") ----
  // Recorded as a step, so a replay checks it at the same point.
  globalThis.__bugsnapAddCheck = (el, check) => {
    if (!(el instanceof Element) || !isMine(rec)) return false;
    // Adding a check pauses the recording (overlay.js), so it is usually added while paused:
    // stamp it just before the pause began, where the video stopped. The recorder keeps only
    // events from before the pause.
    const paused = rec.status === 'paused' && Number.isFinite(rec.pausedAt);
    if (!active && !paused) return false;
    const ts = paused ? rec.pausedAt - 1 : Date.now();
    const d = describe(el);
    const what = !d.name ? `a ${d.tag} element` : d.noun === 'element' ? quoted(d.name) : `the ${quoted(d.name)} ${d.noun}`;
    const shown = clean(check.text, 80);
    let text;
    let extra;
    if (check.kind === 'element-style') {
      // Looks like the design: [{ prop, want, was }] (overlay.js read and compared them).
      const styles = (Array.isArray(check.styles) ? check.styles : []).slice(0, 40).map((x) => ({ prop: String(x.prop).slice(0, 40), want: String(x.want).slice(0, 200), ...(x.was ? { was: String(x.was).slice(0, 200) } : {}) }));
      text = `Checks that ${what} looks like the design (${styles.length} value${styles.length === 1 ? '' : 's'})`;
      extra = { check: { kind: 'element-style', styles } };
    } else if (check.kind === 'element-align' && check.with instanceof Element) {
      const d2 = describe(check.with);
      const what2 = !d2.name ? `a ${d2.tag} element` : d2.noun === 'element' ? quoted(d2.name) : `the ${quoted(d2.name)} ${d2.noun}`;
      let target2;
      try {
        target2 = targetOf(check.with, null);
      } catch {
        return false;
      }
      text = `Checks that ${what} lines up with ${what2} (${String(check.ruleText || check.rule)})`;
      extra = { check: { kind: 'element-align', rule: String(check.rule), ...(Number.isFinite(check.value) ? { value: check.value } : {}), target2 } };
    } else {
      text =
        check.kind !== 'element-text' ? `Checks that ${what} is visible`
        : shown === d.name ? `Checks that ${quoted(shown)} is shown`
        : `Checks that ${what} shows ${quoted(shown)}`;
      extra = { check: { kind: check.kind === 'element-text' ? 'element-text' : 'element-visible', ...(check.kind === 'element-text' ? { text: String(check.text || '').slice(0, 500) } : {}) } };
    }
    if (active) {
      action('assert', el, text, extra);
      return true;
    }
    // Paused: send() drops events, so queue this one directly.
    let target;
    try {
      target = targetOf(el, null);
    } catch {
      target = undefined;
    }
    queue.push({ url: location.href, type: 'action', action: 'assert', ts, text, role: d.role, name: d.name, selector: d.selector, target, ...extra });
    flush();
    return true;
  };

  // ---- Requests from the extension ----
  function onRuntimeMessage(msg, _sender, reply) {
    if (msg && msg.type === 'content:viewport') {
      reply({
        viewport: { width: window.innerWidth, height: window.innerHeight },
        devicePixelRatio: window.devicePixelRatio,
        screen: { width: screen.width, height: screen.height },
        title: document.title,
        url: location.href,
        referrer: document.referrer || undefined,
      });
    }
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
})();
