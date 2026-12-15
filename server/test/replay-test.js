// Replay: the test model (steps, suggested checks, Playwright export) and the server routes that
// save a test and replay runs. Starts a throwaway server (port 4818, its own data folder).
// Run: node test/replay-test.js
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTest, buildSteps, suggestChecks, toPlaywright, normalizeTest, rebase, riskySteps, pwLocator, describeCheck, pathPattern, pathFits, withoutText } from '../public/replay-model.js';
import { runComment, cleanRun } from '../src/replay.js';

const ok = (m) => console.log(`  ok  ${m}`);
const T = 1_700_000_000_000;

// ---------------------------------------------------------------- model
const target = (extra) => ({ tag: 'button', css: 'main > button', ariaRole: 'button', name: 'Place order', rect: { w: 120, h: 36 }, fx: 0.5, fy: 0.5, ...extra });
const events = [
  { type: 'navigation', transition: 'start', ts: T, url: 'https://shop.example.com/cart', text: 'Starts on Cart' },
  { type: 'action', action: 'input', ts: T + 1000, text: 'Types "a@b.co" into the "Email" field', value: 'a@b.co', target: { tag: 'input', type: 'email', ariaRole: 'textbox', label: 'Email', name: 'Email', css: '#email' } },
  { type: 'action', action: 'input', ts: T + 1500, text: 'Enters a hidden value into the "Password" field', masked: true, target: { tag: 'input', type: 'password', ariaRole: 'textbox', label: 'Password', css: '#pw' } },
  { type: 'action', action: 'select', ts: T + 1800, text: 'Selects "Express" in the "Shipping" dropdown', value: ['express'], labels: ['Express'], target: { tag: 'select', ariaRole: 'combobox', label: 'Shipping', css: '#ship' } },
  { type: 'action', action: 'click', ts: T + 2000, text: 'Clicks the "Place order" button', target: target() },
  { type: 'action', action: 'click', ts: T + 2200, text: 'Clicks the "Place order" button', target: target() }, // double click
  { type: 'network', ts: T + 2300, method: 'POST', url: 'https://shop.example.com/api/orders?x=1', status: 500, resourceType: 'fetch', via: 'fetch' },
  { type: 'network', ts: T + 2300, method: 'GET', url: 'https://cdn.example.com/logo.png', status: 404, resourceType: 'image' },
  { type: 'network', ts: T + 2300, method: 'GET', url: 'https://shop.example.com/api/orders?x=1', status: 500, via: 'timing', resourceType: 'fetch' }, // same call, from resource timing
  { type: 'console', ts: T + 2400, level: 'error', message: "TypeError: Cannot read properties of undefined (reading 'id')\n    at submit (app.js:1)" },
  { type: 'console', ts: T + 2401, level: 'error', message: 'Failed to load resource: the server responded with a status of 500' },
  { type: 'navigation', transition: 'link', ts: T + 3000, url: 'https://shop.example.com/orders/new', text: 'Navigates to orders' },
  { type: 'action', action: 'assert', ts: T + 3500, text: 'Checks that "Order total" shows "$12"', check: { kind: 'element-text', text: '$12' }, target: { tag: 'span', text: 'Order total: $12', css: '#total' } },
  { type: 'navigation', transition: 'typed', ts: T + 9000, url: 'https://shop.example.com/account', text: 'Opens account from the address bar' },
  { type: 'action', action: 'upload', ts: T + 9500, text: 'Chooses 1 file in a file picker', target: { tag: 'input', type: 'file', css: '#f' } },
  // Recorded before 1.12: no target, value only in the sentence.
  { type: 'action', action: 'input', ts: T + 9800, text: 'Types "old way" into the "Search" field', role: 'field', name: 'Search', selector: 'header > input' },
];

