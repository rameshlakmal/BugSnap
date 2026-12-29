// The public share player's files, built from server/public. src/s3.js uploads them into the
// bucket itself, next to the recordings.
//
// config: { storageUrl, linkBase }.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const ASSETS = ['viewer.js', 'viewer-replay.js', 'replay-model.js', 'tech-details.js', 'viewer.css', 'tokens.css', 'icons.js', 'tooltip.js', 'logo.svg', 'theme.js', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'site.webmanifest', 'privacy.html'];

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

/** [{ name, body, type }] for every file of the player. */
export async function playerFiles(config) {
  if (!config.storageUrl) throw new Error('The share player needs the bucket address');
  const publicConfig = { storageUrl: config.storageUrl, linkBase: config.linkBase || config.storageUrl };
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
  html = html.replace(anchor, `${earlyS3(inlineConfig)}\n    ${anchor}`);
  add('index.html', html);
  // config.js: read by older pages.
  add('config.js', `window.SCREENREC_CONFIG = ${JSON.stringify(publicConfig, null, 2)};\n`);
  add('robots.txt', 'User-agent: *\nDisallow: /\n');
  return files;
}
