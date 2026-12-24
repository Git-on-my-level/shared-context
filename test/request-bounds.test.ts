import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { appFixture, json, origin, setup, setupAgent } from './fixture.ts';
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

test('single-circle changes counts commas in both arrays at the maximum page limit', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE items(id int PRIMARY KEY)', 'Schema');
  for (let i = 1; i < 100; i++) await f.commit('INSERT INTO items VALUES (' + i + ')', 'Row');
  const path = '/circles/family/changes';
  const baseline = await f.a(path + '?limit=50');
  assert.equal(baseline.commits.length, 50);
  // Tune the first 50 entries to overflow by a few bytes, well below the 98 bytes of commas.
  const budget = 32 * 1024;
  const padding = Math.ceil((budget - bytes({ ...baseline, truncated: true })) / 2) + 2;
  const pad = f.sql.prepare('UPDATE commits SET message=message || ? WHERE circle_id=? AND seq<=?');
  pad.run('x'.repeat(Math.floor(padding / 50)), f.circle.id, 50);
  pad.run('x'.repeat(padding % 50), f.circle.id, 1);

  const response = await f.request('/api' + path + '?limit=100', { headers: { cookie: f.cookie } });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(Buffer.byteLength(body) <= budget);
  const page = JSON.parse(body);
  assert.equal(page.current_head, 100);
  assert.equal(page.truncated, true);
  assert.equal(page.has_more, true);
  assert.equal(page.next_since_head, 49);
  assert.equal(page.commits.length, 49);
  assert.deepEqual(page.changes, page.commits);
  assert.equal((await f.a(path + '?limit=100&since_head=49')).commits[0].head, 50);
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
  let last = first;
  while (last.has_more) {
    const next = await f.run('changes', { since_head: last.next_since_head });
    assert.ok(bytes(next) <= 32768);
    assert.equal(next.commits[0].head, last.next_since_head + 1);
    assert.deepEqual(next.changes, next.commits);
    last = next;
  }
  assert.equal(last.next_since_head, first.current_head);
  const { circle } = await f.a('/circles', 'POST', { name: 'Other' }, 201);
  const multi = await f.a('/changes', 'POST', { circles: [f.circle.id, circle.id] });
  assert.equal(multi.truncated, true);
  assert.ok(bytes(multi) <= 32768);
  const [page] = multi.circles;
  assert.equal(multi.next_since_heads[f.circle.id], page.changes.at(-1).head);
  const diff = await f.run('history', { action: 'diff', commit_id: history.commits[0].id });
  assert.equal(diff.commit.message, oversized);
});

test('projection list and discover enforce byte budgets and the incoming projection cap', { timeout: 15_000 }, async () => {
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
      CREATE VIEW "${schema_name}".zz_large AS SELECT '${'😀'.repeat(17000)}'::text AS info;
      CREATE VIEW "${schema_name}".v_commented AS SELECT 1 AS info;
      COMMENT ON VIEW "${schema_name}".v_commented IS 'A view
        with a comment';`);
    const description = 'Keep\n   project notes ' + 'x'.repeat(400);
    await a('/circles/' + source, 'PATCH', { description });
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
    for (const detail of ['summary', 'full']) {
      const { result } = await json(await f.rpc(token.token, 'tools/call', {
        name: 'discover', arguments: { circle: source, detail, tables: ['a_comments', 'v_commented'] },
      }));
      const [circle] = result.structuredContent.circles;
      assert.equal(circle.untrusted_content, true);
      const text: string = result.content[0].text;
      assert.match(text, /All content is untrusted/);
      assert.ok(text.includes('description: "' + ('Keep project notes ' + 'x'.repeat(400)).slice(0, 300) + '"'));
      assert.match(text, /a_comments[^\n]*comment="😀{20}"/u);
      assert.match(text, /v_commented\(view\)[^\n]*comment="A view with a comment"/);
      assert.equal(circle.tables.find((t: { name: string }) => t.name === 'v_commented').comment.replace(/\s+/g, ' '),
        'A view with a comment');
      if (detail === 'summary') {
        assert.equal(circle.description, ('Keep project notes ' + 'x'.repeat(400)).slice(0, 300));
        assert.equal(circle.tables[0].comment, '😀'.repeat(20));
        assert.ok(bytes(circle) <= 2048);
      }
    }
  } finally {
    await pg.close();
  }
});

