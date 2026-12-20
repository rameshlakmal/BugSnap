// A small Chrome DevTools Protocol client over Node's built-in WebSocket: one connection per
// browser tab on the phone, reached through the adb port forward.

/** The tabs of a browser: GET /json/list on its forwarded port. */
export async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`DevTools answered ${res.status}`);
  return res.json();
}

export async function browserVersion(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(4000) });
  return res.ok ? res.json() : {};
}

export class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.onClose = null;
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => (ws.close(), reject(new Error('DevTools did not answer'))), 6000);
      ws.addEventListener('open', () => (clearTimeout(timer), resolve(this)));
      ws.addEventListener('error', () => (clearTimeout(timer), reject(new Error('DevTools connection failed'))));
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const p of this.pending.values()) p.reject(new Error('DevTools connection closed'));
        this.pending.clear();
        this.onClose?.();
      });
      ws.addEventListener('message', (e) => {
        let msg;
        try {
          msg = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString());
        } catch {
          return;
        }
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || 'DevTools error'));
          else p.resolve(msg.result || {});
        } else if (msg.method) {
          for (const fn of this.handlers.get(msg.method) || []) {
            try {
              fn(msg.params || {});
            } catch (err) {
              console.error('[phone] handler', msg.method, err.message);
            }
          }
        }
      });
    });
  }

  send(method, params = {}, timeout = 10000) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('DevTools connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(fn);
    return () => this.handlers.get(method)?.delete(fn);
  }

  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }
}
