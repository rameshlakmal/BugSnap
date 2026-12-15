// Replay test model, shared by the player (build, edit, export) and its tests.
//
// A recording's steps become a "test": what to do (go to, click, type, choose, press) and what
// must be true afterwards (checks). The BugSnap extension replays it in a tab, and
// toPlaywright() writes the same test as a Playwright spec.
//
//   test = { v: 1, title, startUrl, viewport, baseUrl, steps: [Step], checks: [Check] }
//   Step  = { id, kind, text, target?, value?, secret?, key?, url?, waitsForNav?, on }
//           kind: goto | click | fill | select | press | submit | upload | reload | assert
//   Check = { id, kind, text?, match?, method?, path?, target?, auto?, why?, on }
//           kind: text-visible | text-absent | url-contains | element-visible | element-text |
//                 no-console-error | request-ok | no-server-errors

export const TEST_VERSION = 1;

/** Kinds of checks, with the words the player shows for them. */
export const CHECK_KINDS = {
  'text-visible': { label: 'Text is on the page', needs: 'text' },
  'text-absent': { label: 'Text is not on the page', needs: 'text' },
  'url-contains': { label: 'Address contains', needs: 'text' },
  'element-visible': { label: 'Element from a step is visible', needs: 'target' },
  'element-text': { label: 'Element from a step shows text', needs: 'target+text' },
  'no-console-error': { label: 'No console error', needs: 'match?' },
  'request-ok': { label: 'Request succeeds', needs: 'request' },
  'no-server-errors': { label: 'No request fails with a server error (5xx)', needs: '' },
};

const NAV_AFTER_ACTION_MS = 2500; // a page change this soon after a click was caused by it
// ...or this soon, when Chrome says a link or form opened it (a slow "Place order").
const NAV_AFTER_LINK_MS = 30000;
const DOUBLE_CLICK_MS = 450;
// Keys a replay presses. ↑ ↓ Tab are recorded only where they choose a suggestion.
export const PRESS_KEYS = ['Enter', 'Escape', 'ArrowDown', 'ArrowUp', 'Tab'];
const KEY_LABEL = { ArrowDown: '↓', ArrowUp: '↑' };
const ROLE_TO_ARIA = { link: 'link', button: 'button', checkbox: 'checkbox', radio: 'radio', switch: 'switch', tab: 'tab', option: 'option', menuitem: 'menuitem', menuitemcheckbox: 'menuitemcheckbox', menuitemradio: 'menuitemradio', treeitem: 'treeitem', combobox: 'combobox', dropdown: 'combobox', field: 'textbox', editor: 'textbox', slider: 'slider', image: 'img' };

let seq = 0;
const newId = (p) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;
const str = (v, max = 2000) => (v === undefined || v === null ? '' : String(v).slice(0, max));

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}
function pathOf(url) {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return url || '/';
  }
}

/** The same address on another site (http://localhost:3000 instead of production), or as recorded. */
// ---- Addresses with ids in them ----
// A part that changes every run: a number, a uuid, long hex, or a long token with digits.
// Slugs like python-interview-crash-course stay.
const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,}|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,})$/i;

/** /api/orders/8812/items -> /api/orders/* /items (ids become *). */
export function pathPattern(path) {
  return String(path || '/')
    .split('/')
    .map((seg) => (seg && ID_SEGMENT.test(seg) ? '*' : seg))
    .join('/');
}

/** Does an address's path fit a pattern? * matches one part; a trailing slash does not matter. */
export function pathFits(path, pattern) {
  const trim = (p) => String(p || '/').replace(/(.)\/+$/, '$1');
  const a = trim(path).split('/');
  const b = trim(pattern).split('/');
  return a.length === b.length && b.every((seg, i) => seg === '*' ? a[i] !== '' : seg === a[i]);
}

export function rebase(url, baseUrl) {
  if (!baseUrl) return url;
  try {
    const b = new URL(baseUrl);
    const u = new URL(url);
    return new URL(`${u.pathname}${u.search}${u.hash}`, b.origin).toString();
  } catch {
    return url;
  }
}

/** Recordings made before BugSnap 1.12 have only a CSS path, a role and a name. */
function targetOfEvent(e) {
  if (e.target && typeof e.target === 'object') return e.target;
  const t = {};
  if (e.selector) t.css = str(e.selector, 500);
  const aria = ROLE_TO_ARIA[e.role];
  if (aria) t.ariaRole = aria;
  if (e.name && !String(e.name).endsWith('…')) t.name = str(e.name, 120);
  t.legacy = true;
  return t;
}

