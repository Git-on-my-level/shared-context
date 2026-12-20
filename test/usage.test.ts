import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { file, googleEmail, setup } from './fixture.ts';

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
  assert.equal(report.storage_limit_bytes, 536870912);
  assert.equal(report.postgres_bytes, 0);
  assert.equal(report.s3_bytes, file.size_bytes);
  assert.equal(report.storage_bytes, file.size_bytes);
  assert.deepEqual(report.totals_30d, { api_calls: 5, mcp_calls: 5, commits: 2, bytes_uploaded: 12 });
  assert.equal(report.monthly_ops, 10);
  assert.deepEqual(report.by_agent, [{ email: googleEmail, token_id: f.token.id, agent_label: 'Agent',
    api_calls: 0, mcp_calls: 5, commits: 2, bytes_uploaded: 12,
    last_active_day: new Date().toISOString().slice(0, 10) }]);
  const [circle] = report.by_circle;
  assert.equal(circle.circle_id, f.circle.id);
  assert.equal(circle.s3_bytes, file.size_bytes);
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
