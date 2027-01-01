import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, json, origin, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

// Assembled at run time so no scanner mistakes this file for a leak.
const secret = 'gh' + 'p_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5';

async function withItems(run: (f: Awaited<ReturnType<typeof open>>) => Promise<void>) {
  const f = await open();
  try {
    await run(f);
  } finally {
    await f.pg.close();
  }
}
async function open() {
  const { pg, database } = await openPglite();
  const f = await setupAgent(appFixture(database));
  const initial = await f.commit("CREATE TABLE items(id int PRIMARY KEY, note text NOT NULL); INSERT INTO items VALUES (1,'one'),(2,'two')");
  const batch = (statements: unknown, extra: object = {}, status = 200) =>
    f.run('commit', { message: 'Batch', statements, ...extra }, status);
  const rows = async () => (await f.run('query', { sql: 'SELECT id, note FROM items ORDER BY id' })).rows;
  const head = async () => (await f.run('discover')).circles[0].head;
  return { ...f, pg, initial, batch, rows, head };
}
const seeded = [{ id: 1, note: 'one' }, { id: 2, note: 'two' }];

test('statements bind their own params and land in one commit with one head bump', () => withItems(async (f) => {
  const done = await f.batch([
    { sql: 'UPDATE items SET note=$1 WHERE id=$2', params: ["it's; -- fine", 1] },
    { sql: 'INSERT INTO items(id,note) VALUES ($1,$2);', params: [3, 'three'] },
    { sql: "UPDATE items SET note='TWO' WHERE id=2 -- trailing comment" },
  ], { expected_head: f.initial.head });
  assert.equal(done.head, f.initial.head + 1);
  assert.equal(done.parent_commit_id, f.initial.commit_id);
  assert.equal(done.row_changes_count, 3);
  assert.deepEqual(done.tables_touched, ['items']);
  assert.deepEqual(await f.rows(), [{ id: 1, note: "it's; -- fine" }, { id: 2, note: 'TWO' }, { id: 3, note: 'three' }]);
  assert.equal((await f.run('history', { action: 'log' })).commits.length, 3);

  // As with single-statement params, the audit keeps the placeholders and never the bound values.
  const diff = await f.run('history', { action: 'diff', commit_id: done.commit_id });
  assert.equal(diff.commit.sql_text.split(';\n').length, 3);
  assert.match(diff.commit.sql_text, /note = \$1 WHERE id = \$2;\nINSERT INTO items/);
  assert.ok(!diff.commit.sql_text.includes('fine') && !diff.commit.sql_text.includes('three'));

  await f.run('history', { action: 'revert', commit_id: done.commit_id });
  assert.deepEqual(await f.rows(), seeded);
}));

test('a failing statement rolls back every statement and names its index', () => withItems(async (f) => {
  const update = { sql: 'UPDATE items SET note=$1 WHERE id=1', params: ['changed'] };
  const duplicate = await f.batch([update, { sql: 'INSERT INTO items VALUES ($1,$2)', params: [2, 'again'] }], {}, 409);
  assert.deepEqual([duplicate.code, duplicate.sqlstate, duplicate.statement, duplicate.rolled_back],
    ['constraint_violation', '23505', 1, true]);
  const invalid = await f.batch([update, { sql: 'UPDATE items SET missing=$1', params: ['x'] }], {}, 400);
  assert.deepEqual([invalid.code, invalid.statement], ['invalid_sql', 1]);
  const unbound = await f.batch([update, { sql: 'UPDATE items SET note=$1 WHERE id=$2', params: ['x'] }], {}, 400);
  assert.equal(unbound.statement, 1);
  assert.deepEqual(await f.rows(), seeded);
  assert.equal(await f.head(), f.initial.head);
  const stale = await f.batch([update], { expected_head: f.initial.head - 1 }, 409);
  assert.equal(stale.code, 'head_conflict');
}));

