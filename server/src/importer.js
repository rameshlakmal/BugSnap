// Bugs from something a customer sent. A link stays a link (it is the attachment): it is only
// read here for its title and preview picture. A video file dropped in is streamed to disk.
// Only public internet addresses are read: never this computer or the local network.

import dns from 'node:dns/promises';
import net from 'node:net';
import { createWriteStream } from 'node:fs';
import fsp from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_PAGE_BYTES = 1.5 * 1024 * 1024;
const ANSWER_MS = 20_000; // a site that doesn't answer
const READ_MS = 30_000; // reading a page or an image
const IDLE_MS = 60_000; // a video download with no data coming in
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export class ImportError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** A link typed or pasted by a person: http(s) only, trimmed of the usual wrapping. */
export function cleanLink(value) {
  const text = String(value || '').trim().replace(/^<|>$/g, '');
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw new ImportError('That is not a link.');
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname.includes('.')) throw new ImportError('That is not a web link (it should start with https://).');
  return url.href;
}

function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return privateAddress(v6.slice(7));
  return v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

async function assertPublic(hostname, allowPrivate) {
  if (allowPrivate) return;
  const host = hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) throw new ImportError('Links to this computer or your local network are not opened.');
  const found = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!found.length) throw new ImportError(`Couldn't find ${host}. Check the link.`);
  if (found.some((a) => privateAddress(a.address))) throw new ImportError('Links to this computer or your local network are not opened.');
}

function friendlyFetchError(err) {
  const code = String(err.cause?.code || err.code || '');
  if (/TIMEOUT/i.test(code)) return new ImportError("The link didn't answer. Check it, or try again later.", 504);
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return new ImportError("Couldn't find that website. Check the link.", 422);
  if (/CERT|SSL|TLS/i.test(code)) return new ImportError("The website's security certificate isn't valid, so it wasn't opened.", 422);
  return new ImportError("Couldn't open the link. Check it, or try again later.", 502);
}

