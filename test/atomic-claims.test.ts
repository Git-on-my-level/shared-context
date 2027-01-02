// Atomic multi-agent claiming: RETURNING on row changes, FOR UPDATE SKIP LOCKED subqueries in
// commit, bounded RETURNING output, and expected_head semantics. Guard rules are checked directly;
// everything else runs through the real MCP endpoint against real Postgres (PGlite).
import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { devStorage } from '../dev/storage.ts';
import { createApp } from '../src/app.ts';
import { issue, type Env } from '../src/auth.ts';
import { RETURNING_ROWS, write } from '../src/engine.ts';
import { Problem, tokenInput, type Circle, type Principal, type Query } from '../src/model.ts';
import { guardCommit, guardQuery } from '../src/sql-guard.ts';
import { test } from './runner.ts';

const origin = 'https://hub.test';
const claim =
  'UPDATE tasks SET claimed_by=$1 WHERE id=(SELECT id FROM tasks WHERE claimed_by IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,claimed_by';

test('guard allows RETURNING and row-lock subqueries only in commit row changes', async () => {
  const plan = guardCommit(`INSERT INTO tasks (id,title) VALUES (1,'a') RETURNING *;
    INSERT INTO tasks (id,title) VALUES (1,'b') ON CONFLICT (id) DO UPDATE SET title=excluded.title RETURNING id, tasks.title AS t;
    UPDATE tasks SET claimed_by='x' WHERE id=1 AND claimed_by IS NULL RETURNING id, upper(title), jsonb_build_object('id', id);
    DELETE FROM tasks WHERE id=1 RETURNING tasks.*;
    ${claim};
    UPDATE tasks AS t SET claimed_by='y' WHERE t.id IN (SELECT id FROM tasks WHERE claimed_by IS NULL LIMIT 2 FOR NO KEY UPDATE SKIP LOCKED) RETURNING t.id;
    DELETE FROM tasks WHERE id=(SELECT id FROM tasks ORDER BY id LIMIT 1 FOR UPDATE NOWAIT);
    UPDATE tasks SET title='z' WHERE id IN (SELECT id FROM tasks FOR SHARE SKIP LOCKED)`);
  assert.deepEqual(
    plan.map((s) => s.returning),
    [true, true, true, true, true, true, false, false],
  );
  assert.ok(plan.every((s) => s.table === 'tasks' && !s.ddl));
  for (const sql of [
    'CREATE TABLE t (id int PRIMARY KEY) RETURNING id',
    'UPDATE t SET a=1 RETURNING a RETURNING a',
    'UPDATE t SET a=(SELECT 1 RETURNING 1)',
    'INSERT INTO t SELECT * FROM (DELETE FROM t RETURNING *) x',
    'WITH x AS (DELETE FROM t RETURNING *) INSERT INTO t SELECT * FROM x',
    'UPDATE t SET a=1 "returning" a',
    'UPDATE t SET a=1 RETURNING pg_sleep(1)',
    "UPDATE t SET a=1 RETURNING set_config('role','x',true)",
    'UPDATE t SET a=1 RETURNING version()',
    'UPDATE t SET a=1 RETURNING current_user',
    'UPDATE t SET a=1 RETURNING (SELECT email FROM public.users LIMIT 1)',
    'UPDATE t SET a=1 RETURNING (SELECT relname FROM pg_class LIMIT 1)',
    'DELETE FROM t RETURNING (SELECT x FROM other.t LIMIT 1)',
    'INSERT INTO t VALUES (1) RETURNING "pg_sleep"(1)',
    'UPDATE t SET a=1 FOR UPDATE',
    'DELETE FROM t WHERE id IN (SELECT id FROM t FOR UPDATE) ; UPDATE x SET y=1 WHERE z IN (SELECT 1 FOR LOCK)',
  ])
    assert.throws(() => guardCommit(sql), sql);
  for (const sql of [
    'SELECT * FROM t RETURNING *',
    'SELECT "returning" FROM t',
    'SELECT * FROM t FOR UPDATE SKIP LOCKED',
    'SELECT * FROM t FOR NO KEY UPDATE',
    'SELECT * FROM (SELECT * FROM t FOR UPDATE) x',
    'WITH a AS (UPDATE t SET x=1 RETURNING *) SELECT * FROM a',
    'UPDATE t SET a=1 RETURNING *',
  ])
    assert.throws(() => guardQuery(sql), sql);
});

// One copy of the payload stays within 32 KiB. The escaped text copy can at most double it again.
function withinBudget(r: { value: unknown; size: number }) {
  const payload = Buffer.byteLength(JSON.stringify(r.value));
  assert.ok(payload <= 32 * 1024, 'payload is ' + payload);
  assert.ok(r.size <= 3 * payload + 1024, 'wire response is ' + r.size);
}