test('every entry is guarded as exactly one statement before anything runs', () => withItems(async (f) => {
  const good = { sql: 'DELETE FROM items' };
  for (const [entry, message] of [
    [{ sql: "UPDATE items SET note='x'; DELETE FROM items" }, /one SQL statement/],
    [{ sql: 'UPDATE items SET note=$1; DELETE FROM items WHERE note=$1', params: ['x'] }, /one SQL statement/],
    [{ sql: ' ; ' }, /received 0/],
    [{ sql: 'SELECT 1' }, /not supported/],
    [{ sql: 'UPDATE public.users SET email=$1', params: ['x'] }, /./],
  ] as const) {
    const failed = await f.batch([good, entry], {}, 400);
    assert.match(failed.error, message);
    assert.equal(failed.statement, 1);
  }
  const comment = { sql: "COMMENT ON TABLE items IS 'Things'" };
  const insert = (id: number) => ({ sql: 'INSERT INTO items VALUES ($1,$2)', params: [id, 'bulk'] });
  const inserts = Array.from({ length: 51 }, (_, i) => insert(i + 10));
  const many = await f.batch(inserts, {}, 400);
  assert.deepEqual([many.limit, many.received], [50, 51]);
  assert.deepEqual(await f.rows(), seeded);
  assert.equal((await f.batch([...inserts.slice(1), comment])).row_changes_count, 50);

  await f.a('/circles/family', 'PATCH', { allow_agent_ddl: false });
  const locked = await f.batch([insert(100), { sql: 'CREATE TABLE extra(id int PRIMARY KEY)' }], {}, 403);
  assert.deepEqual([locked.allow_agent_ddl, locked.statement], [false, 1]);
}));

test('the statements array has the same 50-statement limit as sql and does not count COMMENT ON', () => withItems(async (f) => {
  const update = { sql: 'UPDATE items SET note=$1 WHERE id=1', params: ['x'] };
  const comment = { sql: "/* metadata */ COMMENT ON TABLE items IS 'Things'" };
  const fill = (entry: object, count: number) => Array.from({ length: count }, () => entry);
  for (const dry_run of [false, true]) {
    const many = await f.batch([...fill(comment, 199), ...fill(update, 51)], { dry_run }, 400);
    assert.deepEqual([many.status, many.limit, many.received], [400, 50, 51]);
  }
  const full = await f.batch([...fill(comment, 200), ...fill(update, 50)], { dry_run: true });
  assert.equal(full.would_commit, true);
  const syntax = await f.batch([update, { sql: "DELETE FROM items WHERE note ~ 'x'" }], {}, 400);
  assert.deepEqual([syntax.statement, syntax.token, syntax.position], [1, '~', 30]);
  assert.deepEqual(await f.rows(), seeded);

  const list = await json(await f.rpc(f.token.token, 'tools/list'));
  const { description } = list.result.tools.find((t: { name: string }) => t.name === 'commit');
  assert.ok(description.includes('1-50 stmts (COMMENT ON excluded, max 250)'), description);
}));

test('statements and sql are mutually exclusive, and statements cannot be empty', () => withItems(async (f) => {
  const statements = [{ sql: 'DELETE FROM items' }];
  assert.match((await f.batch(statements, { sql: 'DELETE FROM items' }, 400)).error, /not both/);
  assert.match((await f.batch(statements, { params: [1] }, 400)).error, /not both/);
  assert.match((await f.run('commit', { message: 'Nothing' }, 400)).error, /Supply sql or statements/);
  for (const invalid of [[], Array(251).fill(statements[0]), [{ sql: 'x'.repeat(130_000) }, { sql: 'x'.repeat(130_000) }], [{ params: [1] }], [{ ...statements[0], extra: 1 }]]) {
    const response = await json(await f.rpc(f.token.token, 'tools/call', { name: 'commit', arguments: { message: 'Bad', statements: invalid } }));
    assert.equal(response.error.code, -32602);
    assert.match(response.error.message, /statements/);
  }
  assert.deepEqual(await f.rows(), seeded);
}));

test('secrets in any statement or its params are rejected before anything is written', () => withItems(async (f) => {
  const good = { sql: 'UPDATE items SET note=$1', params: ['changed'] };
  for (const bad of [
    { sql: "UPDATE items SET note='" + secret + "' WHERE id=1" },
    { sql: 'UPDATE items SET note=$1 WHERE id=1', params: [secret] },
    { sql: 'UPDATE items SET note=$1 WHERE id=1', params: [{ nested: [secret] }] },
  ]) {
    for (const dry_run of [false, true]) {
      const rejected = await f.batch([good, bad], { dry_run }, 400);
      assert.deepEqual([rejected.code, rejected.rule], ['secret_rejected', 'github_token']);
      assert.ok(!JSON.stringify(rejected).includes(secret));
    }
  }
  assert.deepEqual(await f.rows(), seeded);
  assert.equal(await f.head(), f.initial.head);
}));

