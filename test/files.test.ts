import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { fileKey, storage } from '../src/s3.ts';
import { setup, file } from './fixture.ts';

const config = {
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'private',
  S3_ACCESS_KEY_ID: 'example',
  S3_SECRET_ACCESS_KEY: 'test-only',
  S3_ENDPOINT: 'https://storage.test/branch',
};
test('path-style SigV4 signs canonical GET and PUT, including exact size and MIME', async () => {
  const signer = storage(config, () => new Date('2026-01-01T12:00:00Z'));
  const key = 'circles/a/b/it\u0027s a bill.png';
  for (const method of ['GET', 'PUT']) {
    const url = new URL(await (method === 'GET' ? signer.get(key) : signer.put(key, file)));
    const path = '/branch/private/circles/a/b/it%27s%20a%20bill.png';
    assert.equal(url.pathname, path);
    const put = method === 'PUT';
    const headers = put ? 'content-length;content-type;host' : 'host';
    const query =
      'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=example%2F20260101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20260101T120000Z&X-Amz-Expires=300&X-Amz-SignedHeaders=' +
      encodeURIComponent(headers);
    const canonical = [
      method,
      path,
      query,
      (put ? 'content-length:12\ncontent-type:image/png\n' : '') + 'host:storage.test\n',
      headers,
      'UNSIGNED-PAYLOAD',
    ].join('\n');
    const sha = createHash('sha256').update(canonical).digest('hex');
    const stringToSign =
      'AWS4-HMAC-SHA256\n20260101T120000Z\n20260101/us-east-1/s3/aws4_request\n' + sha;
    let signing = Buffer.from('AWS4test-only');
    for (const part of ['20260101', 'us-east-1', 's3', 'aws4_request'])
      signing = createHmac('sha256', signing).update(part).digest();
    assert.equal(
      url.search,
      '?' +
        query +
        '&X-Amz-Signature=' +
        createHmac('sha256', signing).update(stringToSign).digest('hex'),
    );
  }
  assert.equal(fileKey('a', 'b', '../../hi there.png'), 'circles/a/b/_.._hi_there.png');
});
test('signed HEAD verifies remote metadata before finalize', async () => {
  const signer = storage(config, undefined, async (url, init) => {
    assert.equal(init?.method, 'HEAD');
    assert.match(String(url), /X-Amz-Signature=/);
    return new Response(null, { headers: { 'content-length': '12', 'content-type': 'image/png' } });
  });
  assert.equal(await signer.verify('k', file), true);
  assert.equal(await signer.verify('k', { ...file, size_bytes: 11 }), false);
  assert.equal(await signer.verify('k', { ...file, mime_type: 'image/jpeg' }), false);
});
test('MCP upload, uploader-bound HEAD verification, finalize once and download', async () => {
  const { a, run, call, objects, circle, api, login } = await setup();
  const f = await run('files', { action: 'request_upload', ...file });
  const key = f.upload_url.split('/put/')[1];
  assert.equal(key, 'circles/' + circle.id + '/' + f.file_id + '/bill.png');
  const get = { action: 'get_download_url', file_id: f.file_id };
  const finish = { ...get, action: 'finalize_upload' };
  await run('files', get, 409);
  await run('files', finish, 409);
  objects.set(key, file.size_bytes);
  const other = await a(
    '/tokens',
    'POST',
    { label: 'Second', allowed_circle_ids: [circle.id], scopes: ['read', 'write'] },
    201,
  );
  await call(other.token, 'files', finish, 403);
  assert.equal((await run('files', finish)).status, 'ready');
  await run('files', finish, 409);
  const row = await run('files', get);
  assert.equal(row.circle.id, circle.id);
  assert.match(row.source_actor, /^agent:/);
  assert.equal(row.untrusted_content, true);
  assert.ok(!('s3_key' in row));
  assert.ok(row.download_url.endsWith('/bill.png'));
  const b = api(await login('bob@example.test'));
  const { circle: second } = await b('/circles', 'POST', { name: 'Other' }, 201);
  const { token } = await b(
    '/tokens',
    'POST',
    { label: 'Bob', allowed_circle_ids: [second.id], scopes: ['read'] },
    201,
  );
  await call(token, 'files', get, 404);
  await call(token, 'files', { action: 'request_upload', ...file }, 403);
});

