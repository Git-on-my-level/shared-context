import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { compactBacklog, compactExpiredHistory } from '../src/compaction.ts';
import { appFixture, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

const now = new Date('2025-12-01T00:00:00Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

test('Scale alone never touches commits, mixed plans share one oldest-first batch', async () => {
  const { pg, database } = await openPglite();
  try {
    await pg.exec(`
      INSERT INTO workspaces(slug,name,plan) VALUES ('large','Large','scale'),('small','Small','scale'),('paid','Paid','scale');
      INSERT INTO circles(workspace_id,slug,name,schema_name,role_name)
        SELECT id,slug,name,'c_'||left(md5(slug),12),'role_c_'||left(md5(slug),12) FROM workspaces;
      ALTER TABLE commits RENAME TO hidden_commits;
    `);
    for (const dryRun of [true, false])
      assert.deepEqual(await compactExpiredHistory(database, { now, dryRun }),
        { dryRun, eligible: 0, compacted: 0, estimatedBytesFreed: 0 });
    await pg.exec(`
      ALTER TABLE hidden_commits RENAME TO commits;
      UPDATE workspaces SET plan='free' WHERE slug='small';
      UPDATE workspaces SET plan='pro' WHERE slug='paid';
    `);
    for (const [slug, days] of [['large', 365], ['small', 45], ['paid', 91], ['paid', 89]] as const)
      await pg.query(`INSERT INTO commits(circle_id,author_email,message,sql_text,created_at)
        SELECT id,'agent@example.test',slug,'SELECT 1',$2 FROM circles WHERE slug=$1`, [slug, daysAgo(days)]);
    const compact = () => compactExpiredHistory(database, { now, maxCommits: 1 });
    const compacted = async () => (await pg.query('SELECT message FROM commits WHERE compacted_at IS NOT NULL ORDER BY created_at')).rows;
    assert.equal((await compact()).compacted, 1);
    assert.deepEqual(await compacted(), [{ message: 'paid' }]);
    assert.equal((await compact()).compacted, 1);
    assert.equal((await compact()).eligible, 0);
    assert.deepEqual(await compacted(), [{ message: 'paid' }, { message: 'small' }]);
  } finally {
    await pg.close();
  }
});

test('plan windows protect recent commits and unlimited plans, previews and writes are bounded', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit('CREATE TABLE records(id int primary key)');
    for (const age of [365, 91, 90, 31, 30, 29]) {
      const { commit_id } = await f.commit('INSERT INTO records VALUES (' + age + ')');
      await pg.query('UPDATE commits SET created_at=$2 WHERE id=$1', [commit_id, daysAgo(age)]);
    }
    const snapshot = async () => (await pg.query(`SELECT id,sql_text,compacted_at,
      (SELECT count(*) FROM commit_changes WHERE commit_id=h.id) AS changes FROM commits h ORDER BY seq`)).rows;
    const before = await snapshot();
    const usage = () => f.a('/workspaces/' + f.circle.workspace_slug + '/usage');
    assert.deepEqual((await usage()).billing.plans.map((p: { history_retention_days: number | null }) => p.history_retention_days),
      [90, null, null]);
    for (const [plan, days, eligible] of [
      ['swarm', null, 0], ['scale', null, 0], ['pro', 90, 2], ['free', 30, 4],
    ] as const) {
      await pg.query('UPDATE workspaces SET plan=$1', [plan]);
      assert.equal((await usage()).history_retention_days, days);
      const preview = await compactExpiredHistory(database, { now, dryRun: true });
      assert.equal(preview.eligible, eligible);
      assert.equal(preview.compacted, 0);
      assert.equal(preview.estimatedBytesFreed > 0, eligible > 0);
      assert.deepEqual(await snapshot(), before);
    }
    await assert.rejects(compactExpiredHistory(database, { maxCommits: 0 }), RangeError);
    const preview = await compactExpiredHistory(database, { now, maxCommits: 1, dryRun: true });
    assert.equal(preview.eligible, 1);
    const first = await compactExpiredHistory(database, { now, maxCommits: 1 });
    assert.equal(first.compacted, 1);
    assert.equal(first.estimatedBytesFreed, preview.estimatedBytesFreed);
    assert.deepEqual((await pg.query('SELECT created_at FROM commits WHERE compacted_at IS NOT NULL')).rows,
      [{ created_at: daysAgo(365) }]);
    await pg.exec("UPDATE workspaces SET plan='pro'");
    assert.equal((await compactExpiredHistory(database, { now })).compacted, 1);
    assert.equal((await compactExpiredHistory(database, { now })).compacted, 0);
    assert.deepEqual((await pg.query('SELECT created_at FROM commits WHERE compacted_at IS NOT NULL ORDER BY seq')).rows,
      [{ created_at: daysAgo(365) }, { created_at: daysAgo(91) }]);
  } finally {
    await pg.close();
  }
});

