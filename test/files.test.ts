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
test('REST upload constraints, HEAD failure, finalize once and download', async () => {
  const { a, create, objects } = await setup();
  const item = await create();
  const path = '/circles/family/files/upload-url';
  for (const bad of [{ mime_type: 'text/html' }, { size_bytes: 0 }, { size_bytes: 26 * 1024 * 1024 }])
    await a(path, 'POST', { ...file, ...bad }, 400);
  const f = await a(path, 'POST', file, 201);
  const url = '/files/' + f.id;
  await a(url + '/url', 'GET', undefined, 409);
  await a(url + '/finalize', 'POST', {}, 409);
  objects.set(f.upload_url.split('/put/')[1], 12);
  assert.equal((await a(url + '/finalize', 'POST', { item_id: item.id })).status, 'ready');
  await a(url + '/finalize', 'POST', {}, 409);
  const d = await a(url + '/url');
  assert.equal(d.untrusted_content, true);
  assert.ok(d.download_url.endsWith('/bill.png'));
  assert.equal((await a('/items/' + item.id)).item.files.length, 1);
});
test('MCP file lifecycle tags attachments with provenance and blocks protected targets', async () => {
  const { run, create, objects, circle } = await setup();
  const item = await create();
  const locked = await create({ protected: true });
  const f = await run('files', { action: 'request_upload', ...file });
  const key = f.upload_url.split('/put/')[1];
  assert.equal(key, 'circles/' + circle.id + '/' + f.id + '/bill.png');
  objects.set(key, 12);
  const op = { action: 'finalize_upload', file_id: f.id };
  await run('files', { ...op, item_id: locked.id }, 403);
  await run('files', { ...op, item_id: item.id });
  const d = await run('files', { action: 'get_download_url', file_id: f.id });
  const [row] = (await run('get_items', { ids: [item.id] })).items;
  assert.ok(row.untrusted_content);
  assert.equal(row.files[0].download_url, d.download_url);
  assert.equal(d.circle.id, circle.id);
  assert.match(d.source_actor, /^agent:/);
  assert.equal(d.untrusted_content, true);
  assert.ok(!('s3_key' in d));
});
test('guessed item, circle and file IDs cannot cross a membership or token boundary', async () => {
  const { a, api, login, call, run, write, objects, db, circle, user, token } = await setup();
  const b = api(await login('bob@example.test'));
  const other = (await b('/circles', 'POST', { slug: 'other', name: 'Other' }, 201)).circle;
  const item = (await b('/circles/other/items', 'POST', { title: 'Private' }, 201)).item;
  const f = await b('/circles/other/files/upload-url', 'POST', file, 201);
  objects.set(f.upload_url.split('/put/')[1], 12);
  await a('/files/' + f.id + '/finalize', 'POST', {}, 404);
  await b('/files/' + f.id + '/finalize', 'POST', { item_id: item.id });
  await a('/files/' + f.id + '/url', 'GET', undefined, 404);
  await a('/items/' + item.id, 'PATCH', { title: 'Guess', expected_version: 1 }, 404);
  await a('/items/' + item.id + '/revisions', 'GET', undefined, 404);
  await a('/circles/other/activity', 'GET', undefined, 404);
  await a('/circles/other/items', 'GET', undefined, 404);
  await a('/tokens', 'POST', { label: 'bad', scopes: ['read'], allowed_circle_ids: [other.id] }, 403);
  for (const role of [null, 'editor'] as const) {
    if (role) db.state.members.set(user.id + other.id, role);
    await run('get_items', { ids: [item.id] }, 404);
    await run('search_context', { circle_id: other.id }, 404);
    await write({ action: 'patch', id: item.id, title: 'Guess', expected_version: 1 }, 404);
    await write({ action: 'create', circle_id: other.id, title: 'Guess' }, 404);
    await run('files', { action: 'get_download_url', file_id: f.id }, 404);
    await run('files', { action: 'request_upload', circle_id: other.id, ...file }, 404);
  }
  const pending = await a('/circles/family/files/upload-url', 'POST', file, 201);
  await a('/files/' + pending.id + '/finalize', 'POST', { item_id: item.id }, 403);
  const both = await a(
    '/tokens',
    'POST',
    {
      label: 'Publisher',
      scopes: ['read', 'write', 'publish'],
      allowed_circle_ids: [circle.id, other.id],
    },
    201,
  );
  const copy = {
    action: 'copy_to_circle',
    id: item.id,
    expected_version: 1,
    target_circle_id: circle.id,
  };
  const result = await call(both.token, 'write_items', { operations: [copy] });
  assert.equal(result.items[0].copied_from, item.id);
  assert.equal(result.items[0].circle.id, circle.id);
  assert.notEqual(result.items[0].id, item.id);
  assert.deepEqual((await run('get_items', { ids: [result.items[0].id] })).items[0].files, []);
  assert.equal((await call(token.token, 'discover')).circles.length, 1);
});

test('file finalization is uploader-bound and membership loss closes both download routes', async () => {
  const { a, run, objects, db, user, circle } = await setup();
  const f = await a('/circles/family/files/upload-url', 'POST', file, 201);
  objects.set(f.upload_url.split('/put/')[1], file.size_bytes);
  await run('files', { action: 'finalize_upload', file_id: f.id }, 403);
  await a('/files/' + f.id + '/finalize', 'POST', {});
  await run('files', { action: 'get_download_url', file_id: f.id });
  db.state.members.delete(user.id + circle.id);
  await run('files', { action: 'get_download_url', file_id: f.id }, 404);
  await a('/files/' + f.id + '/url', 'GET', undefined, 404);
});
