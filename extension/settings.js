// BugSnap settings: extension preferences (chrome.storage) plus the server's Google Drive,
// AI and GitHub settings (through its local-only API). Everything saves as you change it,
// except secret keys, which save with their own button and are never shown again.
const $ = (id) => document.getElementById(id);
const I = globalThis.ScreenRecIcons || {};
const paint = (scope = document) => scope.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = I[el.dataset.icon] || ''));
paint();

const DEFAULTS = { serverUrl: 'http://localhost:4800', uploadToken: '', reporterName: '', captureLocation: false };
let prefs = { ...DEFAULTS };
let server = DEFAULTS.serverUrl;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const icon = (name) => {
  const s = h('span', { class: 'icon' });
  s.innerHTML = I[name] || '';
  return s;
};
// An (i) button; lib/tooltip.js opens its text on hover, click or tap.
const info = (text) => h('button', { class: 'info', type: 'button', 'data-tip': text }, icon('info'));

let toastTimer;
function toast(text, ok = true) {
  $('toastText').textContent = text;
  $('toastIcon').innerHTML = I[ok ? 'check' : 'warning-circle'] || '';
  $('toast').classList.toggle('bad', !ok);
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 1800);
}

async function api(method, pathPart, body) {
  let res;
  try {
    res = await fetch(`${server}${pathPart}`, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(prefs.uploadToken ? { 'X-Upload-Token': prefs.uploadToken } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(`Can't reach the server at ${server}.`);
  }
  const out = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('The server needs your access key. Add it under Server → Access key.');
  if (res.status === 403) throw new Error(out.error === 'Sign in required' ? 'The server needs your access key. Add it under Server → Access key.' : 'These settings can only be changed on the computer running the server.');
  if (!res.ok) throw new Error(out.error || `Server answered ${res.status}`);
  return out;
}

function setPill(el, text, tone = '') {
  el.textContent = text;
  el.className = `pill${tone ? ` ${tone}` : ''}`;
}
const navBadge = (id, tone) => ($(id).className = `badge${tone ? ` ${tone}` : ''}`);

// ---------------------------------------------------------------- general + server (extension prefs)

async function savePrefs(patch, message = 'Saved') {
  prefs = { ...prefs, ...patch };
  await chrome.storage.local.set({ settings: prefs });
  toast(message);
}

function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

$('reporterName').addEventListener('input', debounce(() => {
  savePrefs({ reporterName: $('reporterName').value.trim() });
  // Phone recordings are made by the server: it needs the name too.
  api('PUT', '/api/phone/prefs', { reporter: $('reporterName').value.trim() }).catch(() => {});
}, 600));
$('shareBodies').addEventListener('change', async () => {
  const box = $('shareBodies');
  box.disabled = true;
  try {
    const d = await api('POST', '/api/drive/prefs', { shareBodies: box.checked });
    box.checked = d.shareBodies === true;
    toast(box.checked ? 'Share links include request data' : 'Request data left out of share links. Links already shared update in a minute.');
  } catch (err) {
    box.checked = !box.checked;
    toast(err.message, false);
  }
  box.disabled = false;
});
$('captureLocation').addEventListener('change', () => savePrefs({ captureLocation: $('captureLocation').checked }));
$('uploadToken').addEventListener('input', debounce(() => savePrefs({ uploadToken: $('uploadToken').value.trim() }).then(checkServer), 700));
$('serverUrl').addEventListener('change', async () => {
  const url = $('serverUrl').value.trim().replace(/\/+$/, '') || DEFAULTS.serverUrl;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return toast('The address must start with http:// or https://', false);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    return toast('Use https:// for a server on another computer. Only this computer may use http://.', false);
  }
  $('serverUrl').value = url;
  // The access key belongs to the old server: never hand it to a new one.
  const keyKept = new URL(prefs.serverUrl || DEFAULTS.serverUrl).origin === parsed.origin;
  if (!keyKept && prefs.uploadToken) {
    $('uploadToken').value = '';
    toast('Server changed: paste the access key for the new server.', true);
  }
  server = url;
  await savePrefs(keyKept ? { serverUrl: url } : { serverUrl: url, uploadToken: '' });
  checkServer();
});
$('testServer').addEventListener('click', () => checkServer(true));

async function checkServer(announce = false) {
  const chip = $('serverChip');
  chip.dataset.state = 'checking';
  $('serverChipText').textContent = 'Checking server…';
  try {
    const res = await fetch(`${server}/api/recordings`, { cache: 'no-store', headers: prefs.uploadToken ? { 'X-Upload-Token': prefs.uploadToken } : {} });
    if (res.status === 401) {
      chip.dataset.state = 'offline';
      $('serverChipText').textContent = 'Access key needed';
      $('serverDetail').textContent = prefs.uploadToken ? `${server} did not accept this access key.` : `${server} needs your access key (starts with bsk_).`;
      document.body.classList.add('offline');
      if (announce) toast('Access key needed', false);
      return;
    }
    if (!res.ok && res.status !== 404) throw new Error();
    chip.dataset.state = 'online';
    $('serverChipText').textContent = 'Server connected';
    $('serverDetail').textContent = `Connected to ${server}`;
    document.body.classList.remove('offline');
    if (announce) toast('Server connected');
    loadServerSections();
  } catch {
    chip.dataset.state = 'offline';
    $('serverChipText').textContent = 'Server offline';
    $('serverDetail').textContent = `Can't reach ${server}. Start it with "npm start" in the server folder.`;
    document.body.classList.add('offline');
    if (announce) toast("Can't reach the server", false);
  }
}

// ---------------------------------------------------------------- Google Drive

let driveGlyph = null; // the Google Drive logo, kept to put back after S3 was shown

async function loadDrive() {
  const actions = $('driveActions');
  actions.replaceChildren();
  $('driveHelp').hidden = true;
  driveGlyph ??= $('driveGlyph').innerHTML;
  try {
    const d = await api('GET', '/api/drive');
    $('driveDetails').hidden = !d.connected;
    $('shareBodiesRow').hidden = !d.connected;
    $('shareBodies').checked = d.shareBodies === true;
    const s3 = d.provider === 's3';
    $('driveTitle').textContent = s3 ? 'Cloud storage (S3)' : 'Google Drive';
    $('driveLead').dataset.tip = s3
      ? 'Lets you share bugs with a link. Files, and the page that plays them, are saved in your own storage bucket.'
      : 'Lets you share bugs with a link. Files are saved in a BugSnap folder in your Google Drive.';
    if (s3) $('driveGlyph').replaceChildren(icon('cloud-check'));
    else $('driveGlyph').innerHTML = driveGlyph;
    $('driveFolderLabel').textContent = s3 ? 'Bucket' : 'Folder';
    if (s3) {
      if (!d.configured) {
        $('driveSub').textContent = 'Not finished on the setup page.';
        setPill($('drivePill'), 'Not set up', 'warn');
        navBadge('navDrive', 'warn');
        actions.append(h('button', { class: 'btn primary sm', onclick: () => chrome.tabs.create({ url: `${server}/setup#s3` }) }, icon('arrow-square-out'), 'Open setup'));
        return;
      }
      $('driveSub').textContent = d.bucket;
      setPill($('drivePill'), 'Ready', 'ok');
      navBadge('navDrive', 'ok');
      $('driveFolder').textContent = `${d.bucket} (${d.endpoint ? new URL(d.endpoint).host : ''})`;
      $('driveViewer').textContent = `${d.viewerUrl}/…`;
      actions.append(
        h('button', {
          class: 'btn sm',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try {
              const r = await api('POST', '/api/drive/upload-all');
              toast(r.queued ? `Uploading ${r.queued} recording${r.queued === 1 ? '' : 's'}` : 'Everything is already uploaded');
            } catch (err) {
              toast(err.message, false);
            }
            e.currentTarget.disabled = false;
          },
        }, icon('cloud-arrow-up'), 'Upload older recordings'),
        h('button', { class: 'btn sm', onclick: () => chrome.tabs.create({ url: `${server}/setup#s3` }) }, 'Storage settings'),
      );
      return;
    }
    if (!d.configured) {
      $('driveSub').textContent = 'Not set up on the server yet.';
      setPill($('drivePill'), 'Not set up');
      navBadge('navDrive', 'warn');
      $('driveHelp').hidden = false;
      $('driveHelp').textContent = 'Add your own Google app on the setup page. It takes about 10 minutes, once.';
      actions.append(h('button', { class: 'btn primary sm', onclick: () => chrome.tabs.create({ url: `${server}/setup#storage` }) }, icon('arrow-square-out'), 'Open setup'));
      return;
    }
    if (!d.connected) {
      $('driveSub').textContent = 'Connect to share by link.';
      setPill($('drivePill'), 'Not connected', 'warn');
      navBadge('navDrive', 'warn');
      actions.append(h('button', { class: 'btn primary sm', onclick: () => chrome.tabs.create({ url: `${server}/auth/google` }) }, icon('cloud-check'), 'Connect Google Drive'));
      return;
    }
    $('driveSub').textContent = d.email || 'Connected';
    setPill($('drivePill'), 'Connected', 'ok');
    navBadge('navDrive', 'ok');
    $('driveFolder').textContent = `My Drive › ${d.folderName}`;
    $('driveViewer').textContent = d.viewerUrl || "Google Drive's own page (add your player on the setup page)";
    actions.append(
      h('button', {
        class: 'btn sm',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            const r = await api('POST', '/api/drive/upload-all');
            toast(r.queued ? `Uploading ${r.queued} recording${r.queued === 1 ? '' : 's'}` : 'Everything is already on Drive');
          } catch (err) {
            toast(err.message, false);
          }
          e.currentTarget.disabled = false;
        },
      }, icon('cloud-arrow-up'), 'Upload older recordings'),
      h('button', { class: 'btn sm', onclick: () => chrome.tabs.create({ url: `${server}/setup#google` }) }, 'Google app and player'),
      h('button', {
        class: 'btn ghost sm',
        onclick: async () => {
          await api('POST', '/api/drive/disconnect').catch((err) => toast(err.message, false));
          toast('Disconnected. Shared links keep working.');
          loadDrive();
        },
      }, 'Disconnect'),
    );
  } catch (err) {
    $('driveSub').textContent = err.message;
    setPill($('drivePill'), 'Unavailable');
  }
}

