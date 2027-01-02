import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { openPglite } from '../dev/pglite.ts';
import { postgres } from '../src/postgres.ts';
import { appFixture, file, json, setup, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

test('both preambles enforce local settings in one simple query or two single statements', async () => {
  const pg = await PGlite.create();
  try {
    // PGlite rejects setting standard_conforming_strings=off, so check the explicit reset as well.
    await pg.exec('SET search_path = pg_catalog');
    for (const simpleQuery of [false, true]) {
      const calls: string[] = [];
      const db = postgres(() => ({
        async connect() {},
        async end() {},
        async query(sql, params) {
          calls.push(sql);
          if (simpleQuery && sql.startsWith('BEGIN')) {
            assert.equal(params, undefined);
            const results = await pg.exec(sql);
            assert.equal(results.length, 3);
            return { rows: [] };
          }
          return pg.query<Record<string, unknown>>(sql, params);
        },
      }), { simpleQuery });
      for (const readOnly of [true, false]) {
        calls.length = 0;
        await db.transaction(async store => {
          assert.equal(calls.length, simpleQuery ? 1 : 2);
          assert.match(calls.at(-1)!, /standard_conforming_strings(?: = on|','on',true)/);
          const [settings] = await store.query(`SELECT current_setting('search_path') AS path,
            current_setting('standard_conforming_strings') AS strings, current_setting('transaction_read_only') AS ro`);
          assert.deepEqual(settings, { path: 'public', strings: 'on', ro: readOnly ? 'on' : 'off' });
        }, readOnly);
        assert.deepEqual((await pg.query(`SELECT current_setting('search_path') AS path,
          current_setting('standard_conforming_strings') AS strings`)).rows, [{ path: 'pg_catalog', strings: 'on' }]);
      }
    }
  } finally {
    await pg.close();
  }
});

test('one background transaction batches table counters and skips hot token updates', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE a(id int PRIMARY KEY); CREATE TABLE b(id int PRIMARY KEY)');
  const query = () => f.run('query', { sql: 'SELECT a.id FROM a JOIN b ON a.id=b.id' });
  for (const stale of [true, false]) {
    if (stale) f.sql.exec('UPDATE agent_tokens SET last_used_at=NULL');
    f.calls.length = 0;
    await query();
    assert.deepEqual(f.calls.filter(s => s.startsWith('BEGIN')), ['BEGIN TRANSACTION READ ONLY', 'BEGIN']);
    assert.equal(f.calls.filter(s => s.startsWith('INSERT INTO usage_daily')).length, 1);
    const bulk = f.calls.filter(s => s.startsWith('INSERT INTO table_activity_daily'));
    assert.equal(bulk.length, 1);
    assert.match(bulk[0], /VALUES \(\$1,\$2,\$3,\$4,\$5\),\(\$1,\$6,\$7,\$8,\$9\)/);
    const seen = f.calls.filter(s => s.startsWith('UPDATE agent_tokens SET last_used_at'));
    assert.equal(seen.length, stale ? 1 : 0);
    if (stale) assert.ok(f.calls.indexOf(seen[0]) > f.calls.indexOf('COMMIT'));
  }
  assert.deepEqual(f.sql.prepare('SELECT table_name,reads FROM table_activity_daily ORDER BY 1').all()
    .map(row => [row.table_name, row.reads]), [['a', 2], ['b', 2]]);
  f.calls.length = 0;
  await f.commit('INSERT INTO a VALUES (1)');
  assert.ok(!f.calls.some(s => s.startsWith('UPDATE agent_tokens SET last_used_at')));
  assert.ok(f.calls.some(s => s.includes('FROM agent_tokens JOIN users') && s.endsWith('FOR SHARE OF agent_tokens')));
  await f.run('webhooks', { action: 'create', url: 'https://hooks.example.com/seen' });
  assert.ok(f.calls.some(s => s.includes('FROM agent_tokens JOIN users') && s.endsWith('FOR UPDATE OF agent_tokens')));
});

test('Postgres accepts the read-only MCP handlers and keeps mutations writable', { timeout: 60_000 }, async () => {
  const { database, pg } = await openPglite();
  try {
    const modes: boolean[] = [];
    const f = await setupAgent(appFixture({
      transaction(fn, options = false) {
        modes.push(typeof options === 'boolean' ? options : !!options.readOnly);
        return database.transaction(fn, options);
      },
    }));
    async function checkMode(readOnly: boolean, run: () => Promise<unknown>) {
      modes.length = 0;
      await run();
      assert.deepEqual(modes, [readOnly, false]);
    }
    for (const method of ['initialize', 'ping', 'tools/list'])
      await checkMode(true, async () => assert.ok((await json(await f.rpc(f.token.token, method))).result));
    const upload = await f.run('files', { action: 'request_upload', ...file });
    f.objects.set(upload.upload_url.split('/put/')[1], file.size_bytes);
    await f.run('files', { action: 'finalize_upload', file_id: upload.file_id });
    await f.commit('CREATE TABLE notes(id int PRIMARY KEY)');
    const { commit_id } = await f.commit('INSERT INTO notes VALUES (1)');
    for (const [tool, args] of [
      ['discover', { detail: 'full' }], ['query', { sql: 'SELECT * FROM notes' }],
      ['history', { action: 'log' }], ['history', { action: 'diff', commit_id }],
      ['history', { action: 'blame', table: 'notes', pk: { id: 1 } }], ['history', { action: 'trash' }],
      ['files', { action: 'get_download_url', file_id: upload.file_id }],
      ['proposals', { action: 'list' }], ['projections', { action: 'list' }], ['webhooks', { action: 'list' }],
    ] as const) await checkMode(true, () => f.run(tool, args));
    await checkMode(false, () => f.run('files', { action: 'list' }));
    await checkMode(false, () => f.run('history', { action: 'revert', commit_id }));
    await checkMode(false, () => f.run('history', { action: 'purge_trash' }));
    await checkMode(false, () => f.commit('INSERT INTO notes VALUES (2)'));
  } finally {
    await pg.close();
  }
});

test('Postgres debounces both auth paths and isolates all three background writes', { timeout: 60_000 }, async () => {
  const { database, pg } = await openPglite();
  const warn = console.warn;
  try {
    const f = await setupAgent(appFixture(database));
    type SeenRow = { last_host: string | null; last_client: string | null; used: boolean; version: string };
    const token = async () => (await pg.query<SeenRow>(`SELECT last_host,last_client,last_used_at IS NOT NULL AS used,
      xmin::text AS version FROM agent_tokens`)).rows[0];
    const initialize = (client: string) => f.rpc(f.token.token, 'initialize', { clientInfo: { name: client } }, 1,
      { 'x-agent-host': 'home' });
    await initialize('first');
    const first = await token();
    assert.deepEqual(first, { last_host: 'home', last_client: 'first', used: true, version: first.version });
    await initialize('first');
    await f.run('discover');
    await f.commit('CREATE TABLE a(id int PRIMARY KEY); CREATE TABLE b(id int PRIMARY KEY)');
    assert.deepEqual(await token(), first);
    await initialize('second');
    assert.equal((await token()).last_client, 'second');
    await f.call(f.token.token, 'commit', { sql: 'INSERT INTO a VALUES (1)', message: 'Insert' }, 200,
      { 'x-agent-host': 'office' });
    assert.equal((await token()).last_host, 'office');
    assert.equal((await token()).last_client, 'second');
    const query = () => f.run('query', { sql: 'SELECT a.id FROM a JOIN b ON a.id=b.id' });
    for (const run of [query, () => f.commit('INSERT INTO b VALUES (1)')]) {
      await pg.exec("UPDATE agent_tokens SET last_used_at=now()-interval '6 minutes'");
      const stale = await token();
      await run();
      assert.notEqual((await token()).version, stale.version);
    }

    const warnings: unknown[][] = [];
    console.warn = (...args) => warnings.push(args);
    const counts = async () => (await pg.query(`SELECT
      (SELECT sum(mcp_calls)::int FROM usage_daily) AS calls,
      (SELECT sum(reads)::int FROM table_activity_daily) AS reads`)).rows[0] as { calls: number; reads: number };
    const before = await counts();
    await pg.exec('ALTER TABLE usage_daily RENAME TO unavailable; UPDATE agent_tokens SET last_used_at=NULL');
    await query();
    await pg.exec('ALTER TABLE unavailable RENAME TO usage_daily');
    assert.equal((await token()).used, true);
    assert.deepEqual(await counts(), { calls: before.calls, reads: before.reads + 2 });
    await pg.exec('ALTER TABLE table_activity_daily RENAME TO unavailable; UPDATE agent_tokens SET last_used_at=NULL');
    await query();
    await pg.exec('ALTER TABLE unavailable RENAME TO table_activity_daily');
    assert.equal((await token()).used, true);
    assert.deepEqual(await counts(), { calls: before.calls + 1, reads: before.reads + 2 });
    await pg.exec('UPDATE agent_tokens SET last_used_at=NULL; ALTER TABLE agent_tokens ADD CHECK (last_used_at IS NULL)');
    await query();
    assert.equal((await token()).used, false);
    assert.deepEqual(await counts(), { calls: before.calls + 2, reads: before.reads + 4 });
    assert.deepEqual(warnings, [['Usage recording failed'], ['Table activity recording failed'], ['Token activity recording failed']]);
  } finally {
    console.warn = warn;
    await pg.close();
  }
});

test('aggregate transaction deadline rolls back earlier SQL, blocks late queries and accepts an override', async () => {
  const { database, pg } = await openPglite();
  try {
    await pg.exec('CREATE TABLE deadline_test (id int)');
    let resume!: () => void;
    const pause = new Promise<void>(resolve => { resume = resolve; });
    let late!: Promise<unknown>;
    await assert.rejects(database.transaction(async ({ query }) => {
      await query('INSERT INTO deadline_test VALUES (1)');
      await query('INSERT INTO deadline_test VALUES (2)');
      late = pause.then(() => query('INSERT INTO deadline_test VALUES (3)'));
      await late;
    }, { deadlineMs: 150 }), { status: 504, details: { code: 'transaction_timeout', retryable: true } });
    resume();
    await assert.rejects(late, /deadline exceeded/);
    assert.deepEqual((await pg.query('SELECT * FROM deadline_test')).rows, []);
    await database.transaction(async ({ query }) => {
      await query('INSERT INTO deadline_test VALUES (4)');
      await new Promise(resolve => setTimeout(resolve, 160));
      await query('INSERT INTO deadline_test VALUES (5)');
    }, { deadlineMs: 30_000 });
    assert.deepEqual((await pg.query('SELECT * FROM deadline_test ORDER BY id')).rows, [{ id: 4 }, { id: 5 }]);
  } finally {
    await pg.close();
  }
});
