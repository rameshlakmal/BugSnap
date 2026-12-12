// A small S3-compatible server kept in memory, for tests. It checks every signed request's
// AWS Signature V4 (rejecting bad ones like real S3 does), stores objects with their
// Content-Type, supports multipart uploads, and serves objects to anyone without a signature
// (a public bucket): GET <base>/<bucket>/<key>.
//
// startFakeS3({ accessKeyId, secretAccessKey, region, bucket }) → { url, objects, log, close }
import http from 'node:http';
import crypto from 'node:crypto';
import { signV4 } from '../src/s3.js';

export async function startFakeS3({ accessKeyId, secretAccessKey, region, bucket, servesHtmlAs = null }) {
  const objects = new Map(); // key -> { body, type, cacheControl }
  const uploads = new Map(); // uploadId -> { key, type, parts: Map }
  const log = []; // { method, key, query, signed }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url, `http://${req.headers.host}`);
    const parts = u.pathname.split('/').slice(1);
    const b = decodeURIComponent(parts.shift() || '');
    const key = parts.map(decodeURIComponent).join('/');
    const auth = req.headers.authorization;
    log.push({ method: req.method, key, query: u.search, signed: Boolean(auth) });

    const xmlError = (status, code, message = code) => {
      res.writeHead(status, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`);
    };

    if (!auth) {
      // Public read only.
      if (req.method !== 'GET' && req.method !== 'HEAD') return xmlError(403, 'AccessDenied');
      const o = b === bucket ? objects.get(key) : null;
      if (!o) return xmlError(404, 'NoSuchKey');
      const type = servesHtmlAs && /html/.test(o.type) ? servesHtmlAs : o.type;
      // Range requests, as the video element makes them.
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), o.body.length - 1) : o.body.length - 1;
        res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${o.body.length}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1 });
        return res.end(req.method === 'HEAD' ? undefined : o.body.subarray(start, end + 1));
      }
      res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': o.body.length, ...(o.cacheControl ? { 'cache-control': o.cacheControl } : {}) });
      return res.end(req.method === 'HEAD' ? undefined : o.body);
    }

    // Check the signature by signing the same request again.
    const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]+)/.exec(auth);
    if (!m) return xmlError(400, 'AuthorizationHeaderMalformed');
    const [, keyId, , reqRegion, signedNames, signature] = m;
    if (keyId !== accessKeyId) return xmlError(403, 'InvalidAccessKeyId');
    if (reqRegion !== region) return xmlError(400, 'AuthorizationHeaderMalformed', `region '${reqRegion}' is wrong; expecting '${region}'`);
    const payloadHash = req.headers['x-amz-content-sha256'];
    if (payloadHash !== 'UNSIGNED-PAYLOAD' && payloadHash !== crypto.createHash('sha256').update(body).digest('hex')) return xmlError(400, 'XAmzContentSHA256Mismatch');
    const headers = {};
    for (const n of signedNames.split(';')) if (n !== 'host' && n !== 'x-amz-date') headers[n] = req.headers[n];
    const d = req.headers['x-amz-date'];
    const now = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
    const again = signV4({ method: req.method, url: `http://${req.headers.host}${req.url}`, headers, region, accessKeyId, secretAccessKey, now });
    const expected = /Signature=([0-9a-f]+)/.exec(again.authorization)[1];
    const expectedNames = /SignedHeaders=([^,]+)/.exec(again.authorization)[1];
    if (expected !== signature || expectedNames !== signedNames) return xmlError(403, 'SignatureDoesNotMatch');
    if (b !== bucket) return xmlError(404, 'NoSuchBucket');

    const q = u.searchParams;
    if (req.method === 'POST' && q.has('uploads')) {
      const id = crypto.randomBytes(8).toString('hex');
      uploads.set(id, { key, type: req.headers['content-type'], cacheControl: req.headers['cache-control'], parts: new Map() });
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === 'PUT' && q.has('uploadId')) {
      const up = uploads.get(q.get('uploadId'));
      if (!up) return xmlError(404, 'NoSuchUpload');
      up.parts.set(Number(q.get('partNumber')), body);
      res.writeHead(200, { etag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
      return res.end();
    }
    if (req.method === 'POST' && q.has('uploadId')) {
      const up = uploads.get(q.get('uploadId'));
      if (!up) return xmlError(404, 'NoSuchUpload');
      const numbers = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((x) => Number(x[1]));
      for (const [i, n] of numbers.entries()) {
        if (n !== i + 1 || !up.parts.has(n)) return xmlError(400, 'InvalidPart');
        if (i < numbers.length - 1 && up.parts.get(n).length < 5 * 1024 * 1024) return xmlError(400, 'EntityTooSmall');
      }
      objects.set(up.key, { body: Buffer.concat(numbers.map((n) => up.parts.get(n))), type: up.type, cacheControl: up.cacheControl });
      uploads.delete(q.get('uploadId'));
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<CompleteMultipartUploadResult><Key>${up.key}</Key></CompleteMultipartUploadResult>`);
    }
    if (req.method === 'DELETE' && q.has('uploadId')) {
      uploads.delete(q.get('uploadId'));
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'PUT') {
      objects.set(key, { body, type: req.headers['content-type'] || 'application/octet-stream', cacheControl: req.headers['cache-control'] });
      res.writeHead(200, { etag: '"x"' });
      return res.end();
    }
    if (req.method === 'HEAD' || req.method === 'GET') {
      const o = objects.get(key);
      if (!o) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { 'content-type': o.type, 'content-length': o.body.length });
      return res.end(req.method === 'HEAD' ? undefined : o.body);
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204);
      return res.end();
    }
    xmlError(405, 'MethodNotAllowed');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, objects, uploads, log, close: () => new Promise((r) => server.close(r)) };
}