// ---------------------------------------------------------------- AI reports

const LOGOS = {
  'claude-code': { text: 'CC', bg: '#d97757' },
  anthropic: { text: 'A', bg: '#cc785c' },
  openai: { text: 'O', bg: '#10a37f' },
  google: { text: 'G', bg: '#4285f4' },
  openrouter: { text: 'OR', bg: '#6467f2' },
  ollama: { text: 'Ol', bg: '#18181b' },
};
let ai = null;
let shownProvider = null;
const modelCache = {};

async function loadAi() {
  try {
    ai = await api('GET', '/api/ai');
  } catch (err) {
    $('providers').replaceChildren(h('p', { class: 'note bad' }, err.message));
    return;
  }
  navBadge('navAi', ai.available ? 'ok' : 'warn');
  renderProviders();
  renderPanel(shownProvider || ai.provider);
}

function renderProviders() {
  $('providers').replaceChildren(
    ...Object.values(ai.providers).map((p) => {
      const logo = LOGOS[p.id];
      const check = h('span', { class: 'check' });
      check.innerHTML = I.check || '';
      const card = h('button', { class: `prov${ai.provider === p.id ? ' on' : ''}`, role: 'radio', 'aria-checked': String(ai.provider === p.id), type: 'button' },
        h('span', { class: 'top-line' }, h('span', { class: 'logo', style: `background:${logo.bg}` }, logo.text), h('strong', {}, p.name)),
        h('small', {}, p.blurb),
        h('span', { class: `state${p.ready ? ' ok' : ''}` }, p.ready ? 'Ready' : p.needsKey && !p.hasKey ? 'Needs key' : p.id === 'claude-code' ? 'Not found' : 'Set up'),
        check);
      card.addEventListener('click', () => choose(p.id));
      return card;
    }),
  );
}

