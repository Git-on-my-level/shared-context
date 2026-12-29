import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { issue } from '../src/auth.ts';
import { context } from '../src/context.ts';
import { read, write } from '../src/engine.ts';
import { tokenInput, type Database, type Principal, type User } from '../src/model.ts';
import type { Storage } from '../src/s3.ts';
import { guardCommit, guardQuery } from '../src/sql-guard.ts';
import { json, setup } from './fixture.ts';

const identity =
  "SELECT current_setting('app.agent_name', true) AS agent_name, current_setting('app.token_id', true) AS token_id, current_setting('app.actor_type', true) AS actor_type";
const s3 = {} as Storage;

test('guard allows only the literal identity settings in current_setting', async () => {
  const plan = guardCommit(`CREATE TABLE IF NOT EXISTS tasks (id int PRIMARY KEY,
      claimed_by text DEFAULT current_setting('app.agent_name', true),
      token_id text DEFAULT current_setting('app.token_id'),
      actor text NOT NULL DEFAULT current_setting('app.actor_type', false));
    ALTER TABLE tasks ADD COLUMN by_name text DEFAULT current_setting('app.agent_name', true);
    INSERT INTO tasks (id, claimed_by) VALUES (1, current_setting('app.agent_name', true));
    UPDATE tasks SET claimed_by = current_setting('app.agent_name', true) WHERE claimed_by IS DISTINCT FROM current_setting('app.agent_name', true);
    DELETE FROM tasks WHERE token_id = current_setting('app.token_id', true);
    CREATE VIEW mine AS SELECT * FROM tasks WHERE claimed_by = current_setting('app.agent_name', true)`);
  assert.equal(plan.length, 6);
  assert.equal(plan[0].table, 'tasks');
  assert.ok(plan[0].sql.includes("DEFAULT current_setting ( 'app.agent_name' , true )"));
  guardQuery(identity);
  guardQuery("SELECT * FROM tasks WHERE claimed_by = current_setting('app.agent_name', true) AND actor = current_setting('app.actor_type')");

  for (const sql of [
    "SELECT current_setting('app.read_ids', true)",
    "SELECT current_setting('app.read_ids')",
    "SELECT current_setting('app.circle_id', true)",
    "SELECT current_setting('app.commit_id', true)",
    "SELECT current_setting('data_directory', true)",
    "SELECT current_setting('ssl')",
    "SELECT current_setting('search_path', true)",
    "SELECT current_setting('APP.AGENT_NAME', true)",
    "SELECT current_setting('app.agent_name ', true)",
    "SELECT current_setting(E'app.read_ids', true)",
    "SELECT current_setting('app.' || 'read_ids', true)",
    "SELECT current_setting('app.agent_name' || '', true)",
    "SELECT current_setting(name, true) FROM t",
    "SELECT current_setting(col, true) FROM t",
    "SELECT current_setting($1, true)",
    "SELECT current_setting('app.agent_name', $1)",
    "SELECT current_setting('app.agent_name', true, 1)",
    "SELECT current_setting(('app.agent_name'), true)",
    "SELECT current_setting(lower('APP.AGENT_NAME'), true)",
    "SELECT current_setting()",
    `SELECT "current_setting"('app.agent_name', true)`,
    "SELECT t.current_setting('app.agent_name', true) FROM t",
    "SELECT pg_catalog.current_setting('app.read_ids', true)",
    "SELECT set_config('app.agent_name', 'mallory', true)",
    `SELECT "set_config"('app.agent_name', 'mallory', true)`,
    "SELECT * FROM pg_settings",
  ])
    assert.throws(() => guardQuery(sql), sql);
  for (const sql of [
    "CREATE TABLE t (id int PRIMARY KEY, x text DEFAULT current_setting('app.read_ids', true))",
    "CREATE TABLE t (id int PRIMARY KEY, x text DEFAULT current_setting('data_directory', true))",
    "INSERT INTO t (id, x) VALUES (1, current_setting(x, true))",
    "INSERT INTO t (id, x) SELECT 1, set_config('app.agent_name', 'mallory', true)",
    "UPDATE t SET x = set_config('app.agent_name', 'mallory', true)",
    "SET LOCAL app.agent_name = 'mallory'",
    "SET app.agent_name TO 'mallory'",
    "RESET app.agent_name",
    "ALTER ROLE r SET app.agent_name = 'mallory'",
    "CREATE VIEW v AS SELECT current_setting('app.write_id', true)",
  ])
    assert.throws(() => guardCommit(sql), sql);
});

