import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { fitResults } from '../src/engine.ts';
import { appFixture, file, json, setup, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

type Agent = Awaited<ReturnType<typeof setupAgent>>;
const rest = async (f: Agent, path: string, body: unknown, status = 200, token = f.token.token) =>
  json(await f.request('/api/circles/' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), status);

test('a query batch runs every statement in one repeatable-read snapshot with one head', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE notes (id int PRIMARY KEY, title text); INSERT INTO notes VALUES (1,\'a\'),(2,\'b\')');
  const queries = [
    { name: 'total', sql: 'SELECT count(*) AS n FROM notes' },
    { sql: 'SELECT title FROM notes WHERE id=$1', params: [2] },
    { name: 'last', sql: 'SELECT max(id) AS id FROM notes' },
  ];
  for (const send of [() => f.run('query', { queries }), () => rest(f, 'family/queries', { queries })]) {
    f.calls.length = 0;
    const batch = await send();
    // Head, authorization and every SELECT share this one transaction. Only usage recording may follow it.
    const begins = f.calls.filter(s => s.startsWith('BEGIN'));
    assert.equal(begins[0], 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const end = f.calls.indexOf('COMMIT');
    assert.equal(f.calls.slice(0, end).filter(s => s.startsWith('SELECT CASE WHEN seq = 1')).length, 3);
    assert.equal(batch.head, 2);
    assert.deepEqual(batch.results.map((r: any) => [r.name, r.truncated]), [['total', false], [undefined, false], ['last', false]]);
    assert.deepEqual([batch.results[0].rows, batch.results[1].rows], [[{ n: 2 }], [{ title: 'b' }]]);
    assert.ok(batch.results.every((r: object) => !('head' in r)));
  }
  // The single form keeps its shape and transaction mode.
  f.calls.length = 0;
  const single = await f.run('query', { sql: 'SELECT id FROM notes ORDER BY id' });
  assert.ok(f.calls.includes('BEGIN TRANSACTION READ ONLY'));
  assert.deepEqual([single.head, single.rows, single.truncated, 'results' in single], [2, [{ id: 1 }, { id: 2 }], false, false]);
});

test('query batches validate their shape and guard every statement before running any', async () => {
  const f = await setup();
  const one = { sql: 'SELECT 1 AS n' };
  for (const args of [{}, { sql: 'SELECT 1', queries: [one] }, { queries: [] }, { queries: Array(11).fill(one) }, { queries: [one], params: [1] }]) {
    const { error } = await json(await f.rpc(f.token.token, 'tools/call', { name: 'query', arguments: args }));
    assert.equal(error.code, -32602, JSON.stringify(args));
  }
  for (const sql of ['DELETE FROM files', 'SELECT pg_sleep(1)', 'SELECT 1; SELECT 2']) {
    f.calls.length = 0;
    const failure = await f.run('query', { queries: [one, { sql }] }, 400);
    assert.equal(failure.statement, 1, sql);
    assert.match(failure.error, /^queries\[1\]: /);
    assert.ok(!f.calls.some(s => s.startsWith('SELECT CASE WHEN seq = 1')), 'nothing ran');
    assert.match((await rest(f, 'family/queries', { queries: [one, { sql }] }, 400)).error, /^queries\[1\]: /);
  }
  await rest(f, 'family/queries', { sql: 'SELECT 1' }, 400);
  await rest(f, 'family/queries', { queries: [one] }, 401, 'sc_wrong');
  const { circle: other } = await f.a('/circles', 'POST', { name: 'Other' }, 201);
  assert.equal((await rest(f, other.id + '/queries', { queries: [one] }, 403)).code, 'token_not_scoped');
});

test('on PostgreSQL batches share 32 KiB, report runtime errors and read several circles', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit("CREATE TABLE big (id int PRIMARY KEY, body text); INSERT INTO big SELECT i,repeat('é',500) FROM generate_series(1,200) AS i");
    const queries = [
      { name: 'big', sql: 'SELECT * FROM big ORDER BY id' },
      { name: 'small', sql: 'SELECT id FROM big ORDER BY id LIMIT 3' },
      { name: 'big2', sql: 'SELECT * FROM big ORDER BY id DESC' },
    ];
    for (const batch of [await f.run('query', { queries }), await rest(f, 'family/queries', { queries })]) {
      const bytes = Buffer.byteLength(JSON.stringify(batch));
      assert.ok(bytes <= 32768 && bytes > 30000, String(bytes));
      const [big, small, big2] = batch.results;
      assert.deepEqual(small, { name: 'small', truncated: false, rows: [{ id: 1 }, { id: 2 }, { id: 3 }] });
      for (const r of [big, big2]) {
        assert.deepEqual([r.truncated, r.truncated_by, r.returned], [true, 'bytes', r.rows.length]);
        assert.ok(r.rows.length > 10 && r.matched_at_least > r.rows.length && r.hint);
      }
    }
    const broken = [{ sql: 'SELECT id FROM big LIMIT 1' }, { sql: 'SELECT missing FROM big' }];
    for (const failure of [await f.run('query', { queries: broken }, 400), await rest(f, 'family/queries', { queries: broken }, 400)]) {
      assert.match(failure.error, /missing/);
      assert.deepEqual([failure.code, failure.statement], ['invalid_sql', 1]);
    }
    const { circle } = await f.a('/circles', 'POST', { name: 'Second', slug: 'second', template: 'starter' }, 201);
    const both = await f.a('/tokens', 'POST', { label: 'Both', scopes: ['read'], allowed_circle_ids: [f.circle.id, circle.id] }, 201);
    const multi = await f.call(both.token, 'query', { circles: ['family', 'second'],
      queries: [{ sql: 'SELECT max(head) AS n FROM family._commits' }, { sql: 'SELECT count(*) AS n FROM family.big' }, { sql: 'SELECT count(*) AS n FROM second.files' }] });
    assert.deepEqual(multi.heads, { family: 2, second: 1 });
    assert.deepEqual(multi.results.map((r: any) => r.rows[0].n), [2, 200, 0]);
  } finally {
    await pg.close();
  }
});

