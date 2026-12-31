import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { fixture, setup } from './fixture.ts';
import { readTables } from '../src/sql-guard.ts';
import { lean } from '../src/radar.ts';
import { openFreshPglite } from '../dev/pglite.ts';
import { startDevServer } from '../dev/server.ts';

type Activity = { reads_7d: number; table_writes_7d: number; reads_30d: number; table_writes_30d: number; lean: string };
type Table = { name: string; activity: Activity };
type Circle = { slug: string; access: string; activity: Activity; tables: Table[] | null };
const byName = (tables: Table[]) => Object.fromEntries(tables.map((t) => [t.name, t.activity]));
const counts = (a: Activity) => [a.reads_7d, a.table_writes_7d];

test('readTables finds FROM/JOIN relations and qualifiers, skipping CTEs, subqueries and functions', async () => {
  const refs = (sql: string) => readTables(sql).map((r) => (r.qualifier ? r.qualifier + '.' : '') + r.table).sort();
  assert.deepEqual(refs('SELECT * FROM notes'), ['notes']);
  assert.deepEqual(refs('SELECT n.id FROM "Notes" n JOIN tags t ON t.id=n.tag LEFT JOIN people USING (id)'), ['Notes', 'people', 'tags']);
  assert.deepEqual(refs('SELECT * FROM a, b WHERE a.id=b.id'), ['a', 'b']);
  assert.deepEqual(refs('WITH recent AS (SELECT * FROM notes), x AS (SELECT 1) SELECT * FROM recent, x'), ['notes']);
  assert.deepEqual(refs('SELECT * FROM (SELECT id FROM inner_t) AS s JOIN work.tasks t ON t.id=s.id'), ['inner_t', 'work.tasks']);
  assert.deepEqual(refs('SELECT * FROM generate_series(1,3) g'), []);
  assert.deepEqual(refs('SELECT 1 WHERE 1 IS DISTINCT FROM 2'), []);
  assert.deepEqual(refs('SELECT 1'), []);
});

test('lean buckets traffic as read-heavy, write-heavy, mixed or idle', async () => {
  assert.equal(lean(0, 0), 'idle');
  assert.equal(lean(8, 2), 'read');
  assert.equal(lean(2, 8), 'write');
  assert.equal(lean(5, 5), 'mixed');
  assert.equal(lean(2, 1), 'read');
});

async function world() {
  const f = await setup();
  const { circle: work } = await f.a('/circles', 'POST', { name: 'Work', slug: 'work', template: 'starter' }, 201);
  const token = await f.a('/tokens', 'POST',
    { label: 'Both', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id, work.id] }, 201);
  const both = (name: string, args: object, status = 200) => f.call(token.token, name, args, status);
  return { ...f, work, both };
}

test('read queries count reads and commits count writes per circle and table', async () => {
  const f = await world();
  const ws = '/workspaces/' + f.circle.workspace_slug + '/radar';
  await f.commit('CREATE TABLE notes (id int PRIMARY KEY, tag int); CREATE TABLE tags (id int PRIMARY KEY, name text); INSERT INTO notes VALUES (1,1)');
  await f.commit('INSERT INTO notes VALUES (2,1); INSERT INTO notes VALUES (3,1)');
  await f.run('query', { sql: 'SELECT n.id FROM notes n JOIN tags t ON t.id=n.tag' });
  await f.run('query', { sql: 'SELECT id FROM notes WHERE id>$1', params: [0] });
  await f.run('query', { sql: 'SELECT 1' });
  await f.both('commit', { circle: 'work', message: 'Tasks', sql: 'CREATE TABLE tasks (id int PRIMARY KEY); INSERT INTO tasks VALUES (1)' });
  // One cross-circle read touches family.notes (unqualified) and work.tasks (qualified).
  await f.both('query', { circles: ['family', 'work'], sql: 'SELECT n.id FROM notes n JOIN work.tasks t ON t.id=n.id' });
  // Rejected calls leave no trace.
  await f.run('query', { sql: 'SELECT * FROM notes; SELECT 1' }, 400);

  const r = await f.a(ws);
  const family = r.circles.find((c: Circle) => c.slug === 'family') as Circle;
  const work = r.circles.find((c: Circle) => c.slug === 'work') as Circle;
  const fam = byName(family.tables!);
  assert.deepEqual(counts(fam.notes), [3, 2], 'notes: 3 reads, 2 writing commits');
  assert.deepEqual(counts(fam.tags), [1, 1]);
  assert.equal(fam.notes.reads_30d, 3);
  assert.equal(fam.notes.table_writes_30d, 2);
  assert.equal(fam.notes.lean, 'mixed', '3:2 is under the two-thirds bar');
  assert.deepEqual(counts(family.activity), [4, 3]);
  assert.equal(family.activity.lean, 'mixed');
  assert.deepEqual(counts(byName(work.tables!).tasks), [1, 1]);
  assert.deepEqual(counts(work.activity), [1, 1]);
  assert.deepEqual(counts(r.totals.activity), [5, 4]);
  assert.deepEqual(f.sql.prepare('SELECT DISTINCT table_name FROM table_activity_daily ORDER BY 1').all().map((x) => x.table_name),
    ['notes', 'tags', 'tasks']);

  // A revert is a write to every table it touches; the summary carries the same numbers.
  const second = (await f.run('history', { action: 'log', limit: 1 })).commits[0];
  await f.run('history', { action: 'revert', commit_id: second.id });
  const s = await f.a('/circles/family/summary');
  assert.deepEqual(counts(byName(s.circle.tables).notes), [3, 3]);
  assert.equal(s.circle.activity.table_writes_7d, 4);

  // Old buckets roll out of the 7-day window, then out of the 30-day window.
  const day = (back: number) => new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
  f.sql.prepare('INSERT INTO table_activity_daily(day,circle_id,table_name,reads,writes) VALUES(?,?,?,?,?)')
    .run(day(10), f.circle.id, 'notes', 50, 0);
  f.sql.prepare('INSERT INTO table_activity_daily(day,circle_id,table_name,reads,writes) VALUES(?,?,?,?,?)')
    .run(day(40), f.circle.id, 'notes', 900, 900);
  const later = byName((await f.a('/circles/family/summary')).circle.tables).notes;
  assert.deepEqual([later.reads_7d, later.table_writes_7d, later.reads_30d, later.table_writes_30d], [3, 3, 53, 3]);
});