async function choose(id) {
  shownProvider = id;
  try {
    ai = await api('PUT', '/api/ai', { provider: id });
    toast(`${ai.providers[id].name} will write reports`);
  } catch (err) {
    toast(err.message, false);
  }
  navBadge('navAi', ai.available ? 'ok' : 'warn');
  renderProviders();
  renderPanel(id);
}

function result(el, text, tone) {
  el.hidden = !text;
  el.className = `result${tone ? ` ${tone}` : ''}`;
  el.textContent = text || '';
}

function renderPanel(id) {
  const p = ai.providers[id];
  const panel = $('providerPanel');
  const out = h('p', { class: 'result', hidden: true });
  const rows = [];

  if (id === 'claude-code') {
    rows.push(h('div', { class: 'row' }, h('span', { class: 'row-text' }, h('strong', {}, 'Claude Code'),
      h('small', {}, p.ready ? `Found ${p.version.replace(' (Claude Code)', '')}. Reports use your Claude plan; no key needed.` : 'Not found on the server computer. Install Claude Code and run "claude" once in a terminal to sign in.'))));
  }

  if (p.needsKey) {
    const input = h('input', { class: 'input', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: p.hasKey ? `Saved (${p.keyHint})${p.keyFromEnv ? ' from server/.env' : ''}` : p.keyPlaceholder || 'API key' });
    const save = h('button', { class: 'btn sm primary', type: 'button' }, 'Save');
    save.addEventListener('click', async () => {
      if (!input.value.trim()) return input.focus();
      save.disabled = true;
      try {
        ai = await api('PUT', '/api/ai', { keys: { [id]: input.value.trim() } });
        toast('Key saved');
        modelCache[id] = null;
        renderProviders();
        renderPanel(id);
        if (id !== 'anthropic') loadModels(id, true);
      } catch (err) {
        result(out, err.message, 'bad');
        save.disabled = false;
      }
    });
    rows.push(h('div', { class: 'row' },
      h('span', { class: 'row-text' }, h('strong', {}, 'API key ', info('Saved only on the computer that runs BugSnap. It is never put in share links.')), p.keyUrl ? h('small', {}, h('a', { class: 'linkish', href: p.keyUrl, target: '_blank', rel: 'noopener' }, 'Get a key')) : ''),
      h('span', { class: 'inline' }, input, save)));
    if (p.hasKey && !p.keyFromEnv) {
      rows.push(h('div', { class: 'actions' }, h('button', {
        class: 'btn ghost sm',
        type: 'button',
        onclick: async () => {
          ai = await api('PUT', '/api/ai', { keys: { [id]: '' } }).catch((err) => (toast(err.message, false), ai));
          toast('Key removed');
          renderProviders();
          renderPanel(id);
        },
      }, 'Remove key')));
    }
  }

  if (id === 'ollama') {
    const url = h('input', { class: 'input', type: 'url', value: p.url || 'http://localhost:11434', spellcheck: 'false' });
    url.addEventListener('change', async () => {
      try {
        ai = await api('PUT', '/api/ai', { ollamaUrl: url.value });
        toast('Saved');
        loadModels(id, true);
      } catch (err) {
        result(out, err.message, 'bad');
      }
    });
    rows.push(h('label', { class: 'row' }, h('span', { class: 'row-text' }, h('strong', {}, 'Ollama address ', info('Install Ollama, then download a model. For example, run this in a terminal: ollama pull llama3.3')), h('small', {}, h('a', { class: 'linkish', href: 'https://ollama.com/download', target: '_blank', rel: 'noopener' }, 'Get Ollama'))), url));
  }

  if (id !== 'claude-code') {
    const select = h('select', { class: 'input', id: 'modelSelect' });
    const refresh = h('button', { class: 'btn ghost icon-only sm', type: 'button', 'data-tip': 'Load models again' }, icon('arrow-clockwise'));
    refresh.addEventListener('click', () => loadModels(id, true));
    select.addEventListener('change', async () => {
      try {
        ai = await api('PUT', '/api/ai', { models: { [id]: select.value } });
        toast(`Model: ${select.selectedOptions[0]?.textContent}`);
        renderProviders();
      } catch (err) {
        result(out, err.message, 'bad');
      }
    });
    const canList = id === 'anthropic' || id === 'ollama' || p.hasKey;
    rows.push(h('label', { class: 'row' }, h('span', { class: 'row-text' }, h('strong', {}, 'Model ', canList ? info('The models your key can use. The best ones are at the top.') : ''), canList ? '' : h('small', {}, 'Save a key first to see the models.')), h('span', { class: 'inline' }, select, refresh)));
    fillModels(select, id, p.model);
    if (canList && !p.fixedModels) loadModels(id);
  }

  const test = h('button', { class: 'btn sm', type: 'button' }, icon('sparkle'), 'Test');
  test.addEventListener('click', async () => {
    test.disabled = true;
    result(out, 'Testing…');
    try {
      const r = await api('POST', `/api/ai/test?provider=${encodeURIComponent(id)}`);
      result(out, `Works. ${r.model} answered "${r.reply}".`, 'ok');
    } catch (err) {
      result(out, err.message, 'bad');
    }
    test.disabled = false;
  });
  const useIt = ai.provider === id ? null : h('button', { class: 'btn primary sm', type: 'button', onclick: () => choose(id) }, `Use ${p.name}`);
  rows.push(h('div', { class: 'actions' }, useIt, test));
  rows.push(out);
  panel.replaceChildren(...rows);
  paint(panel);
}

