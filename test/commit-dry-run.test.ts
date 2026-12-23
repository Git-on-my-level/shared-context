import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

test('commit dry run executes DDL and row writes and rolls back the entire batch', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const initial = await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
    await f.run('webhooks', {
      action: 'create', url: 'https://receiver.example.com/preview', ignore_self: false,
    });
    const count = async () => (await pg.query<{ n: string }>('SELECT count(*) AS n FROM commit_changes')).rows[0].n;
    const temporarySequence = async () => (await pg.query<{ last_value: string }>(
      'SELECT last_value FROM public.sc_commit_seq_tmp',
    )).rows[0].last_value;
    const usage = (await pg.query('SELECT * FROM usage_daily ORDER BY token_id,circle_id')).rows;
    const audited = await count();
    const before = await temporarySequence();
    const preview = await f.run('commit', {
      message: 'Preview batch', expected_head: initial.head, dry_run: true,
      sql: 'CREATE TABLE extra(id int PRIMARY KEY); INSERT INTO extra VALUES (1), (2); ' +
        'INSERT INTO items VALUES (3) RETURNING id; DELETE FROM extra WHERE id=99',
    });
    assert.deepEqual(preview, {
      dry_run: true, would_commit: true, head: initial.head,
      statements: [0, 2, 1, 0].map((row_count, statement) => ({ statement, row_count })),
      schema_changes: [{ statement: 0, table: 'extra' }],
    });
    assert.deepEqual((await pg.query('SELECT * FROM usage_daily ORDER BY token_id,circle_id')).rows, usage);
    assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM items' })).rows, []);
    await f.run('query', { sql: 'SELECT * FROM extra' }, 400);
    assert.equal(await count(), audited);
    assert.equal(f.deliveries.length, 0);
    assert.equal((await f.run('discover')).circles[0].head, initial.head);
    assert.equal((await f.run('history', { action: 'log' })).commits.length, 1);
    assert.equal(BigInt(await temporarySequence()), BigInt(before) - 1n);
    const next = await f.commit('INSERT INTO items VALUES (3)');
    assert.equal(next.head, initial.head + 1);
    assert.equal(next.parent_commit_id, initial.commit_id);
    assert.notEqual(next.commit_id, initial.commit_id);
    assert.deepEqual((await f.run('changes', { since_head: initial.head })).commits.map(
      ({ commit_id, head }: { commit_id: string; head: number }) => ({ commit_id, head }),
    ), [{ commit_id: next.commit_id, head: next.head }]);
  } finally {
    await pg.close();
  }
});

test('commit dry run reports a skipped batch just like the real commit', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const initial = await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
    for (const sql of ['DELETE FROM items WHERE id=1 RETURNING id', 'CREATE TABLE IF NOT EXISTS items(id int PRIMARY KEY)']) {
      const args = { message: 'No changes', sql, expected_head: initial.head };
      const real = await f.run('commit', args);
      assert.equal(real.commit_id, null);
      assert.equal(real.skipped, true);
      assert.equal(real.head, initial.head);
      assert.deepEqual(await f.run('commit', { ...args, dry_run: true }), {
        dry_run: true, would_commit: false, skipped: real.skipped, head: real.head,
        statements: [{ statement: 0, row_count: 0 }], schema_changes: [],
      });
    }
  } finally {
    await pg.close();
  }
});

test('commit dry run reports SQL, head, guard, and DDL permission errors', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const initial = await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
    const preview = (sql: string, status: number, expected_head = initial.head) =>
      f.run('commit', { message: 'Preview batch', sql, dry_run: true, expected_head }, status);
    const duplicate = await preview('INSERT INTO items VALUES (1); INSERT INTO items VALUES (1)', 409);
    assert.deepEqual([duplicate.code, duplicate.sqlstate, duplicate.statement, duplicate.rolled_back],
      ['constraint_violation', '23505', 1, true]);
    assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM items' })).rows, []);
    assert.equal((await preview('INSERT INTO items VALUES (1); SELECT 1', 400)).statement, 1);
    const stale = await preview('SELECT 1', 409, initial.head - 1);
    assert.deepEqual([stale.code, stale.head], ['head_conflict', initial.head]);
    await f.a('/circles/family', 'PATCH', { allow_agent_ddl: false });
    const locked = await preview('INSERT INTO items VALUES (1); CREATE TABLE extra(id int PRIMARY KEY)', 403);
    assert.deepEqual([locked.allow_agent_ddl, locked.statement], [false, 1]);
    assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM items' })).rows, []);
    assert.equal((await f.run('discover')).circles[0].head, initial.head);
  } finally {
    await pg.close();
  }
});

test('commit dry run leaves existing sequence-backed defaults untouched', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const initial = await f.commit('CREATE TABLE items(id serial PRIMARY KEY, note text)');
    const [{ schema_name }] = (await pg.query<{ schema_name: string }>('SELECT schema_name FROM circles')).rows;
    const before = (await pg.query(`SELECT last_value, is_called FROM "${schema_name}".items_id_seq`)).rows;
    const preview = await f.run('commit', {
      message: 'Preview sequence', sql: "INSERT INTO items(note) VALUES ('check')", dry_run: true,
    }, 400);
    assert.equal(preview.code, 'dry_run_sequence', JSON.stringify(preview));
    assert.deepEqual((await pg.query(`SELECT last_value, is_called FROM "${schema_name}".items_id_seq`)).rows, before);
    assert.equal((await f.run('discover')).circles[0].head, initial.head);
  } finally {
    await pg.close();
  }
});
