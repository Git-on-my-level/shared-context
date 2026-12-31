import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, json, setup, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

test('SQLite replays keyed commits and expires old keys on the next write', async () => {
  const f = await setup();
  const input = { message: 'create', idempotency_key: 'create', sql: 'CREATE TABLE tasks (id int PRIMARY KEY)' };
  const first = await f.run('commit', input);
  assert.deepEqual(await f.run('commit', input), { ...first, idempotent_replay: true });
  f.sql.exec("UPDATE commit_idempotency SET created_at='2000-01-01T00:00:00.000Z'");
  await f.run('commit', { message: 'insert', idempotency_key: 'insert', sql: 'INSERT INTO tasks VALUES (1)' });
  assert.deepEqual(f.sql.prepare('SELECT idempotency_key FROM commit_idempotency').all().map(r => r.idempotency_key), ['insert']);
});

test('keyed commits replay across transports, including skipped writes, and enforce row counts atomically', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const post = async (path: string, input: object, status = 200) => json(await f.request('/api/' + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }), status);
    await f.commit("CREATE TABLE tasks (id int PRIMARY KEY, owner text, status text DEFAULT 'open'); INSERT INTO tasks(id,owner) VALUES(1,'alice'),(2,'bob')");
    const snapshot = await post('circles/family/query', { sql: 'SELECT * FROM tasks' });
    assert.equal(snapshot.head, 2);
    await f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/tasks',
      row_match: { owner: 'alice', status: 'done' }, ignore_self: false });
    const input = { message: 'finish', expected_head: snapshot.head, idempotency_key: ' finish-1 ',
      statements: [{ sql: "UPDATE tasks SET status='done' WHERE id=$1 RETURNING id", params: [1], expect_rows: 1 }] };
    assert.equal((await f.run('commit', { ...input, dry_run: true })).would_commit, true);
    const [first, second] = await Promise.all([f.run('commit', input), post('circles/family/commit', input)]);
    assert.equal(first.commit_id, second.commit_id);
    assert.equal(first.head, 3);
    assert.deepEqual(first.returning, second.returning);
    assert.equal([first, second].filter(r => r.idempotent_replay).length, 1);
    assert.equal(f.deliveries.length, 1);
    assert.doesNotMatch(f.deliveries[0].body, /alice|done|row_match/);
    assert.equal((await post('circles/family/commit', { ...input, idempotency_key: 'finish-1', message: 'different' }, 409)).code,
      'idempotency_conflict');
    const skip = { message: 'empty', idempotency_key: 'skip', sql: "UPDATE tasks SET status='done' WHERE id=3" };
    assert.equal((await f.run('commit', skip)).skipped, true);
    await f.commit("UPDATE tasks SET status='done' WHERE id=2; INSERT INTO tasks(id,owner) VALUES(3,'bob')");
    assert.equal(f.deliveries.length, 1);
    const replay = await f.run('commit', skip);
    assert.deepEqual([replay.skipped, replay.head, replay.idempotent_replay], [true, 3, true]);
    for (const dry_run of [true, false]) {
      const failure = await f.run('commit', { message: 'guard', dry_run, statements: [
        { sql: "UPDATE tasks SET status='started' WHERE id=3", expect_rows: { min: 1, max: 2 } },
        { sql: 'DELETE FROM tasks WHERE id=4', expect_rows: 1 },
      ] }, 409);
      assert.deepEqual([failure.code, failure.statement, failure.actual_rows, failure.expect_rows], ['precondition_failed', 1, 0, 1]);
      const tooMany = await f.run('commit', { message: 'guard', dry_run, statements: [
        { sql: 'DELETE FROM tasks RETURNING id', expect_rows: { max: 2 } },
      ] }, 409);
      assert.equal(tooMany.actual_rows, 3);
    }
    const state = await f.run('query', { sql: 'SELECT status FROM tasks WHERE id=3' });
    assert.deepEqual([state.head, state.rows], [4, [{ status: 'open' }]]);
    // A failed key remains reusable. Object key order is immaterial, but
    // changing the same logical request's row condition must conflict.
    const keyed = { message: 'retry', idempotency_key: 'retry', statements: [
      { sql: "UPDATE tasks SET status='started' WHERE id=3", expect_rows: { min: 1, max: 1 } },
    ] };
    const altered = { ...keyed, statements: [{ ...keyed.statements[0], expect_rows: 2 }] };
    await f.run('commit', altered, 409);
    await f.run('commit', keyed);
    const reordered = { ...keyed, statements: [{ ...keyed.statements[0], expect_rows: { max: 1, min: 1 } }] };
    assert.equal((await f.run('commit', reordered)).idempotent_replay, true);
    assert.equal((await f.run('commit', altered, 409)).code, 'idempotency_conflict');
    const other = await f.a('/tokens', 'POST', { label: 'Other', scopes: ['read','write'], allowed_circle_ids: [f.circle.id] }, 201);
    assert.equal((await f.call(other.token, 'commit', keyed)).skipped, true);
    for (const expect_rows of [{}, -1, { min: 3, max: 1 }, { min: 1, typo: 2 }])
      await post('circles/family/commit', { message: 'invalid', statements: [{ sql: 'DELETE FROM tasks', expect_rows }] }, 400);
    for (const idempotency_key of [' ', 'x'.repeat(129), f.token.token])
      await post('circles/family/commit', { ...skip, idempotency_key }, 400);
  } finally {
    await pg.close();
  }
});

