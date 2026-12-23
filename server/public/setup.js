// Setup page: walks a new person through storage (an S3 bucket they own, or only this computer)
// and the extension. Saves to /api/setup as it goes.
const $ = (id) => document.getElementById(id);
const I = globalThis.ScreenRecIcons || {};
const paint = (scope = document) => scope.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = I[el.dataset.icon] || ''));
paint();

const ORDER = ['storage', 's3', 'extension', 'done'];
let state = null;
let current = 'storage';

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const usesS3 = () => state.storage === 's3';
const visibleSteps = () => ORDER.filter((s) => usesS3() || s !== 's3');
const stepDone = {
  storage: () => Boolean(state.storage),
  s3: () => Boolean(state.s3?.configured && state.s3Checked),
  extension: () => state.finished,
  done: () => state.finished,
};

function setStatus(el, kind, text) {
  el.className = `status ${kind || ''}`;
  const icon = { ok: 'check-circle', bad: 'warning-circle', busy: 'spinner-gap' }[kind] || 'circle-dashed';
  el.innerHTML = `<span class="icon">${I[icon] || ''}</span>`;
  el.append(document.createTextNode(text || ''));
}

function show(step) {
  if (!visibleSteps().includes(step)) step = 'extension';
  current = step;
  history.replaceState(null, '', `#${step}`);
  document.querySelectorAll('[data-view]').forEach((v) => (v.hidden = v.dataset.view !== step));
  renderRail();
  renderStep();
  $('nav').hidden = step === 'done';
  $('back').style.visibility = step === 'storage' ? 'hidden' : '';
  const optional = step === 's3';
  $('skip').hidden = !optional || stepDone[step]();
  $('next').querySelector('span').textContent = step === 'extension' ? "I've added it" : 'Continue';
  $('next').disabled = step === 'storage' && !state.storage;
  window.scrollTo({ top: 0 });
}

function renderRail() {
  const steps = visibleSteps();
  document.querySelectorAll('#steps li').forEach((li) => {
    const s = li.dataset.step;
    li.hidden = !steps.includes(s);
    li.classList.toggle('on', s === current);
    const ok = s !== 'done' && s !== current && stepDone[s]();
    li.classList.toggle('ok', ok);
    const num = li.querySelector('.num');
    num.innerHTML = ok ? I.check || '' : String(steps.indexOf(s) + 1);
  });
}

// S3 providers: what the public address field needs to say.
const PROVIDERS = {
  b2: { endpoint: 's3.us-west-004.backblazeb2.com', publicPlaceholder: 'Worked out for you', publicOpt: '(optional)', publicHelp: 'Leave empty: BugSnap works it out from the endpoint and bucket.' },
  r2: { endpoint: 'https://<account>.r2.cloudflarestorage.com', publicPlaceholder: 'https://pub-….r2.dev or https://files.yourdomain.com', publicOpt: '(needed)', publicHelp: 'Your domain on the bucket, or its r2.dev address.' },
  other: { endpoint: 'https://s3.example.com', publicPlaceholder: 'https://files.example.com', publicOpt: '(optional)', publicHelp: 'Only if files are read from another address than the endpoint.' },
};
let provider = null;

function guessProvider(endpoint) {
  if (/backblazeb2\.com/i.test(endpoint)) return 'b2';
  if (/r2\.cloudflarestorage\.com/i.test(endpoint)) return 'r2';
  return endpoint ? 'other' : null;
}

