// "Create" runs here, not in the dialog. The dialog sends what to do (trim the video, then create
// the GitHub issue or send to Jira, GitLab, Slack or Notion) and closes at once; the server does the
// work and keeps the outcome. Jobs are saved in each recording's folder (jobs.json, never shared),
// so they survive a restart, and a failed one can be tried again.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';

const KEEP = 20; // per recording
const now = () => new Date().toISOString();

/** What the browser may see of a job: never the issue text it carries. */
export const publicJob = (j) =>
  j && {
    id: j.id,
    kind: j.kind,
    status: j.status,
    step: j.step,
    title: j.title || '',
    result: j.result || null,
    error: j.error || '',
    createdAt: j.createdAt,
    finishedAt: j.finishedAt || null,
  };

export class Jobs {
  /**
   * @param {object} o
   * @param {import('./storage/local.js').LocalStorage} o.storage
   * @param {(id: string, trim: {start:number,end:number,rev:number}) => Promise<void>} o.trim
   * @param {(id: string, kind: string, payload: object) => Promise<object>} o.deliver  returns {url?, number?, label?}
   */
  constructor({ storage, trim, deliver }) {
    this.storage = storage;
    this.trim = trim;
    this.deliver = deliver;
    this.chains = new Map(); // recording id -> promise: one job at a time per recording
    this.waiters = new Map(); // job id -> Set of resolve()
  }

  path(id) {
    return this.storage.file(id, 'jobs.json');
  }

  async list(id) {
    try {
      const list = JSON.parse(await fs.readFile(this.path(id), 'utf8'));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async edit(id, fn) {
    return this.storage.withLock(`jobs:${id}`, async () => {
      const list = await this.list(id);
      const out = fn(list) ?? list;
      await fs.writeFile(this.path(id), JSON.stringify(out.slice(0, KEEP)));
      return out;
    });
  }

  async get(id, jobId) {
    return (await this.list(id)).find((j) => j.id === jobId) || null;
  }

  async patch(id, jobId, patch) {
    let job = null;
    await this.edit(id, (list) => {
      const i = list.findIndex((j) => j.id === jobId);
      if (i >= 0) job = list[i] = { ...list[i], ...patch };
    });
    if (job && (job.status === 'done' || job.status === 'failed')) this.wake(jobId, job);
    return job;
  }

  /** Queue a job. kind: 'trim' (only cut the video), 'github', or an integration ('jira', …). */
  async add(id, { kind, trim, payload, title }) {
    const record = await this.storage.get(id);
    const job = {
      id: crypto.randomBytes(8).toString('hex'),
      kind,
      status: 'queued',
      step: trim ? 'trim' : kind,
      title: String(title || '').slice(0, 200),
      // The cut belongs to the video as it is now; if it changes first, the cut is not applied twice.
      trim: trim ? { start: Number(trim.start) || 0, end: Number(trim.end) || 0, rev: record.videoRev || 0 } : null,
      payload: payload || null,
      createdAt: now(),
    };
    await this.edit(id, (list) => [job, ...list]);
    this.schedule(id, job.id);
    return job;
  }

  /** Try a failed job again. */
  async retry(id, jobId) {
    const job = await this.get(id, jobId);
    if (!job) return null;
    if (job.status !== 'failed') return job;
    const fresh = await this.patch(id, jobId, { status: 'queued', step: job.trimmed || !job.trim ? job.kind : 'trim', error: '', finishedAt: null });
    this.schedule(id, jobId);
    return fresh;
  }

  async remove(id, jobId) {
    await this.edit(id, (list) => list.filter((j) => j.id !== jobId || j.status === 'running' || j.status === 'queued'));
  }

  schedule(id, jobId) {
    const prev = this.chains.get(id) || Promise.resolve();
    const next = prev.then(() => this.run(id, jobId)).catch(() => {});
    this.chains.set(id, next);
    next.finally(() => this.chains.get(id) === next && this.chains.delete(id));
  }

  async run(id, jobId) {
    let job = await this.get(id, jobId);
    if (!job || job.status !== 'queued') return;
    job = await this.patch(id, jobId, { status: 'running', startedAt: now() });
    try {
      if (job.trim && !job.trimmed) {
        await this.patch(id, jobId, { step: 'trim' });
        const record = await this.storage.get(id);
        if ((record.videoRev || 0) === job.trim.rev) await this.trim(id, job.trim);
        job = await this.patch(id, jobId, { trimmed: true });
      }
      let result = null;
      if (job.kind !== 'trim') {
        await this.patch(id, jobId, { step: job.kind, sending: true });
        result = await this.deliver(id, job.kind, job.payload || {});
      }
      await this.patch(id, jobId, { status: 'done', step: 'done', sending: false, result, finishedAt: now() });
      console.log(`[job ${id}] ${job.kind} done${result?.url ? `: ${result.url}` : ''}`);
    } catch (err) {
      await this.patch(id, jobId, { status: 'failed', sending: false, error: String(err?.message || err).slice(0, 500), finishedAt: now() });
      console.warn(`[job ${id}] ${job.kind} failed: ${err?.message || err}`);
    }
  }

  /** Resolves with the job once it is done or failed, or after `ms` with it as it is then. */
  async wait(id, jobId, ms) {
    const job = await this.get(id, jobId);
    if (!job || job.status === 'done' || job.status === 'failed' || !ms) return job;
    return new Promise((resolve) => {
      const set = this.waiters.get(jobId) || new Set();
      this.waiters.set(jobId, set);
      const done = (j) => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size) this.waiters.delete(jobId);
        resolve(j);
      };
      const timer = setTimeout(async () => done(await this.get(id, jobId)), ms);
      set.add(done);
    });
  }

  wake(jobId, job) {
    for (const done of [...(this.waiters.get(jobId) || [])]) done(job);
  }

  /**
   * After a restart: queued jobs run again. One that was mid-send is marked failed rather than
   * sent twice (the issue may already exist).
   */
  async resume(ids) {
    for (const id of ids) {
      const list = await this.list(id);
      for (const job of list.filter((j) => j.status === 'queued' || j.status === 'running').reverse()) {
        if (job.status === 'running' && job.sending) {
          await this.patch(id, job.id, {
            status: 'failed',
            sending: false,
            error: 'BugSnap stopped while this was being sent. Check whether it arrived before trying again.',
            finishedAt: now(),
          });
        } else {
          await this.patch(id, job.id, { status: 'queued' });
          this.schedule(id, job.id);
        }
      }
    }
  }
}