test('full catalog, bulk SQL, scoped search and multi-circle heads', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit(`CREATE TABLE items (slug text PRIMARY KEY, score int DEFAULT 1 CHECK (score > 0), label text UNIQUE);
      CREATE INDEX scores ON items(score);
      CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON items FOR EACH ROW EXECUTE FUNCTION sc_tpl_protect('slug')`);
    const full = await f.run('discover', { circle: 'family', tables: ['items'] });
    const [table] = full.circles[0].tables;
    assert.equal(table.defaults.score, '1');
    assert.equal(table.constraints.length, 2);
    assert.ok(table.constraints.every((c: any) => c.validated && c.definition));
    assert.ok(table.indexes.some((i: any) => i.name === 'scores'));
    assert.ok(!table.indexes.some((i: any) => i.name === 'items_pkey'));
    assert.deepEqual(table.triggers, [{ name: 'guard', timing: 'BEFORE', events: ['UPDATE', 'DELETE'], function: 'sc_tpl_protect', args: ['slug'] }]);
    const summary = await f.run('discover', { circle: 'family', detail: 'summary', tables: ['items'] });
    assert.ok(!('defaults' in summary.circles[0].tables[0]));
    await f.run('commit', { message: 'bulk', statements: [
      { sql: 'INSERT INTO items(slug, score) SELECT slug,score FROM unnest($1::text[], $2::int[]) AS u(slug, score)',
        params: [['red', 'green'], [1, 2]], expect_rows: 2 },
      { sql: "INSERT INTO items(slug, score) SELECT item->>'slug', (item->>'score')::int FROM jsonb_array_elements($1::jsonb) AS r(item)",
        params: ['[{"slug":"blue","score":3}]'], expect_rows: 1 },
    ] });
    const stats = await f.run('query', { sql: `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY score) AS median,
      jsonb_strip_nulls(jsonb_object_agg(slug,score)) AS scores, octet_length(sha256('x'::bytea)) AS bytes FROM items` });
    assert.deepEqual(stats.rows, [{ median: 2, scores: { red: 1, green: 2, blue: 3 }, bytes: 32 }]);
    await f.commit("CREATE VIEW v_search AS SELECT slug FROM items WHERE score=1");
    const { circle } = await f.a('/circles', 'POST', { name: 'Second', slug: 'second', template: 'starter' }, 201);
    const token = await f.a('/tokens', 'POST', { label: 'Both', scopes: ['read','write'], allowed_circle_ids: [f.circle.id, circle.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'second', message: 'seed',
      sql: "CREATE TABLE other (id int PRIMARY KEY, body text); INSERT INTO other VALUES(1,'red')" });
    const both = ['family', 'second'];
    const query = await f.call(token.token, 'query', { circles: both, sql: 'SELECT * FROM family.items' });
    assert.deepEqual(query.heads, { family: 4, second: 2 });
    await f.run('search', { query: 'red', circles: both }, 403);
    assert.equal((await f.run('search', { query: 'green' })).matches.length, 0);
    const search = await f.call(token.token, 'search', { query: 'red', circles: both });
    assert.equal(search.untrusted_content, true);
    assert.equal(search.searched_circles.length, 2);
    assert.deepEqual(search.matches.map((m: any) => m.table), ['v_search', 'other']);
    const rest = await json(await f.request('/api/search', { method: 'POST',
      headers: { authorization: 'Bearer ' + token.token, 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'red', circle: 'second' }) }));
    assert.equal(rest.matches.length, 1);
    assert.equal(rest.matches[0].table, 'other');
    await f.call(token.token, 'commit', { circle: 'second', message: 'big',
      sql: "INSERT INTO other SELECT i,repeat('red',300) FROM generate_series(2,100) AS i" });
    const response = await f.rpc(token.token, 'tools/call', { name: 'search', arguments: { query: 'red', limit: 50 } });
    const body = await response.text();
    assert.ok(Buffer.byteLength(body) <= 32768);
    const bounded = JSON.parse(body).result.structuredContent;
    assert.equal(bounded.truncated, true);
    assert.ok(bounded.matches.every((m: any) => bounded.searched_circles.includes(m.circle)));
    await f.commit(`CREATE TABLE links (id int PRIMARY KEY, slug text);
      ALTER TABLE links ADD CONSTRAINT target FOREIGN KEY (slug) REFERENCES items (slug) NOT VALID;
      CREATE TABLE wide_default (id int PRIMARY KEY, label text DEFAULT '${'x'.repeat(40000)}')`);
    const links = await f.run('discover', { circle: 'family', tables: ['links'] });
    const [fk] = links.circles[0].tables[0].constraints;
    assert.equal(fk.validated, false);
    assert.match(fk.definition, /FOREIGN KEY/);
    const wide = await f.run('discover', { circle: 'family', tables: ['wide_default'] });
    assert.equal(wide.truncated, true);
    assert.deepEqual(wide.circles[0].tables[0].columns.map((c: any) => c.name), ['id', 'label']);
  } finally {
    await pg.close();
  }
});
