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

    const members = await database.transaction(db => db.memberships({ user: f.user }), true);
    const middle = members[1].schema_name;
    await pg.exec(`CREATE OR REPLACE VIEW "${middle}".v_stale_queue AS SELECT 1 AS n WHERE 1/0=0;
      ALTER TABLE "${middle}".files ADD COLUMN extra text NOT NULL`);
    for (const detail of ['summary', 'full']) {
      const response = await f.call(token, 'discover', { detail });
      assert.deepEqual(response.circles.map((c: { slug: string }) => c.slug), ['family', 'garden', 'home']);
      for (const [i, c] of response.circles.entries()) {
        assert.deepEqual(Object.keys(c).sort(), [
          'workspace_slug', 'workspace_name', 'id', 'name', 'slug', 'description', 'head_commit_id',
          'allow_agent_ddl', 'archived_at', 'role', 'members_count', 'permissions', 'head', 'source_actor',
          'untrusted_content', 'tables_total', 'freshness', 'tables', ...(detail === 'full' ? ['commits'] : []),
        ].sort());
        assert.deepEqual(c.freshness, {
          last_commit_at: new Date(members[i].head_created_at!).toISOString(), unregistered_files_count: 1,
          ...(i === 1 ? { stale_count: null, stale_reason: 'unavailable',
            files_table_issue: 'extra is NOT NULL without a default' } : { stale_count: 1 }),
        });
        const [, files, view] = c.tables;
        assert.equal(c.tables_total, 3);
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