test('clipping keeps one bounded row and recounts expired rows', () => {
  const result = { truncated: false, expired_rows: { count: 2, column: 'expires_at' as const, indices: [0, 1] },
    rows: [0, 1].map(id => ({ id, expires_at: '2000-01-01', body: 'x'.repeat(5000) })) };
  const [clipped] = fitResults([result], results => JSON.stringify(results).length <= 6000);
  assert.deepEqual([clipped.rows.length, clipped.expired_rows?.indices], [1, [0]]);
  const [tiny] = fitResults([result], results => JSON.stringify(results).length <= 600);
  assert.deepEqual(tiny.rows, [{ id: 0, expires_at: '2000-01-01', body: { $truncated_bytes: 5002 } }]);
  return Promise.resolve();
});

test('search matches every word across columns, quoted phrases and literal wildcards', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit(`CREATE TABLE docs (area text, id int, title text, body text, PRIMARY KEY (area, id));
      INSERT INTO docs VALUES ('a',1,'Launch plan','Ship in May'),('a',2,'Plan','The launch slipped'),('a',3,'Launch','100% done'),
        ('a',4,'"kind":"x"','100 percent');
      CREATE VIEW recent AS SELECT title FROM docs WHERE id=3`);
    const find = async (query: string, extra = {}) => (await f.run('search', { query, ...extra })).matches;
    const ids = async (query: string) => (await find(query)).filter((m: any) => m.table === 'docs').map((m: any) => m.row.id).sort();
    assert.deepEqual(await ids('launch'), [1, 2, 3]);
    assert.deepEqual(await ids('launch plan'), [1, 2], 'words may sit in different columns');
    assert.deepEqual(await ids('plan may launch'), [1]);
    assert.deepEqual(await ids('"launch plan"'), [1]);
    assert.deepEqual(await ids('"launch plan" slipped'), []);
    assert.deepEqual(await ids('launch 100%'), [3]);
    assert.deepEqual(await ids('la_nch'), []);
    assert.deepEqual(await ids('"kind":"x"'), [4], 'quotes inside one word are literal');
    assert.deepEqual(await ids('"done'), []);

    const [compact] = await find('launch may', { include_row: false });
    assert.deepEqual(compact, { circle: f.circle.workspace_slug + '/family', table: 'docs', matched_column: 'title', snippet: 'Launch plan', pk: { area: 'a', id: 1 } });
    assert.equal((await find('launch', { include_row: false })).find((m: any) => m.table === 'recent').pk, null);

    await f.commit("CREATE TABLE wide (id int PRIMARY KEY, body text); INSERT INTO wide SELECT i,repeat('pad ',CASE WHEN i%2=0 THEN 3000 ELSE 500 END) || 'needle ' || repeat('pad ',500) FROM generate_series(1,60) AS i");
    const full = await f.run('search', { query: 'pad needle', limit: 50 });
    const slim = await f.run('search', { query: 'needle', limit: 50, include_row: false });
    assert.ok(full.matches.length < 25);
    assert.equal(slim.matches.length, 50);
    assert.ok(slim.matches.every((m: any) => m.snippet.includes('needle') && !('row' in m)));
    assert.ok(Buffer.byteLength(JSON.stringify(slim)) <= 32768);
  } finally {
    await pg.close();
  }
});

test('caller attribution keeps 80 characters and the whole author label stays within 160', async () => {
  const f = await setup();
  const caller = 'omi-workspace:infra/finops/margin/snapshot_nightly_margin_report.py';
  const author = async () => (await f.run('history', { action: 'log', limit: 1 })).commits[0].author_agent_label;
  await f.run('commit', { message: 'One', sql: 'CREATE TABLE a (id int PRIMARY KEY)', agent_label: caller });
  assert.equal(await author(), 'Agent (' + caller + ')');
  await f.run('commit', { message: 'Two', sql: 'INSERT INTO a VALUES (1)', agent_label: 'y'.repeat(200) });
  assert.equal(await author(), 'Agent (' + 'y'.repeat(80) + ')');
  await f.a('/tokens/' + f.token.id, 'PATCH', { label: 'T'.repeat(80) });
  await f.run('commit', { message: 'Three', sql: 'INSERT INTO a VALUES (2)', agent_label: 'y'.repeat(80) });
  assert.equal((await author()).length, 160);
});

test('a read-only token can get a download URL over REST', async () => {
  const f = await setup();
  const upload = await rest(f, 'family/files', { ...file });
  f.objects.set(upload.upload_url.split('/put/')[1], file.size_bytes);
  await rest(f, 'family/files', { action: 'finalize_upload', file_id: upload.file_id });
  const reader = await f.a('/tokens', 'POST', { label: 'Reader', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const link = await rest(f, 'family/files', { action: 'get_download_url', file_id: upload.file_id }, 200, reader.token);
  assert.match(link.download_url, /^https:\/\/storage\.test\/get\//);
  await rest(f, 'family/files', { action: 'delete', file_id: upload.file_id }, 400);
});