test('table activity failures never affect query or commit results, usage, or the radar', async () => {
  const f = await setup();
  const warnings: unknown[][] = [];
  const warn = console.warn;
  const transaction = f.db.transaction;
  f.db.transaction = (fn, readOnly) => transaction(db => fn({
    ...db,
    query: (sql, params) => {
      if (sql.startsWith('INSERT INTO table_activity_daily')) throw Error('private detail');
      return db.query(sql, params);
    },
  }), readOnly);
  console.warn = (...args) => warnings.push(args);
  try {
    const done = await f.commit('CREATE TABLE data(id int primary key); INSERT INTO data VALUES(1)');
    assert.ok(done.commit_id);
    assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM data' })).rows, [{ id: 1 }]);
    assert.deepEqual(warnings, [['Table activity recording failed'], ['Table activity recording failed']]);
    assert.ok(!JSON.stringify(warnings).includes('private detail'));
  } finally {
    console.warn = warn;
    f.db.transaction = transaction;
  }
  // Usage still landed in its own transaction; the data commit is intact.
  const usage = await f.a('/workspaces/' + f.circle.workspace_slug + '/usage');
  assert.equal(usage.totals_30d.commits, 1);
  assert.equal(usage.totals_30d.mcp_calls, 2);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM table_activity_daily').get()?.n, 0);

  // Telemetry runs after the business transaction commits, in a transaction of its own.
  f.calls.length = 0;
  await f.run('query', { sql: 'SELECT * FROM data' });
  const at = f.calls.findIndex((s) => s.startsWith('INSERT INTO table_activity_daily'));
  const read = f.calls.findIndex((s) => s.startsWith('SELECT CASE WHEN seq = 1'));
  assert.ok(read >= 0 && at > read);
  assert.ok(f.calls.slice(read, at).includes('COMMIT'), 'business transaction commits first');
  assert.match(f.calls.slice(0, at).findLast((s) => s.startsWith('BEGIN')) ?? '', /^BEGIN$/);

  // Before migration 008 (or if the table is unreadable) the radar still renders with idle activity.
  f.sql.exec('DROP TABLE table_activity_daily');
  assert.deepEqual((await f.run('query', { sql: 'SELECT * FROM data' })).rows, [{ id: 1 }]);
  assert.ok((await f.commit('INSERT INTO data VALUES(2)')).commit_id);
  const r = await f.a('/workspaces/' + f.circle.workspace_slug + '/radar');
  assert.equal(r.circles[0].activity.lean, 'idle');
  assert.equal(byName(r.circles[0].tables).data.lean, 'idle');
  assert.equal(r.totals.activity.lean, 'idle');
});

