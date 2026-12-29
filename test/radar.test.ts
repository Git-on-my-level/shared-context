import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { file, fixture, googleEmail } from './fixture.ts';
import { freshness, trend } from '../src/radar.ts';

const DAY = 86400000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
// test/local.ts sizes each table as 8 KiB plus 100 bytes per row.
const size = (rows: number) => 8192 + 100 * rows;

test('freshness and trend buckets', async () => {
  const now = Date.now();
  assert.equal(freshness(null, now), 'empty');
  assert.equal(freshness(now - 2 * DAY, now), 'active');
  assert.equal(freshness(now - 20 * DAY, now), 'quiet');
  assert.equal(freshness(now - 40 * DAY, now), 'stale');
  assert.equal(trend(5, 5, now - DAY, now), 'new');
  assert.equal(trend(0, 0, now - 60 * DAY, now), 'idle');
  assert.equal(trend(10, 12, now - 60 * DAY, now), 'up');
  assert.equal(trend(0, 9, now - 60 * DAY, now), 'down');
  assert.equal(trend(3, 13, now - 60 * DAY, now), 'flat');
});

async function world() {
  const f = fixture();
  const a = f.api(await f.login());
  const ws = (await a('/workspaces')).workspaces[0];
  const notes = (await a('/circles', 'POST', { name: 'Notes', slug: 'notes', template: 'knowledge' }, 201)).circle;
  const archive = (await a('/circles', 'POST', { name: 'Archive', slug: 'archive', template: 'starter' }, 201)).circle;
  const token = await a('/tokens', 'POST',
    { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [notes.id, archive.id] }, 201);
  const run = (name: string, args: object, status = 200) => f.call(token.token, name, args, status);
  await run('commit', {
    circle: 'notes',
    message: 'Capture three facts',
    sql: `INSERT INTO items (slug,kind,title,body,review_by) VALUES
      ('a','fact','A','x','${ago(3)}'), ('b','fact','B','x','${ago(-3)}'), ('c','fact','C','x',NULL)`,
  });
  await run('commit', { circle: 'notes', message: 'Retire b', sql: "UPDATE items SET status='archived' WHERE slug='b'" });
  const upload = await run('files', { action: 'request_upload', circle: 'notes', ...file });
  f.objects.set(upload.upload_url.split('/put/')[1], file.size_bytes);
  await run('files', { action: 'finalize_upload', file_id: upload.file_id });
  await run('commit', {
    circle: 'archive',
    message: 'Old ledger',
    sql: 'CREATE TABLE ledger (id int PRIMARY KEY, memo text); INSERT INTO ledger VALUES (1,\'x\'),(2,\'y\')',
  });
  // Age the archive so it reads as stale.
  f.sql.exec(`UPDATE commits SET created_at='${ago(40)}' WHERE circle_id='${archive.id}';
    UPDATE commit_changes SET created_at='${ago(40)}' WHERE circle_id='${archive.id}';
    UPDATE circles SET created_at='${ago(45)}' WHERE id='${archive.id}'`);
  return { f, a, ws, notes, archive };
}

test('radar reports footprint, row counts, staleness, momentum and pulse per circle and table', async () => {
  const { a, ws, notes, archive } = await world();
  const r = await a('/workspaces/' + ws.slug + '/radar');
  assert.deepEqual(r.workspace, { slug: ws.slug, name: ws.name, role: 'owner' });
  assert.deepEqual(r.windows, { recent_days: 7, trend_days: 30 });
  assert.deepEqual(r.circles.map((c: { slug: string }) => c.slug), ['notes', 'archive']);
  const [n, old] = r.circles;

  // Footprint: tables + verified files.
  const tables = Object.fromEntries(n.tables.map((t: { name: string }) => [t.name, t]));
  assert.equal(tables.items.rows, 3);
  assert.equal(tables.items.rows_exact, true);
  assert.equal(tables.items.bytes, size(3));
  assert.equal(tables.decisions.rows, 0);
  assert.equal(tables.v_stale_queue.kind, 'view');
  assert.equal(tables.v_stale_queue.rows, null);
  assert.equal(n.tables_count, 3);
  assert.equal(n.views_count, 2);
  assert.equal(n.rows, 3);
  assert.equal(n.postgres_bytes, size(3) + 2 * size(0));
  assert.equal(n.s3_bytes, file.size_bytes);
  assert.ok(n.history_bytes > 0);
  assert.equal(n.bytes, n.postgres_bytes + n.history_bytes + file.size_bytes);
  assert.deepEqual(n.files, { count: 1, bytes: file.size_bytes, kinds: [{ kind: 'images', count: 1, bytes: file.size_bytes }] });
  assert.equal(n.tables[0].name, 'items', 'largest table first');

  // Freshness: active rows with an overdue review_by are stale; archived rows are not counted.
  assert.deepEqual(tables.items.review, { tracked: 1, stale: 1, active: 2 });
  assert.equal(tables.decisions.review, null);
  assert.deepEqual(n.review, { tracked: 1, stale: 1 });
  assert.equal(tables.items.freshness, 'active');
  assert.equal(tables.decisions.freshness, 'empty');
  assert.equal(n.freshness, 'active');
  assert.equal(old.freshness, 'stale');
  assert.equal(old.trend, 'idle');
  assert.equal(n.trend, 'new');

  // Momentum: the seed commit plus two agent commits; three inserts and one update.
  assert.equal(n.commits_total, 3);
  assert.equal(n.commits_7d, 3);
  assert.equal(n.rows_written_7d, 4);
  assert.equal(tables.items.table_writes_7d, 4);
  assert.equal(old.commits_7d, 0);
  assert.equal(old.commits_30d, 0);
  assert.equal(old.commits_total, 2);
  assert.equal(old.rows, 2);
  assert.equal(old.tables[0].freshness, 'stale');
  assert.equal(old.allow_agent_ddl, true);
  assert.equal(n.allow_agent_ddl, true);
  assert.deepEqual(n.contributors.map((c: { agent_label: string | null; commits: number }) => [c.agent_label, c.commits]),
    [['Agent', 2], [null, 1]]);
  assert.equal(n.contributors[0].author_email, googleEmail);

  // Pulse: newest first across circles, abstract commit metadata only.
  assert.deepEqual(r.pulse.slice(0, 3).map((p: { message: string }) => p.message),
    ['Retire b', 'Capture three facts', 'Start from the Knowledge template']);
  assert.equal(r.pulse[0].agent_label, 'Agent');
  assert.equal(r.pulse[0].circle_slug, 'notes');
  assert.equal(r.pulse.at(-1).message, 'Old ledger');
  assert.ok(r.pulse.every((p: object) => !('sql_text' in p)));

  assert.equal(r.totals.circles, 2);
  assert.equal(r.totals.bytes, n.bytes + old.bytes);
  assert.equal(r.totals.history_bytes, n.history_bytes + old.history_bytes);
  assert.equal(r.totals.rows, 5);
  assert.equal(r.totals.files, 1);
  assert.equal(r.totals.stale_rows, 1);
  assert.deepEqual(r.totals.freshness, { active: 1, quiet: 0, stale: 1, empty: 0 });

  const s = await a('/circles/notes/summary');
  assert.equal(s.circle.id, notes.id);
  assert.equal(s.circle.head_commit_id, (await a('/circles')).circles.find((c: { id: string }) => c.id === notes.id).head_commit_id);
  assert.equal(s.circle.rows, 3);
  assert.equal(s.pulse.length, 3);
  assert.ok(s.pulse.every((p: { circle_slug: string }) => p.circle_slug === 'notes'));
  assert.ok(archive.id);
});

