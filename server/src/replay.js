// Replaying a recording's steps: the saved test (made in the player) and the results of replay
// runs (sent by the BugSnap extension, which does the clicking). Both live in record.json under
// `replay`; a run's screenshot sits next to it as replay-<run id>.jpg.
import { normalizeTest, describeCheck } from '../public/replay-model.js';

export const MAX_RUNS = 10;
export const RUN_ID = /^[a-z0-9]{6,32}$/;

const str = (v, max) => (v === undefined || v === null ? '' : String(v).slice(0, max));
const STATUS = new Set(['passed', 'failed', 'skipped', 'not-run']);

export function cleanTest(test) {
  const t = normalizeTest(test);
  if (!t) {
    const err = new Error('That is not a replay test');
    err.status = 400;
    throw err;
  }
  return t;
}

/** A run result from the extension, kept to known fields and sizes. */
export function cleanRun(run) {
  if (!run || typeof run !== 'object') {
    const err = new Error('Missing run');
    err.status = 400;
    throw err;
  }
  const id = RUN_ID.test(String(run.id || '')) ? String(run.id) : Math.random().toString(36).slice(2, 12);
  const item = (x) => ({
    id: str(x?.id, 40),
    status: STATUS.has(x?.status) ? x.status : 'not-run',
    ...(x?.error ? { error: str(x.error, 500) } : {}),
    ...(x?.got !== undefined ? { got: str(x.got, 500) } : {}),
    ...(x?.note ? { note: str(x.note, 400) } : {}),
    ...(Number.isFinite(x?.ms) ? { ms: Math.max(0, Math.round(x.ms)) } : {}),
  });
  return {
    id,
    at: Number.isFinite(run.at) ? run.at : Date.now(),
    mode: run.mode === 'real' ? 'real' : 'simple',
    baseUrl: str(run.baseUrl, 300),
    passed: run.passed === true,
    stopped: run.stopped === true,
    durationMs: Number.isFinite(run.durationMs) ? Math.max(0, Math.round(run.durationMs)) : 0,
    finalUrl: str(run.finalUrl, 2000),
    steps: (Array.isArray(run.steps) ? run.steps : []).slice(0, 500).map(item),
    checks: (Array.isArray(run.checks) ? run.checks : []).slice(0, 100).map(item),
    console: (Array.isArray(run.console) ? run.console : []).slice(0, 20).map((c) => ({ level: str(c?.level, 10), message: str(c?.message, 500) })),
    failedRequests: (Array.isArray(run.failedRequests) ? run.failedRequests : []).slice(0, 20).map((r) => ({ method: str(r?.method, 10), url: str(r?.url, 500), status: Number(r?.status) || 0 })),
    hasShot: false,
  };
}

/** Markdown for a GitHub comment about a run. */
export function runComment(test, run, link) {
  const ok = run.passed;
  const L = [];
  L.push(ok ? '### ✅ Verified fixed with BugSnap replay' : '### ❌ Still failing in BugSnap replay');
  L.push('');
  L.push(`Replayed the recorded steps${run.baseUrl ? ` on ${run.baseUrl}` : ''} ${new Date(run.at).toISOString().replace('T', ' ').slice(0, 16)} UTC, ${run.mode === 'real' ? 'with real clicks' : 'with simple clicks'} (${(run.durationMs / 1000).toFixed(1)} s).`);
  L.push('');
  const steps = new Map((test?.steps || []).map((s, i) => [s.id, { s, i }]));
  const checks = new Map((test?.checks || []).map((c) => [c.id, c]));
  const mark = (st) => (st === 'passed' ? '✅' : st === 'failed' ? '❌' : '⏭️');
  const failedStep = run.steps.find((s) => s.status === 'failed');
  if (failedStep) {
    const s = steps.get(failedStep.id);
    L.push(`**Stopped at step ${s ? s.i + 1 : '?'}:** ${s?.s.text || ''}`);
    if (failedStep.error) L.push(`> ${failedStep.error}`);
    L.push('');
  }
  if (run.checks.length) {
    L.push('**Checks**');
    L.push('');
    for (const c of run.checks) {
      const def = checks.get(c.id);
      L.push(`- ${mark(c.status)} ${def ? describeCheck(def) : c.id}${c.status === 'failed' && c.error ? ` — ${c.error}` : ''}`);
    }
    L.push('');
  }
  L.push(`<details><summary>${run.steps.filter((s) => s.status === 'passed').length} of ${run.steps.length} steps passed</summary>`);
  L.push('');
  for (const r of run.steps) {
    const s = steps.get(r.id);
    L.push(`${s ? s.i + 1 : '-'}. ${mark(r.status)} ${s?.s.text || r.id}`);
  }
  L.push('');
  L.push('</details>');
  if (link) {
    L.push('');
    L.push(`[Open the recording](${link})`);
  }
  return L.join('\n');
}
