import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { fileKey, storage } from '../src/s3.ts';
import { getPlan } from '../src/plans.ts';
import { setup, file, json } from './fixture.ts';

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
    assert.equal(init?.method, 'GET');
    assert.equal(new Headers(init?.headers).get('range'), 'bytes=0-0');
    assert.match(String(url), /X-Amz-Signature=/);
    return new Response(null, { headers: { 'content-length': '12', 'content-type': 'image/png' } });
  });
  assert.equal((await signer.verify('k', file)).ok, true);
  assert.equal((await signer.verify('k', { ...file, size_bytes: 11 })).ok, false);
  assert.equal((await signer.verify('k', { ...file, mime_type: 'image/jpeg' })).ok, false);
});
test('HEAD verification compares media types, ignoring parameters and case, and says what differed', async () => {
  const csv = { filename: 'a.csv', mime_type: 'text/csv', size_bytes: 8 };
  const head = (headers: Record<string, string>, status = 200) =>
    storage(config, undefined, async () => new Response(null, { status, headers }));
  for (const type of ['text/csv', 'text/csv; charset=utf-8', 'TEXT/CSV;charset=UTF-8', ' text/csv ;x=1'])
    assert.equal((await head({ 'content-length': '8', 'content-type': type }).verify('k', csv)).ok, true, type);
  assert.deepEqual(await head({ 'content-length': '8', 'content-type': 'application/vnd.ms-excel' }).verify('k', csv), {
    ok: false, reason: 'mime_mismatch', status: 200, expected_size: 8, actual_size: 8,
    expected_mime: 'text/csv', actual_mime: 'application/vnd.ms-excel',
  });
  assert.equal((await head({ 'content-length': '9', 'content-type': 'text/csv' }).verify('k', csv)).reason, 'size_mismatch');
  assert.equal((await head({}, 404).verify('k', csv)).reason, 'missing');
  // S3 answers 403 for an unreadable or absent key; the error body's length and type are not the object's.
  const denied = await head({ 'content-length': '397', 'content-type': 'application/xml' }, 403).verify('k', csv);
  assert.deepEqual([denied.reason, denied.status, denied.actual_size, denied.actual_mime], ['denied', 403, null, null]);
  assert.equal((await head({}, 500).verify('k', csv)).reason, 'storage_error');
});
test('verification uses a GET-signed one-byte range (HEAD to .csv/.pdf keys was rewritten to a GET by Cloudflare and rejected) and reads the size from Content-Range', async () => {
  let url = '';
  const signer = storage(config, undefined, async (u) => {
    url = String(u);
    return new Response('a', { status: 206, headers: { 'content-length': '1', 'content-range': 'bytes 0-0/12', 'content-type': 'image/png' } });
  });
  const seen = await signer.verify('circles/c/i/a.csv', file);
  assert.equal(seen.ok, true);
  assert.equal(seen.actual_size, 12);
  assert.match(url, /X-Amz-SignedHeaders=host(&|$)/, 'GET-signed, host only');
  const wrong = storage(config, undefined, async () =>
    new Response('a', { status: 206, headers: { 'content-length': '1', 'content-range': 'bytes 0-0/99', 'content-type': 'image/png' } }));
  assert.deepEqual([(await wrong.verify('k', file)).reason, (await wrong.verify('k', file)).actual_size], ['size_mismatch', 99]);
  const nobody = storage(config, undefined, async () => new Response('a', { status: 206, headers: { 'content-type': 'image/png' } }));
  assert.equal((await nobody.verify('k', file)).reason, 'size_mismatch');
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

test('MCP and REST release the database before upload metadata and hash verification', async () => {
  const f = await setup();
  const { transaction } = f.db;
  let open = 0;
  f.db.transaction = async (fn, options) => {
    open++;
    try {
      return await transaction(fn, options);
    } finally {
      open--;
    }
  };
  const { verify, sha256 } = f.s3;
  const calls: string[] = [];
  f.s3.verify = async (...args) => {
    assert.equal(open, 0);
    calls.push('metadata');
    return verify(...args);
  };
  f.s3.sha256 = async key => {
    assert.equal(open, 0);
    calls.push('hash');
    return sha256(key);
  };
  for (const transport of ['mcp', 'rest']) {
    const up = await f.run('files', { action: 'request_upload', ...file });
    f.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
    const input = { action: 'finalize_upload', file_id: up.file_id };
    const result = transport === 'mcp' ? await f.run('files', input) : await json(await f.request('/api/circles/family/files', {
      method: 'POST', headers: { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }));
    assert.equal(result.status, 'ready');
    assert.equal(result.size_bytes, file.size_bytes);
  }
  assert.deepEqual(calls, ['metadata', 'hash', 'metadata', 'hash']);
  const report = await f.a('/workspaces/' + f.circle.workspace_slug + '/usage');
  assert.equal(report.totals_30d.bytes_uploaded, 2 * file.size_bytes);
});

test('a racing finalizer cannot charge bytes twice or overwrite the ready row', async () => {
  const f = await setup();
  const up = await f.run('files', { action: 'request_upload', ...file });
  f.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
  const input = { action: 'finalize_upload', file_id: up.file_id };
  const { verify } = f.s3;
  f.s3.verify = async (...args) => {
    f.s3.verify = verify;
    assert.equal((await f.run('files', input)).status, 'ready');
    return verify(...args);
  };
  assert.equal((await f.run('files', input, 409)).error, 'Already finalized');
  const report = await f.a('/workspaces/' + f.circle.workspace_slug + '/usage');
  assert.equal(report.totals_30d.bytes_uploaded, file.size_bytes);
});

test('finalization rechecks the locked metadata and live token after storage verification', async () => {
  const f = await setup();
  const up = await f.run('files', { action: 'request_upload', ...file });
  f.objects.set(up.upload_url.split('/put/')[1], file.size_bytes);
  const input = { action: 'finalize_upload', file_id: up.file_id };
  const { verify } = f.s3;
  f.s3.verify = async (...args) => {
    const result = await verify(...args);
    f.sql.exec("UPDATE files SET mime_type='image/jpeg'");
    return result;
  };
  assert.equal((await f.run('files', input, 409)).error, 'Upload missing or metadata mismatch');
  f.s3.verify = async (...args) => {
    const result = await verify(...args);
    f.sql.exec('UPDATE agent_tokens SET revoked_at=CURRENT_TIMESTAMP');
    return result;
  };
  assert.equal((await f.run('files', input, 401)).code, 'token_revoked');
  assert.equal(f.sql.prepare('SELECT status FROM files').get()?.status, 'pending');
});

test('csv finalizes when the store adds charset, and a real mismatch returns a diagnostic 409', async () => {
  const { run, objects, mimes } = await setup();
  const csv = { filename: 'tiny-probe.csv', mime_type: 'text/csv', size_bytes: 8 };
  const up = await run('files', { action: 'request_upload', ...csv });
  const key = up.upload_url.split('/put/')[1];
  const finish = { action: 'finalize_upload', file_id: up.file_id };
  // Nothing uploaded yet.
  const missing = await run('files', finish, 409);
  assert.equal(missing.error, 'Upload missing or metadata mismatch');
  assert.deepEqual(
    { reason: missing.reason, expected_size: missing.expected_size, actual_size: missing.actual_size, expected_mime: missing.expected_mime, actual_mime: missing.actual_mime },
    { reason: 'missing', expected_size: 8, actual_size: null, expected_mime: 'text/csv', actual_mime: null },
  );
  // Wrong size.
  objects.set(key, 9);
  const size = await run('files', finish, 409);
  assert.equal(size.reason, 'size_mismatch');
  assert.equal(size.actual_size, 9);
  // Store reports a different type.
  objects.set(key, 8);
  mimes.set(key, 'application/vnd.ms-excel');
  const mime = await run('files', finish, 409);
  assert.equal(mime.reason, 'mime_mismatch');
  assert.equal(mime.expected_mime, 'text/csv');
  assert.equal(mime.actual_mime, 'application/vnd.ms-excel');
  // Parameters and case on the stored type are fine.
  mimes.set(key, 'TEXT/CSV; charset=utf-8');
  assert.equal((await run('files', finish)).status, 'ready');
  assert.ok((await run('files', { action: 'get_download_url', file_id: up.file_id })).download_url.endsWith('/tiny-probe.csv'));
});

test('files input schema is one flat object (no oneOf) and each action requires its own fields', async () => {
  const { rpc, token, run } = await setup();
  const tools = (await (await rpc(token.token, 'tools/list')).json()).result.tools;
  const commit = tools.find((t: { name: string }) => t.name === 'commit');
  assert.ok(commit.inputSchema.required.includes('message'));
  assert.match(commit.inputSchema.properties.message.description, /Required commit message/);
  const schema = tools.find((t: { name: string }) => t.name === 'files').inputSchema;
  assert.equal(schema.type, 'object');
  for (const key of ['oneOf', 'anyOf', 'allOf', 'not', 'enum'])
    assert.equal(key in schema, false, 'top-level ' + key);
  assert.deepEqual(schema.properties.action.enum, ['request_upload', 'finalize_upload', 'get_download_url', 'versions', 'list', 'delete']);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['action', 'agent_label', 'circle', 'expected_head', 'file_id', 'filename', 'limit', 'mime_type', 'offset', 'register', 'sha256', 'size_bytes', 'status', 'unregister', 'version']);
  assert.equal(schema.properties.offset.type, 'integer');
  assert.equal(schema.properties.offset.minimum, 0);
  assert.deepEqual(schema.required, ['action']);
  const description: string = tools.find((t: { name: string }) => t.name === 'files').description;
  assert.match(description, /forwarding the returned headers object verbatim/);
  assert.match(description, /text\/csv/);
  assert.match(description, /text\/html is not allowed/);
  assert.match(description, /Action list/);
  assert.match(description, /Action delete/);
  const bad = async (args: Record<string, unknown>) => {
    const body = await (await rpc(token.token, 'tools/call', { name: 'files', arguments: args })).json();
    assert.equal(body.error?.code, -32602, JSON.stringify(args));
  };
  await bad({ action: 'request_upload', filename: 'a.csv', mime_type: 'text/csv' });
  await bad({ action: 'request_upload', ...file, version: 2 });
  await bad({ action: 'versions' });
  await bad({ action: 'get_download_url', file_id: crypto.randomUUID(), version: 0 });
  await bad({ action: 'finalize_upload' });
  await bad({ action: 'get_download_url', file_id: crypto.randomUUID(), filename: 'x.png' });
  await bad({ action: 'finalize_upload', file_id: 'nope' });
  await bad({ action: 'delete' });
  await bad({ action: 'delete', file_id: crypto.randomUUID(), limit: 5 });
  await bad({ action: 'delete', file_id: crypto.randomUUID(), offset: 0 });
  await bad({ action: 'list', file_id: crypto.randomUUID() });
  await bad({ action: 'request_upload', ...file, status: 'ready' });
  assert.equal((await run('files', { action: 'request_upload', ...file })).status, 'pending');
});

test('commit accepts up to 250,000 characters of SQL', async () => {
  const { commit, run } = await setup();
  await commit('CREATE TABLE big(id int primary key, v text)');
  const rows = Array.from({ length: 2500 }, (_, i) => '(' + i + ",'" + 'x'.repeat(50) + "')").join(',');
  const sql = 'INSERT INTO big VALUES ' + rows;
  assert.ok(sql.length > 100_000 && sql.length <= 250_000, String(sql.length));
  assert.equal((await commit(sql)).row_changes_count, 2500);
  await run('commit', { message: 'too big', sql: 'SELECT ' + "'x'".repeat(1) + ' '.repeat(250_001) }, 400);
});

test('upload boundaries, MIME policy and unsupported actions fail before signing', async () => {
  const { rpc, token, run } = await setup();
  for (const size_bytes of [1, 10 * 1024 * 1024]) {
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
    { ...file, size_bytes: 250 * 1024 * 1024 + 1 },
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
  const nul = await rpc(token.token, 'tools/call', {
    name: 'files', arguments: { action: 'request_upload', ...file, filename: 'bad\0.csv' },
  });
  assert.match((await nul.json()).error?.message, /Input must not contain NUL bytes/);
  const deleted = await rpc(token.token, 'tools/call', {
    name: 'files',
    arguments: { action: 'purge', file_id: crypto.randomUUID() },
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
  assert.throws(() => signer.put('safe', { ...file, size_bytes: 250 * 1024 * 1024 + 1 }));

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
    assert.equal((await verifier.verify('missing', file)).ok, false);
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
  assert.equal((await signer.verify('k', file)).ok, true);
  redirect = true;
  assert.equal((await signer.verify('k', file)).reason, 'redirect');
});

test('MCP and REST enforce workspace caps and recheck pending uploads after a downgrade', async () => {
  const f = await setup();
  const post = (body: object) => f.request('/api/circles/family/files', {
    method: 'POST', headers: { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  for (const tier of ['free', 'pro', 'scale', 'swarm']) {
    const plan = getPlan(tier);
    f.sql.prepare('UPDATE workspaces SET plan=?').run(tier);
    const size_bytes = plan.max_upload_bytes;
    const up = await json(await post({ ...file, size_bytes }));
    assert.equal(up.size_bytes, size_bytes);
    if (tier !== 'swarm') {
      const tooBig = { ...file, size_bytes: size_bytes + 1 };
      const error = await json(await post(tooBig), 413);
      assert.equal(error.code, 'file_too_large');
      assert.match(error.error, new RegExp(plan.name));
      const mcp = await f.run('files', { action: 'request_upload', ...tooBig }, 413);
      assert.equal(mcp.code, error.code);
    }
    if (tier === 'pro') {
      f.sql.exec("UPDATE workspaces SET plan='free'");
      const finish = { action: 'finalize_upload', file_id: up.file_id };
      assert.equal((await json(await post(finish), 413)).code, 'file_too_large');
      assert.equal((await f.run('files', finish, 413)).code, 'file_too_large');
    }
  }
});