test('compaction preserves the chain, DDL and active trash, accounts for storage and blocks undo', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const create = await f.commit("CREATE TABLE records(id int primary key, note text); INSERT INTO records VALUES (1,'a')");
    const update = await f.commit("UPDATE records SET note='sensitive history'");
    const rename = await f.commit('ALTER TABLE records RENAME COLUMN note TO details');
    const drop = await f.commit('ALTER TABLE records DROP COLUMN details');
    await pg.query('UPDATE commits SET created_at=$1 WHERE id=ANY($2::uuid[])',
      [daysAgo(40), [create.commit_id, update.commit_id, rename.commit_id, drop.commit_id]]);
    const chain = async () => (await pg.query(`SELECT id,seq,parent_commit_id,message,tables_touched,row_changes_count,
      (SELECT head_commit_id FROM circles WHERE id=h.circle_id) AS head FROM commits h ORDER BY seq`)).rows;
    const historyBytes = async () => {
      const [row] = (await pg.query<{ history_bytes: string; expected: string }>(`SELECT c.history_bytes, coalesce(a.bytes,0) + coalesce(b.bytes,0) AS expected
        FROM circles c
        LEFT JOIN (SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM commits t GROUP BY circle_id) a ON a.circle_id=c.id
        LEFT JOIN (SELECT circle_id, sum(pg_column_size(t)) AS bytes FROM commit_changes t GROUP BY circle_id) b ON b.circle_id=c.id`)).rows;
      assert.equal(row.history_bytes, row.expected);
      return Number(row.history_bytes);
    };
    const before = await chain();
    const bytes = await historyBytes();
    assert.equal((await compactExpiredHistory(database, { now })).compacted, 3);
    assert.deepEqual(await chain(), before);
    assert.ok((await historyBytes()) < bytes);
    const { commits } = await f.run('history', { action: 'log' });
    const find = (id: string) => commits.find((c: { id: string }) => c.id === id);
    assert.equal(find(drop.commit_id).compacted_at, null);
    for (const [target, sql] of [[create, /CREATE TABLE/i], [update, /^$/], [rename, /RENAME COLUMN/i]]) {
      const commit_id = target.commit_id;
      const diff = await f.run('history', { action: 'diff', commit_id });
      assert.deepEqual(diff.changes, target === rename ? [] : [{
        table_name: 'records', op: target === create ? 'INSERT' : 'UPDATE', pk: { id: 1 }, before_diff: null, after_diff: null,
      }]);
      assert.match(diff.commit.sql_text, sql);
      for (const entry of [find(commit_id), diff.commit]) {
        assert.equal(entry.compacted, true);
        assert.equal(entry.compacted_at, now.toISOString());
        assert.equal(entry.revertable, false);
        assert.match(entry.warning, /retention/);
      }
      assert.equal((await f.run('history', { action: 'revert', commit_id }, 409)).code, 'history_compacted');
    }
    const blame = await f.run('history', { action: 'blame', table: 'records', pk: 1 });
    assert.deepEqual(blame.commits.map((h: { compacted: boolean }) => h.compacted), [true, true]);
    const feed = await f.run('changes');
    assert.equal(feed.commits.find((c: { commit_id: string }) => c.commit_id === create.commit_id).schema, true);
    assert.equal((await compactExpiredHistory(database, { now })).eligible, 0);
    await f.run('history', { action: 'revert', commit_id: drop.commit_id });
    assert.equal((await compactExpiredHistory(database, { now })).compacted, 1);
    await historyBytes();
  } finally {
    await pg.close();
  }
});

test('the scheduled backlog loop stops when drained or when its time budget is spent', async () => {
  const { pg, database } = await openPglite();
  try {
    await pg.exec(`
      INSERT INTO workspaces(slug,name,plan) VALUES ('small','Small','free');
      INSERT INTO circles(workspace_id,slug,name,schema_name,role_name)
        SELECT id,slug,name,'c_'||left(md5(slug),12),'role_c_'||left(md5(slug),12) FROM workspaces;`);
    const fill = (n: number) => pg.query(`INSERT INTO commits(circle_id,author_email,message,sql_text,created_at)
      SELECT c.id,'agent@example.test','old','SELECT 1',$2 FROM circles c, generate_series(1,$1::int)`, [n, daysAgo(45)]);
    const remaining = async () => (await pg.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM commits WHERE compacted_at IS NULL')).rows[0].n;
    let batches = 0;
    const counted: typeof database = { transaction(fn, options) { batches++; return database.transaction(fn, options); } };

    await fill(5);
    assert.deepEqual(await compactBacklog(counted, { now, maxCommits: 2 }), { compacted: 5, backlog: false });
    assert.equal(batches, 3);
    // An exact multiple needs one empty batch to confirm the backlog is gone.
    await fill(4);
    batches = 0;
    assert.deepEqual(await compactBacklog(counted, { now, maxCommits: 2 }), { compacted: 4, backlog: false });
    assert.equal(batches, 3);

    await fill(7);
    batches = 0;
    const start = Date.now();
    const clock = Date.now;
    // Each finished batch takes ten seconds of the twenty second budget.
    Date.now = () => start + batches * 10_000;
    try {
      assert.deepEqual(await compactBacklog({
        async transaction(fn, options) {
          Date.now = clock;
          try { return await counted.transaction(fn, options); }
          finally { Date.now = () => start + batches * 10_000; }
        },
      }, { now, maxCommits: 2 }), { compacted: 4, backlog: true });
    } finally { Date.now = clock; }
    assert.equal(batches, 2);
    assert.equal(await remaining(), 3);
  } finally {
    await pg.close();
  }
});
