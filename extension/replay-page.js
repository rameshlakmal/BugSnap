// Injected (isolated world) into the tab a replay runs in, by replay.js. Finds a recorded
// element again, gets it ready to click, does "simple clicks" (events sent from the page), and
// evaluates checks. Real clicks and typing come from replay.js through Chrome's debugger.
// Safe to inject again: the second copy only replaces the first.
(() => {
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  // ---- Accessible name (the same rules the recorder uses in content.js) ----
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

  function accessibleName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return clean(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => textOf(el.getRootNode().getElementById?.(id) || document.getElementById(id))).join(' ');
      if (text.trim()) return clean(text);
    }
    if (el.labels && el.labels.length) {
      const text = labelText(el.labels[0]);
      if (text && text.trim()) return clean(text);
    }
    if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type) && el.value) return clean(el.value);
    if (el instanceof HTMLImageElement && el.alt) return clean(el.alt);
    const isField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
    if (!isField) {
      const text = textOf(el);
      if (text.trim()) return clean(text);
    }
    return clean(
      el.getAttribute('title') ||
        el.getAttribute('placeholder') ||
        el.querySelector?.('img[alt]')?.getAttribute('alt') ||
        el.querySelector?.('svg title')?.textContent ||
        el.getAttribute('name') ||
        (el.id && !/\d{3,}/.test(el.id) ? el.id.replace(/[-_]+/g, ' ') : ''),
    );
  }

  const TEXT_INPUTS = 'input:not([type]),input[type=text],input[type=email],input[type=search],input[type=url],input[type=tel],input[type=number],input[type=password],input[type=date],input[type=datetime-local],input[type=month],input[type=time],input[type=week]';
  const ROLE_SELECTOR = {
    button: 'button,input[type=button],input[type=submit],input[type=reset],input[type=image],summary,[role=button]',
    link: 'a[href],[role=link]',
    textbox: `${TEXT_INPUTS},textarea,[contenteditable=""],[contenteditable=true],[role=textbox]`,
    searchbox: 'input[type=search],[role=searchbox]',
    checkbox: 'input[type=checkbox],[role=checkbox]',
    radio: 'input[type=radio],[role=radio]',
    switch: '[role=switch],input[type=checkbox][role=switch]',
    combobox: 'select:not([multiple]),[role=combobox]',
    listbox: 'select[multiple],[role=listbox]',
    slider: 'input[type=range],[role=slider]',
    img: 'img,[role=img]',
  };
  const roleSelector = (role) => ROLE_SELECTOR[role] || `[role="${CSS.escape(role)}"]`;

  // Where find() searches: the page, or the web components a step was recorded inside.
  let scopes = [document];
  const qsa = (sel) => {
    try {
      return scopes.flatMap((r) => [...r.querySelectorAll(sel)]);
    } catch {
      return [];
    }
  };
  /** The roots of the components (shadow DOM) a target is inside; [document] for the page. */
  function scopesFor(t) {
    let roots = [document];
    for (const host of Array.isArray(t.shadow) ? t.shadow : []) {
      roots = roots.flatMap((r) => {
        try {
          return [...r.querySelectorAll(host)].map((h) => h.shadowRoot).filter(Boolean);
        } catch {
          return [];
        }
      });
    }
    return roots;
  }
  /** The element at a point, looking inside web components (the page only sees their outside). */
  function deepPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el?.shadowRoot && i < 8; i++) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }
  /** a contains b, also when b is inside a component in a. */
  function holds(a, b) {
    for (let n = b, i = 0; n && i < 200; n = n.parentNode || n.host, i++) if (n === a) return true;
    return false;
  }
  const attr = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

  function nameMatches(actual, t) {
    const a = clean(actual).toLowerCase();
    const want = clean(t.name).toLowerCase();
    return t.namePartial ? a.startsWith(want) : a === want;
  }

  // Elements whose own text is exactly `text` (the innermost such element).
  function byText(text) {
    const want = clean(text);
    const out = [];
    for (const root of scopes) {
    const walker = document.createTreeWalker(root === document ? document.body || document.documentElement : root, NodeFilter.SHOW_ELEMENT);
    let n = 0;
    for (let el = walker.currentNode; el && n < 20000; el = walker.nextNode(), n++) {
      if (el.childElementCount > 30 || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName)) continue;
      if (clean(el.innerText || el.textContent) !== want) continue;
      // Keep the innermost: drop an ancestor already collected.
      for (let i = out.length - 1; i >= 0; i--) if (out[i].contains(el)) out.splice(i, 1);
      out.push(el);
    }
    }
    return out;
  }

  /** Every way the recorder described the element, strongest first, each with what it matched. */
  // A name without its numbers and punctuation: "Inbox (3)" and "Inbox (12)" are both "inbox".
  const looseName = (s) => clean(String(s || '').toLowerCase().replace(/[0-9]+([.,:][0-9]+)*/g, ' ').replace(/[^\p{L}\s]+/gu, ' '));
  const looseUsable = (s) => looseName(s).replace(/\s/g, '').length >= 3;
  const hrefPathOf = (href) => {
    try {
      const u = new URL(href, location.href);
      return u.pathname.replace(/\/+$/, '') + u.search;
    } catch {
      return '';
    }
  };

  // byShown false: leave out what the element shows (its name and text), for a check of that text.
  function strategies(t, byShown = true) {
    const s = [];
    if (t.testId?.value) s.push({ how: 'test id', w: 10, els: qsa(`[${t.testId.attr}=${attr(t.testId.value)}]`) });
    if (t.id) s.push({ how: 'id', w: 9, els: scopes.map((r) => r.getElementById(t.id)).filter(Boolean) });
    if (t.label) s.push({ how: 'label', w: 6, els: qsa(`${TEXT_INPUTS},textarea,select,input`).filter((el) => [...(el.labels || [])].some((l) => clean(labelText(l)) === clean(t.label))) });
    if (!byShown && t.ariaRole) s.push({ how: 'role', w: 1, els: qsa(roleSelector(t.ariaRole)) });
    if (byShown && t.ariaRole && t.name) s.push({ how: 'role and name', w: 6, els: qsa(roleSelector(t.ariaRole)).filter((el) => nameMatches(accessibleName(el), t)) });
    if (t.placeholder) s.push({ how: 'placeholder', w: 4, els: qsa(`[placeholder=${attr(t.placeholder)}]`) });
    if (byShown && t.text) s.push({ how: 'text', w: 4, els: byText(t.text) });
    if (t.nameAttr) s.push({ how: 'name', w: 3, els: qsa(`${t.tag || ''}[name=${attr(t.nameAttr)}]`) });
    if (t.css) s.push({ how: 'CSS path', w: 2, els: qsa(t.css) });
    // The name changed a little (a count, a time): "Inbox (3)" is still "Inbox (5)".
    if (byShown && t.name && looseUsable(t.name)) {
      const want = looseName(t.name);
      // Only when one element is like it: several ("Item 2", "Item 3"...) are a numbered series, where
      // the number is what tells them apart; the one wanted may be further down the list.
      const like = qsa(t.ariaRole ? roleSelector(t.ariaRole) : t.tag || '*').filter((el) => looseName(accessibleName(el)) === want);
      s.push({ how: 'similar name', w: 3, els: like.length === 1 ? like : [] });
    }
    // A link whose words changed ("Start Learning" became "Resume Learning") still goes to the same place.
    if (t.href) {
      const want = hrefPathOf(t.href);
      s.push({ how: 'link address', w: 5, els: qsa('a[href]').filter((a) => hrefPathOf(a.href) === want || hrefPathOf(a.getAttribute('href')) === want) });
    }
    // No name (an icon-only button): its classes.
    if (t.cls) s.push({ how: 'classes', w: 2, els: qsa(t.tag || '*').filter((el) => clean(el.getAttribute('class')) === clean(t.cls)).slice(0, 500) });
    if (byShown && !t.ariaRole && t.name && !t.text) s.push({ how: 'name', w: 3, els: qsa(t.tag || '*').filter((el) => nameMatches(accessibleName(el), t)).slice(0, 50) });
    return s;
  }

  function isVisible(el) {
    if (!el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
  }

  // A checkbox or radio that the page hides (custom styled) is clicked through its label.
  function clickable(el) {
    if (isVisible(el)) return el;
    const label = [...(el.labels || [])].find(isVisible);
    if (label) return label;
    const wrap = el.closest('label');
    return wrap && isVisible(wrap) ? wrap : null;
  }

  /**
   * The best match: each candidate scores the strategies it satisfies (a unique match scores
   * more), and visible elements win. Returns { el, how, count } or { reason }.
   */
  function find(t, opts) {
    if (!t) return { reason: 'This step has no element to find' };
    const before = scopes;
    scopes = scopesFor(t);
    try {
      return scopes.length ? findIn(t, opts) : { reason: 'not-found' };
    } finally {
      scopes = before;
    }
  }
  function findIn(t, { needVisible = true, hrefHint = '', byShown = true } = {}) {
    const all = strategies(t, byShown);
    const score = new Map();
    const firstHow = new Map();
    for (const s of all) {
      const uniq = s.els.length === 1 ? 2 : 1;
      for (const el of s.els.slice(0, 200)) {
        score.set(el, (score.get(el) || 0) + s.w * uniq);
        // Name the strongest way it was found (the note on a step says how).
        if (!firstHow.has(el) || s.w > firstHow.get(el).w) firstHow.set(el, { how: s.how, w: s.w });
      }
    }
    if (!score.size) return { reason: 'not-found' };
    const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
    const usable = needVisible ? ranked.filter(([el]) => clickable(el)) : ranked;
    if (!usable.length) return { reason: 'hidden', el: ranked[0][0] };
    // Several equally good matches (a "Resume Learning" link on every card): tell them apart.
    // Near-equal too: a short recorded CSS path can match some cards and not others.
    const top = usable.filter(([, sc]) => sc >= usable[0][1] - 4);
    if (top.length > 1) {
      const pick = tieBreak(t, top.map(([el]) => el), hrefHint);
      if (pick) return { el: pick.el, how: pick.how, w: firstHow.get(pick.el)?.w, count: score.size };
    }
    const [el] = usable[0];
    return { el, how: firstHow.get(el)?.how, w: firstHow.get(el)?.w, count: score.size };
  }

  // ---- Telling apart elements that look the same (content.js records with the same rules) ----
  const pathOf = (href) => {
    try {
      const u = new URL(href, location.href);
      return u.origin === location.origin ? u.pathname.replace(/\/+$/, '') + u.search : u.href;
    } catch {
      return '';
    }
  };
  // A recorded address is compared without its site, so a replay on another address still matches.
  const recordedPath = (href) => {
    try {
      const u = new URL(href, location.href);
      return u.pathname.replace(/\/+$/, '') + u.search;
    } catch {
      return '';
    }
  };
  const peersOf = (t) => (t.name ? qsa(t.tag || '*').filter((x) => nameMatches(accessibleName(x), t)) : t.cls ? qsa(t.tag || '*').filter((x) => clean(x.getAttribute('class')) === clean(t.cls)) : []).slice(0, 3000);
  function cardContext(el, peers) {
    let card = null;
    for (let n = el.parentElement, i = 0; n && n !== document.body && n !== document.documentElement && i < 12; n = n.parentElement, i++) {
      if (peers.some((p) => p !== el && n.contains(p))) break;
      card = n;
    }
    if (!card) return { line: '', text: '' };
    const own = clean(accessibleName(el)).toLowerCase();
    const heading = [...card.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]')].find((h) => !h.contains(el) && !el.contains(h) && clean(h.textContent));
    const text = String(card.innerText || card.textContent || '');
    const line = heading ? clean(heading.innerText || heading.textContent) : text.split('\n').map(clean).find((l) => l.length > 1 && l.toLowerCase() !== own) || '';
    return { line: line.slice(0, 120), text: clean(text) };
  }

  /**
   * The one the person used, by (strongest first): where the link goes (recorded, or for older
   * recordings the page the click opened), the card it sits in, its place among the look-alikes.
   */
  function tieBreak(t, els, hrefHint) {
    let narrowed = false;
    const wantHref = t.href ? recordedPath(t.href) : hrefHint ? recordedPath(hrefHint) : '';
    if (wantHref) {
      const hit = els.filter((el) => {
        const a = el.closest('a[href]');
        if (!a) return false;
        const p = pathOf(a.getAttribute('href') || '');
        const pAbs = recordedPath(a.href);
        // An older recording only knows where the click ended up, which may be deeper (a redirect).
        return p === wantHref || pAbs === wantHref || (!t.href && pAbs && wantHref.startsWith(`${pAbs}/`));
      });
      if (hit.length === 1) return { el: hit[0], how: t.href ? 'link address' : 'the page it opened' };
      if (hit.length > 1) {
        els = hit;
        narrowed = true;
      }
    }
    const peers = t.context || t.nth ? peersOf(t) : [];
    if (t.context) {
      const want = clean(t.context).toLowerCase();
      const ctx = els.map((el) => ({ el, c: cardContext(el, peers) }));
      const exact = ctx.filter((x) => x.c.line.toLowerCase() === want);
      if (exact.length === 1) return { el: exact[0].el, how: 'its card' };
      const loose = (exact.length ? exact : ctx).filter((x) => x.c.text.toLowerCase().includes(want));
      if (loose.length === 1) return { el: loose[0].el, how: 'its card' };
      if (loose.length > 1 && loose.length < els.length) {
        els = loose.map((x) => x.el);
        narrowed = true;
      }
    }
    if (t.nth && t.of && peers.length === t.of) {
      const el = peers[t.nth - 1];
      if (el && els.includes(el)) return { el, how: 'its place on the page' };
    }
    // Narrowed down by address or card but still more than one: the first of those.
    return narrowed ? { el: els[0], how: 'first of the matches' } : null;
  }

  const describe = (el) => {
    if (!el) return 'something';
    const name = accessibleName(el);
    const tag = el.tagName.toLowerCase();
    return name ? `${tag} "${name.slice(0, 50)}"` : el.id ? `${tag}#${el.id}` : el.className && typeof el.className === 'string' ? `${tag}.${el.className.trim().split(/\s+/)[0]}` : tag;
  };

  const isDisabled = (el) => el.disabled === true || el.getAttribute('aria-disabled') === 'true' || !!el.closest('fieldset:disabled');

  /**
   * Find the element, scroll it to the middle of the screen, and say where to click it
   * (viewport CSS pixels). Fails with a reason a person understands.
   */
  function locate(step) {
    const t = step.target;
    // Older recordings saved no link address; the page a click opened points at the right link.
    const f = find(t, { hrefHint: step.kind === 'click' && step.waitsForNav && step.navUrl ? step.navUrl : '' });
    if (f.reason === 'not-found') return { ok: false, code: 'not-found', error: 'Could not find the element on the page' };
    if (f.reason === 'hidden') return { ok: false, code: 'hidden', error: `Found ${describe(f.el)}, but it is hidden` };
    if (f.reason) return { ok: false, code: 'not-found', error: f.reason };
    // Something with another name, found only by its place on the page (CSS path, classes): most
    // likely a different item in the same spot (a long list shows other rows there). Keep looking.
    if (t.name && !t.namePartial && (f.w || 0) <= 2 && clean(accessibleName(f.el)).toLowerCase() !== clean(t.name).toLowerCase()) {
      return { ok: false, code: 'not-found', error: `Could not find it; in its place is ${describe(f.el)}` };
    }
    const target = step.kind === 'click' ? clickable(f.el) || f.el : f.el;
    if (isDisabled(f.el)) return { ok: false, code: 'disabled', error: `Found ${describe(f.el)}, but it is disabled` };
    target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = target.getBoundingClientRect();
    const fx = target === f.el && typeof t.fx === 'number' ? t.fx : 0.5;
    const fy = target === f.el && typeof t.fy === 'number' ? t.fy : 0.5;
    const x = Math.round(Math.min(r.right - 1, Math.max(r.left + 1, r.left + fx * r.width)));
    const y = Math.round(Math.min(r.bottom - 1, Math.max(r.top + 1, r.top + fy * r.height)));
    const hit = deepPoint(x, y);
    const inside = hit && (hit === target || holds(target, hit) || holds(hit, target) || (hit instanceof HTMLLabelElement && hit.control === f.el));
    if (!inside) return { ok: false, code: 'covered', error: `Found ${describe(f.el)}, but ${describe(hit)} is covering it` };
    window.__bsReplayEl = f.el;
    // Found, but its name is not what was recorded: say so on the step.
    const now = accessibleName(f.el);
    const renamed = t.name && !t.namePartial && clean(now).toLowerCase() !== clean(t.name).toLowerCase() ? now.slice(0, 80) : '';
    return { ok: true, x, y, how: f.how, what: describe(f.el), renamed };
  }

  // ---- Simple clicks: events sent from inside the page ----
  function fire(el, type, x, y, Ctor = MouseEvent) {
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, buttons: type.endsWith('down') ? 1 : 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  }

  function simpleClick(x, y) {
    const el = deepPoint(x, y) || window.__bsReplayEl;
    if (!el) return { ok: false, error: 'The element went away' };
    const P = window.PointerEvent || MouseEvent;
    fire(el, 'pointerover', x, y, P);
    fire(el, 'mouseover', x, y);
    fire(el, 'pointerdown', x, y, P);
    fire(el, 'mousedown', x, y);
    if (el.focus && el.matches('a,button,input,select,textarea,[tabindex],[contenteditable]')) el.focus({ preventScroll: true });
    fire(el, 'pointerup', x, y, P);
    fire(el, 'mouseup', x, y);
    // The click event plus what the browser does on click (follow links, toggle boxes). An <svg>
    // icon has no click(): send the event, which reaches the handler on its button.
    if (typeof el.click === 'function') el.click();
    else fire(el, 'click', x, y);
    return { ok: true };
  }

  const nativeSetter = (el) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    return Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  };

  /** Focus the field and select what is in it, so typing replaces it (real typing comes next). */
  function prepareFill() {
    const el = window.__bsReplayEl;
    if (!el) return { ok: false, error: 'The field went away' };
    el.focus({ preventScroll: true });
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      try {
        el.select();
      } catch {
        /* number and date fields have no selection */
      }
    } else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return { ok: true, editable: el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable };
  }

  /** Set a field's value the way frameworks notice (React reads the native setter). */
  function setValue(value, { commit = true } = {}) {
    const el = window.__bsReplayEl;
    if (!el) return { ok: false, error: 'The field went away' };
    el.focus({ preventScroll: true });
    if (el.isContentEditable) {
      // Editors (ProseMirror, Lexical, Slate, Draft) keep their own copy of the text and follow the
      // browser's editing commands: select everything, then insert. Plain text if that is ignored.
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const done = value ? document.execCommand('insertText', false, value) : document.execCommand('delete', false);
      if (!done || clean(el.innerText) !== clean(value)) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      }
    } else {
      const set = nativeSetter(el);
      set ? set.call(el, value) : (el.value = value);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    }
    if (commit) el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  }

  function commitChange() {
    const el = window.__bsReplayEl;
    if (el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: el && 'value' in el ? String(el.value).slice(0, 200) : '' };
  }

  function selectOptions(values, labels) {
    const el = window.__bsReplayEl;
    if (!(el instanceof HTMLSelectElement)) return { ok: false, error: 'That element is not a dropdown' };
    const opts = [...el.options];
    const want = opts.filter((o) => (values.length ? values.includes(o.value) : labels.map(clean).includes(clean(o.text))));
    if (!want.length) return { ok: false, error: `The dropdown has no option ${values.length ? values.join(', ') : labels.join(', ')}` };
    el.focus({ preventScroll: true });
    for (const o of opts) o.selected = want.includes(o);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  }

  function focusTarget() {
    const el = window.__bsReplayEl;
    if (el && el.focus) el.focus({ preventScroll: true });
    return { ok: true };
  }

  const KEY_CODES = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, Tab: 9 };
  function simplePress(key) {
    const el = window.__bsReplayEl || document.activeElement || document.body;
    const opts = { key, code: key, keyCode: KEY_CODES[key] || 13, which: KEY_CODES[key] || 13, bubbles: true, cancelable: true, composed: true };
    const go = el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    // Enter in a form field submits the form (the browser does not do this for made-up keys).
    if (go && key === 'Enter' && el instanceof HTMLInputElement && el.form) el.form.requestSubmit();
    // Tab moves on to the next field (made-up keys do not move focus by themselves).
    if (go && key === 'Tab') {
      const all = qsa('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"]),[contenteditable=""],[contenteditable=true]').filter((x) => !x.disabled && isVisible(x));
      const next = all[all.indexOf(document.activeElement) + 1];
      next?.focus();
      if (next) window.__bsReplayEl = next;
    }
    return { ok: true };
  }

  function simpleDblClick(x, y) {
    const el = deepPoint(x, y) || window.__bsReplayEl;
    if (!el) return { ok: false, error: 'The element went away' };
    for (let n = 1; n <= 2; n++) {
      fire(el, 'mousedown', x, y);
      fire(el, 'mouseup', x, y);
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, detail: n }));
    }
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, detail: 2 }));
    return { ok: true };
  }

  function submitForm() {
    const el = window.__bsReplayEl;
    const form = el instanceof HTMLFormElement ? el : el?.closest('form');
    if (!form) return { ok: false, error: 'Could not find the form' };
    form.requestSubmit();
    return { ok: true };
  }

  /** Resolve once nothing on the page has changed for `quietMs` (or after `maxMs`). */
  function quiet(quietMs = 350, maxMs = 4000) {
    return new Promise((resolve) => {
      let timer;
      const start = Date.now();
      const done = () => {
        obs.disconnect();
        clearTimeout(timer);
        clearTimeout(cap);
        resolve({ ok: true, ms: Date.now() - start });
      };
      const obs = new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(done, quietMs);
      });
      obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      timer = setTimeout(done, quietMs);
      const cap = setTimeout(done, maxMs);
    });
  }

  // ---- Checks that look at the page ----
  function check(c) {
    const pageText = () => clean(document.body ? document.body.innerText : '');
    switch (c.kind) {
      case 'text-visible': {
        const ok = pageText().toLowerCase().includes(clean(c.text).toLowerCase());
        return { ok, error: ok ? '' : `"${c.text}" is not on the page` };
      }
      case 'text-absent': {
        const ok = !pageText().toLowerCase().includes(clean(c.text).toLowerCase());
        return { ok, error: ok ? '' : `"${c.text}" is on the page` };
      }
      case 'url-contains': {
        const ok = location.href.includes(c.text);
        return { ok, error: ok ? '' : `The address is ${location.href}`, got: location.href };
      }
      case 'element-visible': {
        const f = find(c.target);
        if (f.reason === 'hidden') return { ok: false, error: `${describe(f.el)} is hidden` };
        if (f.reason) return { ok: false, error: 'Could not find the element' };
        return { ok: true };
      }
      case 'element-text': {
        // Found by where it is, not by what it shows: that is what is being checked, and "$12"
        // could otherwise match a different line and pass.
        const f = find(c.target, { needVisible: false, byShown: false });
        if (f.reason && !f.el) return { ok: false, error: 'Could not find the element' };
        const el = f.el;
        const got = clean(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el.value : el.innerText || el.textContent);
        const ok = got.toLowerCase().includes(clean(c.text).toLowerCase());
        return { ok, error: ok ? '' : `It shows "${got.slice(0, 120)}"`, got: got.slice(0, 200) };
      }
      case 'element-style': {
        // Picked for replay.js to read (readStyles in the model compares it with the design).
        const f = find(c.target, { needVisible: false });
        if (f.reason && !f.el) return { ok: false, error: 'Could not find the element' };
        window.__bsStyleEl = f.el;
        return { ok: true, picked: true };
      }
      case 'element-align': {
        const a = find(c.target, { needVisible: false });
        const b = find(c.target2, { needVisible: false });
        if (a.reason && !a.el) return { ok: false, error: 'Could not find the first element' };
        if (b.reason && !b.el) return { ok: false, error: 'Could not find the second element' };
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        };
        return { ok: true, rects: [box(a.el), box(b.el)] };
      }
      default:
        return { ok: false, error: `Unknown check ${c.kind}` };
    }
  }

  // ---- Long lists (only what is on screen is in the page) ----
  const scrollable = (n) => n.scrollHeight > n.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(n).overflowY);
  /**
   * Look further down for an element not in the page yet. n = 0: go where the recording was
   * (the list's and the page's scroll position); then a screen further each time.
   * Returns { ok, end } (end: nothing left to scroll).
   */
  function scrollSearch(step, n) {
    const t = step.target || {};
    const list = t.scroller ? qsa(t.scroller.css).find(scrollable) : null;
    const box = list || document.scrollingElement || document.documentElement;
    if (n === 0) {
      if (list) list.scrollTop = t.scroller.top || 0;
      if (t.pageY) window.scrollTo(0, t.pageY);
      return { ok: true, end: false };
    }
    const before = box.scrollTop;
    box.scrollTop = before + Math.max(200, box.clientHeight * 0.8);
    // Also let a page that loads more on scroll know (some listen on window only).
    (list || window).dispatchEvent(new Event('scroll'));
    return { ok: true, end: box.scrollTop === before };
  }

  // ---- Hover menus ----
  const centre = (el) => {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { ok: true, x: Math.round(r.left + Math.min(r.width / 2, 40)), y: Math.round(r.top + r.height / 2) };
  };
  /** Where to put the mouse to open a recorded hover menu. */
  function hoverPoint(t) {
    const f = find(t);
    return f.el && !f.reason ? centre(clickable(f.el) || f.el) : { ok: false };
  }
  /**
   * The item is in the page but hidden (a CSS menu: li:hover > ul): its nearest visible ancestor is
   * the menu entry to hover.
   */
  function hiddenTrigger(step) {
    const f = find(step.target, { needVisible: false });
    if (!f.el || isVisible(f.el)) return { ok: false };
    for (let n = f.el.parentElement, i = 0; n && n !== document.body && i < 10; n = n.parentElement, i++) if (isVisible(n)) return centre(n);
    return { ok: false };
  }
  /** Simple clicks: the events a hover sends (menus opened by script react; CSS :hover cannot be faked). */
  function simpleHover(x, y) {
    const el = deepPoint(x, y);
    if (!el) return { ok: false };
    const P = window.PointerEvent || MouseEvent;
    for (const [type, C, bubbles] of [['pointerover', P, true], ['pointerenter', P, false], ['mouseover', MouseEvent, true], ['mouseenter', MouseEvent, false], ['mousemove', MouseEvent, true]]) {
      for (let n = el; n; n = bubbles ? null : n.parentElement) n.dispatchEvent(new C(type, { bubbles, composed: true, view: window, clientX: x, clientY: y }));
    }
    return { ok: true };
  }

  /** Is the found checkbox or switch on? null when it cannot tell. */
  function isChecked() {
    const el = window.__bsReplayEl;
    if (!el) return null;
    const read = (x) => {
      if (x instanceof HTMLInputElement && (x.type === 'checkbox' || x.type === 'radio')) return x.checked;
      if (x instanceof HTMLLabelElement && x.control) return read(x.control);
      const aria = x.getAttribute('aria-checked') ?? x.getAttribute('aria-pressed');
      if (aria === 'true' || aria === 'false') return aria === 'true';
      return null;
    };
    const own = read(el);
    if (own !== null) return own;
    const inner = el.querySelector?.('input[type=checkbox],input[type=radio],[role=checkbox],[role=switch]');
    return inner ? read(inner) : null;
  }

  window.__bsReplay = { scrollSearch, hoverPoint, hiddenTrigger, simpleHover, simpleDblClick, isChecked, locate, simpleClick, prepareFill, setValue, commitChange, selectOptions, focusTarget, simplePress, submitForm, quiet, check, ready: () => document.readyState };
})();