test('activity is scoped to circles the signed-in human can see', async () => {
  const f = await world();
  const path = '/workspaces/' + f.circle.workspace_slug;
  await f.commit('CREATE TABLE secrets (id int PRIMARY KEY); INSERT INTO secrets VALUES (1)');
  await f.run('query', { sql: 'SELECT * FROM secrets' });
  await f.both('commit', { circle: 'work', message: 'Tasks', sql: 'CREATE TABLE tasks (id int PRIMARY KEY)' });
  await f.both('query', { circle: 'work', sql: 'SELECT * FROM tasks' });
  await f.both('query', { circle: 'work', sql: 'SELECT * FROM tasks' });

  await f.a(path + '/members', 'POST', { email: 'bob@example.test', role: 'member' }, 201);
  await f.a(path + '/members', 'POST', { email: 'carol@example.test', role: 'admin' }, 201);
  await f.a('/circles/work/members', 'POST', { email: 'bob@example.test', role: 'reader' }, 201);
  const bob = f.api(await f.login('bob@example.test'));
  const carol = f.api(await f.login('carol@example.test'));

  // A member sees only their circle, and totals only sum what they can see.
  const mine = await bob(path + '/radar');
  assert.deepEqual(mine.circles.map((c: Circle) => c.slug), ['work']);
  assert.deepEqual(counts(byName(mine.circles[0].tables).tasks), [2, 1]);
  assert.deepEqual(counts(mine.totals.activity), [2, 1]);
  assert.ok(!JSON.stringify(mine).includes('secrets'));
  await bob('/circles/family/summary', 'GET', undefined, 404);

  // A workspace admin outside the circles gets circle-level numbers only, never table names.
  const admin = await carol(path + '/radar');
  for (const c of admin.circles as Circle[]) {
    assert.equal(c.access, 'metadata');
    assert.equal(c.tables, null);
  }
  const family = admin.circles.find((c: Circle) => c.slug === 'family');
  assert.deepEqual(counts(family.activity), [1, 1]);
  assert.ok(!JSON.stringify(admin).includes('secrets'));
  await carol('/circles/family/summary', 'GET', undefined, 404);

  // Signed-out callers and agent tokens cannot read the radar.
  assert.equal((await f.request('/api' + path + '/radar')).status, 401);
  const asAgent = await f.request('/api' + path + '/radar', { headers: { authorization: 'Bearer ' + f.token.token } });
  assert.ok(asAgent.status === 401 || asAgent.status === 403);
});

test('008 on real Postgres: additive, idempotent, private and cascades with its circle', async () => {
  const ddl = readFileSync('migrations/008_table_activity.sql', 'utf8');
  for (const line of ddl.split('\n').filter((l) => /^(CREATE|ALTER)/.test(l))) assert.match(line, /IF NOT EXISTS/, line);
  assert.doesNotMatch(ddl, /\b(DROP|TRUNCATE)\b|^\s*(DELETE|UPDATE)\b/im);
  assert.match(ddl, /REVOKE ALL ON table_activity_daily FROM PUBLIC, shared_context_sql_exec;/);

  const { pg, applied } = await openFreshPglite();
  try {
    assert.ok(applied.includes('008_table_activity.sql'));
    const id = crypto.randomUUID();
    const schema = 'c_' + id.replaceAll('-', '').slice(0, 12);
    await pg.exec(`
      INSERT INTO users(id,email,display_name) VALUES ('${id}','a@example.test','A');
      INSERT INTO workspaces(id,slug,name,created_by) VALUES ('${id}','w','W','${id}');
      INSERT INTO circles(id,slug,name,schema_name,role_name,workspace_id)
        VALUES ('${id}','c','C','${schema}','role_${schema}','${id}');
      INSERT INTO table_activity_daily(day,circle_id,table_name,reads,writes) VALUES (current_date,'${id}','notes',3,1);`);
    // Re-applying keeps data and changes nothing.
    await pg.exec('BEGIN;\n' + ddl + '\nCOMMIT;');
    await pg.exec('BEGIN;\n' + ddl + '\nCOMMIT;');
    const kept = await pg.query<{ reads: string; writes: string }>('SELECT reads,writes FROM table_activity_daily');
    assert.deepEqual(kept.rows, [{ reads: '3', writes: '1' }]);
    // The upsert the Worker runs accumulates on the same bucket.
    await pg.query(
      `INSERT INTO table_activity_daily(day,circle_id,table_name,reads,writes) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(circle_id,day,table_name) DO UPDATE SET
         reads=table_activity_daily.reads+excluded.reads,writes=table_activity_daily.writes+excluded.writes`,
      [new Date().toISOString().slice(0, 10), id, 'notes', 1, 0],
    );
    const [{ day_ok }] = (await pg.query<{ day_ok: boolean }>(
      'SELECT count(*)=1 AS day_ok FROM table_activity_daily')).rows;
    assert.ok(day_ok);
    // Agent SQL roles cannot see or touch telemetry.
    const privs = await pg.query<{ sel: boolean; ins: boolean; pub: boolean }>(
      `SELECT has_table_privilege('shared_context_sql_exec','public.table_activity_daily','SELECT') AS sel,
        has_table_privilege('shared_context_sql_exec','public.table_activity_daily','INSERT') AS ins,
        EXISTS (SELECT 1 FROM information_schema.role_table_grants
          WHERE table_name='table_activity_daily' AND grantee='PUBLIC') AS pub`);
    assert.deepEqual(privs.rows[0], { sel: false, ins: false, pub: false });
    // Deleting a circle removes its counters.
    await pg.query('DELETE FROM circles WHERE id=$1', [id]);
    const left = await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM table_activity_daily');
    assert.equal(left.rows[0].n, 0);
  } finally {
    await pg.close();
  }
});