test('upload boundaries, MIME policy and unsupported delete actions fail before signing', async () => {
  const { rpc, token, run } = await setup();
  for (const size_bytes of [1, 25 * 1024 * 1024]) {
    const accepted = await run('files', {
      action: 'request_upload',
      filename: 'boundary.bin',
      mime_type: 'application/octet-stream',
      size_bytes,
    });
    assert.equal(accepted.size_bytes, size_bytes);
    assert.equal(accepted.headers['Content-Type'], 'application/octet-stream');
  }
  const invalidUploads: Record<string, unknown>[] = [
    { ...file, size_bytes: 0 },
    { ...file, size_bytes: -1 },
    { ...file, size_bytes: 1.5 },
    { ...file, size_bytes: 25 * 1024 * 1024 + 1 },
    { ...file, mime_type: 'text/html' },
    { ...file, mime_type: 'image/svg+xml' },
    { ...file, mime_type: 'IMAGE/PNG' },
    { ...file, filename: '' },
    { ...file, filename: 'x'.repeat(181) },
  ];
  for (const args of invalidUploads) {
    const response = await rpc(token.token, 'tools/call', {
      name: 'files',
      arguments: { action: 'request_upload', ...args },
    });
    const body = await response.json();
    assert.equal(body.error?.code, -32602, JSON.stringify(args));
  }
  const deleted = await rpc(token.token, 'tools/call', {
    name: 'files',
    arguments: { action: 'delete', file_id: crypto.randomUUID() },
  });
  assert.equal((await deleted.json()).error?.code, -32602);
});

test('file keys and SigV4 signing reject traversal, malformed configuration, oversize and missing objects', async () => {
  for (const name of ['../../secret.txt', '..', '.', 'a/b/c.txt', 'a\\b.txt', 'á file.png']) {
    const key = fileKey('circle', 'id', name);
    const parts = key.split('/');
    assert.equal(parts.length, 4);
    assert.ok(!parts.includes('') && !parts.includes('.') && !parts.includes('..'), key);
    assert.match(parts[3], /^[a-zA-Z0-9._-]+$/);
  }
  assert.equal(fileKey('circle', 'id', '').endsWith('/file'), true);

  const signer = storage(config, () => new Date('2026-01-01T12:00:00Z'));
  for (const key of ['', '..', 'a//b', 'a/./b', 'a/../b']) {
    await assert.rejects(signer.get(key), /Invalid path/);
  }
  assert.throws(() => signer.put('safe', { ...file, size_bytes: 25 * 1024 * 1024 + 1 }));

  for (const override of [
    { S3_ENDPOINT: 'http://storage.test' },
    { S3_ENDPOINT: 'https://storage.test/?x=1' },
    { S3_ENDPOINT: 'https://user@storage.test' },
    { S3_BUCKET: '' },
    { S3_ACCESS_KEY_ID: '' },
    { S3_SECRET_ACCESS_KEY: '' },
    { S3_REGION: '' },
  ]) {
    await assert.rejects(storage({ ...config, ...override }).get('k'), /Invalid storage configuration/);
  }

  for (const response of [
    new Response(null, { status: 404 }),
    new Response(null, { headers: { 'content-length': '12' } }),
    new Response(null, { headers: { 'content-length': '12', 'content-type': 'image/jpeg' } }),
  ]) {
    const verifier = storage(config, undefined, async () => response);
    assert.equal(await verifier.verify('missing', file), false);
  }
});

test('HEAD verification works on Workers: never asks fetch for redirect:error and rejects redirects', async () => {
  // Workers throw "Invalid redirect value" for redirect:'error' unless a compat flag is set, which made
  // finalize_upload fail with an internal error in production.
  let redirect = false;
  const signer = storage(config, undefined, async (_url, init) => {
    assert.ok(init?.redirect === 'manual' || init?.redirect === 'follow' || init?.redirect === undefined, 'unsupported redirect mode: ' + init?.redirect);
    if (redirect) return new Response(null, { status: 302, headers: { location: 'https://evil.test/x' } });
    return new Response(null, { headers: { 'content-length': '12', 'content-type': 'image/png' } });
  });
  assert.equal(await signer.verify('k', file), true);
  redirect = true;
  assert.equal(await signer.verify('k', file), false);
});