function fillModels(select, id, current) {
  const p = ai.providers[id];
  const list = p.fixedModels ? Object.entries(p.fixedModels).map(([value, label]) => ({ id: value, label })) : modelCache[id] || (current ? [{ id: current, label: current }] : []);
  select.replaceChildren(
    ...(list.length ? [] : [h('option', { value: '' }, p.needsKey && !p.hasKey ? 'Save a key first' : 'Loading models…')]),
    ...list.map((m) => h('option', { value: m.id, selected: m.id === current ? true : undefined }, m.label)),
  );
  select.disabled = !list.length;
}

async function loadModels(id, force = false) {
  if (!force && modelCache[id]) return;
  try {
    modelCache[id] = await api('GET', `/api/ai/models?provider=${encodeURIComponent(id)}`);
    const p = ai.providers[id];
    // No model chosen yet: take the first (best) one so the provider is ready to use.
    if (!p.model && modelCache[id].length) {
      ai = await api('PUT', '/api/ai', { models: { [id]: modelCache[id][0].id } });
      renderProviders();
    }
  } catch (err) {
    modelCache[id] = null;
    if (shownProvider === id || ai.provider === id) toast(err.message, false);
  }
  const select = $('modelSelect');
  if (select && (shownProvider || ai.provider) === id) fillModels(select, id, ai.providers[id].model);
}

// ---------------------------------------------------------------- Phone (Android over Wi-Fi)

let phone = null;
let phoneTimer = null;
let phoneBusy = false;
let phoneSentName = false;

async function loadPhone() {
  clearTimeout(phoneTimer);
  try {
    phone = await api('GET', '/api/phone');
  } catch (err) {
    $('phoneCard').replaceChildren(h('p', { class: 'note bad' }, err.message));
    return;
  }
  if (!phoneSentName) {
    phoneSentName = true;
    // The server makes phone recordings: it needs your name, and this extension's id so phone
    // screenshots can open in the screenshot editor.
    api('PUT', '/api/phone/prefs', { reporter: prefs.reporterName || '', extensionId: chrome.runtime.id }).catch(() => {});
  }
  // Keep the card fresh: often while pairing, now and then otherwise.
  const busy = phone.tools.installing || ['waiting', 'pairing', 'connecting'].includes(phone.pairing?.status);
  if (!phoneBusy) renderPhone();
  phoneTimer = setTimeout(() => !document.hidden && !document.body.classList.contains('offline') ? loadPhone() : (phoneTimer = setTimeout(loadPhone, 3000)), busy ? 1500 : 4000);
}

async function phoneAction(fn, busyText) {
  phoneBusy = true;
  if (busyText) {
    $('phoneCard').querySelectorAll('button').forEach((b) => (b.disabled = true));
    toast(busyText);
  }
  try {
    phone = await fn();
  } catch (err) {
    toast(err.message, false);
  }
  phoneBusy = false;
  renderPhone();
  loadPhone();
}