test('dry_run previews statements and an unmatched batch is skipped', () => withItems(async (f) => {
  const statements = [
    { sql: 'UPDATE items SET note=$1 WHERE id = ANY($2)', params: ['x', [1, 2]] },
    { sql: 'INSERT INTO items VALUES ($1,$2) RETURNING id', params: [3, 'three'] },
    { sql: 'CREATE TABLE extra(id int PRIMARY KEY)' },
  ];
  assert.deepEqual(await f.batch(statements, { dry_run: true, expected_head: f.initial.head }), {
    dry_run: true, would_commit: true, head: f.initial.head,
    statements: [2, 1, 0].map((row_count, statement) => ({ statement, row_count })),
    schema_changes: [{ statement: 2, table: 'extra' }],
  });
  assert.deepEqual(await f.rows(), seeded);
  assert.equal(await f.head(), f.initial.head);
  const skipped = await f.batch([{ sql: 'DELETE FROM items WHERE id=$1 RETURNING id', params: [99] }]);
  assert.deepEqual([skipped.skipped, skipped.commit_id, skipped.head], [true, null, f.initial.head]);
}));

test('RETURNING reports each statement and shares the row budget', () => withItems(async (f) => {
  const done = await f.batch([
    { sql: 'UPDATE items SET note=$1 WHERE id=$2 RETURNING id, note', params: ['ONE', 1] },
    { sql: 'DELETE FROM items WHERE id=$1', params: [2] },
    { sql: 'INSERT INTO items SELECT n, $1 FROM generate_series(10, 509) AS n RETURNING id', params: ['bulk'] },
  ], { allow_irreversible: true });
  const [first, second] = done.returning;
  assert.equal(done.returning.length, 2);
  assert.deepEqual(first, { statement: 0, rows: [{ id: 1, note: 'ONE' }], row_count: 1, truncated: false });
  assert.deepEqual([second.statement, second.row_count, second.truncated, second.truncated_by, second.rows.length],
    [2, 500, true, 'rows', 499]);
}));

test('REST commit accepts statements with the same checks', () => withItems(async (f) => {
  const post = async (body: object, status = 200) => json(await f.request('/api/circles/family/commit', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.token.token, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'REST batch', ...body }),
  }), status);
  const statements = [
    { sql: 'UPDATE items SET note=$1 WHERE id=$2', params: ['ONE', 1] },
    { sql: 'INSERT INTO items VALUES ($1,$2)', params: [3, 'three'] },
  ];
  const done = await post({ statements });
  assert.equal(done.head, f.initial.head + 1);
  assert.deepEqual(await f.rows(), [{ id: 1, note: 'ONE' }, { id: 2, note: 'two' }, { id: 3, note: 'three' }]);
  assert.match((await post({ statements, sql: 'DELETE FROM items' }, 400)).error, /not both/);
  assert.deepEqual((await post({ statements: [] }, 400)).fields, ['statements']);
  const duplicate = await post({ statements }, 409);
  assert.deepEqual([duplicate.code, duplicate.sqlstate], ['constraint_violation', '23505']);
}));

test('a 250-entry dry_run preview stays inside the MCP envelope and keeps its totals', () => withItems(async (f) => {
  const name = 'long_' + 'n'.repeat(58);
  await f.commit(`CREATE TABLE ${name}(id int PRIMARY KEY)`);
  for (const table of ['items', name]) {
    const statements = Array.from({ length: 250 }, (_, i) => ({ sql: `COMMENT ON TABLE ${table} IS 'Note ${i}'` }));
    const text = await (await f.rpc(f.token.token, 'tools/call', {
      name: 'commit', arguments: { message: 'Preview', statements, dry_run: true },
    })).text();
    assert.ok(Buffer.byteLength(text) <= 32 * 1024, 'envelope is ' + Buffer.byteLength(text) + ' bytes');
    const { content, structuredContent: preview } = JSON.parse(text).result;
    assert.deepEqual(JSON.parse(content[0].text), preview);
    assert.deepEqual([preview.dry_run, preview.would_commit, preview.truncated, preview.statements_total, preview.schema_changes_total],
      [true, true, true, 250, 250]);
    const kept = preview.statements.length;
    assert.ok(kept > 50 && kept < 250);
    assert.deepEqual(preview.statements, Array.from({ length: kept }, (_, statement) => ({ statement, row_count: 0 })));
    assert.deepEqual(preview.schema_changes, Array.from({ length: kept }, (_, statement) => ({ statement, table })));
  }
}));
