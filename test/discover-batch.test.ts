import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, setup, setupAgent } from './fixture.ts';
import { discoverCircles } from '../src/context.ts';
import { freshness } from '../src/files.ts';
import { describe } from '../src/engine.ts';
import { postgres } from '../src/postgres.ts';

test('three-circle discovery batches metadata and isolates failing probes', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const circles = [f.circle];
    for (const slug of ['garden', 'home'])
      circles.push((await f.a('/circles', 'POST', { name: slug, slug, template: 'starter' }, 201)).circle);
    const { token } = await f.a('/tokens', 'POST', {
      label: 'All', scopes: ['read', 'write'], allowed_circle_ids: circles.map(c => c.id),
    }, 201);
    for (const c of circles) {
      await f.call(token, 'commit', {
        circle: c.slug, message: 'Seed',
        sql: 'CREATE VIEW v_stale_queue AS SELECT 1 AS n',
      });
      await pg.query(`INSERT INTO files(circle_id,s3_key,filename,mime_type,uploaded_by,status)
        VALUES($1,$2,'a.png','image/png','test','ready')`, [c.id, c.slug]);
    }
    const calls: string[] = [];
    const traced = postgres(() => ({
      async connect() {}, async end() {},
      async query(sql, params) {
        calls.push(sql);
        return pg.query<Record<string, unknown>>(sql, params);
      },
    }));
    const summary = await traced.transaction(async db =>
      discoverCircles(db.query, await db.memberships({ user: f.user }), undefined, undefined, 'summary'), true);
    // 04dcc0b used 70 client calls (BEGIN, settings, memberships, 3 × 22 probes, COMMIT).
    assert.ok(calls.length <= 25, `expected at most 25 calls, saw ${calls.length}`);
    assert.equal(calls.filter(sql => sql.startsWith('SAVEPOINT discover_summary')).length, 1);
    assert.equal(calls.filter(sql => sql.includes('JOIN public.circle_projections')).length, 1);
    assert.equal(calls.filter(sql => sql.includes('AS unique_key')).length, 1);
    assert.doesNotMatch(calls.join('\n'), /pg_get_viewdef|json_agg|fresh_commit|fresh_files_columns/i);
    assert.deepEqual(calls.filter(sql => sql.includes('statement_timeout')),
      ["SET LOCAL statement_timeout = '1500ms'", 'RESET statement_timeout']);
    assert.deepEqual(summary.circles.map(c => c.slug), ['family', 'garden', 'home']);
    for (const c of summary.circles) {
      assert.equal(c.freshness.stale_count, 1);
      assert.equal(c.freshness.unregistered_files_count, 1);
    }

    calls.length = 0;
    await traced.transaction(async db =>
      discoverCircles(db.query, await db.memberships({ user: f.user }), undefined, undefined, 'full'), true);
    assert.deepEqual(calls.filter(sql => sql.startsWith('SAVEPOINT ')), ['SAVEPOINT discover_columns', 'SAVEPOINT discover_full']);
    const members = await database.transaction(db => db.memberships({ user: f.user }), true);
    const middle = members[1].schema_name;
    await pg.exec(`CREATE OR REPLACE VIEW "${middle}".v_stale_queue AS SELECT 1 AS n WHERE 1/0=0;
      ALTER TABLE "${middle}".files ADD COLUMN extra text NOT NULL`);
    for (const detail of ['summary', 'full']) {
      const response = await f.call(token, 'discover', { detail });
      assert.deepEqual(response.circles.map((c: { slug: string }) => c.slug), ['family', 'garden', 'home']);
      for (const [i, c] of response.circles.entries()) {
        assert.deepEqual(Object.keys(c).sort(), [
          'workspace_slug', 'workspace_name', 'id', 'name', 'slug', 'aliases', 'description', 'head_commit_id',
          'allow_agent_ddl', 'archived_at', 'role', 'members_count', 'permissions', 'head', 'source_actor',
          'untrusted_content', 'tables_total', 'freshness', 'tables', ...(detail === 'full' ? ['commits'] : []),
        ].sort());
        assert.deepEqual(c.freshness, {
          review_due: { total: 0, by_table: {} },
          last_commit_at: new Date(members[i].head_created_at!).toISOString(), unregistered_files_count: 1,
          ...(i === 1 ? { stale_count: null, stale_reason: 'unavailable',
            files_table_issue: 'extra is NOT NULL without a default' } : { stale_count: 1 }),
        });
        const [changes, commits, files, view] = c.tables;
        assert.equal(c.tables_total, 4);
        assert.equal(changes.name, '_changes');
        assert.equal(commits.name, '_commits');
        assert.match(changes.comment, /Read-only row history/);
        assert.equal(changes.definition, undefined);
        if (detail === 'summary') {
          assert.deepEqual(files, { name: 'files', kind: 'table', approx_rows: 0 });
          assert.deepEqual(view, { name: 'v_stale_queue', kind: 'view', approx_rows: null });
        } else {
          assert.equal(c.commits[0].created_at, c.freshness.last_commit_at);
          assert.equal(files.columns.length, i === 1 ? 8 : 7);
          assert.deepEqual(files.columns[0], { name: 'file_id', type: 'uuid', pk: true, nullable: false });
          assert.match(view.definition, /SELECT 1 AS n/);
          assert.deepEqual(Object.keys(view).sort(), ['approx_rows', 'columns', 'comment', 'definition', 'kind', 'name']);
        }
      }
    }
    assert.doesNotMatch(JSON.stringify(await f.a('/me')), /head_created_at/);
  } finally {
    await pg.close();
  }
});

