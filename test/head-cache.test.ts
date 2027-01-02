import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from './runner.ts';
import { appFixture, fixture, googleEmail, json, setupAgent } from './fixture.ts';
import { authCache, circleCache, HEAD_CACHE_TTL_MS, USAGE_FLUSH_THRESHOLD } from '../src/head-cache.ts';
import { hash } from '../src/crypto.ts';
import type { Token } from '../src/model.ts';
import { namespace, storage } from './cache-fixture.ts';

async function setup(enabled = true) {
  const f = fixture();
  const ns = namespace();
  if (enabled) f.env.HEAD_CACHE = ns;
  const agent = await setupAgent(f);
  const { token, circle } = agent;
  const rest = (path: string, body?: unknown) => f.request('/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token.token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const poll = (args: object = { since_head: 1 }) =>
    f.rpc(token.token, 'tools/call', { name: 'changes', arguments: args });
  const head = circleCache(ns, circle.id);
  const auth = authCache(ns, await hash(token.token));
  return { ...agent, ns, rest, poll, head, auth };
}

test('SQLite rejects stale primes, resets coverage on gaps and invalidates out-of-order writes', async () => {
  const cache = storage();
  const { generation } = cache.getCircleHead();
  cache.bumpCircleHead({ head: 4, head_commit_id: 'new', tables_touched: ['other'] });
  assert.equal(cache.primeCircleHead({ head: 3, head_commit_id: 'old', expectedGeneration: generation }).primed, false);
  assert.equal(cache.getCircleHead().head, 4);
  cache.bumpCircleHead({ head: 5, head_commit_id: 'next', tables_touched: ['messages'] });
  assert.deepEqual(cache.getCircleHead().table_heads, { other: 4, messages: 5 });
  cache.bumpCircleHead({ head: 7, head_commit_id: 'gap', tables_touched: [] });
  assert.deepEqual(cache.getCircleHead().table_heads, {});
  assert.equal(cache.getCircleHead().table_heads_valid_from, 7);
  cache.bumpCircleHead({ head: 6, head_commit_id: 'late', tables_touched: [] });
  assert.equal(cache.getCircleHead().known, false);
});

for (const enabled of [true, false]) {
  test('all poll routes with ' + (enabled ? 'warm cache' : 'no binding'), async () => {
    const f = await setup(enabled);
    const multi = { circles: ['family'], since_heads: { [f.circle.id]: 1 } };
    const requests = [
      () => f.poll(),
      () => f.poll(multi),
      () => f.rest('circles/family/changes?since_head=1'),
      () => f.rest('changes', multi),
      () => f.rest('circles/' + f.circle.id + '/head'),
    ];
    const first = await f.poll();
    assert.equal(first.headers.get('x-head-cache'), enabled ? 'miss' : 'bypass');
    const expected = (await json(first)).result.structuredContent;
    for (const request of requests) {
      const before = f.calls.length;
      const response = await request();
      assert.equal(response.headers.get('x-head-cache'), enabled ? 'hit' : 'bypass');
      const body = await json(response);
      const value = body.result?.structuredContent ?? body;
      assert.equal(value.head ?? value.circles[0].head, 1);
      if (value.commits) assert.deepEqual(value, expected);
      if (value.circles) assert.deepEqual(value.next_since_heads, { family: 1 });
      if (enabled) assert.equal(f.calls.length, before);
      else assert.ok(f.calls.length > before);
    }
    const { rows } = await f.head.drainPendingUsage();
    assert.deepEqual(rows.map(row => [row.api_calls, row.mcp_calls]), enabled ? [[0, 5]] : []);
  });
}

test('stateless MCP methods prime on miss and preserve the wire response without SQL on hits', async () => {
  const f = await setup();
  const version = '2026-07-28';
  const call = (method: string) => method === 'server/discover'
    ? f.rpc(f.token.token, method, { _meta: { 'io.modelcontextprotocol/protocolVersion': version } }, 1,
      { 'MCP-Protocol-Version': version, 'Mcp-Method': method })
    : f.rpc(f.token.token, method);
  for (const method of ['initialize', 'ping', 'tools/list', 'server/discover']) {
    await f.auth.invalidateAuth();
    f.calls.length = 0;
    const miss = await call(method);
    assert.equal(miss.headers.get('x-head-cache'), 'miss');
    const expected = await json(miss);
    assert.ok(expected.result);
    assert.ok(f.calls.some(s => s.includes('FROM agent_tokens JOIN users') && !s.includes('FOR SHARE')));
    f.calls.length = 0;
    const hit = await call(method);
    assert.equal(hit.headers.get('x-head-cache'), 'hit');
    assert.deepEqual(await json(hit), expected);
    assert.equal(f.calls.length, 0);
  }
  const mismatch = await f.rpc(f.token.token, 'server/discover');
  assert.equal((await json(mismatch, 400)).error.code, -32020);
  assert.equal(f.calls.length, 0);
  const report = await f.a('/workspaces/' + f.circle.workspace_slug + '/usage');
  assert.equal(report.totals_30d.mcp_calls, 9);
  for (const operation of [() => f.run('query', { sql: 'SELECT 1' }), () => f.commit('CREATE TABLE notes(id int PRIMARY KEY)')]) {
    f.calls.length = 0;
    await operation();
    assert.ok(f.calls.some(s => s.includes('FROM agent_tokens JOIN users')));
  }
  // A stateless prime has no memberships. A DB poll must be able to fill them.
  await json(await f.poll({ since_head: 2 }));
  f.calls.length = 0;
  await json(await f.poll({ since_head: 2 }));
  assert.equal(f.calls.length, 0);
  await f.a('/tokens/' + f.token.id, 'DELETE');
  await json(await call('ping'), 401);
});

test('cached initialize falls through for missing or changed client and host, then reuses the update', async () => {
  const f = await setup();
  await json(await f.poll());
  for (const [name, host] of [['CLI', 'one'], ['Editor', 'one'], ['Editor', 'two']]) {
    const initialize = () => f.rpc(f.token.token, 'initialize',
      { clientInfo: { name, version: '1' } }, 1, { 'x-agent-host': host });
    f.calls.length = 0;
    await json(await initialize());
    assert.ok(f.calls.some(s => s.startsWith('UPDATE agent_tokens SET last_used_at')));
    const row = f.sql.prepare('SELECT last_client,last_host FROM agent_tokens WHERE id=?').get(f.token.id)!;
    assert.deepEqual([row.last_client, row.last_host], [name + ' 1', host]);
    f.calls.length = 0;
    await json(await initialize());
    assert.equal(f.calls.length, 0);
  }
  // A DB-backed request from another host must invalidate the comparison value.
  await f.call(f.token.token, 'query', { sql: 'SELECT 1' }, 200, { 'x-agent-host': 'three' });
  await json(await f.rpc(f.token.token, 'initialize', {}, 1, { 'x-agent-host': 'two' }));
  assert.equal(f.sql.prepare('SELECT last_host FROM agent_tokens WHERE id=?').get(f.token.id)!.last_host, 'two');
});

test('workspace and multi-circle cache hits keep usage at workspace scope', async () => {
  const f = await setup();
  const workspace_id = f.sql.prepare('SELECT workspace_id FROM circles WHERE id=?').get(f.circle.id)!.workspace_id;
  const { circle } = await f.a('/circles', 'POST', { name: 'Second', template: 'starter' }, 201);
  for (const allowed_circle_ids of [[], [f.circle.id, circle.id]]) {
    const token = await f.a('/tokens', 'POST', { label: 'Test', scopes: ['read'], allowed_circle_ids,
      ...(allowed_circle_ids.length ? {} : { workspace_id }) }, 201);
    await json(await f.rpc(token.token, 'ping'));
    f.calls.length = 0;
    await json(await f.rpc(token.token, 'ping'));
    assert.equal(f.calls.length, 0);
    await f.a('/workspaces/' + f.circle.workspace_slug + '/usage');
    const rows = f.sql.prepare('SELECT circle_id,mcp_calls FROM usage_daily WHERE token_id=?').all(token.id);
    assert.deepEqual(rows.map(row => [row.circle_id, row.mcp_calls]), [['', 2]]);
  }
});

test('report drains and retries outside transactions and upserts all usage keys once', async () => {
  const f = await setup();
  const workspace_id = String(f.sql.prepare('SELECT workspace_id FROM circles WHERE id=?').get(f.circle.id)!.workspace_id);
  const row = { day: new Date().toISOString().slice(0, 10), workspace_id, circle_id: f.circle.id,
    token_id: f.token.id, user_id: f.user.id, agent_label: 'First', mcp_calls: 1, api_calls: 0 };
  await f.head.recordCachedUsage(row);
  await f.head.recordCachedUsage({ ...row, agent_label: 'Renamed', mcp_calls: 2 });
  await f.head.recordCachedUsage({ ...row, token_id: crypto.randomUUID(), mcp_calls: 4 });
  const rpc: boolean[] = [];
  const { drainPendingUsage, requeuePendingUsage } = f.head;
  f.head.drainPendingUsage = async () => {
    rpc.push(f.sql.isTransaction);
    return drainPendingUsage();
  };
  f.head.requeuePendingUsage = async batch => {
    rpc.push(f.sql.isTransaction);
    return requeuePendingUsage(batch);
  };
  const path = '/workspaces/' + f.circle.workspace_slug + '/usage';
  f.sql.exec("CREATE TRIGGER fail_usage BEFORE INSERT ON usage_daily BEGIN SELECT RAISE(ABORT,'failed'); END");
  await f.a(path, 'GET', undefined, 409);
  f.sql.exec('DROP TRIGGER fail_usage');
  f.calls.length = 0;
  assert.equal((await f.a(path)).totals_30d.mcp_calls, 7);
  assert.deepEqual(rpc, [false, false, false]);
  const inserts = f.calls.filter(s => s.startsWith('INSERT INTO usage_daily'));
  assert.equal(inserts.length, 1);
  assert.match(inserts[0], /FROM unnest\(/);
  assert.equal(f.sql.prepare('SELECT mcp_calls FROM usage_daily WHERE token_id=?').get(f.token.id)!.mcp_calls, 3);
});

test('REST bearer hits and misses charge the same counters on the first selected circle', async () => {
  const f = await setup();
  const path = '/workspaces/' + f.circle.workspace_slug;
  const { circle } = await f.a(path + '/circles', 'POST', { name: 'Second', template: 'starter' }, 201);
  await f.a('/tokens/' + f.token.id, 'PATCH', { allowed_circle_ids: [f.circle.id, circle.id] });
  const calls = [
    () => f.rest('circles/' + f.circle.id + '/changes?since_head=1'),
    () => f.rest('circles/' + f.circle.id + '/head'),
    () => f.rest('changes', {
      circles: [circle.id, f.circle.id], since_heads: { [circle.id]: 1, [f.circle.id]: 1 },
    }),
  ];
  for (const [index, request] of calls.entries()) {
    await f.auth.invalidateAuth();
    for (const status of ['miss', 'hit']) {
      f.sql.exec('DELETE FROM usage_daily');
      const response = await request();
      assert.equal(response.headers.get('x-head-cache'), status);
      await json(response);
      const report = await f.a(path + '/usage');
      assert.equal(report.totals_30d.mcp_calls, 1);
      assert.deepEqual(f.sql.prepare(
        'SELECT circle_id,api_calls,mcp_calls FROM usage_daily WHERE token_id=?'
      ).all(f.token.id).map(row => [row.circle_id, row.api_calls, row.mcp_calls]),
      [[index === 2 ? circle.id : f.circle.id, 0, 1]]);
    }
  }
  await json(await f.poll({ circle: f.circle.id, since_head: 1 }));
  const daily = await f.a(path + '/usage/daily');
  assert.equal(daily.days.at(-1).mcp_calls, 2);
});

test('a failed report transaction restores pending usage for the next report', async () => {
  const f = await setup();
  await json(await f.poll());
  await json(await f.poll());
  const path = '/workspaces/' + f.circle.workspace_slug + '/usage';
  f.sql.exec("CREATE TRIGGER fail_report BEFORE INSERT ON usage_daily BEGIN SELECT RAISE(ABORT,'failed'); END");
  await f.a(path, 'GET', undefined, 409);
  f.sql.exec('DROP TRIGGER fail_report');
  assert.equal((await f.a(path)).totals_30d.mcp_calls, 2);
});

test('usage RPC failure preserves the cached response', async () => {
  const f = await setup();
  const expected = await json(await f.poll());
  f.head.recordCachedUsage = async () => { throw Error('unavailable'); };
  const response = await f.poll();
  assert.equal(response.headers.get('x-head-cache'), 'hit');
  assert.deepEqual(await json(response), expected);
});

test('database reads invalidate stale heads and discard table coverage', async () => {
  const f = await setup();
  for (const head of [1, 2]) {
    await f.head.invalidateCircleHead();
    await f.head.bumpCircleHead({ head, head_commit_id: 'stale', tables_touched: ['messages'] });
    await f.a('/circles/family/head');
    const state = await f.head.getCircleHead();
    assert.equal(state.known, false);
    assert.deepEqual(state.table_heads, {});
    await f.a('/circles/family/head');
    assert.equal((await f.head.getCircleHead()).head_commit_id, f.circle.head_commit_id);
  }
});

test('auth invalidation retries twice and logs exhausted failures', async () => {
  const f = await setup();
  const invalidate = f.auth.invalidateAuth;
  let attempts = 0;
  f.auth.invalidateAuth = async () => {
    if (++attempts !== 3) throw Error('unavailable');
    await invalidate();
  };
  const errors: unknown[] = [];
  const original = console.error;
  console.error = message => errors.push(message);
  try {
    await f.a('/tokens/' + f.token.id, 'PATCH', { scopes: ['read'] });
    assert.equal(attempts, 3);
    assert.deepEqual(errors, []);
    await f.a('/tokens/' + f.token.id, 'DELETE');
    assert.equal(attempts, 6);
    assert.deepEqual(errors, ['Auth cache invalidation failed']);
  } finally {
    console.error = original;
  }
});

test('table coverage, REST commit, MCP commit and revert, preview and rollback', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE other(id int PRIMARY KEY); CREATE TABLE messages(id int PRIMARY KEY)');
  await json(await f.poll({ since_head: 2 }));
  const args = { since_head: 2, tables: ['messages'] };
  await json(await f.rest('circles/family/commit', { sql: 'INSERT INTO other VALUES(1)', message: 'Other' }));
  const before = f.calls.length;
  const response = await f.poll(args);
  assert.equal(response.headers.get('x-head-cache'), 'hit');
  const page = (await json(response)).result.structuredContent;
  assert.deepEqual([page.commits, page.next_since_head], [[], 3]);
  assert.equal(f.calls.length, before);
  const done = await f.commit('INSERT INTO messages VALUES(1)');
  assert.equal((await f.run('changes', args)).commits[0].commit_id, done.commit_id);
  await f.run('history', { action: 'revert', commit_id: done.commit_id });
  assert.equal((await f.run('changes', { since_head: 4 })).commits[0].event, 'circle.revert');
  const state = await f.head.getCircleHead();
  await f.run('commit', { sql: 'INSERT INTO messages VALUES(2)', message: 'Preview', dry_run: true });
  await f.commit('INSERT INTO messages VALUES(2); INSERT INTO messages VALUES(2)', 'Rollback', 409);
  assert.deepEqual(await f.head.getCircleHead(), state);
});

test('failed bump retries then invalidates and the next read repairs the head', async () => {
  const f = await setup();
  await json(await f.poll());
  let attempts = 0;
  f.head.bumpCircleHead = async () => { attempts++; throw Error(); };
  const done = await f.commit('CREATE TABLE other(id int PRIMARY KEY)');
  assert.equal(attempts, 2);
  assert.equal((await f.head.getCircleHead()).known, false);
  const page = await f.poll();
  assert.equal(page.headers.get('x-head-cache'), 'miss');
  assert.equal((await json(page)).result.structuredContent.commits[0].commit_id, done.commit_id);
  assert.equal((await f.head.getCircleHead()).head, 2);
});

test('template and proposal seeds publish, archive invalidates both keys', async () => {
  const f = await setup();
  assert.equal((await f.head.getCircleHead()).head, 1);
  const { proposal } = await f.run('proposals', { action: 'propose_circle', name: 'Board',
    description: 'Plan', template: 'starter', seed_sql: 'CREATE TABLE notes(id text PRIMARY KEY)' });
  const approved = await f.a('/proposals/' + proposal.id + '/approve', 'POST', {});
  assert.equal((await circleCache(f.ns, approved.proposal.created_circle_id).getCircleHead()).head, 2);
  await json(await f.poll());
  await f.a('/circles/family/archive', 'POST', {});
  assert.equal((await f.head.getCircleHead()).known, false);
  assert.equal((await f.auth.getAuth()).hit, false);
  await json(await f.poll({ circle: 'family', since_head: 1 }));
  await f.a('/circles/family/unarchive', 'POST', {});
  assert.equal((await f.auth.getAuth()).hit, false);
});

test('revoke, rotation exchange, scope edits and stale auth primes', async () => {
  const f = await setup();
  await json(await f.poll());
  const old = await f.auth.getAuth();
  assert.ok(old.hit);
  await f.a('/tokens/' + f.token.id, 'PATCH', { scopes: ['read'] });
  assert.equal((await f.auth.getAuth()).hit, false);
  assert.equal((await f.auth.primeAuth({ data: old.data, expectedGeneration: old.generation })).primed, false);
  await json(await f.poll());
  const code = await f.a('/tokens/' + f.token.id + '/rotate', 'POST', {}, 201);
  assert.equal((await f.auth.getAuth()).hit, false);
  await json(await f.poll());
  const rotated = await json(await f.request('/api/tokens/exchange', {
    method: 'POST', headers: { authorization: 'Bearer ' + code.bootstrap_token, 'content-type': 'application/json' },
    body: '{}',
  }));
  await json(await f.poll(), 401);
  await f.call(rotated.token, 'changes', { since_head: 1 });
  await f.a('/tokens/' + f.token.id, 'DELETE');
  await f.call(rotated.token, 'changes', { since_head: 1 }, 401);
});

test('expiry is enforced before the cache TTL', async () => {
  const f = await setup();
  await json(await f.poll());
  const old = await f.auth.getAuth();
  assert.ok(old.hit);
  const expiry = new Date(Date.now() - 1000).toISOString();
  old.data.principal.agent.expires_at = expiry;
  f.sql.prepare('UPDATE agent_tokens SET expires_at=? WHERE id=?').run(expiry, f.token.id);
  await f.auth.primeAuth({ data: old.data, expectedGeneration: old.generation });
  await json(await f.poll(), 401);
});

test('membership removal immediately revokes the affected token and isolates other tenants', async () => {
  const f = await setup();
  const bob = f.api(await f.login('bob@example.test'));
  const { circle } = await bob('/circles', 'POST', { name: 'Family', slug: 'family', template: 'starter' }, 201);
  await json(await f.poll());
  await json(await f.rest('circles/' + circle.id + '/head'), 404);
  const own = await json(await f.rest('circles/family/head'));
  assert.equal(own.circle_id, f.circle.id);
  await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'reader' }, 201);
  const guest = await bob('/tokens', 'POST', { label: 'Guest', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  await f.call(guest.token, 'changes', { circle: f.circle.id, since_head: 1 });
  await f.a('/circles/family/members/bob@example.test', 'DELETE');
  await f.call(guest.token, 'changes', { circle: f.circle.id, since_head: 1 }, 401);
  assert.equal(f.user.email, googleEmail);
});

test('usage flushes on DB access and at threshold, with failed writes requeued', async () => {
  const f = await setup();
  await json(await f.poll());
  await json(await f.poll());
  const total = () => f.sql.prepare('SELECT sum(mcp_calls) AS calls FROM usage_daily').get()!.calls;
  const before = Number(total());
  await f.run('query', { sql: 'SELECT 1' });
  assert.equal(total(), before, 'reads only add to the buffer');
  await f.run('commit', { sql: 'CREATE TABLE other(id int PRIMARY KEY)', message: 'Flush' });
  assert.equal(total(), before + 3);
  const row = { day: new Date().toISOString().slice(0, 10), workspace_id: String(f.sql.prepare('SELECT workspace_id FROM circles WHERE id=?').get(f.circle.id)!.workspace_id),
    circle_id: f.circle.id, token_id: f.token.id, user_id: f.user.id, agent_label: 'Agent',
    mcp_calls: USAGE_FLUSH_THRESHOLD - 1, api_calls: 0 };
  await f.head.recordCachedUsage(row);
  const requeue = f.head.requeuePendingUsage;
  let attempts = 0;
  f.head.requeuePendingUsage = async batch => {
    await requeue(batch);
    if (++attempts === 1) throw Error('RPC response lost');
  };
  f.sql.exec("CREATE TRIGGER fail_usage BEFORE INSERT ON usage_daily BEGIN SELECT RAISE(ABORT,'failed'); END");
  await json(await f.poll());
  assert.equal(attempts, 2);
  f.sql.exec('DROP TRIGGER fail_usage');
  await json(await f.poll());
  assert.equal(total(), before + 3 + USAGE_FLUSH_THRESHOLD + 1);
  assert.deepEqual((await f.head.drainPendingUsage()).rows, []);
})

test('Workerd runs the actual SQLite Durable Object RPCs', async () => {
  const { build } = await import('esbuild');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'sc-head-'));
  try {
    await build({
      stdin: { resolveDir: process.cwd(), contents: `
        export { HeadCacheDO } from './src/head-cache-do.ts';
        export default { async test(ctrl, env) {
          const stub = env.HEAD_CACHE.getByName('circle:test');
          await stub.bumpCircleHead({ head: 1, head_commit_id: 'first', tables_touched: ['messages'] });
          const state = await stub.getCircleHead();
          if (state.head !== 1 || state.table_heads.messages !== 1) throw Error('head');
          await stub.invalidateCircleHead();
          if ((await stub.getCircleHead()).known) throw Error('invalidation');
          await stub.recordCachedUsage({
            day: '2026-01-01', workspace_id: 'w', circle_id: 'c', user_id: 'u',
            token_id: 't', agent_label: 'Agent', api_calls: 0, mcp_calls: 1,
          }, [{ day: '2026-01-01', circle_id: 'c', table_name: 'notes', reads: 1 }]);
          const batch = await stub.drainPendingUsage();
          if (batch.tables[0].reads !== 1) throw Error('tables');
          await stub.requeuePendingUsage(batch);
          await stub.requeuePendingUsage(batch);
          if ((await stub.drainPendingUsage()).rows[0].mcp_calls !== 1) throw Error('duplicate usage');
          const auth = env.HEAD_CACHE.getByName('auth:test');
          await auth.invalidateAuth();
          await auth.setRateRoutes([{ workspace_id: 'w', workspace_slug: 'w', plan: 'free' }]);
          const cached = await auth.getAuthAndRateRoutes();
          if (cached.auth.generation !== 1 || cached.routes[0].plan !== 'free') throw Error('auth');
        }}` },
      bundle: true, external: ['cloudflare:workers'], format: 'esm', outfile: join(dir, 'worker.mjs'),
    });
    writeFileSync(join(dir, 'test.capnp'), `
      using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (services = [
        (name = "disk", disk = (path = "${dir}", writable = true)),
        (name = "cache", worker = (
          compatibilityDate = "2026-09-01",
          modules = [(name = "worker", esModule = embed "worker.mjs")],
          durableObjectNamespaces = [(className = "HeadCacheDO", uniqueKey = "head", enableSql = true)],
          durableObjectStorage = (localDisk = "disk"),
          bindings = [(name = "HEAD_CACHE", durableObjectNamespace = (className = "HeadCacheDO"))]
        ))
      ]);`);
    const result = spawnSync('node_modules/.bin/workerd', ['test', join(dir, 'test.capnp')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-circle hits require every head and respect workspace-qualified aliases', async () => {
  const f = await setup();
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Second' }, 201);
  const { circle } = await f.a('/workspaces/' + workspace.slug + '/circles', 'POST',
    { name: 'Family', slug: 'family', template: 'starter' }, 201);
  await f.a('/tokens/' + f.token.id, 'PATCH', { allowed_circle_ids: [circle.id, f.circle.id] });
  const ref = workspace.slug + '/family';
  const input = { circles: [ref, f.circle.id], since_heads: { [circle.id]: 1, [f.circle.id]: 1 } };
  const first = await json(await f.poll(input));
  const before = f.calls.length;
  const response = await f.rest('changes', input);
  assert.equal(response.headers.get('x-head-cache'), 'hit');
  assert.deepEqual(await json(response), first.result.structuredContent);
  assert.equal(f.calls.length, before);
  const { rows } = await circleCache(f.ns, circle.id).drainPendingUsage();
  assert.deepEqual(rows.map(row => [row.circle_id, row.api_calls, row.mcp_calls]), [[circle.id, 0, 1]]);
  assert.deepEqual((await f.head.drainPendingUsage()).rows, []);
  await json(await f.rest('circles/family/head'), 400);
  await f.run('commit', { circle: ref, message: 'New table', sql: 'CREATE TABLE other(id int PRIMARY KEY)' });
  const changed = await f.poll(input);
  assert.equal(changed.headers.get('x-head-cache'), 'miss');
  assert.equal((await json(changed)).result.structuredContent.circles[0].changes.length, 1);
});

test('session head primes a cold circle and missing cursors use Postgres', async () => {
  const f = await setup();
  await f.head.invalidateCircleHead();
  const head = await f.a('/circles/family/head');
  assert.equal(head.head_commit_id, f.circle.head_commit_id);
  assert.equal((await f.head.getCircleHead()).head, 1);
  await json(await f.poll());
  for (const response of [await f.poll({}), await f.rest('circles/family/changes')]) {
    assert.equal(response.headers.get('x-head-cache'), 'miss');
    const data = await json(response);
    assert.equal((data.result?.structuredContent ?? data).commits.length, 1);
  }
});

test('file registration publishes its commit', async () => {
  const f = await setup();
  await json(await f.poll());
  const upload = await f.run('files', {
    action: 'request_upload', filename: 'plan.csv', mime_type: 'text/csv', size_bytes: 3,
  });
  f.objects.set(upload.upload_url.split('/put/')[1], 3);
  const registered = await f.run('files', { action: 'finalize_upload', file_id: upload.file_id, register: {} });
  assert.equal((await f.head.getCircleHead()).head_commit_id, registered.commit_id);
  assert.equal((await f.run('changes', { since_head: 1 })).commits[0].commit_id, registered.commit_id);
});

test('Postgres merges cached calls across circles in the report transaction', async () => {
  const { openPglite } = await import('../dev/pglite.ts');
  const { pg, database } = await openPglite();
  try {
    const app = appFixture(database);
    const ns = namespace();
    app.env.HEAD_CACHE = ns;
    const f = await setupAgent(app);
    const { circle } = await f.a('/circles', 'POST', { name: 'Second', template: 'starter' }, 201);
    const workspace = (await f.a('/workspaces')).workspaces[0];
    const day = new Date().toISOString().slice(0, 10);
    const row = { day, workspace_id: workspace.id, circle_id: f.circle.id,
      user_id: f.user.id, token_id: f.token.id, agent_label: 'Before', api_calls: 0, mcp_calls: 1 };
    const first = circleCache(ns, f.circle.id);
    await first.recordCachedUsage(row);
    await first.recordCachedUsage({ ...row, agent_label: 'After', mcp_calls: 2 });
    await circleCache(ns, circle.id).recordCachedUsage({ ...row, circle_id: circle.id, mcp_calls: 4 });
    const report = await f.a('/workspaces/' + workspace.slug + '/usage');
    assert.equal(report.totals_30d.mcp_calls, 7);
    const totals = await pg.query('SELECT mcp_calls::int AS n FROM usage_daily WHERE token_id=$1 ORDER BY 1', [f.token.id]);
    assert.deepEqual(totals.rows, [{ n: 3 }, { n: 4 }]);
  } finally {
    await pg.close();
  }
});

test('projection commits update both circles', async () => {
  const { openPglite } = await import('../dev/pglite.ts');
  const { pg, database } = await openPglite();
  try {
    const app = appFixture(database);
    const ns = namespace();
    app.env.HEAD_CACHE = ns;
    const f = await setupAgent(app);
    const head = circleCache(ns, f.circle.id);
    const { circle } = await f.a('/circles', 'POST', { name: 'Target', template: 'starter' }, 201);
    const target = circleCache(ns, circle.id);
    const input = { source_circle: 'family', target_circle: circle.id, view_name: 'shared_files',
      select_sql: 'SELECT file_id FROM files' };
    const { projection } = await f.a('/projections', 'POST', input, 201);
    assert.equal((await head.getCircleHead()).head, 2);
    assert.equal((await target.getCircleHead()).head, 2);
    await f.a('/projections/' + projection.id, 'DELETE');
    assert.equal((await head.getCircleHead()).head, 3);
    assert.equal((await target.getCircleHead()).head, 3);
  } finally {
    await pg.close();
  }
});

test('epoch changes clear cached heads and auth while retaining usage and replay protection', async () => {
  const db = new DatabaseSync(':memory:');
  const cache = storage(db);
  cache.bumpCircleHead({ head: 1, head_commit_id: 'a', tables_touched: ['posts'] });
  cache.bumpCircleHead({ head: 2, head_commit_id: 'b', tables_touched: ['posts'] });
  db.exec("UPDATE auth_cache SET payload_json='{}',expires_at_ms=1");
  cache.recordCachedUsage({ day: '2026-12-30', workspace_id: 'w', circle_id: 'c', user_id: 'u',
    token_id: 't', agent_label: 'Agent', api_calls: 5, mcp_calls: 10 });
  const batch = cache.drainPendingUsage();
  cache.requeuePendingUsage(batch);
  assert.equal(storage(db).getCircleHead().head, 2);
  const next = storage(db, 'cutover');
  assert.equal(next.getCircleHead().known, false);
  assert.deepEqual(next.getCircleHead().table_heads, {});
  assert.equal(next.getAuth().hit, false);
  assert.equal(db.prepare('SELECT payload_json FROM auth_cache').get()?.payload_json, null);
  assert.equal(next.getAuth().generation, 1);
  assert.equal(next.primeCircleHead({ head: 3, head_commit_id: 'c', expectedGeneration: 2 }).primed, false);
  assert.equal(storage(db, 'cutover').getAuth().generation, 1);
  const rollback = storage(db, 'rollback');
  assert.equal(rollback.getAuth().generation, 2);
  rollback.requeuePendingUsage(batch);
  assert.deepEqual(rollback.drainPendingUsage().rows, batch.rows);
  db.close();
});

test('long polls release the DB, wake on new heads and recheck authorization', async () => {
  const f = await setup();
  const route = 'circles/family/';
  const wait = f.head.waitForHead.bind(f.head);
  let admit!: () => void;
  f.head.waitForHead = (since, seconds) => {
    const pending = wait(since, seconds);
    admit();
    return pending;
  };
  const waiting = async (suffix: string, action: () => Promise<void>) => {
    const started = new Promise<void>(resolve => { admit = resolve; });
    const response = f.rest(route + suffix);
    await started;
    await action();
    return response;
  };
  const wake = await waiting('head?since_head=1&wait_seconds=25', async () => {
    await f.commit('CREATE TABLE todo (id int PRIMARY KEY)');
  });
  assert.deepEqual(await json(wake), {
    circle: 'family', circle_id: f.circle.id, head: 2, head_commit_id: (await f.head.getCircleHead()).head_commit_id, changed: true,
  });
  const before = f.calls.length;
  const timeout = await json(await f.rest(route + 'changes?since_head=2&wait_seconds=1'));
  assert.deepEqual([timeout.changed, timeout.head, timeout.changes], [false, 2, []]);
  assert.equal(f.calls.length, before);
  const feed = await waiting('changes?since_head=2&wait_seconds=25', async () => {
    await f.commit('INSERT INTO todo VALUES (1)');
  });
  const page = await json(feed);
  assert.deepEqual([page.changed, page.head, page.changes.length], [true, 3, 1]);
  const reverted = await waiting('head?wait_seconds=25', async () => {
    await f.run('history', { action: 'revert', commit_id: page.changes[0].commit_id });
  });
  assert.equal((await json(reverted)).head, 4);
  for (const seconds of ['26', '-1', '0.5'])
    await json(await f.rest(route + 'head?since_head=4&wait_seconds=' + seconds), 400);
  const revoked = await waiting('head?since_head=4&wait_seconds=25', async () => {
    await f.a('/tokens/' + f.token.id, 'DELETE');
    await f.head.bumpCircleHead({ head: 5, head_commit_id: 'next', tables_touched: [] });
  });
  assert.equal(revoked.status, 401);
});

// Counts calls on the credential's cache object, by method.
async function trackAuth(f: Awaited<ReturnType<typeof setup>>) {
  const calls: string[] = [];
  const methods = f.auth as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const key of Object.getOwnPropertyNames(f.auth)) {
    const original = methods[key];
    methods[key] = (...args) => { calls.push(key); return original(...args); };
  }
  return calls;
}

async function at<T>(ms: number, run: () => Promise<T>) {
  const clock = Date.now;
  Date.now = () => clock() + ms;
  try { return await run(); }
  finally { Date.now = clock; }
}

test('a cached head expires, so a commit whose cache update was lost is still seen', async () => {
  const f = await setup();
  await json(await f.poll());
  // The Worker dies after the commit: neither the bump nor its fallback runs.
  const { bumpCircleHead, invalidateCircleHead } = f.head;
  f.head.bumpCircleHead = f.head.invalidateCircleHead = async () => { throw Error('Worker died'); };
  await f.commit('CREATE TABLE todo (id int PRIMARY KEY)');
  Object.assign(f.head, { bumpCircleHead, invalidateCircleHead });
  const head = async () => {
    const response = await f.rest('circles/family/head?since_head=1');
    const { head, changed } = await json(response);
    return [response.headers.get('x-head-cache'), head, changed];
  };
  assert.deepEqual(await head(), ['hit', 1, false]);
  await at(HEAD_CACHE_TTL_MS, async () => {
    assert.deepEqual(await head(), ['miss', 2, true]);
    assert.deepEqual(await head(), ['hit', 2, true], 'the miss primes the cache again');
  });
});

test('an expired head accepts a prime, never moves backwards and releases waiters', async () => {
  const cache = storage();
  cache.bumpCircleHead({ head: 4, head_commit_id: 'd', tables_touched: ['notes'] });
  const { generation } = cache.getCircleHead();
  await at(HEAD_CACHE_TTL_MS - 1000, async () => assert.equal(cache.getCircleHead().known, true));
  await at(HEAD_CACHE_TTL_MS, async () => {
    assert.equal(cache.getCircleHead().known, false);
    await cache.waitForHead(4, 25);
    cache.bumpCircleHead({ head: 3, head_commit_id: 'late', tables_touched: [] });
    assert.equal(cache.getCircleHead().known, false);
    assert.equal(cache.primeCircleHead({ head: 4, head_commit_id: 'd', expectedGeneration: generation }).primed, false);
    assert.equal(cache.primeCircleHead({ head: 5, head_commit_id: 'e', expectedGeneration: generation + 1 }).primed, true);
    assert.deepEqual([cache.getCircleHead().known, cache.getCircleHead().head], [true, 5]);
  });
});

test('rate-limited polls read the auth object once and stay warm for the whole auth TTL', async () => {
  const f = await setup();
  f.env.ENFORCE_RATE_LIMITS = '1';
  const cold = await f.poll();
  assert.equal(cold.headers.get('x-head-cache'), 'miss');
  await json(cold);
  const calls = await trackAuth(f);
  const polls = [() => f.poll(), () => f.rest('circles/family/changes?since_head=1'),
    () => f.rest('changes', { circles: ['family'], since_heads: { [f.circle.id]: 1 } }), () => f.rest('circles/family/head'),
    () => f.rpc(f.token.token, 'ping')];
  // The one cold request stored both entries. Minute 6 is past the old five minute route TTL.
  for (const minutes of [0, 6, 29]) await at(minutes * 60_000, async () => {
    // The circle's head expires sooner and takes one database read to renew.
    await json(await f.poll());
    for (const poll of polls) {
      f.calls.length = calls.length = 0;
      const response = await poll();
      assert.equal(response.headers.get('x-head-cache'), 'hit');
      await json(response);
      assert.deepEqual(calls, ['getAuthAndRateRoutes']);
      assert.deepEqual(f.calls, []);
    }
  });
  await at(31 * 60_000, async () => {
    const response = await f.poll();
    assert.equal(response.headers.get('x-head-cache'), 'miss');
    await json(response);
    f.calls.length = 0;
    assert.equal((await f.poll()).headers.get('x-head-cache'), 'hit');
    assert.deepEqual(f.calls, []);
  });
});

test('rate routes live as long as their auth entry and are dropped with it', async () => {
  const cache = storage();
  const route = { workspace_id: 'w', workspace_slug: 'team', plan: 'free' as const };
  const agent = { revoked_at: null, expires_at: null } as unknown as Token;
  const data = { principal: { user: { id: 'u', email: 'a@b.test', display_name: 'A', avatar_url: null }, agent }, circles: [], cached_at_ms: 0 };
  assert.deepEqual(cache.getAuthAndRateRoutes(), { auth: { hit: false, generation: 0 }, routes: [] });
  cache.setRateRoutes([route]);
  await at(20 * 60_000, async () => {
    assert.deepEqual(cache.getAuthAndRateRoutes().routes, [route]);
    assert.deepEqual(cache.getRateRoutes(), [], 'session hints keep their five minute TTL');
    cache.primeAuth({ data, expectedGeneration: 0 });
  });
  await at(45 * 60_000, async () => {
    const { auth, routes } = cache.getAuthAndRateRoutes();
    assert.equal(auth.hit, true);
    assert.deepEqual(routes, [route]);
  });
  await at(51 * 60_000, async () => assert.deepEqual(cache.getAuthAndRateRoutes().routes, []));
  cache.invalidateAuth();
  assert.deepEqual(cache.getAuthAndRateRoutes(), { auth: { hit: false, generation: 2 }, routes: [] });
});

test('pure reads buffer usage and table activity instead of opening a second transaction', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE notes(id int PRIMARY KEY); INSERT INTO notes VALUES (1)');
  const transactions = () => f.calls.filter(s => s.startsWith('BEGIN'));
  const calls = () => f.sql.prepare('SELECT coalesce(sum(mcp_calls),0) AS n FROM usage_daily WHERE token_id=?').get(f.token.id)!.n;
  const reads = () => f.sql.prepare("SELECT coalesce(sum(reads),0) AS n FROM table_activity_daily WHERE table_name='notes'").get()!.n;
  const before = Number(calls());
  const query = () => f.run('query', { sql: 'SELECT id FROM notes' });
  for (const read of [query, query, () => f.run('discover', { circle: 'family' }), () => f.run('changes', { since_head: 1 })]) {
    f.calls.length = 0;
    await read();
    assert.deepEqual(transactions(), ['BEGIN TRANSACTION READ ONLY']);
  }
  assert.deepEqual([calls(), reads()], [before, 0]);
  // A write records its own usage at once and carries the buffered reads with it.
  await f.commit('INSERT INTO notes VALUES (2)');
  assert.deepEqual([calls(), reads()], [before + 5, 2]);
  assert.deepEqual(await f.head.drainPendingUsage().then(({ rows, tables }) => [rows, tables]), [[], []]);

  // The radar counts reads that are still buffered.
  await query();
  for (const path of ['/circles/family/summary', '/workspaces/' + f.circle.workspace_slug + '/radar']) {
    const report = await f.a(path);
    const { tables } = report.circle ?? report.circles[0];
    assert.equal(tables.find((t: { name: string }) => t.name === 'notes').activity.reads_7d, 3, path);
  }

  // An unavailable cache object falls back to the direct write.
  const recorded = Number(calls());
  f.head.recordCachedUsage = async () => { throw Error('unavailable'); };
  await query();
  assert.deepEqual([calls(), reads()], [recorded + 1, 4]);
});

