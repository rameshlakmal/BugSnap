// The technical details in a bug report: picked by the AI, written from the captured data.
import assert from 'node:assert/strict';
import { reportContext, finishReport } from '../src/ai.js';
import { collectEvidence, technicalDetails, withoutTechnical } from '../public/tech-details.js';
import { toNotionBlocks, toJiraWiki } from '../src/integrations.js';

const T = 1_700_000_000_000;
const page = 'https://shop.test/checkout';
const err = "TypeError: Cannot read properties of undefined (reading 'id')";
const events = [
  { type: 'navigation', ts: T, text: 'Opens Checkout', url: page },
  { type: 'action', action: 'input', ts: T + 1000, url: page, text: 'Types in "Email"', role: 'field', name: 'Email', selector: '#email', target: { id: 'email' } },
  { type: 'action', action: 'click', ts: T + 2000, url: page, text: 'Clicks "Pay now"', role: 'button', name: 'Pay now', selector: 'form > button', target: { testId: { attr: 'data-testid', value: 'pay' }, nth: 2, of: 3 } },
  { type: 'network', via: 'fetch', ts: T + 1500, method: 'GET', url: 'https://shop.test/api/cart?id=4', status: 200, responseBody: '{"owner":"Maya"}' },
  { type: 'network', via: 'fetch', ts: T + 2100, method: 'POST', url: 'https://shop.test/api/orders', status: 500, statusText: 'Internal Server Error', requestBody: '{"email":"maya@example.com","ship":"express"}', responseBody: '{"error":"payment_down ``` "}' },
  { type: 'network', via: 'timing', ts: T + 2100, method: 'GET', url: 'https://shop.test/api/orders', status: 500 },
  { type: 'console', level: 'warn', ts: T + 100, message: 'Slow font', url: page },
  { type: 'console', level: 'error', ts: T + 2200, url: page, message: `${err}\n${err}\n    at pay (https://shop.test/app.js:48:58)`, stack: '    at log (https://shop.test/app.js:51:13)' },
  { type: 'console', level: 'error', ts: T + 2300, url: page, message: 'ads blocked' },
  { type: 'console', level: 'error', ts: T + 2400, url: page, message: 'ads blocked' },
];
const record = { startedAt: T, meta: { startUrl: 'https://shop.test/', env: { browser: 'Chrome 131', os: 'Windows 11' }, viewport: { width: 1366, height: 768 } } };
const ctx = reportContext({ record, events, link: 'https://x.test/1', description: 'pay does nothing', kind: 'bug' });

assert.equal(ctx.steps.length, 3);
assert.match(ctx.steps[2], /^S3 \[0:02 \| 2s\] Clicks "Pay now"/);
assert.match(ctx.console[0], /^E1 .*TypeError/, 'errors come before warnings');
assert.match(ctx.console[1], /^E2 .*ads blocked.*\(2 times\)/);
assert.equal(ctx.network.length, 1, "the browser's copy of a request is left out");
assert.match(ctx.calls[0], /^N2 .*api\/cart/);

const report = '# Checkout - Pay does nothing\n\n## Expected result\nThe order page opens.';
const md = finishReport(`${report}\n\nEvidence: S3, E1, N1`, ctx);
assert.ok(md.startsWith(report));
assert.doesNotMatch(md, /Evidence:/);
assert.match(md, /Page: https:\/\/shop\.test\/checkout\nRecording started on: https:\/\/shop\.test\//);
assert.match(md, /- "Pay now" button \| data-testid="pay" \| css: form > button \| 2 of 3 alike/);
assert.equal(md.split(err).length, 2, 'the repeated first line is written once');
assert.match(md, /   at pay \(https:\/\/shop\.test\/app\.js:48:58\)/);
assert.match(md, /POST https:\/\/shop\.test\/api\/orders -> 500 Internal Server Error\n   sent fields: email, ship\n   response: \{"error":"payment_down/);
assert.doesNotMatch(md, /maya@example|ads blocked|api\/cart|picked automatically/);
assert.equal(md.match(/```/g).length, 2, 'captured ``` cannot close the block');

// A request that worked can be picked, without the data it returned.
const cart = finishReport(`${report}\n**Evidence:** N2`, ctx);
assert.match(cart, /GET https:\/\/shop\.test\/api\/cart\?id=4 -> 200/);
assert.doesNotMatch(cart, /Maya|Evidence|TypeError/);

// Nothing fits: page and environment only.
const none = finishReport(`${report}\nEvidence: none`, ctx);
assert.match(none, /Environment: Chrome 131, Windows 11, viewport 1366x768/);
assert.doesNotMatch(none, /Console:|Network requests:|Elements used/);

// No line, or made-up ids: the likely items, and it says so.
for (const end of ['', '\n\nEvidence: E99']) {
  const auto = finishReport(report + end, ctx);
  assert.match(auto, /TypeError/);
  assert.match(auto, /picked automatically/);
  assert.doesNotMatch(auto, /Slow font|api\/cart/);
}
// A section the model wrote itself is replaced; a sentence that mentions evidence stays.
const own = finishReport(`${report}\nEvidence: the banner is missing.\n\n## Technical details\nmade up\n\nEvidence: S3`, ctx);
assert.doesNotMatch(own, /made up/);
assert.match(own, /Evidence: the banner is missing/);
assert.equal(own.match(/## Technical details/g).length, 1);
assert.match(own, /"Pay now" button/);
assert.doesNotMatch(own, /TypeError/);

// A pasted image or a customer's link has nothing to add.
assert.equal(technicalDetails({ meta: { env: { browser: 'Chrome' } }, evidence: collectEvidence([]) }), '');

assert.equal(withoutTechnical(md), report);
assert.equal(withoutTechnical(`${md}\n\n## Notes\nkept`), `${report}\n\n## Notes\nkept`);
assert.equal(withoutTechnical(report), report);

// Long blocks reach Notion whole, and Jira gets a code block.
const long = `\`\`\`text\n${'x'.repeat(4500)}\n\`\`\``;
assert.equal(toNotionBlocks(long)[0].code.rich_text.map((t) => t.text.content).join('').length, 4500);
assert.match(toJiraWiki(md), /h2\. Technical details[\s\S]*\{code\}\nPage: /);
console.log('report test passed');
