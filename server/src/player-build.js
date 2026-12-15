// The public share player's files, built from server/public. Used by scripts/build-viewer.js
// (Google Drive: a player you host on Vercel, GitHub Pages or anywhere) and by src/s3.js (S3
// storage: the player is uploaded into the bucket itself).
//
// config: { driveApiKey } for Drive, or { storageUrl, linkBase } for S3 storage.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const ASSETS = ['viewer.js', 'viewer-replay.js', 'replay-model.js', 'viewer.css', 'tokens.css', 'icons.js', 'tooltip.js', 'logo.svg', 'theme.js', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'site.webmanifest', 'privacy.html'];

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};
const typeOf = (name) => TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';

// Drive: connect to Google while the page loads, and fetch the recording's details from Drive
// straight from the <head> instead of after every script has downloaded.
function earlyDrive(inlineConfig) {
  return `<meta name="bugsnap-links" content="short" />
    <link rel="preconnect" href="https://www.googleapis.com" crossorigin />
    <link rel="preconnect" href="https://www.googleapis.com" />
    <script>window.SCREENREC_CONFIG = ${inlineConfig};</script>
    <script>
      (function () {
        var c = window.SCREENREC_CONFIG || {}, q = new URLSearchParams(location.search);
        var seg = location.pathname.split('/').filter(Boolean).pop() || '';
        var id = q.get('id') || (/^[\\w-]{25,}$/.test(seg) ? seg : '');
        if (!c.driveApiKey || !id) return;
        var file = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id), key = 'key=' + encodeURIComponent(c.driveApiKey);
        window.__bugsnapManifest = fetch(file + '?alt=media&' + key, { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; });
        // Short links (/<id>) don't carry the video's id: it is a property on the manifest file.
        if (!q.get('v')) window.__bugsnapVideoId = fetch(file + '?fields=properties&' + key, { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (f) { return (f && f.properties && f.properties.v) || ''; })
          .catch(function () { return ''; });
      })();
    </script>`;
}

// S3: the details sit next to the player in the bucket.
function earlyS3(inlineConfig) {
  return `<script>window.SCREENREC_CONFIG = ${inlineConfig};</script>
    <script>
      (function () {
        var c = window.SCREENREC_CONFIG || {}, id = new URLSearchParams(location.search).get('id') || '';
        if (!c.storageUrl || !/^[a-z0-9]{22}$/.test(id)) return;
        window.__bugsnapManifest = fetch(c.storageUrl + '/d/' + id + '/m.json', { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; });
      })();
    </script>`;
}

const DRIVE_VIDEO_START = `<script>(function () { var c = window.SCREENREC_CONFIG || {}, el = document.getElementById('video'), v = new URLSearchParams(location.search).get('v'); function go(v) { if (c.driveApiKey && v && !el.getAttribute('src')) el.src = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(v) + '?alt=media&key=' + encodeURIComponent(c.driveApiKey); } if (v) go(v); else if (window.__bugsnapVideoId) window.__bugsnapVideoId.then(go); })();</script>`;

/** [{ name, body, type }] for every file of the player. */
export async function playerFiles(config) {
  const s3 = Boolean(config.storageUrl);
  const publicConfig = s3 ? { storageUrl: config.storageUrl, linkBase: config.linkBase || config.storageUrl } : { driveApiKey: config.driveApiKey };
  const inlineConfig = JSON.stringify(publicConfig).replace(/</g, '\\u003c');
  const files = [];
  const add = (name, body) => files.push({ name, body, type: typeOf(name) });

  for (const f of ASSETS) add(f, await fs.readFile(path.join(pub, f)));
  for (const f of await fs.readdir(path.join(pub, 'fonts'))) add(`fonts/${f}`, await fs.readFile(path.join(pub, 'fonts', f)));

  // Relative asset paths, so the player also works from a sub-folder.
  let html = await fs.readFile(path.join(pub, 'viewer.html'), 'utf8');
  html = html.replace(/(href|src)="\/(?!\/)/g, '$1="');
  const anchor = '<link rel="stylesheet" href="tokens.css" />';
  if (!html.includes(anchor)) throw new Error('viewer.html changed: could not insert the config');
  html = html.replace(anchor, `${s3 ? earlyS3(inlineConfig) : earlyDrive(inlineConfig)}\n    ${anchor}`);
  if (!s3) {
    // Start loading the video as soon as its element exists, not after every script has run.
    const videoTag = '<video id="video" playsinline preload="metadata"></video>';
    if (!html.includes(videoTag)) throw new Error('viewer.html changed: could not find the video element');
    html = html.replace(videoTag, `${videoTag}${DRIVE_VIDEO_START}`);
  }
  add('index.html', html);
  // config.js: read by the setup page's player check (Drive), and by older pages.
  add('config.js', `window.SCREENREC_CONFIG = ${JSON.stringify(publicConfig, null, 2)};\n`);
  add('robots.txt', 'User-agent: *\nDisallow: /\n');
  if (!s3) {
    // Short links (/<id>) are paths that don't exist as files. Vercel rewrites them (vercel.json);
    // GitHub Pages serves 404.html for them; Netlify and Cloudflare Pages read _redirects.
    add('404.html', html);
    add('_redirects', '/:id /index.html 200\n');
    add('.nojekyll', '');
  }
  return files;
}
