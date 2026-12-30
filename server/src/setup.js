// Settings made on the setup page (/setup), kept in <dataDir>/setup.json: where recordings go
// (an S3 bucket you own, or only this computer) and the bucket's details.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIELDS = ['githubRepo', 'storage', 'finished', 'shareBodies', 'cloudOnly', 's3Endpoint', 's3Region', 's3Bucket', 's3KeyId', 's3SecretKey', 's3PublicUrl'];
const STORAGES = ['s3', 'local'];

const clean = (v, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
/** A pasted key, without the quotes or spaces that come along when it is copied from a console. */
export const cleanKey = (v) => (typeof v === 'string' ? v.replace(/^[\s"'`]+|[\s"'`]+$/g, '') : '');

export class SetupStore {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'setup.json');
    this.saved = {};
  }

  async load() {
    try {
      this.saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch {
      this.saved = {};
    }
  }

  async persist() {
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.saved, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  get(key) {
    return this.saved[key] || '';
  }

  async update(patch) {
    for (const key of FIELDS) {
      if (!(key in patch)) continue;
      if (key === 'finished') this.saved.finished = Boolean(patch.finished);
      else if (key === 'shareBodies') this.saved.shareBodies = Boolean(patch.shareBodies);
      else if (key === 'cloudOnly') {
        this.saved.cloudOnly = Boolean(patch.cloudOnly);
        this.saved.cloudOnlySince = ''; // chosen by the user: older recordings too
      }
      else if (key === 'storage') this.saved.storage = STORAGES.includes(patch.storage) ? patch.storage : 'local';
      else if (key === 's3Endpoint' || key === 's3PublicUrl') {
        let url = clean(patch[key]).replace(/\/+$/, '');
        // People paste the endpoint without https:// (Backblaze shows it that way).
        if (url && !/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
        if (url && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(url)) throw Object.assign(new Error(`That isn't a web address: ${url}`), { status: 400 });
        this.saved[key] = url;
      } else if (key === 's3KeyId' || key === 's3SecretKey' || key === 's3Bucket' || key === 's3Region') this.saved[key] = cleanKey(patch[key]);
      else if (key === 'githubRepo') {
        // owner/repo, also accepted as a github.com address
        const m = /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(clean(patch.githubRepo));
        this.saved.githubRepo = m ? m[1] : '';
      } else this.saved[key] = clean(patch[key]);
    }
    await this.persist();
  }

  /** Videos and images are kept only in the bucket, unless turned off. */
  get cloudOnly() {
    return this.saved.cloudOnly !== false;
  }

  /**
   * On by default, but then only for recordings made from now on: an update must not remove files
   * someone already has on this computer. Turning it on in Settings includes the older ones.
   */
  async startCloudOnly() {
    if (this.saved.cloudOnly !== undefined || this.saved.cloudOnlySince) return;
    this.saved.cloudOnlySince = new Date().toISOString();
    await this.persist();
  }

  /** The S3 storage values, as src/s3.js wants them. */
  s3Settings() {
    const s = this.saved;
    return { endpoint: s.s3Endpoint, region: s.s3Region, bucket: s.s3Bucket, accessKeyId: s.s3KeyId, secretAccessKey: s.s3SecretKey, publicUrl: s.s3PublicUrl };
  }

  /** What the setup page shows. Secrets only as a hint. */
  status() {
    const s3Secret = this.saved.s3SecretKey;
    // Google Drive was removed: a setup that chose it picks again.
    const storage = STORAGES.includes(this.saved.storage) ? this.saved.storage : null;
    return {
      storage,
      finished: Boolean(this.saved.finished) && Boolean(storage),
      githubRepo: this.saved.githubRepo || '',
      s3Endpoint: this.saved.s3Endpoint || '',
      s3Region: this.saved.s3Region || '',
      s3Bucket: this.saved.s3Bucket || '',
      s3KeyId: this.saved.s3KeyId || '',
      s3SecretKeyHint: s3Secret ? `…${s3Secret.slice(-4)}` : null,
      s3PublicUrl: this.saved.s3PublicUrl || '',
      extensionFolder: path.join(repoRoot, 'extension'),
    };
  }
}
