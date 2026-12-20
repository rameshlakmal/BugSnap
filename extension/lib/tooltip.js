// Tooltips for any element with data-tip="Label" (and optional data-kbd="Alt+Shift+P").
// An (i) button (class="info" data-tip="Longer explanation") also opens on click or tap and
// stays open until the next click anywhere, so explanations work on touch screens too.
// One floating bubble per page, shown after a short hover delay or at once on keyboard focus,
// placed below the element (above when there is no room, or beside it with data-tip-side="right")
// and kept inside the window.
// Copied to server/public/tooltip.js: keep in sync.
(function () {
  if (window.__bugsnapTips) return;
  window.__bugsnapTips = true;

  let tip;
  let timer;
  let current;
  let pinned = null; // an (i) bubble opened by click or tap
  let downPinned = null;

  function bubble() {
    if (tip) return tip;
    tip = document.createElement('div');
    tip.className = 'tip';
    tip.setAttribute('role', 'tooltip');
    tip.id = 'bugsnap-tip';
    document.body.append(tip);
    return tip;
  }

  function show(el) {
    const text = el.getAttribute('data-tip');
    // No tip over a button whose own menu is open: the menu says it all.
    if (!text || el.getAttribute('aria-expanded') === 'true') return;
    const t = bubble();
    t.replaceChildren(document.createTextNode(text));
    t.classList.toggle('wide', el.classList.contains('info'));
    const kbd = el.getAttribute('data-kbd');
    if (kbd) {
      const k = document.createElement('span');
      k.className = 'tip-kbd';
      k.textContent = kbd;
      t.append(k);
    }
    t.classList.add('on');
    const r = el.getBoundingClientRect();
    const w = t.offsetWidth;
    const h = t.offsetHeight;
    const gap = 8;
    // data-tip-side="right" on the element or a parent (e.g. a vertical tool rail) puts it beside.
    const right = el.closest('[data-tip-side="right"]') && r.right + gap + w <= window.innerWidth;
    let top, left;
    if (right) {
      top = Math.max(6, Math.min(window.innerHeight - h - 6, r.top + r.height / 2 - h / 2));
      left = r.right + gap;
    } else {
      const below = r.bottom + gap + h <= window.innerHeight || r.top - gap - h < 0;
      top = below ? r.bottom + gap : r.top - gap - h;
      left = Math.max(6, Math.min(window.innerWidth - w - 6, r.left + r.width / 2 - w / 2));
    }
    t.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    el.setAttribute('aria-describedby', 'bugsnap-tip');
    current = el;
  }

  function hide() {
    clearTimeout(timer);
    tip?.classList.remove('on');
    current?.removeAttribute('aria-describedby');
    current = null;
    pinned = null;
  }

  const target = (e) => (e.target instanceof Element ? e.target.closest('[data-tip]') : null);

  document.addEventListener('pointerover', (e) => {
    const el = target(e);
    if (el === current || (pinned && !el)) return; // a clicked-open (i) stays until the next click
    hide();
    if (el && e.pointerType !== 'touch') timer = setTimeout(() => show(el), 380);
  });
  document.addEventListener('pointerout', (e) => {
    const el = target(e);
    if (el && el !== pinned && !el.contains(e.relatedTarget)) hide();
  });
  document.addEventListener('focusin', (e) => {
    const el = target(e);
    if (el && el.matches(':focus-visible')) show(el);
  });
  document.addEventListener('focusout', (e) => {
    if (e.target !== pinned) hide();
  });
  document.addEventListener('pointerdown', () => {
    downPinned = pinned;
    hide();
  }, true);
  // Click or tap on (i): open and keep open; a second click on the same (i) closes it.
  document.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('.info[data-tip]') : null;
    const was = downPinned;
    downPinned = null;
    if (!el) return;
    e.preventDefault(); // inside a <label>: don't toggle its switch or focus its field
    e.stopPropagation();
    if (was === el) return;
    clearTimeout(timer);
    show(el);
    pinned = el;
  });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && hide());
  window.addEventListener('scroll', hide, true);
  window.addEventListener('blur', hide);

  // Icon-only buttons get their tooltip as an accessible name too.
  const labelOne = (el) => {
    if (!el.hasAttribute('aria-label') && !el.textContent.trim()) el.setAttribute('aria-label', el.getAttribute('data-tip'));
  };
  const label = (root = document) => root.querySelectorAll('[data-tip]:not([aria-label])').forEach(labelOne);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => label());
  else label();
  // Only look at what was just added (not the whole page): text changes, such as a clock
  // ticking, happen many times a second.
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.hasAttribute('data-tip')) labelOne(n);
        if (n.firstElementChild) label(n);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