test('failed flushes restore buffered table activity once', async () => {
  const cache = storage();
  const day = '2026-12-30';
  const row = { day, workspace_id: 'w', circle_id: 'c', user_id: 'u', token_id: 't', agent_label: 'Agent', api_calls: 0, mcp_calls: 1 };
  const table = { day, circle_id: 'c', table_name: 'notes', reads: 1 };
  cache.recordCachedUsage(row, [table]);
  cache.recordCachedUsage(row, [table]);
  const batch = cache.drainPendingUsage();
  assert.deepEqual(batch.tables?.map(t => ({ ...t })), [{ ...table, reads: 2 }]);
  cache.requeuePendingUsage(batch);
  cache.requeuePendingUsage(batch);
  assert.deepEqual(cache.drainPendingUsage().tables?.map(t => t.reads), [2]);
  // Batches from an older Worker version carry no tables.
  cache.requeuePendingUsage({ batchId: 'old', rows: batch.rows });
  assert.deepEqual(cache.drainPendingUsage().tables, []);
});

test('a multi-circle query buffers each table with its own circle', async () => {
  const f = await setup();
  const { circle: work } = await f.a('/circles', 'POST', { name: 'Work', slug: 'work', template: 'starter' }, 201);
  const both = await f.a('/tokens', 'POST', { label: 'Both', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id, work.id] }, 201);
  await f.call(both.token, 'commit', { circle: 'family', message: 'Notes', sql: 'CREATE TABLE notes (id int PRIMARY KEY)' });
  await f.call(both.token, 'commit', { circle: 'work', message: 'Tasks', sql: 'CREATE TABLE tasks (id int PRIMARY KEY)' });
  await f.call(both.token, 'query', { circles: ['family', 'work'], sql: 'SELECT n.id FROM family.notes n JOIN work.tasks t ON t.id=n.id' });
  const reads = async (circle: string, table: string) =>
    (await f.a('/circles/' + circle + '/summary')).circle.tables.find((t: { name: string }) => t.name === table).activity.reads_7d;
  // Work has no buffered usage row of its own, and its report must still count the read.
  assert.equal(await reads('work', 'tasks'), 1);
  const family = await f.head.drainPendingUsage();
  assert.deepEqual(family.tables?.map(t => [t.circle_id, t.table_name]), [[f.circle.id, 'notes']]);
  assert.equal(family.rows.filter(row => row.token_id === both.id).length, 1);
});