const sameTarget = (a, b) => !!a && !!b && (a.css || '') === (b.css || '') && (a.name || '') === (b.name || '');

/**
 * Steps from a recording's events. Navigation caused by a click becomes "wait for the new page"
 * on that click; navigation the person did themselves (typed address, back, reload) is a step.
 */
export function buildSteps(events = []) {
  const timeline = events.filter((e) => e && (e.type === 'action' || e.type === 'navigation') && typeof e.ts === 'number').sort((a, b) => a.ts - b.ts);
  const steps = [];
  let lastAction = null; // { ev, step }
  let startUrl = '';
  // Tabs by the order they appeared: 0 is where it started, 1 the first tab it opened...
  const tabIndex = new Map();
  let current = 0;
  const tabOf = (id) => {
    if (id === undefined || id === null) return current;
    if (!tabIndex.has(id)) tabIndex.set(id, tabIndex.size);
    return tabIndex.get(id);
  };
  const fresh = new Set(); // opened tabs nothing has happened in yet
  const inTab = (step, i) => (i > 0 ? { ...step, tab: i } : step);
  for (const e of timeline) {
    if (e.type === 'navigation' && e.transition === 'tab_open') {
      // A click (or Enter) that opened a tab: the replay and the test wait for that tab.
      tabOf(e.tabId);
      const i = tabOf(e.newTabId);
      fresh.add(i);
      if (lastAction && e.ts - lastAction.ev.ts < NAV_AFTER_LINK_MS && ['click', 'dblclick', 'press', 'submit'].includes(lastAction.step.kind)) lastAction.step.opensTab = i;
      continue;
    }
    if (e.type === 'navigation') {
      const navTab = tabOf(e.tabId);
      // The first page of a tab that was just opened came with the opening.
      if (fresh.has(navTab) && e.transition !== 'start') {
        fresh.delete(navTab);
        current = navTab;
        continue;
      }
      const url = str(e.url, 4000);
      if (!/^https?:/i.test(url)) continue;
      if (e.transition === 'start' || !startUrl) {
        if (!startUrl) {
          startUrl = url;
          steps.push({ id: newId('s'), kind: 'goto', url, text: `Open ${url}`, on: true });
        }
        continue;
      }
      if (e.transition === 'tab_switch') {
        current = navTab; // steps after it say which tab they are in
        continue;
      }
      // A page opened by the last click, Enter or submit belongs to that step. Made into its own
      // "Open" step it would reload the recorded address: the old order's confirmation page.
      const after = lastAction ? e.ts - lastAction.ev.ts : Infinity;
      const byLink = e.transition === 'link' || e.transition === 'form_submit';
      const caused = lastAction && ['click', 'dblclick', 'press', 'submit'].includes(lastAction.step.kind) && (lastAction.step.tab || 0) === navTab && (after < NAV_AFTER_ACTION_MS || (byLink && after < NAV_AFTER_LINK_MS));
      if (caused || e.transition === 'history' || e.transition === 'redirect') {
        if (caused) {
          lastAction.step.waitsForNav = true;
          lastAction.step.navUrl = url;
          lastAction.step.navAfterMs = Math.max(0, Math.round(after));
        }
        continue;
      }
      if (e.transition === 'reload') steps.push(inTab({ id: newId('s'), kind: 'reload', text: 'Reload the page', on: true }, navTab));
      else steps.push(inTab({ id: newId('s'), kind: 'goto', url, text: str(e.text, 300) || `Go to ${url}`, on: true }, navTab));
      lastAction = null;
      continue;
    }
    const target = targetOfEvent(e);
    const text = str(e.text, 300);
    let step = null;
    switch (e.action) {
      case 'click': {
        // Double and rage clicks on the same thing are one click.
        const prev = steps.at(-1);
        if (prev && prev.kind === 'click' && lastAction && e.ts - lastAction.ev.ts < DOUBLE_CLICK_MS && sameTarget(prev.target, target)) continue;
        step = { kind: 'click', target, text };
        // Checkboxes and switches: the state it ended in, so a replay sets it rather than flips it.
        if (typeof e.checked === 'boolean') step.checked = e.checked;
        // An item of a hover menu: the menu to hover first.
        if (e.hoverFirst && typeof e.hoverFirst === 'object') step.hoverFirst = e.hoverFirst;
        break;
      }
      case 'input':
        step = e.masked ? { kind: 'fill', target, text, secret: true, value: '' } : { kind: 'fill', target, text, value: typeof e.value === 'string' ? e.value : valueFromSentence(text) };
        break;
      case 'select':
        step = e.masked ? { kind: 'select', target, text, secret: true, value: [] } : { kind: 'select', target, text, value: Array.isArray(e.value) ? e.value.map(String) : [], labels: Array.isArray(e.labels) ? e.labels.map(String) : labelFromSentence(text) };
        break;
      case 'dblclick': {
        // The two clicks before a double-click are part of it: that click step becomes the double-click.
        const prev = steps.at(-1);
        if (prev && prev.kind === 'click' && lastAction && e.ts - lastAction.ev.ts < 700 && sameTarget(prev.target, target)) {
          prev.kind = 'dblclick';
          prev.text = text || prev.text;
          delete prev.checked;
          lastAction = { ev: e, step: prev };
          continue;
        }
        step = { kind: 'dblclick', target, text };
        break;
      }
      case 'key': {
        const key = PRESS_KEYS.includes(e.key) ? e.key : 'Enter';
        // ↓ ↓ ↓ in the same field is one step pressed 3 times.
        const prev = steps.at(-1);
        if (prev && prev.kind === 'press' && prev.key === key && key !== 'Enter' && sameTarget(prev.target, target)) {
          prev.repeat = (prev.repeat || 1) + 1;
          prev.text = `${text.replace(/^Presses \S+/, `Presses ${KEY_LABEL[key] || key} ${prev.repeat} times`)}`;
          lastAction = { ev: e, step: prev };
          continue;
        }
        step = { kind: 'press', target, text, key };
        break;
      }
      case 'submit':
        step = { kind: 'submit', target, text };
        break;
      case 'upload':
        // Files are not in the recording: shown, but off until someone points it at a file.
        step = { kind: 'upload', target, text, on: false, note: 'Files you chose are not part of the recording, so this step is skipped.' };
        break;
      case 'assert':
        step = { kind: 'assert', target, text, check: e.check && typeof e.check === 'object' ? { ...e.check } : { kind: 'element-visible' } };
        break;
      default:
        continue;
    }
    const stepTab = tabOf(e.tabId);
    fresh.delete(stepTab);
    current = stepTab;
    step = inTab({ id: newId('s'), on: true, ...step }, stepTab);
    steps.push(step);
    lastAction = { ev: e, step };
  }
  return { steps, startUrl };
}