const { steps, startUrl } = buildSteps(events);
assert.equal(startUrl, 'https://shop.example.com/cart');
assert.deepEqual(steps.map((s) => s.kind), ['goto', 'fill', 'fill', 'select', 'click', 'assert', 'goto', 'upload', 'fill']);
const click = steps[4];
assert.equal(click.waitsForNav, true, 'a page change right after a click waits on that click');
assert.equal(click.navUrl, 'https://shop.example.com/orders/new');
assert.equal(steps[2].secret, true, 'masked field is a hidden value');
assert.equal(steps[2].value, '', 'hidden value is never stored');
assert.equal(steps[7].on, false, 'uploads start turned off');
assert.equal(steps[8].value, 'old way', 'old recordings: value read from the sentence');
assert.equal(steps[8].target.legacy, true);
assert.equal(steps[8].target.ariaRole, 'textbox');
assert.deepEqual(steps[5].check, { kind: 'element-text', text: '$12' }, 'checks added while recording become steps');
ok('steps from a recording');

const checks = suggestChecks(events);
assert.deepEqual(checks.map((c) => c.kind), ['no-console-error', 'request-ok', 'no-server-errors']);
assert.ok(checks[0].match.startsWith('TypeError: Cannot read properties'), 'console check uses the first line of the error');
assert.ok(!checks[0].match.includes('\n'));
assert.deepEqual([checks[1].method, checks[1].path], ['POST', '/api/orders'], 'failed API call becomes a check; failed images do not');
assert.equal(suggestChecks([]).length, 1, 'with no errors: one "no console errors" check, off');
assert.equal(suggestChecks([])[0].on, false);
ok('suggested checks come from what went wrong');

const test = buildTest({ events, meta: { title: 'Order fails', env: { viewport: { width: 1280, height: 720 } } } });
assert.equal(test.title, 'Order fails');
assert.deepEqual(test.viewport, { width: 1280, height: 720 });
assert.equal(rebase('https://shop.example.com/cart?a=1#x', 'http://localhost:3000'), 'http://localhost:3000/cart?a=1#x');
assert.equal(rebase('https://shop.example.com/cart', ''), 'https://shop.example.com/cart');
assert.equal(riskySteps(test).length, 1, '"Place order" is flagged as risky');
assert.equal(describeCheck({ kind: 'request-ok', method: 'POST', path: '/api/orders' }), 'POST /api/orders succeeds');

// normalizeTest drops junk and keeps known fields
const n = normalizeTest({ ...test, baseUrl: 'javascript:alert(1)', steps: [...test.steps, { kind: 'eval', text: 'x' }], checks: [...test.checks, { kind: 'nope' }] });
assert.equal(n.baseUrl, '');
assert.equal(n.steps.length, test.steps.length);
assert.equal(n.checks.length, test.checks.length);
assert.equal(normalizeTest({ ...test, baseUrl: 'http://localhost:3000/some/path' }).baseUrl, 'http://localhost:3000');
ok('test model: rebase, risky steps, cleaning');

