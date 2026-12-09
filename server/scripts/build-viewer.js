// Builds the public share player into ../viewer-site (or the folder given as the first
// argument). The player streams shared recordings straight from Google Drive.
//
// Vercel (vercel.json) and the GitHub Pages workflow (.github/workflows/player.yml) run this on
// every push, with DRIVE_API_KEY from their settings. For any other host: npm run build:viewer,
// which uses the key saved on the setup page (or server/.env), then upload the folder.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.resolve(here, '..', 'public');
const out = path.resolve(process.argv[2] || path.resolve(here, '..', '..', 'viewer-site'));
// Quotes or spaces pasted into a host's settings along with the key would break it.
const apiKey = (process.env.DRIVE_API_KEY || (await savedKey())).replace(/^[\s"'`]+|[\s"'`]+$/g, '');

// The key saved on the setup page (server/data/setup.json), for builds on this computer.
async function savedKey() {
  try {
    const dataDir = process.env.DATA_DIR || path.resolve(here, '..', 'data');
    return JSON.parse(await fs.readFile(path.join(dataDir, 'setup.json'), 'utf8')).driveApiKey || '';
  } catch {
    return '';
  }
}

if (!apiKey) {
  console.error('DRIVE_API_KEY is not set. Vercel: Settings, Environment Variables. GitHub Pages: a repository variable. This computer: save the key on the setup page first.');
  process.exit(1);
}

await fs.mkdir(path.join(out, 'fonts'), { recursive: true });

for (const f of ['viewer.js', 'viewer.css', 'tokens.css', 'icons.js', 'tooltip.js', 'logo.svg', 'theme.js', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'site.webmanifest', 'privacy.html']) {
  await fs.copyFile(path.join(pub, f), path.join(out, f));
}
for (const f of await fs.readdir(path.join(pub, 'fonts'))) {
  await fs.copyFile(path.join(pub, 'fonts', f), path.join(out, 'fonts', f));
}

// Speed: connect to Google while the page loads, and fetch the recording's details from Drive
// straight from the <head> instead of after every script has downloaded.
// The key is written into the page itself, so nothing waits for a separate config.js request.
const inlineConfig = JSON.stringify({ driveApiKey: apiKey }).replace(/</g, '\\u003c');
// The meta tag tells the BugSnap server this build opens short links (/<id>).
const EARLY = `<meta name="bugsnap-links" content="short" />
    <link rel="preconnect" href="https://www.googleapis.com" crossorigin />
    <link rel="preconnect" href="https://www.googleapis.com" />
    <script>window.SCREENREC_CONFIG = ${inlineConfig};</script>
    <script>
      (function () {
        var c = window.SCREENREC_CONFIG || {}, q = new URLSearchParams(location.search);
        var seg = location.pathname.split('/').filter(Boolean).pop() || '';
        var id = q.get('id') || (/^[\w-]{25,}$/.test(seg) ? seg : '');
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

// Relative asset paths, so the player also works from a sub-folder.
let html = await fs.readFile(path.join(pub, 'viewer.html'), 'utf8');
html = html.replace(/(href|src)="\/(?!\/)/g, '$1="');
const anchor = '<link rel="stylesheet" href="tokens.css" />';
if (!html.includes(anchor)) throw new Error('viewer.html changed: could not insert config.js');
html = html.replace(anchor, `${EARLY}\n    ${anchor}`);
// Start loading the video as soon as its element exists, not after every script has run.
const videoTag = '<video id="video" playsinline preload="metadata"></video>';
if (!html.includes(videoTag)) throw new Error('viewer.html changed: could not find the video element');
html = html.replace(
  videoTag,
  `${videoTag}<script>(function () { var c = window.SCREENREC_CONFIG || {}, el = document.getElementById('video'), v = new URLSearchParams(location.search).get('v'); function go(v) { if (c.driveApiKey && v && !el.getAttribute('src')) el.src = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(v) + '?alt=media&key=' + encodeURIComponent(c.driveApiKey); } if (v) go(v); else if (window.__bugsnapVideoId) window.__bugsnapVideoId.then(go); })();</script>`,
);
await fs.writeFile(path.join(out, 'index.html'), html);
// Short links (/<id>) are paths that don't exist as files. Vercel rewrites them (vercel.json);
// GitHub Pages serves 404.html for them; Netlify and Cloudflare Pages read _redirects.
await fs.writeFile(path.join(out, '404.html'), html);
await fs.writeFile(path.join(out, '_redirects'), '/:id /index.html 200\n');

// The key is public by design (it ships to every viewer). Restrict it in Google Cloud to the
// Drive API and to your player's address.
await fs.writeFile(path.join(out, 'config.js'), `window.SCREENREC_CONFIG = ${JSON.stringify({ driveApiKey: apiKey }, null, 2)};\n`);
await fs.writeFile(path.join(out, '.nojekyll'), '');
await fs.writeFile(path.join(out, 'robots.txt'), 'User-agent: *\nDisallow: /\n');

console.log(`Player built in ${out}`);
console.log('Publish this folder on any static host, then put its address on the setup page.');