test('reads vs. writes end to end over real HTTP and real Postgres', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const start = await fetch(dev.origin + '/auth/google', { redirect: 'manual' });
    const picker = new URL(start.headers.get('location')!, dev.origin);
    const pick = new URL('/__dev/google/pick', dev.origin);
    pick.searchParams.set('state', picker.searchParams.get('state')!);
    pick.searchParams.set('email', 'owner@dev.local');
    const code = await fetch(pick, { redirect: 'manual' });
    const callback = await fetch(new URL(code.headers.get('location')!), {
      redirect: 'manual',
      headers: { cookie: start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') },
    });
    const cookie = callback.headers.getSetCookie().find((c) => c.startsWith('__Host-sc='))!.split(';')[0];
    const api = async (path: string, method = 'GET', body?: unknown) => {
      const r = await fetch(dev.origin + '/api' + path, {
        method,
        headers: { cookie, origin: dev.origin, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      assert.ok(r.ok, await r.clone().text());
      return r.json();
    };
    const { circles } = await api('/me');
    const family = circles.find((c: { slug: string }) => c.slug === 'family');
    const minted = await api('/tokens', 'POST', { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [family.id] });
    let id = 0;
    const call = async (name: string, args: unknown) => {
      const r = await fetch(dev.origin + '/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + minted.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      });
      const body = await r.json();
      if (name === 'query' && String((args as { sql: string }).sql).includes('missing_table')) return body.result;
      assert.equal(body.result.isError, false, JSON.stringify(body));
      return body.result.structuredContent;
    };
    await call('commit', { circle: 'family', message: 'People', sql: "CREATE TABLE people (id int PRIMARY KEY, name text); INSERT INTO people VALUES (1,'A')" });
    for (let i = 0; i < 3; i++) await call('query', { circle: 'family', sql: 'SELECT * FROM people' });
    assert.equal((await call('query', { circle: 'family', sql: 'SELECT * FROM missing_table' })).isError, true);
    await call('query', { circle: 'family', sql: 'WITH recent AS (SELECT * FROM people) SELECT count(*) FROM recent' });
    await dev.idle();
    const r = await api('/workspaces/dev/radar');
    const c = r.circles.find((x: Circle) => x.slug === 'family') as Circle;
    const people = byName(c.tables!).people;
    assert.deepEqual([people.reads_7d, people.table_writes_7d, people.reads_30d, people.table_writes_30d, people.lean], [4, 1, 4, 1, 'read']);
    assert.deepEqual(counts(c.activity), [4, 1]);
    assert.deepEqual(counts(r.totals.activity), [4, 1]);
    const stored = await dev.pg.query<{ table_name: string }>('SELECT DISTINCT table_name FROM table_activity_daily ORDER BY 1');
    assert.deepEqual(stored.rows.map((x) => x.table_name), ['people'], 'CTE names are never recorded');
  } finally {
    await dev.close();
  }
});

test('reads vs. writes UI keeps the strict CSP and stays an abstract radar', async () => {
  const f = fixture();
  const page = await f.request('/');
  const csp = page.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self'; style-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  const js = readFileSync('public/app.js', 'utf8');
  const css = readFileSync('public/app.css', 'utf8');
  const html = readFileSync('public/index.html', 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /\son\w+=|<style|style=/i);
  assert.doesNotMatch(js, /\.setAttribute\(\s*['"]style['"]|\.innerHTML\s*=|insertAdjacentHTML|\.style\.|style:\s*['"{]/);
  // The meter is built with h()/svg() and styled from app.css, including the 390px phone layout.
  const meter = js.slice(js.indexOf('function rwMeter'), js.indexOf('function freshLegend'));
  assert.match(meter, /svg\('rect', \{ class: 'rw-reads'/);
  assert.match(meter, /'aria-label': label/);
  assert.doesNotMatch(meter, /innerHTML|style|sql|query/i);
  for (const cls of ['.rw-bar', '.rw-reads', '.rw-writes', '.rw-legend', '.rw-head']) assert.ok(css.includes(cls), cls);
  const phone = css.slice(css.indexOf('@media (max-width: 760px) {\n  .tree-row {'));
  assert.match(phone, /\.rw-text \{\s*display: none;/);
  assert.match(js, /rwMeter\(t\.activity/);
  assert.match(js, /rwMeter\(c\.activity/);
  assert.match(js, /rwLegend\(r\.totals\.activity\)/);
});
