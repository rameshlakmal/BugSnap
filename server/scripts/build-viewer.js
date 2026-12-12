// Builds the public share player for Google Drive into ../viewer-site (or the folder given as
// the first argument). The player streams shared recordings straight from Google Drive.
// (With S3 storage there is nothing to build: BugSnap uploads the player into the bucket.)
//
// Vercel (vercel.json) and the GitHub Pages workflow (.github/workflows/player.yml) run this on
// every push, with DRIVE_API_KEY from their settings. For any other host: npm run build:viewer,
// which uses the key saved on the setup page (or server/.env), then upload the folder.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { playerFiles } from '../src/player-build.js';

const here = path.dirname(fileURLToPath(import.meta.url));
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

// The key is public by design (it ships to every viewer). Restrict it in Google Cloud to the
// Drive API and to your player's address.
for (const f of await playerFiles({ driveApiKey: apiKey })) {
  await fs.mkdir(path.dirname(path.join(out, f.name)), { recursive: true });
  await fs.writeFile(path.join(out, f.name), f.body);
}

console.log(`Player built in ${out}`);
console.log('Publish this folder on any static host, then put its address on the setup page.');
