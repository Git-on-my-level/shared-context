import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, file, googleEmail, setup, setupAgent } from './fixture.ts';

test('usage upserts successful calls, commits, reverts and verified bytes by agent and circle', async () => {
  const f = await setup();
  const path = '/workspaces/' + f.circle.workspace_slug + '/usage';
  const first = await f.commit('CREATE TABLE data(id int primary key); INSERT INTO data VALUES(1)');
  await f.run('history', { action: 'revert', commit_id: first.commit_id });
  await f.run('query', { sql: 'SELECT * FROM data' });
  const upload = await f.run('files', { action: 'request_upload', ...file });
  assert.equal((await f.a(path)).s3_bytes, 0);
  f.objects.set(upload.upload_url.split('/put/')[1], file.size_bytes);
  const finalize = { action: 'finalize_upload', file_id: upload.file_id };
  await f.run('files', finalize);
  await f.run('files', finalize, 409);
  await f.a('/circles/family/members');
  const report = await f.a(path);
  assert.equal(report.plan, 'free');
  assert.equal(report.monthly_ops_limit, 100000);
  assert.equal(report.storage_limit_bytes, 104857600);
  assert.equal(report.postgres_bytes, 0);
  assert.equal(report.s3_bytes, file.size_bytes);
  assert.equal(report.max_upload_bytes, 10485760);
  assert.ok(report.history_bytes > 0);
  assert.equal(report.storage_bytes, file.size_bytes + report.history_bytes);
  assert.deepEqual(report.totals_30d, { api_calls: 5, mcp_calls: 5, commits: 2, bytes_uploaded: 12 });
  assert.equal(report.monthly_ops, 10);
  assert.deepEqual(report.by_agent, [{ email: googleEmail, token_id: f.token.id, agent_label: 'Agent',
    api_calls: 0, mcp_calls: 5, commits: 2, bytes_uploaded: 12,
    last_active_day: new Date().toISOString().slice(0, 10) }]);
  const [circle] = report.by_circle;
  assert.equal(circle.circle_id, f.circle.id);
  assert.equal(circle.s3_bytes, file.size_bytes);
  assert.equal(circle.history_bytes, report.history_bytes);
  assert.equal(circle.storage_bytes, report.storage_bytes);
  assert.equal(circle.api_calls, 3);
  assert.equal(circle.mcp_calls, 5);
  assert.equal(circle.commits, 2);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM usage_daily WHERE token_id<>''").get()?.n, 1);
  f.sql.exec("UPDATE files SET status='deleted'");
  const after = await f.a(path);
  assert.equal(after.s3_bytes, 0);
  assert.equal(after.totals_30d.bytes_uploaded, file.size_bytes);
});

test('workspace aggregates span all circles but ordinary members see only authorized details', async () => {
  const f = await setup();
  const path = '/workspaces/' + f.circle.workspace_slug;
  const { circle } = await f.a(path + '/circles', 'POST', { name: 'Public' }, 201);
  const email = 'member@example.test';
  await f.a(path + '/members', 'POST', { email, role: 'member' }, 201);
  await f.a('/circles/public/members', 'POST', { email, role: 'editor' }, 201);
  const b = f.api(await f.login(email));
  await f.commit('CREATE TABLE private_data(id int primary key)');
  const token = await b('/tokens', 'POST', {
    label: 'Member agent', scopes: ['read'], allowed_circle_ids: [circle.id],
  }, 201);
  await f.call(token.token, 'query', { sql: 'SELECT 1' });
  const report = await b(path + '/usage');
  assert.equal(report.by_circle.length, 1);
  assert.equal(report.by_circle[0].slug, 'public');
  assert.equal(report.by_agent.length, 1);
  assert.equal(report.by_agent[0].email, email);
  assert.equal(report.totals_30d.commits, 1);
  assert.equal(report.totals_30d.mcp_calls, 2);
  assert.equal((await f.a(path + '/usage')).by_agent.length, 2);
});