async function hub() {
  const { pg, database } = await openPglite();
  const secret = crypto.randomUUID();
  const env: Env = {
    APP_ORIGIN: origin,
    SESSION_SECRET: secret,
    GOOGLE_CLIENT_ID: 'test',
    GOOGLE_CLIENT_SECRET: 'test',
    DATABASE_URL: '',
    S3_ENDPOINT: '',
    S3_REGION: 'local',
    S3_BUCKET: 'local',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  };
  await seed(database, origin);
  const { token } = await database.transaction(async (db) => {
    const [circle] = await db.query<{ id: string; created_by: string }>(
      "SELECT id,created_by FROM circles WHERE slug='family'",
    );
    const user = await db.user(circle.created_by);
    assert.ok(user);
    return issue(db, { user }, tokenInput.parse({
      label: 'Claim workers',
      scopes: ['read', 'write'],
      allowed_circle_ids: [circle.id],
    }));
  });
  const deliveries: string[] = [];
  const app = createApp(() => database, () => devStorage(origin, secret).storage, undefined, async (_url, init) => {
    deliveries.push(String(init.body));
    return new Response(null, { status: 204 });
  });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (t: Promise<unknown>) => void pending.push(t), passThroughOnException() {}, props: {} };
  let id = 0;
  async function raw(name: string, args: Record<string, unknown>) {
    const response = await app.fetch(
      new Request(origin + '/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      }),
      env,
      ctx as never,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const body = JSON.parse(text);
    assert.ok(body.result, text);
    return { content: body.result.content[0].text, size: Buffer.byteLength(text), isError: body.result.isError as boolean, value: body.result.structuredContent };
  }
  async function call(name: string, args: Record<string, unknown>, status?: number) {
    const { isError, value } = await raw(name, args);
    assert.equal(isError, status !== undefined, JSON.stringify(value));
    if (status !== undefined) assert.equal(value.status, status, JSON.stringify(value));
    return value;
  }
  const commit = (sql: string, extra: Record<string, unknown> = {}, status?: number) =>
    call('commit', { circle: 'family', message: 'test', sql, ...extra }, status);
  const query = async (sql: string, params: unknown[] = []) =>
    (await call('query', { circle: 'family', sql, params })).rows;
  async function close() {
    await Promise.allSettled(pending);
    await pg.close();
  }
  const httpDiff = (commitId: string) => app.fetch(new Request(
    origin + '/api/circles/family/history/' + commitId,
    { headers: { authorization: 'Bearer ' + token } },
  ), env, ctx as never);
  return { raw, call, commit, query, httpDiff, close, deliveries, flush: () => Promise.all(pending), pg };
}

test('commit returns RETURNING rows per statement on real Postgres and keeps the audit trail', async () => {
  const h = await hub();
  try {
    const created = await h.commit(
      'CREATE TABLE tasks (id int PRIMARY KEY, title text NOT NULL, claimed_by text, payload text)',
    );
    assert.equal(created.returning, undefined, 'no RETURNING keeps the original response shape');
    for (const key of ['commit_id', 'parent_commit_id', 'tables_touched', 'row_changes_count', 'truncated'])
      assert.ok(key in created, key);

    const inserted = await h.commit(
      `INSERT INTO tasks (id,title) VALUES (1,'one'),(2,'two'),(3,'three') RETURNING id,title;
       UPDATE tasks SET title=upper(title) WHERE id=2 RETURNING *;
       INSERT INTO tasks (id,title) VALUES (4,'four');
       INSERT INTO tasks (id,title) VALUES (1,'uno') ON CONFLICT (id) DO UPDATE SET title=excluded.title RETURNING tasks.id, tasks.title AS renamed`,
    );
    assert.equal(inserted.parent_commit_id, created.commit_id);
    assert.equal(inserted.row_changes_count, 6);
    assert.deepEqual(inserted.returning, [
      { statement: 0, rows: [{ id: 1, title: 'one' }, { id: 2, title: 'two' }, { id: 3, title: 'three' }], row_count: 3, truncated: false },
      { statement: 1, rows: [{ id: 2, title: 'TWO', claimed_by: null, payload: null }], row_count: 1, truncated: false },
      { statement: 3, rows: [{ id: 1, renamed: 'uno' }], row_count: 1, truncated: false },
    ]);

    const removed = await h.commit('DELETE FROM tasks WHERE id >= 3 RETURNING id ; DELETE FROM tasks WHERE id = 99 RETURNING id');
    assert.deepEqual(removed.returning, [
      { statement: 0, rows: [{ id: 3 }, { id: 4 }], row_count: 2, truncated: false },
      { statement: 1, rows: [], row_count: 0, truncated: false },
    ]);
    assert.deepEqual((await h.query('SELECT id FROM tasks ORDER BY id')).map((r: { id: number }) => r.id), [1, 2]);
    const diff = await h.call('history', { circle: 'family', action: 'diff', commit_id: removed.commit_id });
    assert.deepEqual(diff.changes.map((c: { op: string; pk: unknown }) => [c.op, c.pk]), [
      ['DELETE', { id: 3 }],
      ['DELETE', { id: 4 }],
    ]);

    // A failing statement after a RETURNING statement rolls the whole batch back.
    const failed = await h.commit("UPDATE tasks SET title='gone' WHERE id=1 RETURNING id; INSERT INTO tasks (id,title) VALUES (2,'dupe')", {}, 409);
    assert.equal(failed.code, 'constraint_violation');
    assert.equal(failed.rolled_back, true);
    assert.equal((await h.query('SELECT title FROM tasks WHERE id=1'))[0].title, 'uno');

    // Read-only query still refuses RETURNING and row locks, and unsafe RETURNING expressions fail in commit.
    for (const sql of ['UPDATE tasks SET title=1 RETURNING *', 'SELECT * FROM tasks FOR UPDATE SKIP LOCKED'])
      assert.equal((await h.call('query', { circle: 'family', sql }, 400)).status, 400);
    for (const sql of [
      'UPDATE tasks SET title=title RETURNING pg_sleep(0)',
      'DELETE FROM tasks WHERE id=1 RETURNING (SELECT email FROM public.users LIMIT 1)',
      "UPDATE tasks SET title=title RETURNING set_config('role','postgres',true)",
    ])
      await h.commit(sql, {}, 400);
    assert.equal((await h.query('SELECT count(*)::int AS n FROM tasks'))[0].n, 2);

    // A reused key can obstruct the inverse of a delete. Rolls back the other inverse too.
    const revert = { circle: 'family', action: 'revert', commit_id: removed.commit_id };
    await h.commit("INSERT INTO tasks (id,title) VALUES (3,'replacement')");
    const conflict = await h.call('history', revert, 409);
    assert.deepEqual([conflict.code, conflict.table, conflict.pk], ['revert_conflict', 'tasks', { id: 3 }]);
    assert.deepEqual(await h.query('SELECT id FROM tasks ORDER BY id'), [{ id: 1 }, { id: 2 }, { id: 3 }]);
    await h.commit('DELETE FROM tasks WHERE id=3');
    const undone = await h.call('history', revert);
    assert.equal(undone.reverts_commit_id, removed.commit_id);
    assert.equal(undone.row_changes_count, 2);
    const repeat = await h.call('history', revert, 409);
    assert.deepEqual([repeat.code, repeat.reverted_by], ['already_reverted', undone.commit_id]);
  } finally {
    await h.close();
  }
});

test('RETURNING output is capped by rows and bytes while the row change still runs to completion', async () => {
  const h = await hub();
  try {
    await h.commit('CREATE TABLE tasks (id int PRIMARY KEY, title text NOT NULL, claimed_by text, payload text)');
    await h.commit("INSERT INTO tasks (id,title) SELECT n, 'task ' || n FROM generate_series(1, 2000) AS n");
    const big = await h.raw('commit', { circle: 'family', message: 'Drain', sql: 'DELETE FROM tasks RETURNING id', allow_irreversible: true });
    assert.equal(big.isError, false);
    withinBudget(big);
    const [r] = big.value.returning;
    assert.equal(r.row_count, 2000);
    assert.equal(r.truncated, true);
    assert.deepEqual([r.truncated_by, r.returned], ['rows', r.rows.length]);
    assert.ok(r.rows.length > 0 && r.rows.length <= RETURNING_ROWS);
    assert.deepEqual(r.rows.slice(0, 3), [{ id: 1 }, { id: 2 }, { id: 3 }]);
    assert.equal((await h.query('SELECT count(*)::int AS n FROM tasks'))[0].n, 0, 'every row was deleted');
    assert.equal(big.value.row_changes_count, 2000);

    // Wide rows hit the byte budget first; the budget is shared across statements in the batch.
    await h.commit("INSERT INTO tasks (id,title,payload) SELECT n, 't', repeat('x', 4000) FROM generate_series(1, 40) AS n");
    const wide = await h.raw('commit', {
      circle: 'family',
      message: 'Claim wide rows',
      sql: "UPDATE tasks SET claimed_by='a' WHERE id <= 20 RETURNING *; UPDATE tasks SET claimed_by='b' WHERE id > 20 RETURNING *",
    });
    assert.equal(wide.isError, false);
    const [a, b] = wide.value.returning;
    assert.deepEqual([a.statement, a.row_count, a.truncated, b.statement, b.row_count, b.truncated], [0, 20, true, 1, 20, true]);
    withinBudget(wide);
    assert.deepEqual([a.truncated_by, a.returned, b.truncated_by, b.returned],
      ['bytes', a.rows.length, 'bytes', b.rows.length]);
    assert.ok(a.rows.length >= 2);
    assert.equal(b.rows[0].id, 21);
    assert.equal(b.rows.length, 1, 'the first row survives the remaining shared byte budget');
    assert.equal((await h.query("SELECT count(*)::int AS n FROM tasks WHERE claimed_by IS NOT NULL"))[0].n, 40);

    const columns = "id, payload, repeat('y', 4000) AS extra, repeat('z', 4000) AS more, repeat('w', 4000) AS rest, repeat('v', 4000) AS last";
    const firstRows = await h.raw('commit', {
      circle: 'family', message: 'Return two wide first rows',
      sql: "UPDATE tasks SET claimed_by='c' WHERE id=1 RETURNING " + columns +
        "; UPDATE tasks SET claimed_by='d' WHERE id=21 RETURNING " + columns,
    });
    assert.equal(firstRows.isError, false);
    withinBudget(firstRows);
    assert.deepEqual(firstRows.value.returning.map((entry: { rows: Array<{ id: number }> }) => entry.rows[0].id), [1, 21]);
    assert.ok(firstRows.value.returning.some((entry: { truncated_by?: string; returned?: number }) =>
      entry.truncated_by === 'bytes' && entry.returned === 1));
  } finally {
    await h.close();
  }
});

test('query and RETURNING cap a 60 KiB column and preserve the first row', async () => {
  const { raw, commit, close } = await hub();
  try {
    await commit(`CREATE TABLE tasks (id int PRIMARY KEY, payload text, status text);
      INSERT INTO tasks VALUES (1, repeat('🌊', 15360), 'open')`);
    const payload = { $truncated_bytes: 61442 };

    const { value: result } = await raw('query', { circle: 'family', sql: 'SELECT * FROM tasks WHERE id=1' });
    assert.deepEqual(result.rows, [{ id: 1, payload, status: 'open' }]);
    assert.deepEqual(Object.keys(result.rows[0]), ['id', 'payload', 'status']);
    assert.equal(result.truncated, true);
    assert.deepEqual([result.truncated_by, result.returned, result.matched_at_least], ['bytes', 1, 1]);

    const claimed = await commit("UPDATE tasks SET status='claimed' WHERE id=1 RETURNING *");
    assert.deepEqual(claimed.returning, [{
      statement: 0,
      rows: [{ id: 1, payload, status: 'claimed' }],
      row_count: 1,
      truncated: true,
      truncated_by: 'bytes',
      returned: 1,
    }]);
    const { isError, size, value: wide } = await raw('query', {
      circle: 'family',
      sql: `SELECT repeat('f', 2100) AS first_field, id, 'valid' AS slug, 'key' AS key, 'name' AS name,
        ${Array.from({ length: 294 }, (_, i) => `repeat('x', 2000) AS field_${i}`).join(',')},
        repeat('z', 4000) AS biggest FROM tasks`,
    });
    assert.equal(isError, false);
    assert.equal(wide.rows.length, 1, 'the first row survives compaction');
    assert.equal(wide.rows[0].id, 1);
    assert.equal(wide.rows[0].slug, 'valid');
    assert.equal(wide.rows[0].key, 'key');
    assert.equal(wide.rows[0].name, 'name');
    assert.equal(wide.rows[0].first_field.length, 2100);
    assert.deepEqual(wide.rows[0].biggest, { $truncated_bytes: 4002 });
    assert.equal(Object.keys(wide.rows[0]).length, 300);
    assert.ok(Object.values(wide.rows[0]).some((value) => JSON.stringify(value) === '{"$truncated_bytes":2002}'));
    withinBudget({ size, value: wide });
    assert.equal(wide.truncated, true);
    assert.deepEqual([wide.truncated_by, wide.returned, wide.matched_at_least], ['bytes', 1, 1]);

  } finally {
    await close();
  }
});

test('bulk RETURNING keeps 500 rows and counts the whole change', async () => {
  const { query, commit, close } = await hub();
  try {
    await commit('CREATE TABLE tasks (id int PRIMARY KEY)');
    const result = await commit(
      'INSERT INTO tasks SELECT n FROM generate_series(1, 600) AS n RETURNING id',
    );
    assert.deepEqual(result.returning, [{
      statement: 0,
      rows: Array.from({ length: 500 }, (_, i) => ({ id: i + 1 })),
      row_count: 600,
      truncated: true,
      truncated_by: 'rows',
      returned: 500,
    }]);
    assert.deepEqual(await query('SELECT count(*)::int AS n FROM tasks'), [{ n: 600 }]);
  } finally {
    await close();
  }
});

test('matching statements still return their first row after the shared row budget runs out', async () => {
  const { commit, close } = await hub();
  try {
    await commit('CREATE TABLE tasks (id int PRIMARY KEY)');
    const result = await commit(`
      INSERT INTO tasks SELECT n FROM generate_series(1, 500) AS n RETURNING id;
      INSERT INTO tasks VALUES (501), (502) RETURNING id;
      UPDATE tasks SET id=0 WHERE id=-1 RETURNING id
    `);
    assert.equal(result.returning[0].rows.length, 500);
    assert.equal(result.returning[0].truncated, false);
    assert.deepEqual(result.returning.slice(1), [
      { statement: 1, rows: [{ id: 501 }], row_count: 2, truncated: true, truncated_by: 'rows', returned: 1 },
      { statement: 2, rows: [], row_count: 0, truncated: false },
    ]);
  } finally {
    await close();
  }
});

test('query truncation reports row limits and MCP envelope byte limits', async () => {
  const { raw, close } = await hub();
  try {
    const page = async (sql: string) => {
      const { isError, size, value, content } = await raw('query', { circle: 'family', sql });
      for (const result of [value, JSON.parse(content)])
        assert.deepEqual(Object.keys(result).slice(-5), ['truncated', 'truncated_by', 'returned', 'matched_at_least', 'rows']);
      assert.equal(isError, false);
      withinBudget({ size, value });
      assert.match(value.hint, /ORDER BY <key>.*WHERE <key> > \$1 LIMIT N/);
      assert.equal(value.truncated, true);
      assert.equal(value.returned, value.rows.length);
      assert.equal(value.rows[0].id, 1);
      return value;
    };
    const rows = await page('SELECT id FROM generate_series(1,600) AS id ORDER BY id');
    assert.deepEqual([rows.truncated_by, rows.returned, rows.matched_at_least], ['rows', 500, 501]);
    const bytes = await page("SELECT id, repeat('x',4000) AS payload FROM generate_series(1,12) AS id ORDER BY id");
    assert.equal(bytes.truncated_by, 'bytes');
    assert.equal(bytes.matched_at_least, 12);
    assert.ok(bytes.returned >= 7 && bytes.returned < 12);
    assert.match(bytes.hint, /narrower columns/);
    assert.doesNotMatch(rows.hint, /narrower columns/);
  } finally {
    await close();
  }
});

test('query spends the whole 32 KiB budget on one copy of the rows', async () => {
  const { raw, commit, close } = await hub();
  try {
    await commit('CREATE TABLE notes (id int PRIMARY KEY, body text)');
    await commit("INSERT INTO notes SELECT n, repeat('x',2000) FROM generate_series(1,200) n");
    const page = await raw('query', { circle: 'family', sql: 'SELECT id, body FROM notes ORDER BY id' });
    withinBudget(page);
    const { value } = page;
    assert.ok(value.rows.length >= 14, 'returned ' + value.rows.length);
    assert.ok(Buffer.byteLength(JSON.stringify(value.rows)) >= 28 * 1024);
    assert.deepEqual([value.truncated, value.truncated_by, value.returned], [true, 'bytes', value.rows.length]);
    assert.ok(value.matched_at_least > value.returned);
    assert.match(value.hint, /narrower columns.*ORDER BY <key>/);
    assert.deepEqual(JSON.parse(page.content), value);
    const next = await raw('query', { circle: 'family', params: [value.rows.at(-1).id],
      sql: 'SELECT id, body FROM notes WHERE id > $1 ORDER BY id LIMIT 5' });
    assert.deepEqual(next.value.rows.map((r: { id: number }) => r.id), [1, 2, 3, 4, 5].map(n => n + value.returned));
    assert.ok(!('hint' in next.value));
  } finally {
    await close();
  }
});

test('racing agents claim each row exactly once with no lost updates and no head conflicts', async () => {
  const h = await hub();
  try {
    await h.commit('CREATE TABLE tasks (id int PRIMARY KEY, title text NOT NULL, claimed_by text, payload text)');
    await h.commit("INSERT INTO tasks (id,title) VALUES (1,'a'),(2,'b'),(3,'c')");

    // Two writers race for the same row with a conditional UPDATE: exactly one gets it back.
    const duel = await Promise.all(
      ['alpha', 'beta'].map((who) =>
        h.commit(`UPDATE tasks SET claimed_by='${who}' WHERE id=1 AND claimed_by IS NULL RETURNING id,claimed_by`, { agent_label: who }),
      ),
    );
    const wins = duel.filter((d) => d.returning[0].rows.length === 1);
    assert.equal(wins.length, 1);
    assert.equal(duel.filter((d) => d.returning[0].row_count === 0).length, 1);
    const [row] = await h.query('SELECT claimed_by FROM tasks WHERE id=1');
    assert.equal(row.claimed_by, wins[0].returning[0].rows[0].claimed_by, 'the winner saw the committed value');

    // Eight workers drain a two-row queue with FOR UPDATE SKIP LOCKED.
    const workers = Array.from({ length: 8 }, (_, i) => 'worker-' + i);
    const results = await Promise.all(
      workers.map((w) =>
        h.call('commit', {
          circle: 'family',
          message: 'Claim next task',
          sql: claim.replace('$1', `'${w}'`),
          agent_label: w,
        }),
      ),
    );
    const claimed = results.flatMap((r) => r.returning[0].rows);
    assert.deepEqual(claimed.map((r: { id: number }) => r.id).sort(), [2, 3], 'each free row claimed once');
    assert.equal(results.filter((r) => r.returning[0].rows.length === 0).length, 6);
    const rows = await h.query('SELECT id,claimed_by FROM tasks ORDER BY id');
    for (const c of claimed)
      assert.equal(rows.find((r: { id: number }) => r.id === c.id).claimed_by, c.claimed_by, 'no lost update');

    // Only successful claims enter the linear history.
    const log = (await h.call('history', { circle: 'family', action: 'log', limit: 100 })).commits;
    assert.equal(log.length, 2 + wins.length + claimed.length);
    assert.ok([...duel, ...results].filter((r) => r.returning[0].row_count === 0)
      .every((r) => r.skipped && r.commit_id === null));
    for (let i = 0; i < log.length - 1; i++) assert.equal(log[i].parent_commit_id, log[i + 1].id);
    assert.equal(log.at(-1).parent_commit_id, null);
    const discover = await h.call('discover', { circle: 'family', format: 'json' });
    assert.equal(discover.circles[0].head_commit_id, log[0].id);
    assert.equal(discover.circles[0].head, log.length);
  } finally {
    await h.close();
  }
});

test('empty claims preserve the head and skip history, webhooks and radar writes', async () => {
  const h = await hub();
  try {
    const circle = { circle: 'family' };
    await h.call('webhooks', { ...circle, action: 'create', url: 'https://hooks.example.com/claim', ignore_self: false });
    const ddl = await h.commit('CREATE TABLE tasks (id int PRIMARY KEY, claimed_by text)', { expected_head: 0 });
    assert.ok(ddl.commit_id);
    assert.equal(ddl.row_changes_count, 0);
    await h.flush();
    const seed = await h.commit("INSERT INTO tasks VALUES (1,'taken')", { expected_head: ddl.head });
    await h.flush();
    assert.deepEqual(h.deliveries.map((body) => JSON.parse(body).commit_id), [ddl.commit_id, seed.commit_id]);
    const activity = () => h.pg.query("SELECT reads,writes FROM table_activity_daily WHERE table_name='tasks'");
    const before = (await activity()).rows;
    assert.ok(before.length > 0);

    const sql = claim.replace('$1', "'worker'");
    const skipped = await h.commit(sql, { expected_head: seed.head });
    const { skipped: flag, commit_id, head, head_commit_id, returning } = skipped;
    assert.deepEqual({ flag, commit_id, head, head_commit_id, returning }, {
      flag: true, commit_id: null, head: seed.head, head_commit_id: seed.commit_id,
      returning: [{ statement: 0, rows: [], row_count: 0, truncated: false }],
    });
    const unchanged = await h.commit('UPDATE tasks SET claimed_by=claimed_by RETURNING id');
    assert.equal(unchanged.returning[0].row_count, 1);
    assert.equal(unchanged.skipped, true, 'use the audit count even when RETURNING yields a row');
    const stale = await h.commit(sql, { expected_head: ddl.head }, 409);
    assert.deepEqual(
      [stale.code, stale.head, stale.head_commit_id, stale.expected_head, stale.commits_since],
      ['head_conflict', seed.head, seed.commit_id, ddl.head, 1],
    );

    await h.flush();
    assert.equal(h.deliveries.length, 2);
    assert.deepEqual((await activity()).rows, before);
    const log = await h.call('history', { ...circle, action: 'log' });
    assert.deepEqual(log.commits.map((c: { id: string }) => c.id), [seed.commit_id, ddl.commit_id]);
    const feed = await h.call('changes', circle);
    assert.deepEqual(feed.commits.map((c: { head: number }) => c.head), [1, 2]);
  } finally {
    await h.close();
  }
});

test('expected_head stays strict when passed and is optional for independent writes', async () => {
  const h = await hub();
  try {
    const first = await h.commit('CREATE TABLE tasks (id int PRIMARY KEY, title text NOT NULL, claimed_by text, payload text)', { expected_head: null });
    await h.commit("INSERT INTO tasks (id,title) VALUES (1,'a')", { expected_head: null }, 409);
    const second = await h.commit("INSERT INTO tasks (id,title) VALUES (1,'a') RETURNING id", { expected_head: first.commit_id });
    assert.deepEqual(second.returning[0].rows, [{ id: 1 }]);

    // A stale head is a 409 that reports the current head, and nothing from the batch is applied.
    const stale = await h.commit("UPDATE tasks SET claimed_by='late' WHERE id=1 RETURNING *", { expected_head: first.commit_id }, 409);
    assert.equal(stale.code, 'head_conflict');
    assert.equal(stale.head_commit_id, second.commit_id);
    assert.equal(stale.expected_head, first.commit_id);
    assert.equal(stale.head, second.head);
    assert.equal(stale.commits_since, 1);
    assert.equal((await h.query('SELECT claimed_by FROM tasks WHERE id=1'))[0].claimed_by, null);

    // Racing strict writers on the same head: exactly one wins, the rest get head_conflict.
    const strict = await Promise.all(
      ['x', 'y', 'z'].map(async (who) => {
        const { isError, value } = await h.raw('commit', {
          circle: 'family',
          message: 'Strict ' + who,
          sql: `UPDATE tasks SET claimed_by='${who}' WHERE id=1 RETURNING claimed_by`,
          expected_head: second.commit_id,
        });
        return isError ? value.code : 'ok';
      }),
    );
    assert.deepEqual(strict.sort(), ['head_conflict', 'head_conflict', 'ok']);

    // Omitting expected_head never conflicts on the head.
    const loose = await Promise.all(
      [2, 3, 4].map((id) => h.commit(`INSERT INTO tasks (id,title) VALUES (${id},'t') RETURNING id`)),
    );
    assert.deepEqual(loose.map((r) => r.returning[0].rows[0].id).sort(), [2, 3, 4]);
    const log = (await h.call('history', { circle: 'family', action: 'log', limit: 100 })).commits;
    for (let i = 0; i < log.length - 1; i++) assert.equal(log[i].parent_commit_id, log[i + 1].id);
  } finally {
    await h.close();
  }
});

// PGlite has one connection, so commits there never overlap. Script the database instead to prove the
// head, membership and allow_agent_ddl are re-checked under the circle lock just before the head moves.
test('a head, membership or DDL setting change that lands mid-batch still wins at the head move', async () => {
  const circle = { id: crypto.randomUUID(), schema_name: 'c_000000000000', role_name: 'role_c_000000000000', shared_executor: false } as Circle;
  const principal = { user: { id: crypto.randomUUID(), email: 'a@example.test' },
    agent: { label: 'bot', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] } } as Principal;
  const head = crypto.randomUUID();
  async function run(tail: Record<string, unknown>, sql = "UPDATE tasks SET claimed_by='me' WHERE id=1 RETURNING id", expected_head?: number, auditCount = 1, dry_run = false) {
    const calls: string[] = [];
    const q = (async (s: string) => {
      calls.push(s);
      if (s.includes('AS role')) {
        const locked = calls.some((stmt) => stmt.includes('FOR NO KEY UPDATE'));
        return [{ head: 1, head_commit_id: head, allow_agent_ddl: true, role: 'editor', ...(locked ? tail : {}) }];
      }
      if (s.startsWith('WITH sc_returning')) return [{ payload: '{"id":1}', total: 1 }];
      if (s.includes('AS fingerprint')) return [{ fingerprint: 'same' }];
      if (s.startsWith('SELECT row_changes_count')) return [{ row_changes_count: auditCount }];
      if (s.startsWith('UPDATE commits')) return [{ commit_id: 'x' }];
      return [];
    }) as Query;
    const outcome = await write(q, circle, principal, { circle: circle.id, message: 'm', sql, expected_head, dry_run }).catch((e: Problem) => e);
    return { outcome, calls, moved: calls.some((s) => s.startsWith('UPDATE circles SET head_commit_id')) };
  }
  const ok = await run({});
  assert.ok(ok.moved);
  assert.ok(!ok.calls.some((s) => s.includes('pg_advisory')), 'row changes take no circle-wide lock while running');
  const lockAt = ok.calls.findIndex((s) => s.includes('FOR NO KEY UPDATE'));
  assert.ok(lockAt > ok.calls.findIndex((s) => s.startsWith('WITH sc_returning')), 'circle lock comes after the row changes');

  const movedHead = { head: 2, head_commit_id: crypto.randomUUID() };
  const moved = await run(movedHead, undefined, 1, 0);
  assert.ok(moved.outcome instanceof Problem && moved.outcome.status === 409);
  assert.deepEqual(moved.outcome.details, { code: 'head_conflict', ...movedHead, expected_head: 1, commits_since: 1 });
  assert.ok(!moved.moved && !moved.calls.some((s) => s.startsWith('DELETE FROM commits')));
  const preview = await run(movedHead, undefined, 1, 1, true);
  assert.ok(preview.outcome instanceof Problem && preview.outcome.status === 409);
  assert.deepEqual(preview.outcome.details, moved.outcome.details);
  assert.ok(preview.calls.findIndex((s) => s.includes('FOR NO KEY UPDATE')) >
    preview.calls.findIndex((s) => s.startsWith('WITH sc_returning')));
  assert.equal(preview.moved, false);
  assert.ok((await run(movedHead)).moved, 'without expected_head a moved head is fine');

  const removed = await run({ role: 'reader' });
  assert.ok(removed.outcome instanceof Problem && removed.outcome.status === 403 && !removed.moved);

  const locked = await run({ allow_agent_ddl: false }, 'CREATE TABLE notes (id int PRIMARY KEY)');
  assert.ok(locked.outcome instanceof Problem && locked.outcome.status === 403 && !locked.moved);
  assert.ok(locked.calls.some((s) => s.includes('pg_advisory_xact_lock')), 'schema changes are serialized per circle');

  const noOpDdl = 'CREATE TABLE IF NOT EXISTS notes (id int PRIMARY KEY)';
  const noOp = await run({}, noOpDdl, 1, 0);
  assert.ok('skipped' in noOp.outcome && noOp.outcome.skipped);
  const staleDdl = await run(movedHead, noOpDdl, 1, 0);
  assert.ok(staleDdl.outcome instanceof Problem && staleDdl.outcome.status === 409);
  assert.ok(!staleDdl.moved && !staleDdl.calls.some((s) => s.startsWith('DELETE FROM commits')));
});

