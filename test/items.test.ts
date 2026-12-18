import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { setup, fixture, json } from './fixture.ts';

test('REST session, memberships, token shown once, no bearer access to UI', async () => {
  const { a, user, circle, token, request, db } = await setup();
  assert.deepEqual((await a('/me')).memberships, [{ circle_id: circle.id, role: 'owner' }]);
  assert.equal((await a('/circles')).circles[0].permissions.write, true);
  assert.equal((await a('/tokens')).tokens[0].token_prefix, token.token.slice(0, 11));
  assert.ok(!JSON.stringify(await a('/tokens')).includes(token.token));
  assert.match([...db.state.tokens.keys()][0], /^[0-9a-f]{64}$/);
  assert.equal(token.user_id, user.id);
  await json(await request('/api/me', { headers: { authorization: 'Bearer ' + token.token } }), 401);
});

test('idempotency replays without a second create or audit payload', async () => {
  const { write, a, create } = await setup();
  const original = await create({
    idempotency_key: 'same',
    body_md: 'sensitive body',
    data: { pin: 123 },
  });
  const replay = await write({ action: 'create', title: 'Different', idempotency_key: 'same' });
  assert.equal(replay.items[0].id, original.id);
  assert.equal(replay.items[0].title, 'Receipt');
  const log = (await a('/circles/family/activity')).activity;
  assert.equal(log.length, 2);
  assert.doesNotMatch(JSON.stringify(log), /sensitive body|pin|Receipt/);
});
test('optimistic concurrency and atomic batch rollback', async () => {
  const { create, request, cookie, run } = await setup();
  const { id } = await create({ kind: 'receipt', pinned: true, tags: ['bill'], data: { amount: 3 } });
  const patch = { action: 'patch', id, expected_version: 1, title: 'New' };
  const results = await Promise.all(
    ['One', 'Two'].map((title) =>
      request('/api/items/' + id, {
        method: 'PATCH',
        headers: { origin: 'https://hub.test', cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, expected_version: 1 }),
      }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.match(await results.find((r) => r.status === 409)!.text(), /conflict/i);
  const error = await run(
    'write_items',
    { operations: [{ action: 'create', title: 'Lost' }, patch] },
    409,
  );
  assert.match(error.error, /2/);
  const [item] = (await run('get_items', { ids: [id] })).items;
  assert.equal(item.pinned, true);
  assert.deepEqual(item.data, { amount: 3 });
  assert.equal((await run('search_context')).items.length, 1);
});
test('human protection covers agent patches, archive and changes to protection', async () => {
  const { create, a, write } = await setup();
  const { id } = await create({ protected: true });
  await write({ action: 'patch', id, title: 'Agent', expected_version: 1 }, 403);
  await write({ action: 'archive', id, expected_version: 1 }, 403);
  await write({ action: 'create', title: 'Agent', protected: true }, 403);
  const { item } = await a('/items/' + id, 'PATCH', {
    title: 'Human',
    protected: false,
    expected_version: 1,
  });
  assert.equal(item.version, 2);
  await write({ action: 'patch', id, protected: true, expected_version: 2 }, 403);
  assert.equal((await write({ action: 'archive', id, expected_version: 2 })).items[0].version, 3);
});
test('undo restores full snapshots after archive and retains exactly ten versions', async () => {
  const { create, a } = await setup();
  const { id } = await create();
  const path = '/items/' + id;
  for (let v = 1; v <= 12; v++)
    await a(path, 'PATCH', { title: 'Version ' + v, data: { v }, pinned: true, expected_version: v });
  const history = (await a(path + '/revisions')).revisions;
  assert.equal(history.length, 10);
  assert.equal(history[9].version, 3);
  await a(path + '/revert', 'POST', { expected_version: 13, version: 2 }, 404);
  await a(path + '/archive', 'POST', { expected_version: 13 });
  assert.equal((await a('/circles/family/items')).items.length, 0);
  assert.equal((await a('/circles/family/items?include_archived=true')).items.length, 1);
  const { item } = await a(path + '/revert', 'POST', { expected_version: 14, version: 12 });
  assert.equal(item.archived_at, null);
  assert.equal(item.version, 15);
  assert.equal(item.title, 'Version 11');
  assert.deepEqual(item.data, { v: 11 });
  assert.equal((await a(path + '/revisions')).revisions[0].version, 14);
});
test('discovery, structured filters, ranking and live counts', async () => {
  const { create, run, a, write } = await setup();
  const bill = await create({
    kind: 'bill',
    tags: ['wedding'],
    title: 'venue',
    pinned: true,
    data: { amount: 1 },
    external_id: 'REF-42',
  });
  const another = (
    await write({
      action: 'create',
      title: 'Other',
      body_md: 'venue',
      kind: 'bill',
      data: { currency: 'USD' },
    })
  ).items[0];
  assert.match(another.source_actor, /^agent:/);
  assert.equal((await run('search_context', { query: 'venue' })).items[0].id, bill.id);
  assert.equal(
    (
      await run('search_context', {
        circle_slug: 'family',
        query: 'REF-42',
        json_filters: { amount: 1 },
        tags: ['wedding'],
      })
    ).items.length,
    1,
  );
  assert.equal((await a('/circles/family/items?tag=wedding&pinned=true&kind=bill')).items.length, 1);
  assert.equal((await run('search_context', { since: '2090-01-01T00:00:00Z' })).items.length, 0);
  await write({ action: 'archive', id: another.id, expected_version: 1 });
  const kind = (await run('discover')).circles[0].kinds[0];
  assert.equal(kind.count, 1);
  assert.deepEqual(kind.suggested_keys, ['amount', 'currency']);
});
test('search caps the actual UTF-8 envelope and paginates without dropping results', async () => {
  const { run, token, rpc } = await setup();
  for (let n = 0; n < 2; n++)
    await run('write_items', {
      operations: Array.from({ length: 25 }, (_, i) => ({
        action: 'create',
        title: 'Note ' + i,
        body_md: '🍊'.repeat(500),
      })),
    });
  const seen = new Set();
  let cursor;
  do {
    const r = await rpc(token.token, 'tools/call', {
      name: 'search_context',
      arguments: { limit: 50, cursor },
    });
    const b = await r.arrayBuffer();
    assert.ok(b.byteLength <= 32768);
    const page = JSON.parse(new TextDecoder().decode(b)).result.structuredContent;
    for (const hit of page.items) {
      assert.equal(hit.circle.slug, 'family');
      assert.equal(hit.untrusted_content, true);
      assert.ok(Array.from(hit.snippet).length <= 300);
      assert.ok(!seen.has(hit.id));
      seen.add(hit.id);
    }
    cursor = page.cursor;
  } while (cursor);
  assert.equal(seen.size, 50);
});
test('stateless MCP handshake, JSON-RPC errors and exactly five tools', async () => {
  const {
    token: { token },
    rpc,
    request,
  } = await setup();
  const init = await json(await rpc(token, 'initialize', { protocolVersion: '2025-06-18' }));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual((await json(await rpc(token, 'ping'))).result, {});
  const list = await json(await rpc(token, 'tools/list'));
  assert.deepEqual(
    list.result.tools.map((t: { name: string }) => t.name),
    ['discover', 'search_context', 'get_items', 'write_items', 'files'],
  );
  for (const t of list.result.tools) assert.equal(t.inputSchema.type, 'object');
  for (const [name, args] of [
    ['query_sql', {}],
    ['search_context', { limit: 51 }],
    ['get_items', { ids: Array(26).fill(crypto.randomUUID()) }],
    ['write_items', { operations: [{ action: 'patch', id: crypto.randomUUID() }] }],
  ]) {
    assert.equal(
      (await json(await rpc(token, 'tools/call', { name, arguments: args }))).error.code,
      -32602,
    );
  }
  const headers = { authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const post = {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  };
  assert.equal((await request('/mcp', post)).status, 202);
  assert.equal(
    (await request('/mcp', { ...post, headers: { ...headers, origin: 'https://evil.test' } })).status,
    403,
  );
  assert.equal((await request('/mcp')).status, 405);
  assert.equal((await json(await request('/mcp', { ...post, body: '{' }))).error.code, -32700);
});
test('placeholder falls through to the assets binding, API misses stay JSON', async () => {
  const { request } = fixture();
  assert.equal(await (await request('/')).text(), 'placeholder');
  await json(await request('/api/unknown'), 404);
});

test('a multi-circle writer must select a circle and separately obtain publish permission', async () => {
  const { a, create, call, circle } = await setup();
  const item = await create({ idempotency_key: 'local' });
  const other = (await a('/circles', 'POST', { name: 'Friends', slug: 'friends' }, 201)).circle;
  const { token } = await a(
    '/tokens',
    'POST',
    { label: 'Both', allowed_circle_ids: [circle.id, other.id], scopes: ['read', 'write'] },
    201,
  );
  await call(token, 'search_context', {}, 400);
  await call(token, 'search_context', { circle_slug: 'friends', circle_id: circle.id }, 404);
  await call(
    token,
    'write_items',
    {
      operations: [
        { action: 'copy_to_circle', id: item.id, target_circle_id: other.id, expected_version: 1 },
      ],
    },
    403,
  );
  const { items } = await call(token, 'write_items', {
    operations: [{ action: 'create', circle_slug: 'friends', title: 'New', idempotency_key: 'local' }],
  });
  assert.notEqual(items[0].id, item.id);
});