test('daily counters use a rolling 30 UTC days and a separate calendar month', async () => {
  const f = await setup();
  const [w] = (await f.a('/workspaces')).workspaces;
  f.sql.exec('DELETE FROM usage_daily');
  const today = new Date().toISOString().slice(0, 10);
  let monthly = 0;
  for (const offset of [-40, -30, -29, 0, 1]) {
    const day = new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
    if (day <= today && day.slice(0, 7) === today.slice(0, 7)) monthly += 3;
    f.sql.prepare('INSERT INTO usage_daily(day,workspace_id,api_calls,mcp_calls) VALUES(?,?,1,2)')
      .run(day, w.id);
  }
  const report = await f.a('/workspaces/' + w.slug + '/usage');
  assert.equal(report.totals_30d.api_calls, 2);
  assert.equal(report.totals_30d.mcp_calls, 4);
  assert.equal(report.monthly_ops, monthly);
  const daily = await f.a('/workspaces/' + w.slug + '/usage/daily');
  assert.equal(daily.days.length, 30);
  assert.equal(daily.until, today);
  assert.equal(daily.days.at(-1).day, today);
  assert.equal(daily.days[0].day, daily.since);
  assert.deepEqual(daily.days[0], { day: daily.since, api_calls: 1, mcp_calls: 2, commits: 0, bytes_uploaded: 0 });
  assert.equal(daily.days.reduce((n: number, d: { mcp_calls: number }) => n + d.mcp_calls, 0), 4);
  assert.equal(daily.days.filter((d: { api_calls: number }) => d.api_calls).length, 2);
});

test('usage write failures do not affect API, MCP or committed data and log no details', async () => {
  const f = await setup();
  const warnings: unknown[][] = [];
  const warn = console.warn;
  const transaction = f.db.transaction;
  f.db.transaction = (fn, readOnly) => transaction(db => fn({
    ...db,
    query: (sql, params) => {
      if (sql.startsWith('INSERT INTO usage_daily')) throw Error('private detail');
      return db.query(sql, params);
    },
  }), readOnly);
  console.warn = (...args) => warnings.push(args);
  try {
    assert.equal((await f.a('/me')).user.id, f.user.id);
    const commit = await f.commit('CREATE TABLE data(id int primary key); INSERT INTO data VALUES(1)');
    assert.ok(commit.commit_id);
    assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM data' })).rows, [{ id: 1 }]);
    assert.equal(warnings.length, 3);
    assert.ok(!JSON.stringify(warnings).includes('private detail'));
  } finally {
    console.warn = warn;
  }
});

test('scoped token management and MCP calls charge the selected workspace, with catalog fallback', async () => {
  const f = await setup();
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Team' }, 201);
  const path = '/workspaces/' + workspace.slug;
  const { circle } = await f.a(path + '/circles', 'POST', { name: 'Team data' }, 201);
  const agent = await f.a('/tokens', 'POST', {
    label: 'Team', allowed_circle_ids: [circle.id], scopes: ['read'],
  }, 201);
  await f.rpc(agent.token, 'ping');
  await f.call(agent.token, 'query', { sql: 'SELECT 1' });
  await f.a('/tokens/' + agent.id, 'DELETE');
  const transaction = f.db.transaction;
  f.db.transaction = (fn, readOnly) => transaction(db => fn({
    ...db,
    query: (sql, params) => {
      if (sql.includes('pg_total_relation_size')) throw Error('Unavailable');
      return db.query(sql, params);
    },
  }), readOnly);
  const report = await f.a(path + '/usage');
  assert.equal(report.postgres_bytes, 0);
  assert.equal(report.by_circle[0].api_calls, 3);
  assert.equal(report.by_circle[0].mcp_calls, 2);
  assert.equal(report.by_agent[0].token_id, agent.id);
  assert.equal((await f.a('/workspaces/' + f.circle.workspace_slug + '/usage')).totals_30d.mcp_calls, 0);
});