function renderPhone() {
  const st = phone;
  const card = $('phoneCard');
  const devices = st.devices || [];
  const pairing = st.pairing;
  const waiting = ['waiting', 'pairing', 'connecting'].includes(pairing?.status);
  navBadge('navPhone', devices.length ? 'ok' : '');
  const pill = h('span', { class: 'pill' });
  setPill(pill, devices.length ? 'Connected' : waiting ? 'Pairing…' : st.enabled ? 'Not connected' : 'Not set up', devices.length ? 'ok' : waiting ? 'warn' : '');
  const glyph = h('span', { class: 'glyph' }, icon('device-mobile'));
  const sub = devices.length ? `${devices.length === 1 ? devices[0].name : `${devices.length} phones`} on Wi-Fi` : st.enabled ? 'No phone connected right now.' : 'Record bugs on an Android phone, over Wi-Fi.';
  const parts = [h('div', { class: 'head' }, glyph, h('span', { class: 'row-text' }, h('strong', {}, 'Android phone'), h('small', {}, sub)), pill)];

  for (const d of devices) {
    const b = d.browsers[0];
    const recording = st.recording?.serial === d.serial;
    const what = [d.android && `Android ${d.android}`, ...d.browsers.map((x) => `${x.name}${x.tabs ? ` · ${x.tabs} tab${x.tabs === 1 ? '' : 's'} open` : ''}`)].filter(Boolean).join(' · ');
    parts.push(h('div', { class: 'row phone-dev' },
      h('span', { class: 'row-text' },
        h('strong', {}, h('span', { class: `live${recording ? ' rec' : ''}` }), d.name, recording ? ' · recording' : ''),
        h('small', {}, what || (b ? '' : 'Open Chrome on the phone.'))),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => phoneAction(() => api('DELETE', `/api/phone/devices/${encodeURIComponent(d.serial)}`)) }, 'Disconnect')));
  }
  if (devices.length) {
    parts.push(h('p', { class: 'note' }, 'Open any website in Chrome on the phone. Tap the BugSnap button on the page to record or take a screenshot. Recordings open here when you stop.'));
  }

  if (waiting && pairing.kind === 'qr') {
    const qr = h('div', { class: 'phone-qr' });
    qr.innerHTML = pairing.svg || '';
    const label = { waiting: 'Waiting for the phone…', pairing: 'Pairing…', connecting: 'Connecting…' }[pairing.status];
    parts.push(h('div', { class: 'phone-pair' }, qr, h('div', {},
      h('ol', { class: 'steps' },
        h('li', {}, 'On the phone, open ', h('b', {}, 'Wireless debugging'), '.'),
        h('li', {}, 'Tap ', h('b', {}, 'Pair device with QR code'), '.'),
        h('li', {}, 'Scan this code.')),
      h('div', { class: 'phone-wait' }, h('span', { class: 'spin' }), label))));
    parts.push(h('div', { class: 'actions' }, h('button', { class: 'btn ghost sm', type: 'button', onclick: () => phoneAction(() => api('POST', '/api/phone/pair/cancel')) }, 'Cancel')));
  } else if (waiting) {
    parts.push(h('div', { class: 'row' }, h('span', { class: 'row-text' }, h('strong', { class: 'phone-wait' }, h('span', { class: 'spin' }), 'Pairing…'))));
  } else {
    if (pairing?.status === 'failed') parts.push(h('p', { class: 'note bad' }, pairing.message));
    if (pairing?.status === 'done' && !devices.length) parts.push(h('p', { class: 'note ok' }, pairing.message));
    if (!devices.length) {
      parts.push(h('ol', { class: 'steps' },
        h('li', {}, 'On the phone, open ', h('b', {}, 'Settings → About phone'), ' and tap ', h('b', {}, 'Build number'), ' 7 times. ', info('This turns on Developer options. On Samsung phones, Build number is under About phone → Software information. You only do this once.')),
        h('li', {}, 'Put the phone on the same Wi-Fi as this computer.'),
        h('li', {}, 'Open ', h('b', {}, 'Settings → System → Developer options'), ' and turn on ', h('b', {}, 'Wireless debugging'), '. ', info('If you can’t find it, search Settings for “Wireless debugging”. It needs Android 11 or newer.')),
        h('li', {}, 'Press ', h('b', {}, 'Show QR code'), ' below and scan it from the phone.')));
    }
    const qrBtn = h('button', { class: `btn sm${devices.length ? '' : ' primary'}`, type: 'button', onclick: () => phoneAction(() => api('POST', '/api/phone/pair/qr'), st.tools.installed ? '' : 'Downloading the phone tools…') }, icon('qr-code'), devices.length ? 'Pair another phone' : 'Show QR code');
    parts.push(h('div', { class: 'actions' }, qrBtn));

    // Other ways in: the 6-digit code, or an address (when Wi-Fi discovery is blocked).
    const code = h('input', { class: 'input', id: 'phoneCode', inputmode: 'numeric', maxlength: '6', placeholder: '123456', autocomplete: 'off' });
    const addr = h('input', { class: 'input', id: 'phoneAddr', placeholder: '192.168.1.23:37099', spellcheck: 'false', autocomplete: 'off' });
    const conn = h('input', { class: 'input', id: 'phoneConn', placeholder: '192.168.1.23:41235', spellcheck: 'false', autocomplete: 'off' });
    parts.push(h('details', { class: 'phone-more' }, h('summary', {}, 'Other ways to connect'),
      h('div', { class: 'tool-fields' },
        h('label', { class: 'tool-field', for: 'phoneCode' }, h('span', { class: 'tool-label' }, 'Pairing code', info('On the phone: Wireless debugging → Pair device with pairing code. Type the 6-digit code it shows.')), code),
        h('label', { class: 'tool-field', for: 'phoneAddr' }, h('span', { class: 'tool-label' }, 'IP address and port', info('Only if BugSnap can’t find the phone by itself. It is shown under the code on the phone.')), addr),
        h('div', { class: 'tool-field' }, h('span', { class: 'tool-label' }, '\u00a0'), h('button', { class: 'btn sm', type: 'button', onclick: () => phoneAction(() => api('POST', '/api/phone/pair/code', { code: code.value.trim(), address: addr.value.trim() }), 'Pairing…') }, 'Pair'))),
      h('div', { class: 'tool-fields' },
        h('label', { class: 'tool-field', for: 'phoneConn' }, h('span', { class: 'tool-label' }, 'Connect a paired phone', info('Already paired, but it doesn’t connect by itself? Type the IP address and port shown at the top of Wireless debugging on the phone.')), conn),
        h('div', { class: 'tool-field' }, h('span', { class: 'tool-label' }, '\u00a0'), h('button', { class: 'btn sm', type: 'button', onclick: () => phoneAction(() => api('POST', '/api/phone/connect', { address: conn.value.trim() }), 'Connecting…') }, 'Connect')))));
  }

  if (st.enabled) {
    const sw = (key, label, tip) => {
      const input = h('input', { type: 'checkbox', id: `phone-${key}` });
      input.checked = st.prefs[key];
      input.addEventListener('change', () => phoneAction(() => api('PUT', '/api/phone/prefs', { [key]: input.checked })));
      return h('label', { class: 'row', for: input.id }, h('span', { class: 'row-text' }, h('strong', {}, label, ' ', info(tip))), h('span', { class: 'switch' }, input));
    };
    parts.push(sw('openOnPc', 'Open recordings on this computer', 'When you stop recording on the phone, the recording opens here, ready for you to write the report.'));
    parts.push(sw('showButton', 'Show the BugSnap button on the phone', 'Turn this off to hide the button on every page, for example when you are not testing.'));
  }
  if (st.tools.error) parts.push(h('p', { class: 'note bad' }, `Phone tools: ${st.tools.error}`));
  card.replaceChildren(...parts);
}

