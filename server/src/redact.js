// Last line of defence before a recording is saved (and possibly shared by link): hides secrets
// the extension's own redaction can miss. The extension already hides password fields, secret
// headers and JSON fields named like tokens; this pass also covers
//   - every address (page URLs, steps, navigation, Referer/Location headers): token-like query
//     parameters, #access_token=… fragments and long random path segments (reset links)
//   - secret-looking values anywhere, whatever their field is called: JWTs, "Bearer …", and
//     well-known key formats (GitHub, Slack, Google, AWS, OpenAI/Anthropic, Stripe)
//   - headers and JSON fields with a secret-sounding name (wider than the extension's list)

export const HIDDEN = '••••';

const SECRET_NAME = /passw|pwd|secret|token|api[-_]?key|apikey|auth|cookie|session|credential|csrf|xsrf|signature|^sig$|jwt|bearer|refresh|private[-_]?key|otp|^pin$|cvv|cvc|card.?number|ssn|iban/i;
const SECRET_PARAM = /passw|pwd|secret|token|api[-_]?key|apikey|auth|session|signature|^sig$|^code$|^state$|credential|jwt|^key$|otp|nonce|ticket/i;
const URL_FIELD = /^(url|href|startUrl|pageUrl|referrer|referer|from|to|src|location|frameUrl|documentUrl)$/i;
const URL_HEADER = /^(referer|location|content-location|origin)$/i;

const VALUE_PATTERNS = [
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{0,}/g, // JWT
  /\b(Bearer|Basic|Token)\s+[\w~+/.=-]{12,}/gi, // Authorization values in any text
  /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, // GitHub
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAIza[\w-]{30,}/g, // Google API key
  /\bya29\.[\w-]{20,}/g, // Google OAuth access token
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\bsk-(ant-|proj-|or-)?[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI, OpenRouter
  /\b[rs]k_(live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bglpat-[\w-]{20,}/g, // GitLab
  /\bATATT[\w-]{20,}/g, // Atlassian
];

/** Secret-looking values hidden inside any text. */
export function redactText(s) {
  if (typeof s !== 'string' || s.length < 12) return s;
  let out = s;
  for (const re of VALUE_PATTERNS) out = out.replace(re, (m, scheme) => (typeof scheme === 'string' && /^(bearer|basic|token)$/i.test(scheme) ? `${scheme} ${HIDDEN}` : HIDDEN));
  return out;
}

// A path segment that looks like a one-time secret (reset/magic links): long and random.
// UUIDs and plain numbers stay: they are ordinary ids and useful for debugging.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function secretSegment(seg) {
  if (seg.length < 32 || UUID.test(seg) || /^\d+$/.test(seg)) return false;
  if (!/^[\w.~%-]+$/.test(seg)) return false;
  return /\d/.test(seg) && /[a-z]/i.test(seg);
}

/** An address with its secrets hidden. Leaves anything that isn't an absolute URL alone. */
export function redactUrl(raw) {
  if (typeof raw !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return redactText(raw);
  let url;
  try {
    url = new URL(raw);
  } catch {
    return redactText(raw);
  }
  if (url.username || url.password) {
    url.username = '';
    url.password = '';
  }
  for (const key of [...url.searchParams.keys()]) if (SECRET_PARAM.test(key)) url.searchParams.set(key, HIDDEN);
  // #access_token=…&id_token=… (OAuth implicit flow), or a fragment that is itself a secret.
  if (url.hash.length > 1) {
    const frag = url.hash.slice(1);
    if (/=/.test(frag)) {
      const p = new URLSearchParams(frag);
      let changed = false;
      for (const key of [...p.keys()]) if (SECRET_PARAM.test(key)) (p.set(key, HIDDEN), (changed = true));
      if (changed) url.hash = p.toString();
    } else if (secretSegment(frag)) url.hash = HIDDEN;
  }
  url.pathname = url.pathname.split('/').map((seg) => (secretSegment(seg) ? HIDDEN : seg)).join('/');
  return redactText(url.href.replace(/%E2%80%A2%E2%80%A2%E2%80%A2%E2%80%A2/g, HIDDEN));
}

function redactHeaders(list) {
  return list.map((pair) => {
    if (!Array.isArray(pair) || pair.length < 2) return pair;
    const [name, value] = pair;
    if (typeof name !== 'string') return pair;
    if (SECRET_NAME.test(name) && !/^(content-length|access-control-.*|cache-control|vary)$/i.test(name)) return [name, HIDDEN];
    if (URL_HEADER.test(name)) return [name, redactUrl(String(value))];
    return [name, redactText(String(value))];
  });
}

/** Secrets hidden in a body that is JSON (by field name and value) or plain text (by value). */
function redactBody(text) {
  if (typeof text !== 'string') return text;
  const t = text.trimStart();
  if ((t.startsWith('{') || t.startsWith('[')) && text.length < 2_000_000) {
    try {
      return JSON.stringify(walk(JSON.parse(text), 0, null));
    } catch {
      /* cut JSON or not JSON */
    }
  }
  return redactText(text.replace(/"([^"\\]{1,100})"\s*:\s*"(?:[^"\\]|\\.)*"/g, (m, key) => (SECRET_NAME.test(key) ? `"${key}":"${HIDDEN}"` : m)));
}

function walk(value, depth, key) {
  if (depth > 40) return value;
  if (typeof value === 'string') {
    if (key && SECRET_NAME.test(key) && !/^(auth(or)?|author(name)?)$/i.test(key)) return HIDDEN;
    if (key && URL_FIELD.test(key)) return redactUrl(value);
    if (key && /^(requestBody|responseBody|body|data|payload)$/i.test(key)) return redactBody(value);
    return redactText(value);
  }
  if (Array.isArray(value)) {
    if (key && /headers$/i.test(key)) return redactHeaders(value);
    return value.map((v) => walk(v, depth + 1, null));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = walk(v, depth + 1, k);
    return out;
  }
  return value;
}

/** Events of a recording (console, network, steps, navigation) with secrets hidden. */
export const redactEvents = (events) => (Array.isArray(events) ? events.map((e) => walk(e, 0, null)) : []);

/** Recording details (start page, environment, page details of a screenshot) with secrets hidden. */
export const redactMeta = (meta) => walk(meta, 0, null);