test('radar respects workspace and circle access', async () => {
  const { f, a, ws } = await world();
  const path = '/workspaces/' + ws.slug;
  // An empty workspace renders cleanly.
  const { workspace } = await a('/workspaces', 'POST', { name: 'Empty' }, 201);
  const empty = await a('/workspaces/' + workspace.slug + '/radar');
  assert.deepEqual(empty.circles, []);
  assert.deepEqual(empty.pulse, []);
  assert.equal(empty.totals.bytes, 0);

  await a(path + '/members', 'POST', { email: 'bob@example.test', role: 'member' }, 201);
  await a(path + '/members', 'POST', { email: 'carol@example.test', role: 'admin' }, 201);
  const bob = f.api(await f.login('bob@example.test'));
  const carol = f.api(await f.login('carol@example.test'));

  // A plain member sees nothing until added to a circle, then only that circle.
  assert.deepEqual((await bob(path + '/radar')).circles, []);
  await a('/circles/archive/members', 'POST', { email: 'bob@example.test', role: 'reader' }, 201);
  const mine = await bob(path + '/radar');
  assert.deepEqual(mine.circles.map((c: { slug: string }) => c.slug), ['archive']);
  assert.equal(mine.circles[0].access, 'data');
  assert.ok(mine.pulse.every((p: { circle_slug: string }) => p.circle_slug === 'archive'));
  await bob('/circles/notes/summary', 'GET', undefined, 404);
  assert.equal((await bob('/circles/archive/summary')).circle.slug, 'archive');

  // A workspace admin without membership gets aggregate numbers, never names or messages.
  const admin = await carol(path + '/radar');
  assert.equal(admin.circles.length, 2);
  for (const c of admin.circles) {
    assert.equal(c.access, 'metadata');
    assert.equal(c.tables, null);
    assert.equal(c.contributors, null);
    assert.equal(c.files.kinds, null);
  }
  assert.equal(admin.circles[0].rows, 3);
  assert.deepEqual(admin.pulse, []);
  await carol('/circles/notes/summary', 'GET', undefined, 404);

  // Outsiders and signed-out callers get nothing.
  const dave = f.api(await f.login('dave@example.test'));
  await dave(path + '/radar', 'GET', undefined, 404);
  await bob('/workspaces/' + workspace.slug + '/radar', 'GET', undefined, 404);
  const anonymous = await f.request('/api' + path + '/radar');
  assert.equal(anonymous.status, 401);
});

test('radar skips history queries for a circle with no commits', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  // Simulate an older circle that predates automatic seeding.
  const { circle } = await a('/circles', 'POST', { name: 'Empty', slug: 'empty' }, 201);
  f.sql.exec(`UPDATE circles SET head_commit_id=NULL WHERE id='${circle.id}';
    DELETE FROM commits WHERE circle_id='${circle.id}'`);
  const start = f.calls.length;
  const report = await a('/circles/empty/summary');
  assert.equal(report.circle.commits_total, 0);
  assert.deepEqual(report.circle.contributors, []);
  assert.deepEqual(report.pulse, []);
  assert.doesNotMatch(f.calls.slice(start).join('\n'), /FROM commit_changes|GROUP BY circle_id,author_email|ORDER BY created_at DESC LIMIT/);
});
