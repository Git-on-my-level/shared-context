import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { appFixture, json, origin, setup } from './fixture.ts';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';

const nulMessage = 'Input must not contain NUL bytes';
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test('HTTP rejects NUL in JSON keys and values, URL paths, and all query parameters', async () => {
  const f = await setup();
  const before = f.calls.length;
  for (const [path, method, data] of [
    ['/workspaces', 'POST', { name: 'test\0' }],
    ['/circles', 'POST', { name: 'test', description: 'description\0' }],
    ['/changes', 'POST', { circles: ['family'], tables: ['items\0'] }],
    ['/changes', 'POST', { circles: ['family'], since_heads: { ['family\0']: 2 } }],
    ['/circles/family%00/changes', 'GET', undefined],
    ['/circles/family/changes?tables=ok&tables=bad%00', 'GET', undefined],
    ['/circles/family/changes?bad%00=ok', 'GET', undefined],
  ] as const) {
    assert.deepEqual(await f.a(path, method, data, 400), { error: nulMessage });
  }
  assert.equal(f.calls.length, before);
  await f.a('/circles/family/changes?unused=%2500');
  await f.a('/circles', 'POST', { name: 'Literal', description: 'literal \\u0000' }, 201);
});

test('MCP rejects NUL in tool arguments before schema validation or tool execution', async () => {
  const f = await setup();
  for (const [name, args] of [
    ['commit', { message: 'bad\0', sql: 'SELECT 1' }],
    ['commit', { message: 'label', sql: 'SELECT 1', agent_label: 'agent\0name' }],
    ['commit', { message: 'bad SQL', sql: "SELECT '\0'" }],
    ['query', { sql: 'SELECT $1', params: [{ nested: ['bad\0'] }] }],
    ['query', { sql: "SELECT '\0'" }],
    ['history', { action: 'log', author: 'bad\0' }],
    ['history', { action: 'blame', pk: { nested: [{ ['key\0']: 1 }] } }],
    ['changes', { tables: ['bad\0'] }],
  ] as const) {
    const response = await json(await f.rpc(f.token.token, 'tools/call', { name, arguments: args }, 42));
    assert.deepEqual(response, { jsonrpc: '2.0', id: 42, error: { code: -32602, message: nulMessage } });
  }
});

test('human readers can fetch REST commit diffs and other sessions cannot', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
  const { commit_id } = await f.commit('INSERT INTO items VALUES (1)');
  const path = '/circles/family/history/' + commit_id;
  const expected = await f.run('history', { action: 'diff', commit_id });
  assert.equal(expected.changes.length, 1);
  assert.deepEqual(await f.a(path), expected);
  await f.a('/circles/family/members', 'POST', { email: 'reader@example.test', role: 'reader' }, 201);
  assert.deepEqual(await f.api(await f.login('reader@example.test'))(path), expected);
  await f.a('/workspaces/' + f.circle.workspace_slug + '/members', 'POST', { email: 'admin@example.test', role: 'admin' }, 201);
  await f.api(await f.login('admin@example.test'))(path, 'GET', undefined, 403);
});

test('history and changes bound legacy messages and continue after the last returned head', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
  for (let i = 1; i <= 20; i++) await f.commit('INSERT INTO items VALUES (' + i + ')');
  const oversized = '😀'.repeat(1000);
  f.sql.prepare('UPDATE commits SET message=?').run(oversized);
  const history = await f.run('history', { action: 'log' });
  assert.equal(history.truncated, true);
  assert.ok(history.commits.length > 0 && history.commits.length < 21);
  assert.ok(bytes(history) <= 32768);
  for (const commit of history.commits) assert.equal(Buffer.byteLength(commit.message), 2048);
  const first = await f.run('changes');
  assert.equal(first.truncated, true);
  assert.equal(first.has_more, true);
  assert.ok(bytes(first) <= 32768);
  assert.ok(first.commits.length > 0 && first.commits.length < 21);
  assert.equal(first.next_since_head, first.commits.at(-1).head);
  for (const commit of first.commits) assert.equal(Buffer.byteLength(commit.summary), 2048);
  const second = await f.run('changes', { since_head: first.next_since_head });
  assert.equal(second.commits[0].head, first.next_since_head + 1);
  assert.equal(second.next_since_head, first.current_head);
  assert.equal(second.has_more, false);
  const { circle } = await f.a('/circles', 'POST', { name: 'Other' }, 201);
  const multi = await f.a('/changes', 'POST', { circles: [f.circle.id, circle.id] });
  assert.equal(multi.truncated, true);
  assert.ok(bytes(multi) <= 32768);
  const [page] = multi.circles;
  assert.equal(multi.next_since_heads[f.circle.id], page.changes.at(-1).head);
  const diff = await f.run('history', { action: 'diff', commit_id: history.commits[0].id });
  assert.equal(diff.commit.message, oversized);
});

