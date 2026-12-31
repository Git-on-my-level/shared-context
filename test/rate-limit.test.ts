import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from './runner.ts';
import { appFixture, file, fixture, json, setup, setupAgent } from './fixture.ts';
import { namespace, storage } from './cache-fixture.ts';
import { openPglite } from '../dev/pglite.ts';
import { getPlan, rateLimits } from '../src/plans.ts';

function rest(f: ReturnType<typeof appFixture>, token: string, path: string, body?: unknown) {
  return f.request('/api/' + path, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  });
}

test('unset and zero add no rate RPC or storage probes, even above quota', async () => {
  const f = await setup();
  const names: string[] = [];
  const ns = namespace();
  f.env.HEAD_CACHE = { getByName(name) { names.push(name); return ns.getByName(name); } };
  f.sql.exec('UPDATE circles SET history_bytes=110000000');
  f.env.RATE_LIMITS_JSON = '{"free":{"rpm":1,"burst":1}}';
  for (const flag of [undefined, '0']) {
    f.env.ENFORCE_RATE_LIMITS = f.env.ENFORCE_FREE_STORAGE_LIMIT = flag;
    f.calls.length = names.length = 0;
    await f.run('query', { sql: 'SELECT 1' });
    await json(await rest(f, f.token.token, 'me'));
    await f.run('files', { action: 'request_upload', ...file });
    await f.commit('CREATE TABLE data' + (flag ?? 'a') + '(id int PRIMARY KEY)');
    assert.ok(names.every(n => n.startsWith('circle:')), names.join(','));
    assert.ok(!f.calls.some(s => /rate_routes|storage_probe|AS limit_bytes/.test(s)));
  }
});

test('durable bucket refills fractionally, caps idle credit and uses distinct plan budgets', async () => {
  const db = new DatabaseSync(':memory:');
  const cache = storage(db);
  const config = { rpm: 20, burst: 2 };
  assert.equal(cache.takeRequest(config, 100), 0);
  assert.equal(cache.takeRequest(config, 100), 0);
  const restarted = storage(db);
  assert.equal(restarted.takeRequest(config, 100), 3);
  assert.equal(restarted.takeRequest(config, 1099), 3);
  assert.equal(restarted.takeRequest(config, 1100), 2);
  assert.equal(restarted.takeRequest(config, 3099), 1);
  assert.equal(restarted.takeRequest(config, 3100), 0);
  assert.deepEqual([1, 2, 3].map(() => restarted.takeRequest(config, 100_000)), [0, 0, 3]);
  assert.deepEqual(rateLimits, {
    free: { rpm: 60, burst: 20 }, pro: { rpm: 300, burst: 30 },
    scale: { rpm: 1200, burst: 60 }, swarm: { rpm: 3000, burst: 120 },
  });
  for (const key of ['rpm', 'burst'] as const) {
    assert.ok(rateLimits.free[key] < rateLimits.pro[key]);
    assert.ok(rateLimits.pro[key] < rateLimits.scale[key]);
    assert.ok(rateLimits.scale[key] < rateLimits.swarm[key]);
  }
});

test('MCP, bearer REST and new grants share one pre-SQL workspace budget, then recover', async () => {
  const f = await setup();
  const ns = namespace();
  f.env.HEAD_CACHE = ns;
  const [workspace] = (await f.a('/workspaces')).workspaces;
  f.env.ENFORCE_RATE_LIMITS = '1';
  f.env.RATE_LIMITS_JSON = '{"free":{"rpm":20,"burst":2}}';
  const bucket = ns.getByName('workspace:' + workspace.id);
  const take = bucket.takeRequest;
  let now = 0;
  bucket.takeRequest = limit => take(limit, now);
  // This credential predates activation. Its first live authentication charges the bucket.
  await f.run('query', { sql: 'SELECT 1' });
  await json(await rest(f, f.token.token, 'me'));
  const next = await f.a('/tokens', 'POST', {
    label: 'Other', scopes: ['read'], workspace_id: workspace.id,
  }, 201);
  f.calls.length = 0;
  const mcp = await f.rpc(f.token.token, 'ping', {}, 'retry-me');
  assert.equal(mcp.headers.get('Retry-After'), '3');
  const error = await json(mcp, 429);
  assert.equal(error.id, 'retry-me');
  assert.deepEqual(error.error.data, { code: 'rate_limited', retry_after_seconds: 3 });
  now = 1000;
  const response = await rest(f, next.token, 'circles/family/query', { sql: 'SELECT 1' });
  assert.equal(response.headers.get('Retry-After'), '2');
  assert.equal((await json(response, 429)).retry_after_seconds, 2);
  const write = await rest(f, f.token.token, 'circles/family/commit', { message: 'write', sql: 'DELETE FROM files' });
  assert.equal((await json(write, 429)).code, 'rate_limited');
  assert.deepEqual(f.calls, []);
  assert.equal((await rest(f, next.token, 'health')).status, 200);
  assert.equal((await f.request('/ctx', { headers: { authorization: 'Bearer ' + next.token } })).status, 200);
  now = 3000;
  await json(await rest(f, next.token, 'circles/family/head'));
});