// Locators: strongest way first
assert.equal(pwLocator({ testId: { attr: 'data-testid', value: 'buy' }, id: 'x' }), "page.getByTestId('buy')");
assert.equal(pwLocator({ testId: { attr: 'data-cy', value: 'buy' } }), `page.locator('[data-cy="buy"]')`);
assert.equal(pwLocator({ id: 'email', label: 'Email' }), `page.locator('[id="email"]')`);
assert.equal(pwLocator({ tag: 'input', ariaRole: 'textbox', label: 'Email', name: 'Email' }), "page.getByLabel('Email', { exact: true })");
assert.equal(pwLocator({ ariaRole: 'button', name: "Don't stop" }), "page.getByRole('button', { name: 'Don\\'t stop', exact: true })");
// ---- Audit fixes
{
  // Ids in addresses become *; slugs stay.
  assert.equal(pathPattern('/api/orders/8812/items'), '/api/orders/*/items');
  assert.equal(pathPattern('/api/users/3f2b1c9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f'), '/api/users/*');
  assert.equal(pathPattern('/courses/python-interview-crash-course'), '/courses/python-interview-crash-course');
  assert.equal(pathPattern('/api/v1/orders'), '/api/v1/orders');
  assert.ok(pathFits('/api/orders/99/', '/api/orders/*'));
  assert.ok(!pathFits('/api/orders', '/api/orders/*'));
  assert.ok(!pathFits('/api/orders/9/x', '/api/orders/*'));
  const ev = [
    { type: 'navigation', transition: 'start', ts: T, url: 'https://s.example.com/cart' },
    { type: 'action', action: 'click', ts: T + 100, text: 'Checks the "Gift wrap" checkbox', checked: true, target: { tag: 'input', type: 'checkbox', ariaRole: 'checkbox', name: 'Gift wrap', css: '#gift' } },
    { type: 'action', action: 'click', ts: T + 200, text: 'Clicks the "Place order" button', target: target() },
    { type: 'network', ts: T + 300, method: 'POST', url: 'https://s.example.com/api/orders/8812/pay', status: 502, via: 'fetch', resourceType: 'fetch' },
    // A slow order: the confirmation page opens 6 s after the click (a link navigation).
    { type: 'navigation', transition: 'link', ts: T + 6200, url: 'https://s.example.com/orders/8812/confirmation' },
    // Typed into the address bar later: still its own step.
    { type: 'navigation', transition: 'typed', ts: T + 9000, url: 'https://s.example.com/account' },
  ];
  const { steps: st } = buildSteps(ev);
  assert.deepEqual(st.map((s) => s.kind), ['goto', 'click', 'click', 'goto']);
  assert.equal(st[1].checked, true, 'checkbox keeps the state it ended in');
  assert.equal(normalizeTest({ steps: st, checks: [] }).steps[1].checked, true, 'kept when saved');
  assert.equal(st[2].waitsForNav, true, 'slow page belongs to the click');
  assert.equal(st[2].navAfterMs, 6000);
  assert.equal(normalizeTest({ steps: st, checks: [] }).steps[2].navAfterMs, 6000);
  const sc = suggestChecks(ev);
  assert.ok(sc.some((c) => c.kind === 'request-ok' && c.path === '/api/orders/*/pay'), 'request check path uses *');
  const sp = toPlaywright({ steps: st, checks: sc, startUrl: 'https://s.example.com/cart' });
  assert.match(sp, /\/\^\\\/api\\\/orders\\\/\[\^\/\]\+\\\/pay\\\/\?\$\/\.test/);
  // "Shows text" checks: found without the text being checked.
  assert.deepEqual(withoutText({ tag: 'span', css: '#total', name: '$12', text: '$12', nth: 2, of: 3, context: 'Summary' }), { tag: 'span', css: '#total', context: 'Summary' });
  const sp2 = toPlaywright({ steps: [{ id: 'g', kind: 'goto', url: 'https://s.example.com/' }], checks: [{ id: 'c1', kind: 'element-text', text: '$13', target: { tag: 'span', css: '#total', text: '$12', ariaRole: '', name: '$12' } }] });
  assert.match(sp2, /expect\(page\.locator\('#total'\)\)\.toContainText\('\$13'\)/);
  ok('audit fixes: id paths, slow pages, checkbox state, text checks');
}
{
  // Double-clicks, keys that choose a suggestion, and how they export.
  const q = { tag: 'input', ariaRole: 'combobox', name: 'Search', css: '#q' };
  const cell = { tag: 'td', name: 'Q3', text: 'Q3', css: 'td' };
  const ev = [
    { type: 'navigation', transition: 'start', ts: T, url: 'https://a.example.com/' },
    { type: 'action', action: 'input', ts: T + 100, text: 'Types "pyt" into the "Search" field', value: 'pyt', target: q },
    { type: 'action', action: 'key', key: 'ArrowDown', ts: T + 200, text: 'Presses ↓ in the "Search" field', target: q },
    { type: 'action', action: 'key', key: 'ArrowDown', ts: T + 300, text: 'Presses ↓ in the "Search" field', target: q },
    { type: 'action', action: 'key', key: 'Enter', ts: T + 400, text: 'Presses Enter in the "Search" field', target: q },
    { type: 'action', action: 'click', ts: T + 1000, text: 'Clicks on "Q3"', target: cell },
    { type: 'action', action: 'click', ts: T + 1100, text: 'Clicks on "Q3"', target: cell },
    { type: 'action', action: 'dblclick', ts: T + 1120, text: 'Double-clicks on "Q3"', target: cell },
    { type: 'action', action: 'key', key: 'F5', ts: T + 2000, text: 'Presses F5', target: q }, // unknown key: Enter
  ];
  const { steps: st } = buildSteps(ev);
  assert.deepEqual(st.map((s) => [s.kind, s.key || '', s.repeat || 0]), [['goto', '', 0], ['fill', '', 0], ['press', 'ArrowDown', 2], ['press', 'Enter', 0], ['dblclick', '', 0], ['press', 'Enter', 0]]);
  assert.equal(st[2].text, 'Presses ↓ 2 times in the "Search" field');
  const n = normalizeTest({ steps: st, checks: [] });
  assert.equal(n.steps[2].repeat, 2);
  assert.equal(n.steps[4].kind, 'dblclick');
  assert.equal(normalizeTest({ steps: [{ kind: 'press', key: 'Delete', repeat: 99 }], checks: [] }).steps[0].key, 'Enter');
  const sp = toPlaywright(n);
  assert.match(sp, /for \(let n = 0; n < 2; n\+\+\) await page\.getByRole\('combobox', \{ name: 'Search', exact: true \}\)\.press\('ArrowDown'\);/);
  assert.match(sp, /getByText\('Q3', \{ exact: true \}\)\.dblclick\(\);/);
  const cb = toPlaywright({ steps: [{ id: 'g', kind: 'goto', url: 'https://a.example.com/' }, { id: 'c', kind: 'click', checked: false, target: { tag: 'input', ariaRole: 'checkbox', name: 'Gift', css: '#g' } }], checks: [] });
  assert.match(cb, /getByRole\('checkbox', \{ name: 'Gift', exact: true \}\)\.setChecked\(false\);/);
  ok('double-clicks, ↑/↓ choices, checkbox export');

{
  // New tabs: the click that opened one, the steps in it, back to the first tab. The new tab's
  // first page came with the click (no separate Open step).
  const T = 1_800_000_000_000;
  const L = { tag: 'a', ariaRole: 'link', name: 'Docs', css: 'a', href: '/docs' };
  const B = { tag: 'button', ariaRole: 'button', name: 'Copy', css: 'button' };
  const { steps } = buildSteps([
    { type: 'navigation', transition: 'start', ts: T, url: 'https://a.com/', tabId: 5 },
    { type: 'action', action: 'click', ts: T + 100, text: 'Clicks the "Docs" link', target: L, tabId: 5 },
    { type: 'navigation', transition: 'tab_open', ts: T + 150, tabId: 5, newTabId: 9, url: 'https://a.com/docs' },
    { type: 'navigation', transition: 'link', ts: T + 600, tabId: 9, url: 'https://a.com/docs' },
    { type: 'action', action: 'click', ts: T + 2000, text: 'Clicks the "Copy" button', target: B, tabId: 9 },
    { type: 'action', action: 'click', ts: T + 3500, text: 'Clicks the "Docs" link', target: L, tabId: 5 },
  ]);
  assert.deepEqual(steps.map((x) => [x.kind, x.tab || 0, x.opensTab || 0]), [['goto', 0, 0], ['click', 0, 1], ['click', 1, 0], ['click', 0, 0]]);
  assert.equal(normalizeTest({ startUrl: 'https://a.com/', steps }).steps[1].opensTab, 1);
  const spec = toPlaywright({ steps, checks: [] });
  assert.ok(spec.includes("type Page"), "type Page");
  assert.ok(spec.includes("async ({ page, context })"), "async ({ page, context })");
  assert.ok(spec.includes("const opened1 = context.waitForEvent('page');"), "const opened1 = context.waitForEvent('page');");
  assert.ok(spec.includes("tabs[1] = await opened1;"), "tabs[1] = await opened1;");
  assert.ok(spec.indexOf('page = tabs[1]') < spec.indexOf("name: 'Copy'") && spec.indexOf("name: 'Copy'") < spec.indexOf('page = tabs[0]'), 'switches to the new tab and back');
  // One tab only: the spec stays as before.
  assert.ok(!/context|tabs\[/.test(toPlaywright({ steps: [steps[0], steps[3]], checks: [] })), 'one tab: no tab code');
  ok('new tabs: steps know their tab; export follows it');

  // Hover menus, long lists, web components and frames in the export.
  const hover = toPlaywright({ steps: [{ id: 'h', kind: 'click', on: true, text: 'x', target: { tag: 'button', ariaRole: 'button', name: 'Laptops', css: 'b' }, hoverFirst: { tag: 'button', ariaRole: 'button', name: 'Products', css: 'a' } }], checks: [] });
  assert.ok(hover.includes("await page.getByRole('button', { name: 'Products', exact: true }).hover();\n  await page.getByRole('button', { name: 'Laptops', exact: true }).click();"), "await page.getByRole('button', { name: 'Products', exact: true }).hover();\n  await page.getByRole('button', { name: 'Laptops', exact: true }).click();");
  const list = toPlaywright({ steps: [{ id: 'l', kind: 'click', on: true, text: 'x', target: { tag: 'button', ariaRole: 'button', name: 'Item 420', css: '#list > button', scroller: { css: '#list', top: 12560 } } }], checks: [] });
  assert.ok(list.includes("await page.locator('#list').evaluate((el, top) => (el.scrollTop = top), 12560);"), "await page.locator('#list').evaluate((el, top) => (el.scrollTop = top), 12560);");
  assert.equal(pwLocator({ tag: 'button', css: 'div > button', shadow: ['buy-box'] }), "page.locator('buy-box').locator('div > button')");
  assert.equal(pwLocator({ tag: 'button', ariaRole: 'button', name: 'Pay', css: 'button', frame: { url: 'https://pay.example/embed/card?x=1' } }), "page.frameLocator('iframe[src*=\"/embed/card\"]').getByRole('button', { name: 'Pay', exact: true })");
  assert.equal(pwLocator({ tag: 'a', ariaRole: 'link', name: 'Go', css: 'a', href: '/go', frame: { url: 'https://a.com/w', name: 'widget' } }), "page.frameLocator('iframe[name=\"widget\"]').getByRole('link', { name: 'Go', exact: true }).and(page.frameLocator('iframe[name=\"widget\"]').locator('[href$=\"/go\"]'))");
  // Kept when steps are saved.
  const kept = normalizeTest({ startUrl: 'https://a.com/', steps: [{ id: 'k', kind: 'click', on: true, text: 'x', target: { css: 'a', shadow: ['x-y'], frame: { url: 'https://a.com/f' }, scroller: { css: '#l', top: 5 } }, hoverFirst: { css: 'm' }, tab: 2, opensTab: 3 }] }).steps[0];
  assert.deepEqual([kept.target.shadow, kept.target.frame.url, kept.target.scroller.top, kept.hoverFirst.css, kept.tab, kept.opensTab], [['x-y'], 'https://a.com/f', 5, 'm', 2, 3]);
  ok('hover menus, long lists, web components and frames: kept and exported');
}
}

// Look-alikes: the link address, the page a click opened (older recordings), or the position.
assert.equal(pwLocator({ tag: 'a', ariaRole: 'link', name: 'Resume', href: '/courses/sql' }), "page.getByRole('link', { name: 'Resume', exact: true }).and(page.locator('[href$=\"/courses/sql\"]'))");
assert.match(pwLocator({ tag: 'a', ariaRole: 'link', name: 'Resume' }, 'https://x.com/courses/python-interview-crash-course'), /href\$="\/courses\/python-interview-crash-course"/);
assert.equal(pwLocator({ tag: 'a', ariaRole: 'link', name: 'Open' }, 'https://x.com/orders/aB3dE5fG7hJ9kL1mN3pQ5r'), "page.getByRole('link', { name: 'Open', exact: true })");
assert.equal(pwLocator({ tag: 'button', ariaRole: 'button', name: 'Edit', nth: 3, of: 5 }), "page.getByRole('button', { name: 'Edit', exact: true }).nth(2)");
assert.equal(pwLocator({ id: 'go', nth: 2, of: 3, href: '/x', tag: 'a' }), "page.locator('[id=\"go\"]')");
assert.equal(pwLocator({ css: 'div > a' }), "page.locator('div > a')");
ok('Playwright locators');

const spec = toPlaywright(test, { link: 'http://localhost:4800/r/abc' });
assert.match(spec, /^import \{ test, expect \} from '@playwright\/test';/);
assert.match(spec, /const BASE_URL = process\.env\.BASE_URL \|\| 'https:\/\/shop\.example\.com';/);
assert.match(spec, /await page\.goto\(at\('\/cart'\)\);/);
assert.match(spec, /getByLabel\('Email', \{ exact: true \}\)\.fill\('a@b\.co'\);/);
assert.match(spec, /fill\(process\.env\.BUGSNAP_SECRET_1 \?\? ''\);/, 'hidden values come from the environment');
assert.match(spec, /selectOption\('express'\);/);
assert.match(spec, /getByRole\('button', \{ name: 'Place order', exact: true \}\)\.click\(\);/);
assert.match(spec, /waitForURL\(\(u\) => u\.pathname === '\/orders\/new'\);/);
assert.match(spec, /toContainText\('\$12'\);/);
assert.doesNotMatch(spec, /setInputFiles/, 'turned-off steps are left out');
assert.match(spec, /consoleErrors\.filter\(\(t\) => t\.includes\('TypeError: Cannot read properties/);
assert.match(spec, /r\.method === 'POST' && new URL\(r\.url\)\.pathname === '\/api\/orders'/);
assert.match(spec, /responses\.filter\(\(r\) => r\.status >= 500 && new URL\(r\.url\)\.origin === new URL\(BASE_URL\)\.origin\)/);
assert.match(spec, /BUGSNAP_SECRET_1: Enters a hidden value/);
// Generated code is valid JavaScript once the TypeScript bits are removed.
const js = spec
  .replace(/^import .*$/m, 'const test = () => {}; const expect = () => {};')
  .replace(/: \{ method: string; url: string; status: number \}\[\]/g, '')
  .replace(/: string\[\]/g, '')
  .replace(/ as const/g, '')
  .replace(/\(path: string\)/g, '(path)')
  .replace(/ as HTMLFormElement/g, '');
new Function(js);
// Strings with quotes, backslashes and new lines stay inside their quotes.
const tricky = toPlaywright({ ...test, title: "It's \\ broken\nreally", steps: [{ id: 'a', kind: 'fill', on: true, text: 't', value: "a'b\\c\nd e", target: { css: 'input' } }], checks: [] });
assert.ok(tricky.includes("fill('a\\'b\\\\c\\nd\\u2028e')"), tricky);
new Function(tricky.replace(/^import .*$/m, 'const test = () => {};').replace(/\(path: string\)/g, '(path)'));
ok('Playwright spec');

// Run results and the GitHub comment
const run = cleanRun({ id: 'abc123def', at: T, mode: 'real', passed: false, durationMs: 4200, steps: [{ id: test.steps[0].id, status: 'passed' }, { id: test.steps[1].id, status: 'failed', error: 'Could not find the element on the page' }], checks: [{ id: test.checks[0].id, status: 'not-run' }], evil: '<script>' });
assert.equal(run.evil, undefined);
const md = runComment(test, run, 'https://x.test/r/abc#replay');
assert.match(md, /Still failing/);
assert.match(md, /Stopped at step 2:/);
assert.match(md, /Could not find the element/);
assert.match(md, /\[Open the recording\]\(https:\/\/x\.test\/r\/abc#replay\)/);
assert.match(runComment(test, { ...run, passed: true, steps: [] }, ''), /Verified fixed/);
ok('run results and GitHub comment');

// ---------------------------------------------------------------- server routes
const PORT = Number(process.env.REPLAY_TEST_PORT || 4818);
if (PORT === 4800) throw new Error('Port 4800 is the real BugSnap server: use another port.');
const BASE = `http://127.0.0.1:${PORT}`;
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-replay-'));
const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir };
for (const k of Object.keys(env)) if (/^(GOOGLE_|DRIVE_|VIEWER_URL|ANTHROPIC_|GITHUB_TOKEN|UPLOAD_TOKEN|HOST$|REQUIRE_LOGIN|S3_)/.test(k)) delete env[k];
const server = spawn(process.execPath, ['src/index.js'], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
const api = async (method, p, body) => {
  const res = await fetch(`${BASE}${p}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

try {
  const end = Date.now() + 20000;
  while (!(await fetch(`${BASE}/api/version`).then((r) => r.ok).catch(() => false))) {
    if (Date.now() > end) throw new Error(`server did not start\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  const created = await api('POST', '/api/recordings', { meta: { title: 'Order fails', mode: 'tab' } });
  assert.equal(created.status, 201);
  const id = created.data.id;
  await api('POST', `/api/recordings/${id}/finalize`, { events, startedAt: T, endedAt: T + 10000, durationMs: 10000 });

  const got = await api('GET', `/api/recordings/${id}`);
  const fill = got.data.events.find((e) => e.action === 'input' && e.target);
  assert.equal(fill.value, 'a@b.co', 'typed values are kept');
  assert.equal(fill.target.label, 'Email', 'element details are kept');

  const bad = await api('PUT', `/api/recordings/${id}/replay`, { test: 'nope' });
  assert.equal(bad.status, 400);
  const put = await api('PUT', `/api/recordings/${id}/replay`, { test: { ...test, baseUrl: 'http://localhost:3000' } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.test.baseUrl, 'http://localhost:3000');
  ok('test saved');

  // A tiny JPEG (1x1) as the end-of-run screenshot.
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
  for (let i = 0; i < 12; i++) {
    const r = await api('POST', `/api/recordings/${id}/replay/runs`, { run: { ...run, id: `run${String(i).padStart(4, '0')}`, at: T + i }, shot: jpeg });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  }
  const after = await api('GET', `/api/recordings/${id}?events=0`);
  assert.equal(after.data.replay.runs.length, 10, 'only the last 10 runs are kept');
  assert.equal(after.data.replay.runs[0].id, 'run0011', 'newest first');
  assert.equal(after.data.replay.runs[0].hasShot, true);
  const shot = await fetch(`${BASE}/api/recordings/${id}/replay/runs/run0011/shot`);
  assert.equal(shot.status, 200);
  assert.equal(shot.headers.get('content-type'), 'image/jpeg');
  const files = await fs.readdir(path.join(dataDir, id));
  assert.equal(files.filter((f) => f.startsWith('replay-')).length, 10, 'screenshots of dropped runs are deleted');
  assert.equal((await fetch(`${BASE}/api/recordings/${id}/replay/runs/..%2Frecord/shot`)).status, 404);
  ok('runs saved, capped, screenshots served');

  const gh = await api('POST', `/api/recordings/${id}/replay/runs/run0011/github`, {});
  assert.equal(gh.status, 400);
  assert.match(gh.data.error, /no GitHub issue/);
  ok('posting to GitHub needs an issue');

  // The player serves the new modules.
  for (const f of ['replay-model.js', 'viewer-replay.js']) assert.equal((await fetch(`${BASE}/${f}`)).status, 200, f);
  ok('player modules served');
} finally {
  server.kill();
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
}
console.log('replay test passed');