test('history diff bounds both images and the combined MCP and HTTP responses', async () => {
  const h = await hub();
  try {
    await h.commit(`CREATE TABLE notes (id int PRIMARY KEY, body text, excerpt text);
      INSERT INTO notes SELECT n, repeat('a', 100000), repeat('x', 4000) FROM generate_series(1, 20) AS n`);
    const edit = await h.commit("UPDATE notes SET body=repeat('b', 130000), excerpt=repeat('y', 4000)");
    const response = await h.httpDiff(edit.commit_id);
    assert.equal(response.status, 200);
    const text = await response.text();
    const rpc = await h.raw('history', { circle: 'family', action: 'diff', commit_id: edit.commit_id });
    assert.equal(rpc.isError, false);
    assert.ok(rpc.size <= 32768);
    assert.ok(Buffer.byteLength(text) <= 32768);
    for (const value of [JSON.parse(text), rpc.value]) {
      assert.equal(value.truncated, true);
      assert.ok(value.changes.length > 0 && value.changes.length < 20);
      const [first] = value.changes;
      assert.deepEqual(first.pk, { id: 1 });
      assert.deepEqual(first.before_diff.body, { $truncated_bytes: 100002 });
      assert.deepEqual(first.after_diff.body, { $truncated_bytes: 130002 });
      assert.equal(first.after_diff.excerpt, 'y'.repeat(4000));
    }
  } finally {
    await h.close();
  }
});