test('multi-workspace credentials resolve the selected circle and do not pool unrelated plans', async () => {
  const f = await setup();
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Second' }, 201);
  const { circle } = await f.a('/workspaces/second/circles', 'POST', { name: 'Family' }, 201);
  f.sql.prepare("UPDATE workspaces SET plan='pro' WHERE id=?").run(workspace.id);
  f.env.HEAD_CACHE = namespace();
  f.env.ENFORCE_RATE_LIMITS = '1';
  f.env.RATE_LIMITS_JSON = '{"free":{"rpm":1,"burst":1},"pro":{"rpm":1,"burst":3}}';
  const { token } = await f.a('/tokens', 'POST', {
    label: 'Both', scopes: ['read'], allowed_circle_ids: [f.circle.id, circle.id],
  }, 201);
  const query = (circle: string) => f.rpc(token, 'tools/call', { name: 'query', arguments: { circle, sql: 'SELECT 1' } });
  const eventPoll = (circleId: string) => f.rpc(token, 'events/poll', {
    name: 'circle.commit', arguments: { circle_id: circleId },
    _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
  }, 1, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'events/poll', 'Mcp-Name': 'circle.commit' });
  await json(await query(f.circle.id));
  await json(await query('second/family'));
  await json(await eventPoll(circle.id));
  await json(await rest(f, token, 'circles/' + circle.id + '/query', { sql: 'SELECT 1' }));
  f.calls.length = 0;
  await json(await query(f.circle.id), 429);
  await json(await query(circle.id), 429);
  await json(await eventPoll(circle.id), 429);
  assert.deepEqual(f.calls, []);
});

test('sessions share the complimentary Scale budget and edited grants follow their new workspace', async () => {
  const f = await setup();
  f.sql.exec("UPDATE workspaces SET plan_source='comp'");
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Second' }, 201);
  f.env.HEAD_CACHE = namespace();
  f.env.ENFORCE_RATE_LIMITS = '1';
  f.env.RATE_LIMITS_JSON = '{"free":{"rpm":1,"burst":1},"scale":{"rpm":1,"burst":2}}';
  await f.a('/circles/family/query', 'POST', { sql: 'SELECT 1' });
  await f.run('query', { sql: 'SELECT 1' });
  f.calls.length = 0;
  await f.a('/circles/family/query', 'POST', { sql: 'SELECT 1' }, 429);
  await json(await rest(f, f.token.token, 'me'), 429);
  assert.deepEqual(f.calls, []);
  await f.a('/tokens/' + f.token.id, 'PATCH', { workspace_id: workspace.id });
  await json(await rest(f, f.token.token, 'me'));
  f.calls.length = 0;
  await json(await rest(f, f.token.token, 'me'), 429);
  assert.deepEqual(f.calls, []);
});

test('rate checks fail open on missing binding, lookup failure or bucket failure', async () => {
  const f = await setup();
  const [workspace] = (await f.a('/workspaces')).workspaces;
  f.env.ENFORCE_RATE_LIMITS = '1';
  const read = () => f.run('query', { sql: 'SELECT 1' });
  await read();
  const ns = namespace();
  f.env.HEAD_CACHE = { getByName(name) {
    if (name.startsWith('auth:')) throw Error('unavailable');
    return ns.getByName(name);
  } };
  await read();
  f.env.HEAD_CACHE = ns;
  ns.getByName('workspace:' + workspace.id).takeRequest = async () => { throw Error('unavailable'); };
  await read();
  await read();
});