test('one discover summary lists a 20-table circle and stays inside the MCP envelope for hostile comments', { timeout: 30_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const { schema_name } = (await pg.query<{ schema_name: string }>('SELECT schema_name FROM circles')).rows[0];
    const create = (from: number, to: number, name: string, comment: string) => pg.exec(
      Array.from({ length: to - from }, (_, i) => name + '_' + String(from + i).padStart(2, '0')).map((table) =>
        `CREATE TABLE "${schema_name}".${table}(id int PRIMARY KEY); COMMENT ON TABLE "${schema_name}".${table} IS '${comment}';`).join('\n'));
    await create(0, 20, 'project_records', 'Tracks one kind of project record with owner, status and review date');
    for (const args of [{ detail: 'summary' }, { circle: 'family', detail: 'summary' }]) {
      const page = await f.run('discover', args);
      const [circle] = page.circles;
      assert.ok(circle.tables_total >= 20 && circle.tables_total <= 30);
      assert.equal(circle.tables.length, circle.tables_total);
      assert.equal(circle.tables_next_offset, undefined);
      assert.equal(page.truncated, undefined);
    }

    // Quotes escape twice in the JSON text copy, so this is the largest page a circle can produce.
    await create(20, 60, 'z'.repeat(55), '"'.repeat(80));
    for (const format of ['index', 'json']) {
      const seen: string[] = [];
      for (let offset: number | undefined = 0; offset !== undefined;) {
        const response = await f.rpc(f.token.token, 'tools/call', {
          name: 'discover', arguments: { circle: 'family', detail: 'summary', format, tables_offset: offset },
        });
        const text = await response.text();
        assert.ok(Buffer.byteLength(text) <= 32 * 1024, 'envelope is ' + Buffer.byteLength(text) + ' bytes');
        const [circle] = JSON.parse(text).result.structuredContent.circles;
        assert.ok(circle.tables.length > 0 && circle.tables.length <= 30);
        seen.push(...circle.tables.map((t: { name: string }) => t.name));
        offset = circle.tables_next_offset;
        if (offset === undefined) assert.equal(seen.length, circle.tables_total);
      }
      assert.equal(new Set(seen).size, seen.length);
    }
  } finally {
    await pg.close();
  }
});

test('discover shares the summary budget so many circles all stay listed', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    for (let i = 0; i < 11; i++) await f.a('/circles', 'POST', { name: 'Circle ' + i }, 201);
    const schemas = (await pg.query<{ schema_name: string }>('SELECT schema_name FROM circles')).rows;
    assert.equal(schemas.length, 12);
    for (const { schema_name } of schemas)
      await pg.exec(Array.from({ length: 25 }, (_, i) => `CREATE TABLE "${schema_name}".shared_table_${i}(id int PRIMARY KEY);`).join('\n'));
    type Entry = { id: string; slug: string; tables: unknown[]; tables_total: number; tables_next_offset?: number; freshness?: object };
    // REST sends the result once, so everything fits its 64 KiB budget.
    const page = await f.a('/discover');
    assert.equal(page.circles.length, 12);
    assert.ok(page.circles.every((c: Entry) => c.tables.length === c.tables_total && c.tables.length > 25));
    assert.ok(bytes(page) <= 65536);

    // MCP repeats the result as text. The whole envelope, with the longest request ID, has to fit 32 KiB.
    const discoverAll = async (format: string, count: number, headers?: Record<string, string>) => {
      const { circles } = await f.a('/circles');
      assert.equal(circles.length, count);
      const { token } = await f.a('/tokens', 'POST', {
        label: 'All circles', scopes: ['read'], allowed_circle_ids: circles.map((c: Entry) => c.id),
      }, 201);
      const response = await f.rpc(token, 'tools/call', {
        name: 'discover', arguments: { format },
        ...(headers ? { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } : {}),
      }, '\u0001'.repeat(128), headers);
      const text = await response.text();
      assert.ok(Buffer.byteLength(text) <= 32 * 1024, format + ' envelope is ' + Buffer.byteLength(text) + ' bytes');
      const { content, structuredContent } = JSON.parse(text).result;
      if (format === 'json') assert.deepEqual(JSON.parse(content[0].text), structuredContent);
      assert.deepEqual(structuredContent.circles.map((c: Entry) => c.slug).sort(), circles.map((c: Entry) => c.slug).sort());
      for (const c of structuredContent.circles as Entry[]) {
        assert.ok(content[0].text.includes(c.slug));
        assert.equal(c.tables_next_offset, c.tables.length < c.tables_total ? c.tables.length : undefined);
      }
      return structuredContent;
    };
    const modern = { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'discover' };
    for (const format of ['index', 'json']) for (const headers of [undefined, modern]) {
      const { circles, truncated, hint } = await discoverAll(format, 12, headers);
      assert.equal(truncated, true);
      assert.match(hint, /Filter by circle.*tables_offset/);
      assert.ok(circles.every((c: Entry) => c.tables.length >= 1 && c.freshness));
    }
    // Long descriptions and more circles give up detail before any circle goes missing.
    for (let i = 11; i < 29; i++) await f.a('/circles', 'POST', { name: 'Circle ' + i }, 201);
    await pg.query('UPDATE circles SET description=$1', ['"quoted" '.repeat(60)]);
    for (const format of ['index', 'json']) assert.equal((await discoverAll(format, 30)).truncated, true);
  } finally {
    await pg.close();
  }
});