test('DDL no-ops preserve the locked head and mixed reverts leave schema in place', async () => {
  const h = await hub();
  try {
    const ddl = 'CREATE TABLE IF NOT EXISTS notes (id int PRIMARY KEY, body text)';
    const first = await h.commit(ddl);
    const skip = await h.commit(ddl, { expected_head: String(first.head) });
    assert.deepEqual([skip.skipped, skip.commit_id, skip.head], [true, null, first.head]);
    const index = 'CREATE INDEX IF NOT EXISTS notes_body_idx ON notes (body)';
    const indexed = await h.commit(index);
    assert.ok(indexed.commit_id);
    assert.equal((await h.commit(index)).head, indexed.head);
    const mixed = await h.commit("ALTER TABLE notes ADD COLUMN tag text; INSERT INTO notes VALUES (1,'body','tag')");
    const stale = await h.commit(ddl, { expected_head: String(first.head) }, 409);
    assert.equal(stale.code, 'head_conflict');
    const undone = await h.call('history', { action: 'revert', circle: 'family', commit_id: mixed.commit_id });
    assert.equal(undone.schema_not_reverted, true);
    assert.match(undone.note, /Row changes were reverted.*schema changes remain/);
    assert.deepEqual(await h.query('SELECT tag FROM notes'), []);
    const log = await h.call('history', { action: 'log', circle: 'family' });
    assert.deepEqual(log.commits.slice(0, 4).map((row: { id: string }) => row.id),
      [undone.commit_id, mixed.commit_id, indexed.commit_id, first.commit_id]);
  } finally {
    await h.close();
  }
});

test('capture truncation disables revert', async () => {
  const h = await hub();
  try {
    await h.commit('CREATE TABLE notes (id int PRIMARY KEY)');
    const bulk = await h.commit('INSERT INTO notes SELECT n FROM generate_series(1, 501) AS n');
    const log = await h.call('history', { action: 'log', circle: 'family' });
    assert.equal(log.commits[0].id, bulk.commit_id);
    for (const row of [bulk, log.commits[0]]) {
      assert.equal(row.row_changes_count, 501);
      assert.equal(row.revertable, false);
    }
    assert.equal(bulk.warning, undefined);
    assert.match(log.commits[0].warning, /500-row capture limit/);
    await h.call('history', { action: 'revert', circle: 'family', commit_id: bulk.commit_id }, 409);
  } finally {
    await h.close();
  }
});