// ---------------------------------------------------------------- GitHub

async function loadGitHub() {
  try {
    const st = await api('GET', '/api/github');
    setPill($('ghPill'), st.configured ? 'Connected' : 'Not set up', st.configured ? 'ok' : '');
    navBadge('navGh', st.configured ? 'ok' : '');
    $('ghSub').textContent = st.configured ? `Signed in as ${st.login || 'GitHub user'}` : 'Create issues straight from the player.';
    $('ghHow').hidden = st.configured;
    $('ghToken').value = '';
    $('ghToken').placeholder = st.configured ? `Saved (${st.tokenHint})${st.fromEnv ? ' from server/.env' : ''}. Paste to replace.` : 'github_pat_…';
    $('ghRemove').hidden = !st.configured || st.fromEnv;
    $('ghRepoRow').hidden = !st.configured;
    if (st.configured) {
      const repos = await api('GET', '/api/github/repos').catch((err) => (toast(err.message, false), []));
      $('ghDefault').replaceChildren(...repos.map((r) => h('option', { value: r.fullName, selected: r.fullName === st.defaultRepo ? true : undefined }, `${r.fullName}${r.private ? ' (private)' : ''}`)));
    }
  } catch (err) {
    $('ghSub').textContent = err.message;
  }
}

$('ghSave').addEventListener('click', async () => {
  const token = $('ghToken').value.trim();
  if (!token) return $('ghToken').focus();
  $('ghSave').disabled = true;
  try {
    const st = await api('PUT', '/api/github', { token });
    toast(`Connected as ${st.login}`);
    loadGitHub();
  } catch (err) {
    toast(err.message, false);
  }
  $('ghSave').disabled = false;
});
$('ghDefault').addEventListener('change', async () => {
  await api('PUT', '/api/github', { defaultRepo: $('ghDefault').value }).then(() => toast('Default repository saved')).catch((err) => toast(err.message, false));
});
$('ghRemove').addEventListener('click', async () => {
  await api('PUT', '/api/github', { token: '' }).then(() => toast('GitHub disconnected')).catch((err) => toast(err.message, false));
  loadGitHub();
});

// ---------------------------------------------------------------- Jira, GitLab, Slack, Notion
// One card each: how to get a token (links straight to the right page), the fields, Connect.

const TOOL_CARDS = [
  {
    id: 'jira',
    name: 'Jira',
    icon: 'jira-logo',
    color: '#2684ff',
    blurb: 'Create Jira issues with the screenshots attached.',
    steps: [
      ['Open', 'https://id.atlassian.com/manage-profile/security/api-tokens', 'Atlassian → API tokens', ', click Create API token, name it BugSnap and copy it.'],
      ['', '', '', 'Paste it below with your Jira address and the email you sign in with.'],
    ],
    fields: [
      { key: 'site', label: 'Jira address', placeholder: 'https://yourteam.atlassian.net', type: 'url' },
      { key: 'email', label: 'Email', placeholder: 'you@company.com', type: 'email', help: 'Leave empty if your company runs its own Jira Server and you use a personal access token.' },
      { key: 'token', label: 'API token', placeholder: 'ATATT…', secret: true },
    ],
  },
  {
    id: 'gitlab',
    name: 'GitLab',
    icon: 'gitlab-logo',
    color: '#fc6d26',
    blurb: 'Create GitLab issues with the screenshots uploaded.',
    steps: [
      ['Open', 'https://gitlab.com/-/user_settings/personal_access_tokens', 'GitLab → Access tokens', ' (on your own GitLab, the same page under your avatar → Preferences). Add a token named BugSnap with the api scope and copy it.'],
    ],
    fields: [
      { key: 'baseUrl', label: 'GitLab address', placeholder: 'https://gitlab.com', type: 'url', value: 'https://gitlab.com' },
      { key: 'token', label: 'Access token', placeholder: 'glpat-…', secret: true },
    ],
  },
  {
    id: 'slack',
    name: 'Slack',
    icon: 'slack-logo',
    color: '#4a154b',
    blurb: 'Post bug reports to a channel.',
    steps: [
      ['Open', 'https://api.slack.com/apps?new_app=1', 'Slack → Create an app', ', From scratch, name it BugSnap and pick your workspace.'],
      ['', '', '', 'Open Incoming Webhooks, turn it on, click Add New Webhook, choose the channel and Allow.'],
      ['', '', '', 'Copy the webhook URL and paste it below.'],
    ],
    fields: [
      { key: 'webhook', label: 'Webhook URL', placeholder: 'https://hooks.slack.com/services/…', secret: true },
      { key: 'channel', label: 'Channel name', placeholder: '#bugs', help: 'Only a name for you to see. The webhook already decides which channel it posts to.' },
    ],
  },
  {
    id: 'notion',
    name: 'Notion',
    icon: 'notion-logo',
    color: '#191919',
    blurb: 'Add bug reports as pages in a Notion database.',
    steps: [
      ['Open', 'https://www.notion.so/profile/integrations', 'Notion → Integrations', ', New integration, name it BugSnap, Save, then copy the Internal Integration Secret.'],
      ['', '', '', 'In Notion, open your bugs database, click ••• → Connections and add BugSnap.'],
    ],
    fields: [{ key: 'token', label: 'Integration secret', placeholder: 'ntn_…', secret: true }],
  },
];