test('standalone describe and freshness distinguish absent and null head timestamps', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE items (id int PRIMARY KEY)');
  await f.db.transaction(async db => {
    const [member] = await db.memberships({ user: f.user });
    const { freshnessTables, tables } = await describe(db.query, member);
    assert.ok(tables.some(t => t.name === 'items'));
    const start = f.calls.length;
    const read = (head_created_at: typeof member.head_created_at) =>
      freshness(db.query, { ...member, head_created_at }, freshnessTables);
    const known = await read(member.head_created_at);
    assert.ok(known.last_commit_at);
    assert.equal((await read(null)).last_commit_at, null);
    // Each read probes the files count (5 calls) and columns (3 calls).
    assert.equal(f.calls.length - start, 2 * (5 + 3));
    assert.ok(!f.calls.slice(start).includes('SAVEPOINT fresh_commit'));
    assert.deepEqual(await read(undefined), known);
    assert.ok(f.calls.slice(start).includes('SAVEPOINT fresh_commit'));
  }, true);
});

test('past expires_at values are flagged by query and counted in freshness', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit(`CREATE TABLE metrics (id int PRIMARY KEY, n int, expires_at timestamptz);
      CREATE TABLE both_dates (id int PRIMARY KEY, review_by date, expires_at timestamp, status text);
      INSERT INTO metrics VALUES (1,10,'2999-01-01'), (2,20,'2020-01-01T00:00:00Z'), (3,30,NULL), (4,40,'infinity');
      INSERT INTO both_dates VALUES (1,'2000-01-01','2000-01-01','active'), (2,'2999-01-01','2000-01-01',NULL),
        (3,'2000-01-01',NULL,'active'), (4,NULL,'2000-01-01','closed'), (5,NULL,NULL,'active')`);
    const run = (sql: string) => f.run('query', { sql });
    const mixed = await run('SELECT * FROM metrics ORDER BY id');
    assert.deepEqual(mixed.expired_rows, { count: 1, column: 'expires_at', indices: [1] });
    assert.deepEqual(Object.keys(mixed.rows[1]), ['id', 'n', 'expires_at'], 'rows are unchanged');
    for (const type of ['text', 'date', 'timestamp'])
      assert.deepEqual((await run(`SELECT expires_at::${type} AS expires_at FROM metrics WHERE id=2`)).expired_rows?.indices, [0], type);
    for (const sql of ['SELECT * FROM metrics WHERE id<>2', 'SELECT id FROM metrics', "SELECT 'soon' AS expires_at", 'SELECT 5 AS expires_at'])
      assert.ok(!('expired_rows' in await run(sql)), sql);
    // Indices describe the rows actually returned after the byte limit.
    const cut = await run("SELECT g AS id, repeat('x',4000) AS body, '2020-01-01'::timestamptz AS expires_at FROM generate_series(1,20) g");
    assert.equal(cut.truncated_by, 'bytes');
    assert.deepEqual(cut.expired_rows.indices, cut.rows.map((_: unknown, i: number) => i));

    const due = { total: 4, by_table: { both_dates: 3, metrics: 1 } };
    assert.deepEqual((await f.run('discover')).circles[0].freshness.review_due, due);
    const full = (await f.run('discover', { circle: 'family' })).circles[0];
    assert.deepEqual(full.freshness.review_due, due);
    assert.ok(full.tables.every((t: object) => !('review_columns' in t)));
    const { review } = (await f.a('/circles/family/summary')).circle;
    assert.deepEqual([review.tracked, review.stale], [6, 4]);
  } finally {
    await pg.close();
  }
});

test('review_due spans tables independently of the stale queue and discover filters', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit(`CREATE TABLE decisions (id int PRIMARY KEY, review_by date, status text);
      CREATE TABLE tasks (id int PRIMARY KEY, review_by timestamp);
      CREATE TABLE other (id int PRIMARY KEY, review_by text);
      INSERT INTO decisions VALUES (1,'2000-01-01','accepted'), (2,'2000-01-01',NULL),
        (3,'2000-01-01','Archived'), (4,'2000-01-01','CLOSED'), (5,'2000-01-01','retired'),
        (6,'2000-01-01','superseded'), (7,'2000-01-01','revoked'), (8,'2999-01-01','accepted');
      INSERT INTO tasks VALUES (1,'2000-01-01'), (2,NULL);
      INSERT INTO other VALUES (1,'not a date')`);
    // Push the review tables beyond both the discover and radar detail pages.
    await f.commit(Array.from({ length: 41 }, (_, i) => `CREATE TABLE a${i} (id int PRIMARY KEY)`).join(';'));
    const due = { total: 3, by_table: { decisions: 2, tasks: 1 } };
    const summary = (await f.run('discover', {})).circles[0].freshness;
    assert.deepEqual(summary.review_due, due);
    assert.equal(summary.stale_reason, 'no_v_stale_queue');
    await f.commit('CREATE VIEW v_stale_queue AS SELECT id FROM tasks WHERE id < 0');
    const full = (await f.run('discover', { circle: 'family', tables: ['other'] })).circles[0];
    assert.deepEqual(full.tables.map((t: { name: string }) => t.name), ['other']);
    assert.deepEqual(full.freshness.review_due, due);
    assert.equal(full.freshness.stale_count, 0);
    assert.equal((await f.a('/circles/family/summary')).circle.review.stale, due.total);

    // Simulate a failed scan inside PostgreSQL so the next probe needs a rollback.
    await database.transaction(async db => {
      const members = await db.memberships({ user: f.user });
      const result = await discoverCircles((sql, params) =>
        sql.includes('review_by<now()') ? db.query('SELECT 1/0') : db.query(sql, params), members, undefined);
      const fresh = result.circles[0].freshness;
      assert.equal(fresh.review_due, null);
      assert.equal(fresh.stale_count, 0);
      assert.equal(fresh.unregistered_files_count, 0);
    }, true);
  } finally {
    await pg.close();
  }
});