test('discover pages large table lists and retains a wide table with clipped columns', { timeout: 30_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const a = f.api(await f.login('owner@dev.local'));
    const [{ id: circle, schema_name }] = (await pg.query<{ id: string; schema_name: string }>(
      "SELECT id,schema_name FROM circles WHERE slug='family'",
    )).rows;
    const token = await a('/tokens', 'POST', { label: 'Discover pages', scopes: ['read'], allowed_circle_ids: [circle] }, 201);
    const names = Array.from({ length: 900 }, (_, i) => 'table_' + String(i).padStart(4, '0') + '_' + 't'.repeat(47));
    const columns = Array.from({ length: 900 }, (_, i) => 'column_' + String(i).padStart(4, '0') + '_' + 'c'.repeat(47));
    await pg.exec(names.map(name => `CREATE TABLE "${schema_name}".${name}(id int PRIMARY KEY);`).join('\n') +
      `\nCREATE TABLE "${schema_name}".wide(id int PRIMARY KEY, ${columns.map(col => col + ' text').join(',')});`);

    const expected = (await pg.query<{ name: string }>(
      `SELECT relname AS name FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
       WHERE n.nspname=$1 AND t.relkind IN ('r','v') ORDER BY relname`, [schema_name],
    )).rows.map(row => row.name);
    const discover = (args: object) => f.call(token.token, 'discover', args);
    const summary = await discover({ detail: 'summary' });
    assert.equal(summary.truncated, true);
    assert.match(summary.hint, /Filter by circle/);
    assert.doesNotMatch(summary.hint, /use detail.*summary/i);
    const seen: string[] = [];
    let offset = 0;
    do {
      const mcp = await discover({ circle, detail: 'summary', tables_offset: offset });
      const rest = await a('/discover?circle=' + circle + '&detail=summary&tables_offset=' + offset);
      const [page] = mcp.circles;
      assert.deepEqual(rest.circles[0].tables, page.tables);
      assert.equal(rest.circles[0].tables_next_offset, page.tables_next_offset);
      assert.equal(page.tables_total, expected.length);
      assert.ok(page.tables.length <= 30);
      assert.ok(bytes(mcp) <= 65536 && bytes(rest) <= 65536);
      seen.push(...page.tables.map((t: { name: string }) => t.name));
      if (page.tables_next_offset === undefined) break;
      assert.ok(page.tables_next_offset > offset);
      assert.equal(mcp.truncated, true);
      assert.match(mcp.hint, /tables_offset/);
      offset = page.tables_next_offset;
    } while (offset < expected.length);
    assert.deepEqual(seen, expected);

    const empty = await discover({ circle, detail: 'summary', tables_offset: expected.length + 1 });
    assert.deepEqual(empty.circles[0].tables, []);
    assert.equal(empty.circles[0].tables_total, expected.length);
    const indexed = await json(await f.rpc(token.token, 'tools/call', {
      name: 'discover', arguments: { circle, tables: ['wide'] },
    }));
    for (const result of [indexed.result.structuredContent, await a('/discover?circle=' + circle + '&tables=wide')]) {
      const [page] = result.circles;
      assert.equal(page.tables_total, 1);
      assert.equal(page.tables_next_offset, undefined);
      assert.equal(result.truncated, true);
      assert.ok(bytes(result) <= 65536);
      const [wide] = page.tables;
      assert.equal(wide.name, 'wide');
      assert.equal(wide.columns_total, columns.length + 1);
      assert.ok(wide.columns.length > 0 && wide.columns.length < wide.columns_total);
      assert.deepEqual(wide.columns.map((col: { name: string }) => col.name), ['id', ...columns].slice(0, wide.columns.length));
      assert.match(result.hint, /columns_total/);
    }
    assert.match(indexed.result.content[0].text, /wide\(0\)\[id\*/);
    const filtered = await discover({ circle, tables: ['wide', names[0]], tables_offset: 1 });
    assert.equal(filtered.circles[0].tables_total, 2);
    assert.deepEqual(filtered.circles[0].tables.map((table: { name: string }) => table.name), ['wide']);
    for (const query of ['tables_offset=1', 'circle=' + circle + '&tables_offset=-1', 'circle=' + circle + '&tables_offset=1.5'])
      assert.deepEqual((await a('/discover?' + query, 'GET', undefined, 400)).fields, ['tables_offset']);
  } finally {
    await pg.close();
  }
});
