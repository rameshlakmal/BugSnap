// Checks BugSnap's Signature V4 code against the official AWS CLI: the CLI signs requests to
// the fake S3 server, which accepts them only if src/s3.js computes the same signature.
// Optional (needs the AWS CLI installed). Local only: fake keys, 127.0.0.1.
// Run: node test/s3-sig-awscli.js
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startFakeS3 } from './fake-s3.js';

const creds = { accessKeyId: 'AKIDBUGSNAPTEST', secretAccessKey: 'fake/secret+Key=0123456789abcdef', region: 'us-west-004', bucket: 'bugsnap-test' };
const s3 = await startFakeS3(creds);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bugsnap-awscli-'));
const env = {
  ...process.env,
  AWS_ACCESS_KEY_ID: creds.accessKeyId,
  AWS_SECRET_ACCESS_KEY: creds.secretAccessKey,
  AWS_DEFAULT_REGION: creds.region,
  AWS_CONFIG_FILE: path.join(dir, 'none'),
  AWS_SHARED_CREDENTIALS_FILE: path.join(dir, 'none'),
  AWS_PROFILE: '',
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
  AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required',
};
delete env.AWS_PROFILE;
delete env.AWS_SESSION_TOKEN;

const aws = (args, extraEnv = {}) =>
  new Promise((resolve) => {
    execFile('aws', [...args, '--endpoint-url', s3.url, '--no-cli-pager'], { env: { ...env, ...extraEnv }, windowsHide: true, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout), err: String(stderr) }),
    );
  });

try {
  const small = path.join(dir, 'small.txt');
  await fs.writeFile(small, 'hello from the aws cli');
  // Keys with spaces and symbols exercise the path encoding.
  for (const key of ['plain.txt', 'd/abc123/m.json', 'odd name (1)+&=.txt']) {
    const r = await aws(['s3api', 'put-object', '--bucket', creds.bucket, '--key', key, '--body', small, '--content-type', 'text/plain', '--cache-control', 'no-cache']);
    assert.ok(r.ok, `put-object ${key}: ${r.err}`);
    assert.equal(s3.objects.get(key)?.body.toString(), 'hello from the aws cli');
    const h = await aws(['s3api', 'head-object', '--bucket', creds.bucket, '--key', key]);
    assert.ok(h.ok, `head-object ${key}: ${h.err}`);
  }
  // Multipart (the CLI splits files over 8 MB).
  const big = path.join(dir, 'big.bin');
  await fs.writeFile(big, Buffer.alloc(20 * 1024 * 1024, 3));
  const mp = await aws(['s3', 'cp', big, `s3://${creds.bucket}/big.bin`]);
  assert.ok(mp.ok, `multipart: ${mp.err}`);
  assert.equal(s3.objects.get('big.bin')?.body.length, 20 * 1024 * 1024);
  const del = await aws(['s3api', 'delete-object', '--bucket', creds.bucket, '--key', 'plain.txt']);
  assert.ok(del.ok, `delete-object: ${del.err}`);
  // And a wrong secret must be refused, or the checks above prove nothing.
  const bad = await aws(['s3api', 'head-object', '--bucket', creds.bucket, '--key', 'd/abc123/m.json'], { AWS_SECRET_ACCESS_KEY: 'wrong' });
  assert.ok(!bad.ok, 'a wrong secret is refused');
  console.log('AWS CLI signatures match src/s3.js (put, head, multipart, delete; wrong key refused).');
} finally {
  await s3.close();
  await fs.rm(dir, { recursive: true, force: true });
}