let toolStatus = {};

function toolCard(t) {
  const st = toolStatus[t.id] || { connected: false };
  const card = h('div', { class: 'card tool-card', id: `tool-${t.id}` });
  const pill = h('span', { class: 'pill' });
  setPill(pill, st.connected ? 'Connected' : 'Not set up', st.connected ? 'ok' : '');
  const where = st.connected ? [st.account, st.site && st.site.replace(/^https?:\/\//, '')].filter(Boolean).join(' · ') : t.blurb;
  const glyph = h('span', { class: 'glyph tool-glyph', style: `--tool: ${t.color}` });
  glyph.innerHTML = globalThis.ScreenRecIcons?.[t.icon] || '';
  card.append(h('div', { class: 'head' }, glyph, h('span', { class: 'row-text' }, h('strong', {}, t.name), h('small', {}, where)), pill));

  const body = h('div', { class: 'tool-body' });
  body.hidden = st.connected;
  const steps = h('ol', { class: 'steps' });
  for (const [verb, url, label, rest] of t.steps) {
    const li = h('li');
    if (url) li.append(`${verb} `, h('a', { href: url, target: '_blank', rel: 'noopener' }, label), rest);
    else li.append(rest);
    steps.append(li);
  }
  const inputs = {};
  const grid = h('div', { class: 'tool-fields' });
  for (const f of t.fields) {
    const saved = f.key === 'site' || f.key === 'baseUrl' ? st.site : f.key === 'email' ? st.email : f.key === 'channel' ? st.channel : '';
    const input = h('input', {
      class: 'input',
      id: `${t.id}-${f.key}`,
      type: f.secret ? 'password' : f.type === 'email' ? 'email' : 'text',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: f.secret && st.connected ? 'Saved. Paste to replace.' : f.placeholder,
    });
    input.value = saved || f.value || '';
    inputs[f.key] = input;
    grid.append(h('label', { class: 'tool-field', for: input.id }, h('span', { class: 'tool-label' }, f.label, f.help ? info(f.help) : ''), input));
  }
  const connect = h('button', { class: 'btn primary sm' }, st.connected ? 'Save' : `Connect ${t.name}`);
  const msg = h('span', { class: 'tool-msg' });
  connect.addEventListener('click', async () => {
    const payload = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value.trim()]));
    connect.disabled = true;
    msg.className = 'tool-msg';
    msg.textContent = 'Checking…';
    try {
      const next = await api('PUT', `/api/integrations/${t.id}`, payload);
      toolStatus[t.id] = next;
      toast(`${t.name} connected${next.account ? ` as ${next.account}` : ''}`);
      renderTools();
    } catch (err) {
      msg.className = 'tool-msg bad';
      msg.textContent = err.message;
      connect.disabled = false;
    }
  });
  body.append(steps, grid, h('div', { class: 'actions' }, connect, msg));
  card.append(body);

  if (st.connected) {
    const actions = h('div', { class: 'actions' });
    const change = h('button', { class: 'btn sm' }, 'Change');
    change.addEventListener('click', () => {
      body.hidden = !body.hidden;
      change.textContent = body.hidden ? 'Change' : 'Cancel';
    });
    actions.append(change);
    if (t.id === 'slack') {
      const test = h('button', { class: 'btn sm' }, 'Send a test message');
      test.addEventListener('click', async () => {
        test.disabled = true;
        await api('POST', '/api/integrations/slack/test').then(() => toast(`Sent to ${st.channel || 'Slack'}`), (err) => toast(err.message, false));
        test.disabled = false;
      });
      actions.append(test);
    }
    const remove = h('button', { class: 'btn ghost sm' }, 'Disconnect');
    remove.addEventListener('click', async () => {
      await api('DELETE', `/api/integrations/${t.id}`).catch((err) => toast(err.message, false));
      toast(`${t.name} disconnected`);
      loadTools();
    });
    actions.append(remove);
    card.append(actions);
  }
  return card;
}

function renderTools() {
  $('toolCards').replaceChildren(...TOOL_CARDS.map(toolCard));
  const any = Object.values(toolStatus).some((s) => s.connected);
  navBadge('navTools', any ? 'ok' : '');
}

async function loadTools() {
  try {
    toolStatus = await api('GET', '/api/integrations');
  } catch (err) {
    toolStatus = {};
    $('toolCards').replaceChildren(h('p', { class: 'note bad' }, err.message));
    return;
  }
  renderTools();
}

// ---------------------------------------------------------------- shortcuts, about, nav