// Recordings before 1.12 keep the typed value only in the sentence: Types "abc" into the "x" field
function valueFromSentence(text) {
  const m = /^Types "(.*)" into /.exec(text || '');
  if (!m) return '';
  return m[1].endsWith('…') ? m[1].slice(0, -1) : m[1];
}
function labelFromSentence(text) {
  const m = /^Selects "(.*)" in /.exec(text || '');
  return m ? [m[1]] : [];
}

const isServerFail = (n) => typeof n.status === 'number' && n.status >= 500;
const isFail = (n) => typeof n.status === 'number' && (n.status >= 400 || n.status === 0);
const API_LIKE = (n) => !n.resourceType || ['fetch', 'xhr', 'xmlhttprequest', 'document'].includes(String(n.resourceType).toLowerCase()) || ['fetch', 'xhr'].includes(n.via);

/**
 * Checks that say "the bug is gone", from what went wrong in the recording: its console errors
 * and its failed requests. Each one would have failed on the recording itself.
 */
export function suggestChecks(events = []) {
  const checks = [];
  const seen = new Set();
  const errors = events.filter((e) => e && e.type === 'console' && e.level === 'error' && e.message);
  for (const e of errors) {
    const msg = String(e.message).split('\n')[0].trim();
    // "Failed to load resource" repeats a failed request; the request check covers it.
    if (/^Failed to load resource/i.test(msg)) continue;
    const match = msg.slice(0, 100);
    if (!match || seen.has(`c:${match}`)) continue;
    seen.add(`c:${match}`);
    checks.push({ id: newId('c'), kind: 'no-console-error', match, auto: true, why: 'This error was in the recording', on: true });
    if (checks.length >= 3) break;
  }
  // Resource-timing rows (via 'timing') don't know the method; the hook and webRequest rows do.
  const network = events.filter((e) => e && e.type === 'network' && e.via !== 'timing' && e.url && /^https?:/i.test(e.url) && isFail(e) && API_LIKE(e));
  let reqs = 0;
  for (const n of network) {
    let path;
    try {
      // /api/orders/8812 -> /api/orders/*: a replay creates a new order with a new id.
      path = pathPattern(new URL(n.url).pathname);
    } catch {
      continue;
    }
    const method = String(n.method || 'GET').toUpperCase();
    const key = `r:${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    checks.push({ id: newId('c'), kind: 'request-ok', method, path, auto: true, why: `Failed with ${n.status || 'no response'} in the recording`, on: true });
    if (++reqs >= 3) break;
  }
  if (events.some((e) => e && e.type === 'network' && isServerFail(e))) {
    checks.push({ id: newId('c'), kind: 'no-server-errors', auto: true, why: 'The recording had server errors', on: true });
  }
  // Always offered, off unless the recording had errors: noisy pages log errors that are not the bug.
  if (!checks.some((c) => c.kind === 'no-console-error')) {
    checks.push({ id: newId('c'), kind: 'no-console-error', match: '', auto: true, why: 'Any console error fails the test', on: false });
  }
  return checks;
}

/** A new test from a recording (events + details). */
export function buildTest(rec) {
  const events = Array.isArray(rec?.events) ? rec.events : [];
  const { steps, startUrl } = buildSteps(events);
  const start = startUrl || str(rec?.meta?.startUrl || rec?.meta?.env?.url, 4000);
  if (start && !steps.some((s) => s.kind === 'goto')) steps.unshift({ id: newId('s'), kind: 'goto', url: start, text: `Open ${start}`, on: true });
  const vp = rec?.meta?.env?.viewport;
  return {
    v: TEST_VERSION,
    title: str(rec?.meta?.title, 200) || 'Recorded bug',
    startUrl: start,
    viewport: vp && vp.width > 0 && vp.height > 0 ? { width: Math.round(vp.width), height: Math.round(vp.height) } : null,
    baseUrl: '',
    steps,
    checks: suggestChecks(events),
  };
}

/** A saved test, made safe to use: unknown kinds dropped, fields coerced, sizes capped. */
export function normalizeTest(t) {
  if (!t || typeof t !== 'object') return null;
  const STEP_KINDS = new Set(['goto', 'click', 'dblclick', 'fill', 'select', 'press', 'submit', 'upload', 'reload', 'assert']);
  const target = (x) => (x && typeof x === 'object' ? JSON.parse(JSON.stringify(x)) : undefined);
  const steps = (Array.isArray(t.steps) ? t.steps : [])
    .filter((s) => s && STEP_KINDS.has(s.kind))
    .slice(0, 500)
    .map((s) => ({
      id: str(s.id, 40) || newId('s'),
      kind: s.kind,
      text: str(s.text, 300),
      on: s.on !== false,
      ...(s.target ? { target: target(s.target) } : {}),
      ...(s.kind === 'goto' ? { url: str(s.url, 4000) } : {}),
      ...(s.kind === 'fill' ? { value: str(s.value, 5000), secret: !!s.secret } : {}),
      ...(s.kind === 'select' ? { value: (Array.isArray(s.value) ? s.value : []).map((v) => str(v, 500)).slice(0, 50), labels: (Array.isArray(s.labels) ? s.labels : []).map((v) => str(v, 200)).slice(0, 50), secret: !!s.secret } : {}),
      ...(s.kind === 'press' ? { key: PRESS_KEYS.includes(s.key) ? s.key : 'Enter', ...(s.repeat > 1 ? { repeat: Math.min(20, Math.round(s.repeat)) } : {}) } : {}),
      ...(s.kind === 'assert' ? { check: normalizeCheck(s.check || {}) } : {}),
      ...(s.waitsForNav ? { waitsForNav: true, ...(s.navUrl ? { navUrl: str(s.navUrl, 4000) } : {}), ...(Number.isFinite(s.navAfterMs) ? { navAfterMs: Math.min(60000, Math.max(0, Math.round(s.navAfterMs))) } : {}) } : {}),
      ...(s.kind === 'click' && typeof s.checked === 'boolean' ? { checked: s.checked } : {}),
      ...(s.hoverFirst && typeof s.hoverFirst === 'object' && ['click', 'dblclick'].includes(s.kind) ? { hoverFirst: target(s.hoverFirst) } : {}),
      ...(Number.isInteger(s.tab) && s.tab > 0 && s.tab < 10 ? { tab: s.tab } : {}),
      ...(Number.isInteger(s.opensTab) && s.opensTab > 0 && s.opensTab < 10 ? { opensTab: s.opensTab } : {}),
      ...(s.note ? { note: str(s.note, 300) } : {}),
    }));
  const checks = (Array.isArray(t.checks) ? t.checks : []).map(normalizeCheck).filter(Boolean).slice(0, 100);
  let baseUrl = '';
  try {
    baseUrl = t.baseUrl ? new URL(String(t.baseUrl)).origin : '';
    if (!/^https?:/.test(baseUrl)) baseUrl = '';
  } catch {
    baseUrl = '';
  }
  const vp = t.viewport;
  return {
    v: TEST_VERSION,
    title: str(t.title, 200) || 'Recorded bug',
    startUrl: str(t.startUrl, 4000),
    viewport: vp && Number(vp.width) > 0 && Number(vp.height) > 0 ? { width: Math.round(vp.width), height: Math.round(vp.height) } : null,
    baseUrl,
    steps,
    checks,
  };
}

export function normalizeCheck(c) {
  if (!c || typeof c !== 'object' || !CHECK_KINDS[c.kind]) return null;
  const out = { id: str(c.id, 40) || newId('c'), kind: c.kind, on: c.on !== false };
  if (c.auto) out.auto = true;
  if (c.why) out.why = str(c.why, 200);
  if (c.text !== undefined) out.text = str(c.text, 500);
  if (c.match !== undefined) out.match = str(c.match, 300);
  if (c.kind === 'request-ok') {
    out.method = str(c.method || 'GET', 10).toUpperCase();
    out.path = str(c.path || '/', 1000);
  }
  if (c.target && typeof c.target === 'object') out.target = JSON.parse(JSON.stringify(c.target));
  if (c.stepId) out.stepId = str(c.stepId, 40);
  return out;
}

/** One line for a check, for lists and reports. */
export function describeCheck(c) {
  switch (c.kind) {
    case 'text-visible':
      return `"${c.text || ''}" is on the page`;
    case 'text-absent':
      return `"${c.text || ''}" is not on the page`;
    case 'url-contains':
      return `The address contains "${c.text || ''}"`;
    case 'element-visible':
      return `${targetLabel(c.target)} is visible`;
    case 'element-text':
      return `${targetLabel(c.target)} shows "${c.text || ''}"`;
    case 'no-console-error':
      return c.match ? `No console error containing "${c.match}"` : 'No console errors';
    case 'request-ok':
      return `${c.method || 'GET'} ${c.path || '/'} succeeds`;
    case 'no-server-errors':
      return 'No request fails with a server error (5xx)';
    default:
      return c.kind;
  }
}

export function targetLabel(t) {
  if (!t) return 'The element';
  if (t.name) return `The "${t.name}" ${t.ariaRole && t.ariaRole !== 'textbox' ? t.ariaRole : t.ariaRole === 'textbox' ? 'field' : 'element'}`;
  if (t.label) return `The "${t.label}" field`;
  if (t.text) return `"${t.text}"`;
  if (t.testId) return `[${t.testId.attr}="${t.testId.value}"]`;
  if (t.id) return `#${t.id}`;
  return t.css ? `\`${t.css}\`` : 'The element';
}

/** Words that suggest a step does something you can't undo (pay, delete, send…). */
export function riskySteps(test) {
  const risky = /\b(pay|purchase|buy|checkout|place order|order now|delete|remove|destroy|send|transfer|withdraw|submit payment|confirm payment|unsubscribe|deactivate|close account|cancel subscription)\b/i;
  return (test?.steps || []).filter((s) => s.on && (s.kind === 'click' || s.kind === 'dblclick' || s.kind === 'submit' || s.kind === 'press') && risky.test(`${s.text} ${s.target?.name || ''} ${s.target?.text || ''}`));
}

// ---------------------------------------------------------------- Playwright

const q = (s) => `'${String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}'`;
const attrValue = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const reEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const TEXTBOX_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton']);

/** Playwright locator for a recorded element, strongest way first (the same order the replay uses). */
/**
 * A Playwright locator for a recorded element. hrefHint: for a click that opened a page, that
 * page (older recordings saved no link address).
 */
export function pwLocator(t, hrefHint = '') {
  if (!t) return "page.locator('body')";
  const loc = pwLocatorInPage(t, hrefHint);
  // Inside a frame: look in that frame (by its name, or the address it loads).
  if (!t.frame || typeof t.frame !== 'object') return loc;
  let path = '';
  try {
    path = new URL(t.frame.url).pathname;
  } catch {
    /* no address */
  }
  if (path === '/') path = '';
  const sel = t.frame.name ? `iframe[name="${attrValue(t.frame.name)}"]` : path ? `iframe[src*="${attrValue(path)}"]` : 'iframe';
  return loc.replace(/\bpage\./g, `page.frameLocator(${q(sel)}).`);
}

function pwLocatorInPage(t, hrefHint) {
  const base = pwBase(t);
  // Unique ways stay as they are; a role, text or CSS match can hit several look-alikes.
  if (t.testId?.value || t.id || base.includes('getByLabel(')) return base;
  const href = t.href ? hrefPath(t.href) : hrefHint && t.tag === 'a' ? stableNavPath(hrefHint) : null;
  if (href && t.tag === 'a') return `${base}.and(page.locator(${q(`[href$="${attrValue(href)}"]`)}))`;
  if (t.of > 1 && t.nth >= 1) return `${base}.nth(${t.nth - 1})`;
  return base;
}

/** The target without what it showed (name, text, place among same-named): for "shows text" checks. */
export function withoutText(t) {
  if (!t || typeof t !== 'object') return t;
  const { name, namePartial, text, nth, of, ...rest } = t;
  return rest;
}

// A recorded link address without its site, since the test runs on BASE_URL.
function hrefPath(href) {
  return href;
}

function pwBase(t) {
  if (t.testId?.value) {
    return t.testId.attr === 'data-testid' ? `page.getByTestId(${q(t.testId.value)})` : `page.locator(${q(`[${t.testId.attr}="${attrValue(t.testId.value)}"]`)})`;
  }
  if (t.id) return `page.locator(${q(`[id="${attrValue(t.id)}"]`)})`;
  if (t.label && (TEXTBOX_ROLES.has(t.ariaRole) || ['input', 'textarea', 'select'].includes(t.tag))) return `page.getByLabel(${q(t.label)}, { exact: true })`;
  if (t.ariaRole && t.name && !t.namePartial && t.ariaRole !== 'img') return `page.getByRole(${q(t.ariaRole)}, { name: ${q(t.name)}, exact: true })`;
  if (t.placeholder) return `page.getByPlaceholder(${q(t.placeholder)}, { exact: true })`;
  if (t.text) return `page.getByText(${q(t.text)}, { exact: true })`;
  if (t.nameAttr) return `page.locator(${q(`${t.tag || ''}[name="${attrValue(t.nameAttr)}"]`)})`;
  if (t.ariaRole && t.name) return `page.getByRole(${q(t.ariaRole)}, { name: ${q(t.name)} })`;
  // Inside web components: the path is within the innermost one (Playwright looks inside open ones).
  if (Array.isArray(t.shadow) && t.shadow.length) return `page${t.shadow.map((h) => `.locator(${q(h)})`).join('')}.locator(${q(t.css || '*')})`;
  return `page.locator(${q(t.css || 'body')})`;
}

// Big targets (a canvas, a map, a whole card) are clicked where the person clicked.
function clickOptions(t) {
  if (!t || typeof t.fx !== 'number' || !t.rect) return '';
  const { w, h } = t.rect;
  if (w * h < 200 * 80) return '';
  return `{ position: { x: ${Math.round(t.fx * w)}, y: ${Math.round(t.fy * h)} } }`;
}

// A page reached after a click: wait for it, unless its address has ids that change every time.
function stableNavPath(url) {
  try {
    const p = new URL(url).pathname;
    // Ids: long numbers, hex, or long tokens with digits in them (not a slug like python-interview-crash-course).
    return /\/\d{3,}|[a-f0-9]{12,}|(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{20,}/.test(p) ? null : p;
  } catch {
    return null;
  }
}

/** The test as a Playwright spec (TypeScript). */
export function toPlaywright(test, { link = '' } = {}) {
  const t = normalizeTest(test);
  const recordedOrigin = originOf(t.startUrl) || 'http://localhost:3000';
  const base = t.baseUrl || recordedOrigin;
  const L = [];
  const secrets = [];
  let secretN = 0;
  const steps = t.steps.filter((s) => s.on);
  const checks = t.checks.filter((c) => c.on);
  const needsConsole = checks.some((c) => c.kind === 'no-console-error') || steps.some((s) => s.kind === 'assert' && s.check?.kind === 'no-console-error');
  const needsNetwork = checks.some((c) => c.kind === 'request-ok' || c.kind === 'no-server-errors') || steps.some((s) => s.kind === 'assert' && ['request-ok', 'no-server-errors'].includes(s.check?.kind));

  L.push("import { test, expect } from '@playwright/test';");
  L.push('');
  L.push(`// ${t.title}`);
  L.push(`// Recorded with BugSnap${link ? `: ${link}` : ''}.`);
  L.push('// Run it against another copy of the site with BASE_URL, e.g.');
  L.push('//   BASE_URL=http://localhost:3000 npx playwright test');
  L.push(`const BASE_URL = process.env.BASE_URL || ${q(base)};`);
  L.push('const at = (path: string) => new URL(path, BASE_URL).toString();');
  L.push('');
  // Steps in tabs the recording opened (a link with target=_blank).
  const multiTab = steps.some((s) => s.tab || s.opensTab);
  if (multiTab) L[0] = "import { test, expect, type Page } from '@playwright/test';";
  L.push(multiTab ? `test(${q(t.title)}, async ({ page, context }) => {` : `test(${q(t.title)}, async ({ page }) => {`);
  const listenFrom = L.length;
  if (t.viewport) L.push(`  await page.setViewportSize({ width: ${t.viewport.width}, height: ${t.viewport.height} });`);
  if (needsConsole) {
    L.push('  const consoleErrors: string[] = [];');
    L.push("  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });");
    L.push("  page.on('pageerror', (e) => consoleErrors.push(e.message));");
  }
  if (needsNetwork) {
    L.push('  const responses: { method: string; url: string; status: number }[] = [];');
    L.push("  page.on('response', (r) => responses.push({ method: r.request().method(), url: r.url(), status: r.status() }));");
  }
  if (checks.length) {
    // 'networkidle' resolves at once when the page was idle before the last click, so the
    // checks would run before that click's requests finish (and could pass too early).
    L.push('  // Waits until no request has been running for half a second (at most 15 s).');
    L.push('  let running = 0;');
    L.push('  let lastActivity = Date.now();');
    L.push("  page.on('request', () => { running++; lastActivity = Date.now(); });");
    L.push("  for (const done of ['requestfinished', 'requestfailed'] as const) page.on(done, () => { running = Math.max(0, running - 1); lastActivity = Date.now(); });");
    L.push('  const settle = async () => {');
    L.push('    const end = Date.now() + 15000;');
    L.push('    await page.waitForTimeout(300);');
    L.push('    while (Date.now() < end && (running > 0 || Date.now() - lastActivity < 500)) await page.waitForTimeout(100);');
    L.push("    await page.waitForLoadState('load');");
    L.push('  };');
  }
  if (multiTab) {
    // What is watched on the first page is watched on every tab it opens.
    const on = [];
    for (let i = listenFrom; i < L.length; i++) if (/^  (page\.on|for \(const done)/.test(L[i])) on.push(L.splice(i--, 1)[0]);
    if (on.length) L.push('  const watch = (page: Page) => {', ...on.map((l) => `  ${l}`), '  };', '  watch(page);', "  context.on('page', watch);");
    L.push('  const tabs: Page[] = [page];');
  }
  L.push('');

  let onTab = 0;
  steps.forEach((s, i) => {
    L.push(`  // ${i + 1}. ${s.text || s.kind}`);
    const want = s.tab || 0;
    if (multiTab && want !== onTab) {
      // The step ran in another tab: go there (it opened earlier, or opens now).
      L.push(`  page = tabs[${want}] ?? (tabs[${want}] = await context.waitForEvent('page'));`, '  await page.bringToFront();');
      onTab = want;
    }
    // A long list that only keeps what is on screen in the page: scroll it to where the recording was.
    const sc = s.target?.scroller;
    if (sc && typeof sc.css === 'string' && Number.isFinite(sc.top) && sc.top > 0) {
      const list = pwLocator({ ...s.target, css: sc.css, testId: undefined, id: undefined, label: undefined, ariaRole: undefined, name: undefined, text: undefined, placeholder: undefined, nameAttr: undefined, href: undefined, nth: undefined, of: undefined });
      L.push(`  await ${list}.evaluate((el, top) => (el.scrollTop = top), ${Math.round(sc.top)});`);
    }
    // A hover menu: hover it so its item shows.
    if (s.hoverFirst) L.push(`  await ${pwLocator(s.hoverFirst)}.hover();`);
    if (s.opensTab) L.push('  const opened' + i + " = context.waitForEvent('page');");
    const loc = pwLocator(s.target, s.kind === 'click' && s.waitsForNav ? s.navUrl : '');
    switch (s.kind) {
      case 'goto':
        L.push(`  await page.goto(at(${q(pathOf(s.url))}));`);
        break;
      case 'reload':
        L.push('  await page.reload();');
        break;
      case 'click': {
        // A checkbox or switch is set to how the recording left it (clicking could flip it back).
        if (typeof s.checked === 'boolean' && ['checkbox', 'switch', 'radio'].includes(s.target?.ariaRole)) {
          L.push(`  await ${loc}.setChecked(${s.checked});`);
          break;
        }
        const opts = clickOptions(s.target);
        L.push(`  await ${loc}.click(${opts});`);
        break;
      }
      case 'dblclick':
        L.push(`  await ${loc}.dblclick(${clickOptions(s.target)});`);
        break;
      case 'fill':
        if (s.secret) {
          const name = `BUGSNAP_SECRET_${++secretN}`;
          secrets.push(`${name}: ${s.text}`);
          L.push(`  await ${loc}.fill(process.env.${name} ?? '');`);
        } else L.push(`  await ${loc}.fill(${q(s.value)});`);
        break;
      case 'select':
        if (s.secret) {
          const name = `BUGSNAP_SECRET_${++secretN}`;
          secrets.push(`${name}: ${s.text}`);
          L.push(`  await ${loc}.selectOption(process.env.${name} ?? '');`);
        } else {
          const vals = s.value.length ? s.value.map(q) : s.labels.map((label) => `{ label: ${q(label)} }`);
          L.push(`  await ${loc}.selectOption(${vals.length === 1 ? vals[0] : `[${vals.join(', ')}]`});`);
        }
        break;
      case 'press': {
        const line = s.target && !s.target.legacy && s.target.tag !== 'body' ? `await ${loc}.press(${q(s.key)});` : `await page.keyboard.press(${q(s.key)});`;
        L.push(s.repeat > 1 ? `  for (let n = 0; n < ${s.repeat}; n++) ${line}` : `  ${line}`);
        break;
      }
      case 'submit':
        L.push(`  await ${loc}.evaluate((form) => (form as HTMLFormElement).requestSubmit());`);
        break;
      case 'upload':
        L.push(`  await ${loc}.setInputFiles('path/to/file'); // choose the file to upload`);
        break;
      case 'assert':
        pwCheck(L, { ...s.check, target: s.check.target || s.target }, '  ');
        break;
      default:
        break;
    }
    if (s.waitsForNav) {
      const path = s.navUrl && stableNavPath(s.navUrl);
      L.push(path ? `  await page.waitForURL((u) => u.pathname === ${q(path)});` : "  await page.waitForLoadState('load');");
    }
    if (s.opensTab) L.push(`  tabs[${s.opensTab}] = await opened${i};`, `  await tabs[${s.opensTab}].waitForLoadState();`);
  });

  if (checks.length) {
    L.push('');
    L.push('  // Checks: the bug is fixed when all of these hold.');
    L.push('  await settle();');
    for (const c of checks) pwCheck(L, c, '  ');
  }
  L.push('});');
  if (secrets.length) {
    L.push('');
    L.push('// Hidden values (passwords and the like) are not in the recording. Set them before running:');
    for (const s of secrets) L.push(`//   ${s}`);
  }
  return `${L.join('\n')}\n`;
}

function pwCheck(L, c, ind) {
  L.push(`${ind}// Check: ${describeCheck(c)}`);
  switch (c.kind) {
    case 'text-visible':
      L.push(`${ind}await expect(page.getByText(${q(c.text)}).first()).toBeVisible();`);
      break;
    case 'text-absent':
      L.push(`${ind}await expect(page.getByText(${q(c.text)}).filter({ visible: true })).toHaveCount(0);`);
      break;
    case 'url-contains':
      L.push(`${ind}await expect(page).toHaveURL(new RegExp(${q(reEscape(c.text))}));`);
      break;
    case 'element-visible':
      L.push(`${ind}await expect(${pwLocator(c.target)}).toBeVisible();`);
      break;
    case 'element-text':
      // Found without its text: the text is what is being checked (else "$12" could match another line).
      L.push(`${ind}await expect(${pwLocator(withoutText(c.target))}).toContainText(${q(c.text)});`);
      break;
    case 'no-console-error':
      L.push(c.match ? `${ind}expect(consoleErrors.filter((t) => t.includes(${q(c.match)}))).toEqual([]);` : `${ind}expect(consoleErrors).toEqual([]);`);
      break;
    case 'request-ok':
      L.push(`${ind}{`);
      // * in the path stands for an id that changes every run.
      L.push(`${ind}  const sent = responses.filter((r) => r.method === ${q(c.method)} && ${c.path.includes('*') ? `/^${reEscape(c.path).replace(/\\\*/g, '[^/]+')}\\/?$/.test(new URL(r.url).pathname)` : `new URL(r.url).pathname === ${q(c.path)}`});`);
      L.push(`${ind}  expect(sent.length, ${q(`${c.method} ${c.path} was not sent`)}).toBeGreaterThan(0);`);
      L.push(`${ind}  expect(sent.filter((r) => r.status >= 400)).toEqual([]);`);
      L.push(`${ind}}`);
      break;
    case 'no-server-errors':
      // Only the site under test: an analytics or chat service having a bad moment is not this bug.
      L.push(`${ind}expect(responses.filter((r) => r.status >= 500 && new URL(r.url).origin === new URL(BASE_URL).origin)).toEqual([]);`);
      break;
    default:
      break;
  }
}

/** File name for the spec. */
export function specFileName(test) {
  const slug = String(test?.title || 'bug')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug || 'bug'}.spec.ts`;
}