test('over-limit Free blocks growth and presigning but preserves replay, reads and recovery', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    f.env.ENFORCE_FREE_STORAGE_LIMIT = '1';
    const insert = { message: 'Insert', sql: 'INSERT INTO notes VALUES (1)', idempotency_key: 'first' };
    await f.commit('CREATE TABLE notes(id int PRIMARY KEY)');
    const saved = await f.run('commit', insert);
    const upload = await f.run('files', { action: 'request_upload', ...file });
    f.objects.set(upload.upload_url.split('/put/')[1], file.size_bytes);
    await f.run('files', { action: 'finalize_upload', file_id: upload.file_id });
    const other = (await f.a('/circles', 'POST', { name: 'Other' }, 201)).circle;
    await f.a('/circles/other/archive', 'POST');
    await pg.query('UPDATE circles SET history_bytes=$1 WHERE id=$2', [getPlan('free').storage_limit_bytes, other.id]);
    for (const sql of ['INSERT INTO notes VALUES (2)', 'UPDATE notes SET id=2', 'CREATE TABLE more(id int PRIMARY KEY)',
      'ALTER TABLE notes ADD COLUMN body text', 'DELETE FROM notes; INSERT INTO notes VALUES (2)']) {
      const blocked = await f.commit(sql, 'Growth', 413);
      assert.equal(blocked.code, 'storage_limit_exceeded');
      assert.match(blocked.error, /history purge_trash/);
    }
    await f.run('commit', { message: 'Mixed', statements: [{ sql: 'DELETE FROM notes' }, { sql: insert.sql }] }, 413);
    assert.equal((await f.run('commit', insert)).commit_id, saved.commit_id);
    await f.run('files', { action: 'request_upload', ...file }, 413);
    const post = (path: string, body: unknown) => rest(f, f.token.token, 'circles/family/' + path, body);
    for (const response of [await post('commit', { sql: insert.sql, message: 'Again' }), await post('files', file)])
      assert.equal((await json(response, 413)).code, 'storage_limit_exceeded');
    assert.equal((await pg.query('SELECT * FROM files')).rows.length, 1);
    await f.run('discover');
    assert.equal((await rest(f, f.token.token, 'circles/family/export')).status, 200);
    const rows = async () => (await f.run('query', { sql: 'SELECT id FROM notes' })).rows;
    assert.deepEqual(await rows(), [{ id: 1 }]);
    const del = await f.commit('delete FROM notes WHERE id=1');
    assert.deepEqual(await rows(), []);
    await f.run('history', { action: 'revert', commit_id: del.commit_id });
    assert.deepEqual(await rows(), [{ id: 1 }]);
    await f.run('history', { action: 'redact', commit_id: saved.commit_id });
    await f.run('history', { action: 'purge_trash' });
    await f.run('files', { action: 'delete', file_id: upload.file_id });
    await f.a('/circles/family/archive', 'POST');
    assert.equal((await f.a('/circles/family', 'DELETE')).deleted, true);
  } finally { await pg.close(); }
});

test('exact Free boundary, pending vs ready bytes, cleanup and paid or complimentary exemptions', async () => {
  const f = await setup();
  f.env.ENFORCE_FREE_STORAGE_LIMIT = '1';
  f.sql.exec('UPDATE circles SET history_bytes=104857600');
  const upload = await f.run('files', { action: 'request_upload', ...file });
  f.objects.set(upload.upload_url.split('/put/')[1], file.size_bytes);
  await f.run('files', { action: 'finalize_upload', file_id: upload.file_id });
  await f.run('files', { action: 'request_upload', ...file }, 413);
  await f.run('files', { action: 'delete', file_id: upload.file_id });
  await f.run('files', { action: 'request_upload', ...file });
  f.sql.exec('UPDATE circles SET history_bytes=110000000');
  for (const plan of ['pro', 'scale', 'swarm', 'free']) {
    f.sql.prepare('UPDATE workspaces SET plan=?,plan_source=?').run(plan, plan === 'free' ? 'comp' : 'stripe');
    await f.run('files', { action: 'request_upload', ...file });
    await f.commit('CREATE TABLE data_' + plan + '(id int PRIMARY KEY)');
  }
});
