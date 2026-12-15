// Injected into the page's own world of the tab a replay runs in (by replay.js, as each page
// starts loading). Keeps the page's console errors and uncaught errors so checks like
// "No console error" can be evaluated. replay.js reads and empties the list after each step.
(() => {
  if (window.__bsReplayLog) return;
  const log = [];
  Object.defineProperty(window, '__bsReplayLog', { value: log, enumerable: false });
  const push = (level, message) => {
    if (log.length < 300) log.push({ level, message: String(message).slice(0, 1000), ts: Date.now() });
  };
  const fmt = (args) =>
    args
      .map((a) => {
        if (a instanceof Error) return `${a.name}: ${a.message}`;
        if (typeof a === 'object') {
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        }
        return String(a);
      })
      .join(' ');
  const original = console.error;
  console.error = function (...args) {
    push('error', fmt(args));
    return original.apply(this, args);
  };
  // Only script errors (ErrorEvent); a failed image or script download is a network matter.
  window.addEventListener('error', (e) => e instanceof ErrorEvent && push('error', e.error ? `${e.error.name}: ${e.error.message}` : e.message), true);
  window.addEventListener('unhandledrejection', (e) => push('error', `Uncaught (in promise) ${e.reason instanceof Error ? `${e.reason.name}: ${e.reason.message}` : fmt([e.reason])}`));
})();