test('migration 023 backfills history, preserves custom limits and tracks changes transactionally', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE ROLE shared_context_sql_exec;
      CREATE TABLE workspaces(plan text DEFAULT 'free', plan_source text DEFAULT 'default',
        monthly_ops_limit bigint DEFAULT 100000, storage_limit_bytes bigint DEFAULT 536870912);
      INSERT INTO workspaces VALUES ('free','default',100000,536870912),('free','comp',100000,536870912),
        ('free','default',100001,536870912),('free','default',100000,123);
      CREATE TABLE circles(id uuid PRIMARY KEY);
      CREATE TABLE commits(circle_id uuid, message text);
      CREATE TABLE commit_changes(circle_id uuid, diff jsonb);
      INSERT INTO circles VALUES (gen_random_uuid()), (gen_random_uuid());
      INSERT INTO commits SELECT id, 'original' FROM circles;
      INSERT INTO commit_changes SELECT id, '{"x":1}' FROM circles;
    `);
    const migration = readFileSync('migrations/023_billing_tiers_and_history_storage.sql', 'utf8');
    await pg.exec(migration);
    await pg.exec('UPDATE circles SET history_bytes=0');
    await pg.exec(migration);
    await pg.exec('INSERT INTO workspaces DEFAULT VALUES');
    const limits = await pg.query<{ storage_limit_bytes: number }>('SELECT storage_limit_bytes FROM workspaces ORDER BY storage_limit_bytes');
    assert.deepEqual(limits.rows.map(r => r.storage_limit_bytes), [123,104857600,104857600,536870912,536870912]);
    const check = async () => {
      const rows = await pg.query<{ history_bytes: number; expected: number }>(`
        SELECT c.history_bytes, coalesce(a.bytes,0) + coalesce(b.bytes,0) AS expected
        FROM circles c
        LEFT JOIN (SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM commits t GROUP BY circle_id) a ON a.circle_id=c.id
        LEFT JOIN (SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM commit_changes t GROUP BY circle_id) b ON b.circle_id=c.id`);
      for (const row of rows.rows) assert.equal(row.history_bytes, row.expected);
    };
    await check();
    await pg.exec(`INSERT INTO commits SELECT id, 'added' FROM circles LIMIT 1;
      UPDATE commits SET message = repeat('ab',100);
      INSERT INTO commit_changes SELECT id, '{"x":2}' FROM circles LIMIT 1;`);
    await check();
    await pg.exec(`UPDATE commits SET circle_id=(SELECT id FROM circles ORDER BY id LIMIT 1);
      UPDATE commit_changes SET circle_id=(SELECT id FROM circles ORDER BY id DESC LIMIT 1);`);
    await check();
    await pg.exec('BEGIN; DELETE FROM commits; ROLLBACK; DELETE FROM commit_changes;');
    await check();
    await pg.exec('INSERT INTO commit_changes SELECT id, null FROM circles; TRUNCATE commits');
    await check();
    await pg.exec('TRUNCATE commit_changes');
    await check();
    await pg.exec('UPDATE circles SET history_bytes=42');
    await pg.exec(migration);
    await check();
  } finally {
    await pg.close();
  }
});

test('real commit and audit rows contribute to usage after finalization in PGlite', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await pg.exec(`CREATE TABLE circle_updates(id uuid);
      CREATE FUNCTION count_circle_updates() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO circle_updates VALUES (NEW.id); RETURN NULL; END $$;
      CREATE TRIGGER count_updates AFTER UPDATE ON circles FOR EACH ROW EXECUTE FUNCTION count_circle_updates();`);
    await f.commit("CREATE TABLE records(id int primary key, note text); INSERT INTO records SELECT i, 'hello' FROM generate_series(1,500) i");
    assert.equal((await pg.query('SELECT id FROM circle_updates')).rows.length, 1);
    const report = await f.a('/workspaces/' + f.circle.workspace_slug + '/usage');
    const { rows } = await pg.query<{ bytes: number }>(`SELECT
      (SELECT sum(pg_column_size(t)) FROM commits t) + (SELECT sum(pg_column_size(t)) FROM commit_changes t) AS bytes`);
    assert.ok(report.postgres_bytes > 0);
    assert.equal(report.history_bytes, Number(rows[0].bytes));
    assert.equal(report.storage_bytes, report.postgres_bytes + report.history_bytes);
    const radar = await f.a('/workspaces/' + f.circle.workspace_slug + '/radar');
    assert.equal(radar.totals.history_bytes, report.history_bytes);
    assert.equal(radar.totals.bytes, report.storage_bytes);
  } finally {
    await pg.close();
  }
});