function paintProvider() {
  document.querySelectorAll('[data-provider]').forEach((b) => {
    const on = b.dataset.provider === provider;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  document.querySelectorAll('[data-provider-steps]').forEach((ol) => (ol.hidden = ol.dataset.providerSteps !== provider));
  $('s3Form').hidden = $('s3Check').hidden = !provider;
  if (!provider) return;
  const p = PROVIDERS[provider];
  $('s3Endpoint').placeholder = p.endpoint;
  $('s3PublicOpt').textContent = p.publicOpt;
  $('s3PublicHelp').textContent = p.publicHelp;
  $('s3PublicUrl').placeholder = p.publicPlaceholder;
}

function renderStep() {
  if (current === 's3') {
    for (const k of ['s3Endpoint', 's3Bucket', 's3KeyId', 's3PublicUrl']) $(k).value = $(k).value || state[k] || '';
    $('s3SecretKey').placeholder = state.s3SecretKeyHint ? `Saved (${state.s3SecretKeyHint}). Paste to replace.` : 'applicationKey / Secret Access Key';
    provider = provider || guessProvider(state.s3Endpoint) || 'b2';
    paintProvider();
    if (!$('s3Status').textContent) setStatus($('s3Status'), state.s3?.configured ? '' : '', state.s3?.configured ? 'Saved. Test it any time.' : 'Not tested yet');
  } else if (current === 'storage') {
    document.querySelectorAll('[data-storage]').forEach((b) => {
      const on = b.dataset.storage === state.storage;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
  } else if (current === 'extension') {
    $('extFolder').textContent = state.extensionFolder;
  } else if (current === 'done') {
    const rows = usesS3() ? [
      [Boolean(state.s3?.configured), state.s3?.configured ? `Storage: ${state.s3.bucket}` : 'Storage: not set up'],
      [Boolean(state.s3?.viewerUrl), state.s3?.viewerUrl ? `Links open at: ${state.s3.viewerUrl}/…` : null],
    ].filter(([, t]) => t) : [[false, 'Recordings stay on this computer']];
    $('summary').replaceChildren(
      ...rows.map(([ok, text]) => {
        const d = document.createElement('div');
        d.innerHTML = `<span class="icon ${ok ? 'ok' : 'no'}">${I[ok ? 'check-circle' : 'circle-dashed'] || ''}</span>`;
        d.append(document.createTextNode(text));
        return d;
      }),
    );
    $('doneText').textContent = usesS3() && !state.s3?.configured
      ? 'BugSnap works now; links open only on this computer until the storage is set up. Come back to this page any time.'
      : 'Click the BugSnap icon on any website and record your first bug. Alt+Shift+S opens the capture bar.';
  }
}

async function save(patch) {
  state = { ...state, ...(await api('PUT', '/api/setup', patch)) };
}

// ---------------------------------------------------------------- actions

document.querySelectorAll('[data-storage]').forEach((b) =>
  b.addEventListener('click', async () => {
    await save({ storage: b.dataset.storage });
    show({ local: 'extension', s3: 's3' }[b.dataset.storage]);
  }),
);

document.querySelectorAll('[data-provider]').forEach((b) =>
  b.addEventListener('click', () => {
    provider = b.dataset.provider;
    paintProvider();
  }),
);

const s3Values = () => ({
  s3Endpoint: $('s3Endpoint').value.trim(),
  s3Bucket: $('s3Bucket').value.trim(),
  s3KeyId: $('s3KeyId').value.trim(),
  s3SecretKey: $('s3SecretKey').value.trim(),
  s3PublicUrl: $('s3PublicUrl').value.trim(),
});

$('saveS3').addEventListener('click', async () => {
  const v = s3Values();
  if (!v.s3Endpoint || !v.s3Bucket || !v.s3KeyId || (!v.s3SecretKey && !state.s3SecretKeyHint)) return setStatus($('s3Status'), 'bad', 'Fill in the endpoint, bucket name, key ID and secret key.');
  if (provider === 'r2' && !v.s3PublicUrl) return setStatus($('s3Status'), 'bad', 'Cloudflare R2 needs the public address (your domain or the r2.dev address).');
  setStatus($('s3Status'), 'busy', 'Testing: upload, public link, delete, then putting the player in your bucket…');
  try {
    await save({ storage: 's3', ...v });
    $('s3SecretKey').value = '';
    for (const k of ['s3Endpoint', 's3PublicUrl']) $(k).value = state[k] || '';
    const r = await api('POST', '/api/setup/check-s3');
    state.s3Checked = r.ok;
    if (r.ok) state = { ...state, ...(await api('GET', '/api/setup')), s3Checked: true };
    setStatus($('s3Status'), r.ok ? 'ok' : 'bad', r.message);
    $('s3SecretKey').placeholder = state.s3SecretKeyHint ? `Saved (${state.s3SecretKeyHint}). Paste to replace.` : $('s3SecretKey').placeholder;
    renderRail();
    $('skip').hidden = stepDone.s3();
  } catch (err) {
    setStatus($('s3Status'), 'bad', err.message);
  }
});

async function copyFrom(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.innerHTML;
    btn.innerHTML = `<span class="icon">${I.check || ''}</span>${btn.querySelector('span:not(.icon)') ? '<span>Copied</span>' : ''}`;
    setTimeout(() => (btn.innerHTML = old), 1200);
  } catch {
    /* clipboard blocked: the text is visible to copy by hand */
  }
}
document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyFrom($(b.dataset.copy).textContent, b)));
document.querySelectorAll('[data-copy-text]').forEach((b) => b.addEventListener('click', () => copyFrom(b.dataset.copyText, b)));

$('steps').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-step]');
  if (li) show(li.dataset.step);
});

$('back').addEventListener('click', () => {
  const steps = visibleSteps();
  show(steps[Math.max(0, steps.indexOf(current) - 1)]);
});
$('skip').addEventListener('click', () => next(true));
$('next').addEventListener('click', () => next(false));

async function next(skipping) {
  const steps = visibleSteps();
  if (current === 's3' && !skipping && !stepDone.s3()) {
    // Continue keeps what was typed, even untested.
    const v = s3Values();
    if (!v.s3SecretKey) delete v.s3SecretKey;
    await save(v).catch(() => {});
  }
  if (current === 'extension') await save({ finished: true });
  show(steps[Math.min(steps.length - 1, steps.indexOf(current) + 1)]);
}

// ---------------------------------------------------------------- start

(async () => {
  state = await api('GET', '/api/setup');
  state.s3Checked = Boolean(state.s3?.configured);
  const wanted = location.hash.slice(1);
  let start = ORDER.includes(wanted) ? wanted : null;
  // Finished before: open on the summary (any step is one click away in the list).
  if (!start) start = state.finished ? 'done' : visibleSteps().find((s) => !stepDone[s]()) || 'done';
  show(start);
})().catch((err) => {
  document.querySelector('.pane').innerHTML = `<p class="lead">Couldn't load the setup (${err.message}). Is the BugSnap server running?</p>`;
});