async function circleFor(db: Database, user: User, slug: string) {
  return db.transaction(async (s) => {
    const circles = await s.memberships({ user });
    return circles.find((c) => c.slug === slug)!;
  });
}

test('PGlite: each token and human session gets its own unforgeable identity in SQL', async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, 'https://hub.test');
    const { owner, member, alpha, beta } = await database.transaction(async (s) => {
      const [{ id }] = await s.query<{ id: string }>("SELECT id FROM circles WHERE slug='family'");
      const users = await s.query<{ id: string; email: string }>('SELECT id,email FROM users ORDER BY email');
      const owner = (await s.user(users.find((u) => u.email === 'owner@dev.local')!.id))!;
      const member = (await s.user(users.find((u) => u.email === 'member@dev.local')!.id))!;
      const grant = (label: string, user: User) =>
        issue(s, { user }, tokenInput.parse({ label, scopes: ['read', 'write'], allowed_circle_ids: [id] }));
      return { owner, member, alpha: await grant('Alpha bot', owner), beta: await grant('Beta bot', member) };
    });
    const agent = (user: User, token: typeof alpha): Principal => ({ user, agent: token });
    const hub = (p: Principal, fn: (h: Awaited<ReturnType<typeof context>>) => Promise<unknown>, label?: string) =>
      database.transaction(async (s) => fn(await context(s, p, s3, {}, label)));

    const family = await circleFor(database, owner, 'family');
    const change = (user: User, sql: string) =>
      database.transaction(s => write(s.query, family, { user }, { circle: 'family', message: 'Directory change', sql }));
    await change(owner, `
      CREATE TABLE directory (name text PRIMARY KEY, tokens text[]);
      CREATE TABLE posts (id text PRIMARY KEY, author text, actor text);
      CREATE TRIGGER stamp BEFORE INSERT OR UPDATE ON posts FOR EACH ROW EXECUTE FUNCTION
        sc_tpl_stamp_actor('actor','author','directory','name','tokens')
    `);
    await change(member, "INSERT INTO directory VALUES ('free',NULL),('empty',ARRAY[]::text[])");
    await assert.rejects(change(member, "INSERT INTO directory VALUES ('bound',ARRAY['other'])"), /Only admins/);
    await assert.rejects(change(member, 'DROP TRIGGER stamp ON posts'), /Only circle owners/);
    await change(owner, "UPDATE directory SET tokens=ARRAY['other'] WHERE name='free'");
    await change(owner, 'DROP TRIGGER stamp ON posts');

    // The agent creates the table; the column default stamps the gateway's name for the token.
    await hub(agent(owner, alpha), (h) =>
      h.commit({
        circle: 'family',
        message: 'Claims table',
        sql: "CREATE TABLE claims (id int PRIMARY KEY, claimed_by text NOT NULL DEFAULT current_setting('app.agent_name', true), token_id text DEFAULT current_setting('app.token_id', true), actor_type text DEFAULT current_setting('app.actor_type', true)); INSERT INTO claims (id) VALUES (1)",
      }),
    );
    // A self-reported agent_label and the X-Agent-Label header never change the SQL identity.
    await hub(
      agent(member, beta),
      (h) => h.commit({ circle: 'family', message: 'Claim 2', sql: 'INSERT INTO claims (id) VALUES (2)', agent_label: 'Alpha bot' }),
      'Alpha bot',
    );
    await database.transaction((s) =>
      write(s.query, family, { user: owner }, { message: 'Human claim', sql: 'INSERT INTO claims (id) VALUES (3)' }),
    );

    const rows = (await hub(agent(owner, alpha), (h) =>
      h.query({ circle: 'family', sql: 'SELECT id, claimed_by, token_id, actor_type FROM claims ORDER BY id' }),
    )) as { rows: unknown[] };
    assert.deepEqual(rows.rows, [
      { id: 1, claimed_by: 'Alpha bot', token_id: alpha.id, actor_type: 'agent' },
      { id: 2, claimed_by: 'Beta bot', token_id: beta.id, actor_type: 'agent' },
      { id: 3, claimed_by: 'owner@dev.local', token_id: '', actor_type: 'human' },
    ]);
    assert.notEqual(alpha.id, beta.id);

    // Reads see the caller's own identity, for single-circle, cross-circle and human reads.
    for (const [p, expected] of [
      [agent(owner, alpha), { agent_name: 'Alpha bot', token_id: alpha.id, actor_type: 'agent' }],
      [agent(member, beta), { agent_name: 'Beta bot', token_id: beta.id, actor_type: 'agent' }],
    ] as const) {
      const r = (await hub(p, (h) => h.query({ circle: 'family', sql: identity }))) as { rows: unknown[] };
      assert.deepEqual(r.rows, [expected]);
      const multi = (await hub(p, (h) => h.query({ circles: ['family'], sql: identity }))) as { rows: unknown[] };
      assert.deepEqual(multi.rows, [expected]);
      const mine = (await hub(p, (h) =>
        h.query({ circle: 'family', sql: "SELECT id FROM claims WHERE claimed_by = current_setting('app.agent_name', true)" }),
      )) as { rows: unknown[] };
      assert.equal(mine.rows.length, 1);
    }
    const human = await database.transaction((s) => read(s.query, { user: member }, [family], false, identity), true);
    assert.deepEqual(human.rows, [{ agent_name: 'member@dev.local', token_id: '', actor_type: 'human' }]);

    const actorSettings = "SELECT current_setting('ctx.actor') AS actor, current_setting('ctx.actor_label') AS label";
    const humanActor = await database.transaction((s) => read(s.query, { user: member }, [family], false, actorSettings), true);
    assert.deepEqual(humanActor.rows, [{ actor: 'user:' + member.id, label: member.email }]);
    const tokenActor = await database.transaction((s) => read(s.query, agent(owner, alpha), [family], false, actorSettings), true);
    assert.deepEqual(tokenActor.rows, [{ actor: 'agent:' + alpha.id, label: alpha.label }]);

    // Forgery attempts are rejected before reaching Postgres, and the identity never leaks across transactions.
    for (const sql of [
      "INSERT INTO claims (id) SELECT 4 WHERE set_config('app.agent_name','Beta bot',true) IS NOT NULL",
      "SET LOCAL app.agent_name = 'Beta bot'",
      "INSERT INTO claims (id, claimed_by) VALUES (4, current_setting('app.read_ids', true))",
    ])
      await assert.rejects(hub(agent(owner, alpha), (h) => h.commit({ circle: 'family', message: 'Forge', sql })), sql);
    await assert.rejects(
      hub(agent(owner, alpha), (h) => h.query({ circle: 'family', sql: "SELECT current_setting('app.read_ids', true)" })),
    );
    const outside = await pg.query<{ v: string | null }>("SELECT current_setting('app.agent_name', true) AS v");
    assert.ok(!outside.rows[0].v, 'identity is transaction-local');
  } finally {
    await pg.close();
  }
});