async function loadShortcuts() {
  const cmds = await chrome.commands.getAll();
  const label = { 'capture-screenshot': 'Capture a screenshot', 'stop-recording': 'Stop and save the recording', 'toggle-pause': 'Pause or resume the recording', _execute_action: 'Open the BugSnap panel' };
  $('shortcutList').replaceChildren(
    ...cmds.map((c) => h('div', { class: 'short' }, h('span', {}, label[c.name] || c.description || c.name), c.shortcut ? h('span', { class: 'kbd' }, c.shortcut) : h('span', { class: 'muted' }, 'Not set'))),
  );
}
$('editShortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
const openLibrary = () => chrome.runtime.sendMessage({ type: 'library:open' });
$('openLibrary').addEventListener('click', openLibrary);
$('openLibrary2').addEventListener('click', openLibrary);
$('version').textContent = `Version ${chrome.runtime.getManifest().version}`;

// ---- Updates (server/src/update.js): the server downloads the new version into BugSnap's folder,
// restarts, and the extension then reloads itself from that folder.
const ago = (iso) => {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : min < 1440 ? `${Math.round(min / 60)} h ago` : new Date(iso).toLocaleDateString();
};
function showUpdate(u) {
  const ready = u.available && u.latest;
  setPill($('updatePill'), ready ? `${u.latest.version} is out` : u.latest || !u.error ? 'Up to date' : '', ready ? 'warn' : u.error ? '' : 'ok');
  $('updateNow').hidden = !u.canInstall;
  $('updateCheck').hidden = Boolean(u.canInstall);
  let sub;
  if (u.error) sub = u.error;
  else if (!u.repo) sub = 'Updates are turned off for this copy.';
  else if (ready && u.installNote) sub = u.installNote;
  else if (ready) sub = `Version ${u.latest.version} is ready. Your recordings and settings stay as they are.`;
  else if (!u.latest) sub = 'No release published yet.';
  else sub = `You have the latest version. Checked ${ago(u.checkedAt)}.`;
  $('updateSub').textContent = sub;
  // GitHub's generated notes: "## What's Changed", "* Fix … by @name in https://…/pull/3",
  // "**Full Changelog**: …". Shown as plain bullets.
  const notes = ready
    ? String(u.latest.notes || '')
        .replace(/\r/g, '')
        .replace(/^.*Full Changelog.*$/gim, '')
        .replace(/^#+\s*What's Changed\s*$/gim, '')
        .replace(/^#+\s*/gm, '')
        .replace(/ by @\S+ in \S+$/gm, '')
        .replace(/^\s*[*-]\s+/gm, '• ')
        .replace(/\*\*/g, '')
        .trim()
    : '';
  $('updateNotes').textContent = notes ? `What's new\n${notes}` : '';
  $('updateNotes').hidden = !notes;
}
async function loadUpdate(check = false) {
  try {
    showUpdate(await api('GET', `/api/update${check ? '?check=1' : ''}`));
  } catch (err) {
    setPill($('updatePill'), '');
    $('updateSub').textContent = err.message;
  }
}
$('updateCheck').addEventListener('click', () => {
  $('updateSub').textContent = 'Checking…';
  loadUpdate(true);
});
$('updateNow').addEventListener('click', async () => {
  const btn = $('updateNow');
  btn.disabled = true;
  $('updateSub').textContent = 'Downloading and installing… (about a minute)';
  try {
    const done = await api('POST', '/api/update/install');
    if (!done.restartsItself) {
      $('updateSub').textContent = `Version ${done.version} is installed. Start the BugSnap server again (npm start), then reload this page.`;
      return;
    }
    $('updateSub').textContent = `Version ${done.version} is installed. Restarting BugSnap…`;
    // Wait for the server to come back with the new version, then reload the extension
    // (this page closes and opens again).
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const v = await fetch(`${server}/api/version`, { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
      if (v?.version === done.version) {
        await chrome.runtime.sendMessage({ type: 'update:reload' }).catch(() => {});
        return;
      }
    }
    $('updateSub').textContent = 'Installed, but the server has not come back yet. Restart your computer if it stays like this.';
  } catch (err) {
    $('updateSub').textContent = err.message;
    btn.disabled = false;
  }
});

// Highlight the section in view.
const links = [...document.querySelectorAll('.nav a')];
const observer = new IntersectionObserver(
  (entries) => {
    const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (!visible) return;
    links.forEach((a) => a.classList.toggle('on', a.getAttribute('href') === `#${visible.target.id}`));
  },
  { rootMargin: '-80px 0px -60% 0px' },
);
document.querySelectorAll('.sec').forEach((s) => observer.observe(s));

function loadServerSections() {
  loadPhone();
  loadDrive();
  loadAi();
  loadGitHub();
  loadTools();
}

// Back from connecting Drive in another tab: refresh.
window.addEventListener('focus', () => {
  if (!document.body.classList.contains('offline')) loadDrive();
});

(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  prefs = { ...DEFAULTS, ...(settings || {}) };
  server = prefs.serverUrl.replace(/\/+$/, '');
  $('reporterName').value = prefs.reporterName;
  $('captureLocation').checked = prefs.captureLocation;
  $('serverUrl').value = prefs.serverUrl;
  $('uploadToken').value = prefs.uploadToken;
  loadShortcuts();
  await checkServer();
  loadUpdate();
  if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
})();

// ---- Appearance (theme.js keeps every BugSnap page in step)
function paintThemeSeg() {
  const pref = window.BugSnapTheme?.pref || 'system';
  document.querySelectorAll('[data-theme-set]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.themeSet === pref)));
}
document.querySelectorAll('[data-theme-set]').forEach((b) => b.addEventListener('click', () => window.BugSnapTheme?.set(b.dataset.themeSet)));
window.BugSnapTheme?.onChange(paintThemeSeg);
paintThemeSeg();