test('projection list and discover enforce byte budgets and the incoming projection cap', async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const a = f.api(await f.login('owner@dev.local'));
    const [{ id: source, schema_name }] = (await pg.query<{ id: string; schema_name: string }>("SELECT id,schema_name FROM circles WHERE slug='family'")).rows;
    const [{ id: target }] = (await pg.query<{ id: string }>("SELECT id FROM circles WHERE slug='japan-trip'")).rows;
    const token = await a('/tokens', 'POST', { label: 'Bounded list', scopes: ['read', 'write'], allowed_circle_ids: [source, target] }, 201);
    await pg.query(`INSERT INTO circle_projections(source_circle_id,target_circle_id,view_name,select_sql,created_by_email)
      SELECT $1,$2,'existing_' || n,repeat('😀',3000),'owner@dev.local' FROM generate_series(1,49) n`, [source, target]);
    const input = { source_circle: source, target_circle: target, view_name: 'last_slot', select_sql: 'SELECT 1 AS id' };
    const { projection } = await a('/projections', 'POST', input, 201);
    const extra = { ...input, view_name: 'over_limit' };
    assert.match((await a('/projections', 'POST', extra, 400)).error, /50 active projections/);
    assert.match((await f.call(token.token, 'projections', { action: 'create', ...extra }, 400)).error, /50 active projections/);
    for (const page of [await a('/circles/' + target + '/projections'),
      await f.call(token.token, 'projections', { action: 'list', circle: target })]) {
      assert.equal(page.total, 50);
      assert.equal(page.truncated, true);
      assert.ok(bytes(page) <= 32768);
      assert.ok(page.projections.length > 1 && page.projections.length < 50);
      assert.ok(page.projections.some((row: {select_sql: string}) => Buffer.byteLength(row.select_sql) === 4096));
    }
    for (const fetchPage of [
      (offset: number) => a('/circles/' + target + '/projections?offset=' + offset),
      (offset: number) => f.call(token.token, 'projections', { action: 'list', circle: target, offset }),
    ]) {
      const first = await fetchPage(0);
      const next = await fetchPage(1);
      assert.equal(next.total, 50);
      assert.equal(next.projections[0].id, first.projections[1].id);
      assert.deepEqual((await fetchPage(50)).projections, []);
    }
    await a('/projections/' + projection.id, 'DELETE');
    await a('/projections', 'POST', extra, 201);

    await pg.exec(`CREATE TABLE "${schema_name}".a_comments(id int PRIMARY KEY);
      COMMENT ON TABLE "${schema_name}".a_comments IS '${'😀'.repeat(200)}';
      COMMENT ON COLUMN "${schema_name}".a_comments.id IS '${'é'.repeat(400)}';
      CREATE VIEW "${schema_name}".zz_large AS SELECT '${'😀'.repeat(17000)}'::text AS info;`);
    const full = await f.call(token.token, 'discover', { circle: source });
    assert.equal(full.truncated, true);
    assert.match(full.hint, /tables: \[\.\.\.\].*summary/);
    assert.match((await f.call(token.token, 'discover', { detail: 'full' })).hint, /circle.*summary/);
    for (const filtered of [
      await f.call(token.token, 'discover', { circle: source, tables: ['a_comments'] }),
      await a('/discover?circle=' + source + '&tables=a_comments'),
      await json(await f.request('/api/discover?circle=' + source + '&tables=a_comments', {
        headers: { authorization: 'Bearer ' + token.token },
      })),
    ]) {
      assert.deepEqual(filtered.circles[0].tables.map((entry: {name: string}) => entry.name), ['a_comments']);
      assert.equal(filtered.circles[0].tables[0].columns[0].name, 'id');
    }
    assert.ok(bytes(full) <= 65536);
    const table = full.circles[0].tables.find((table: {name: string}) => table.name === 'a_comments');
    assert.equal(Buffer.byteLength(table.comment), 512);
    assert.equal(Buffer.byteLength(table.columns[0].comment), 512);
    const summary = await f.call(token.token, 'discover', { circle: source, detail: 'summary' });
    assert.ok(summary.circles[0].tables.some((table: {name: string}) => table.name === 'zz_large'));
  } finally {
    await pg.close();
  }
});