/** GET with redirects followed by hand, so every address on the way is checked. */
async function get(href, { allowPrivate = false } = {}) {
  let url = href;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublic(new URL(url).hostname, allowPrivate);
    // One controller per request: it stops the wait for an answer, and later a stalled body.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new ImportError("The link didn't answer. Check it, or try again later.", 504)), ANSWER_MS);
    const res = await fetch(url, { redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': UA, Accept: '*/*' } }).catch((err) => {
      throw err instanceof ImportError ? err : controller.signal.reason instanceof ImportError ? controller.signal.reason : friendlyFetchError(err);
    }).finally(() => clearTimeout(timer));
    res.abort = (reason) => controller.abort(reason);
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      res.abort?.();
      url = new URL(res.headers.get('location'), url).href;
      continue;
    }
    if (res.status === 401 || res.status === 403) throw new ImportError('That link needs a sign-in. Ask the customer to make it public (anyone with the link), or download the file and drop it here.', 422);
    if (!res.ok) throw new ImportError(`The link answered ${res.status}. Check that it is right and still shared.`, 422);
    return { res, url };
  }
  throw new ImportError('The link redirects too many times.', 422);
}

const typeOf = (res) => (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|3gp|ogv)(\?|#|$)/i;
const isVideo = (type, url) => type.startsWith('video/') || (type === 'application/octet-stream' && VIDEO_EXT.test(url)) || type === 'application/x-matroska';

async function readCapped(res, max) {
  const chunks = [];
  let size = 0;
  const timer = setTimeout(() => res.abort?.(new ImportError('The link is too slow to answer.', 504)), READ_MS);
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > max) {
        res.abort?.();
        return null;
      }
      chunks.push(chunk);
    }
  } catch (err) {
    throw err instanceof ImportError ? err : new ImportError('The link is too slow to answer.', 504);
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

function metaTag(html, names) {
  for (const name of names) {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${name.replace(/[:.]/g, '\\$&')}["'][^>]*>`, 'i');
    const tag = re.exec(html)?.[0];
    const content = tag && /content=["']([^"']*)["']/i.exec(tag)?.[1];
    if (content) return decode(content.trim());
  }
  return '';
}

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

function fileName(res, url) {
  const cd = res.headers.get('content-disposition') || '';
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(cd)?.[1];
  const plain = /filename="?([^";]+)"?/i.exec(cd)?.[1];
  let name = star ? decodeURIComponent(star.replace(/"/g, '')) : plain || decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  return name.replace(/[\u0000-\u001f]/g, '').slice(0, 120);
}

/**
 * What a link is, for the card that shows it: its title, site and preview picture. The link
 * itself is the attachment: nothing else is downloaded. Never throws: a link that can't be read
 * (private, slow, on the local network) still becomes a card with just the address.
 *   { title, site, kind: 'image' | 'video' | 'page' | '', image: { buffer, type } | null, note }
 */
export async function previewLink(href, opts = {}) {
  const site = new URL(href).hostname.replace(/^www\./, '');
  const out = { title: '', site, kind: '', image: null, note: '' };
  try {
    const first = await get(href, opts);
    const type = typeOf(first.res);
    if (type.startsWith('image/')) {
      out.kind = 'image';
      out.title = fileName(first.res, first.url);
      const buffer = await readCapped(first.res, MAX_IMAGE_BYTES);
      if (buffer) out.image = { buffer, type };
      return out;
    }
    if (isVideo(type, first.url)) {
      first.res.abort?.();
      out.kind = 'video';
      out.title = fileName(first.res, first.url);
      return out;
    }
    if (!/html|xml/.test(type)) {
      first.res.abort?.();
      out.title = fileName(first.res, first.url);
      return out;
    }
    out.kind = 'page';
    const html = ((await readCapped(first.res, MAX_PAGE_BYTES)) || Buffer.alloc(0)).toString('utf8');
    out.title = (metaTag(html, ['og:title', 'twitter:title']) || decode(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || '')).slice(0, 200);
    out.site = (metaTag(html, ['og:site_name']) || site).slice(0, 80);
    if (metaTag(html, ['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player'])) out.kind = 'video';
    const imageUrl = metaTag(html, ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src']);
    if (imageUrl) {
      try {
        const img = await get(new URL(imageUrl, first.url).href, opts);
        if (typeOf(img.res).startsWith('image/')) {
          const buffer = await readCapped(img.res, MAX_IMAGE_BYTES);
          if (buffer) out.image = { buffer, type: typeOf(img.res) };
        } else img.res.abort?.();
      } catch {
        /* no preview picture */
      }
    }
  } catch (err) {
    out.note = err instanceof ImportError ? err.message : '';
  }
  return out;
}

/** Stream a video body to disk, stopping at maxBytes. */
export async function saveVideo(source, outPath, maxBytes, res = null) {
  let size = 0;
  let idle = null;
  const stall = () => {
    clearTimeout(idle);
    idle = setTimeout(() => (res ? res.abort(new ImportError('The download stalled. Try again.', 504)) : cap.destroy(new ImportError('The upload stalled. Try again.', 408))), IDLE_MS);
  };
  const cap = new Transform({
    transform(chunk, enc, done) {
      stall();
      size += chunk.length;
      if (size > maxBytes) return done(new ImportError(`That video is bigger than ${Math.round(maxBytes / 2 ** 20)} MB.`, 413));
      done(null, chunk);
    },
  });
  const input = typeof source.getReader === 'function' ? Readable.fromWeb(source) : source;
  stall();
  try {
    await pipeline(input, cap, createWriteStream(outPath));
  } catch (err) {
    await fsp.rm(outPath, { force: true });
    const reason = err instanceof ImportError ? err : err?.cause instanceof ImportError ? err.cause : null;
    throw reason || new ImportError(`The download stopped: ${err.message}`, 502);
  } finally {
    clearTimeout(idle);
  }
  if (!size) throw new ImportError('The video file is empty.', 422);
  return size;
}