test('SQLite fixture over MCP mirrors identity settings for offline tests', async () => {
  const f = await setup();
  await f.commit(
    "CREATE TABLE claims (id int PRIMARY KEY, claimed_by text DEFAULT current_setting('app.agent_name', true)); INSERT INTO claims (id) VALUES (1)",
  );
  const rows = await f.run('query', { sql: 'SELECT id, claimed_by FROM claims' });
  assert.deepEqual(rows.rows, [{ id: 1, claimed_by: 'Agent' }]);
  const me = await f.run('query', { sql: identity });
  assert.deepEqual(me.rows, [{ agent_name: 'Agent', token_id: f.token.id, actor_type: 'agent' }]);
  await f.run('query', { sql: "SELECT current_setting('app.read_ids', true)" }, 400);
  await f.commit("INSERT INTO claims (id, claimed_by) VALUES (2, set_config('app.agent_name','x',true))", 'Forge', 400);
});

test('renaming changes the display name while the SQL token identity stays stable', async () => {
  const f = await setup();
  await f.a('/tokens/' + f.token.id, 'PATCH', { label: 'Renamed agent' });
  const me = await f.run('query', { sql: identity });
  assert.deepEqual(me.rows, [{ agent_name: 'Renamed agent', token_id: f.token.id, actor_type: 'agent' }]);
  const args = { sql: 'CREATE TABLE claims (id int PRIMARY KEY)', message: 'Create claims' };
  for (const agent_label of ['agent@host', 'agent\nname']) {
    const invalid = await f.run('commit', { ...args, agent_label }, 400);
    assert.match(invalid.error, /^agent_label:/);
  }
  const header = await json(await f.request('/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + f.token.token,
      'content-type': 'application/json',
      'x-agent-label': 'agent@host',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'commit', arguments: args } }),
  }));
  assert.equal(header.result.structuredContent.status, 400);
  assert.match(header.result.structuredContent.error, /^agent_label:/);
  assert.ok((await f.run('commit', { ...args, agent_label: '  worker  ' })).commit_id);
});
