import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { sqlError } from '../src/sql-errors.ts';
import { appFixture, json, setup } from './fixture.ts';

test('failed commits carry a stable code: head_conflict vs constraint_violation, and report the rollback', async () => {
  const f = await setup();
  const t = await f.a('/tokens', 'POST', { label: 'W', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] }, 201);
  const circle = f.circle.slug;
  const first = await f.call(t.token, 'commit', {
    circle, expected_head: f.circle.head_commit_id, message: 'Seed',
    sql: "CREATE TABLE probe(id int primary key, body text); INSERT INTO probe VALUES(1,'a')",
  });

  // A stale head is a concurrency problem, with what the caller expected and what is current.
  const stale = await f.call(t.token, 'commit', { circle, expected_head: null, message: 'Stale', sql: "INSERT INTO probe VALUES(2,'b')" }, 409);
  assert.equal(stale.code, 'head_conflict');
  assert.equal(stale.head_commit_id, first.commit_id);
  assert.equal(stale.expected_head, null);

  // A constraint violation is a data problem; the whole commit rolled back and the head did not move.
  const dup = await f.call(t.token, 'commit', {
    circle, expected_head: first.commit_id, message: 'Dup',
    sql: "INSERT INTO probe VALUES(2,'b'); INSERT INTO probe VALUES(1,'dup')",
  }, 409);
  assert.equal(dup.code, 'constraint_violation');
  assert.match(dup.sqlstate, /^23/);
  assert.equal(dup.rolled_back, true);
  const rows = await f.call(t.token, 'query', { circle, sql: 'SELECT count(*) AS n FROM probe' });
  assert.equal(rows.rows[0].n, 1);
  const after = (await f.call(t.token, 'discover', { circle })).circles[0];
  assert.equal(after.head_commit_id, first.commit_id);
});

test('REST returns SQLSTATE for a constraint violation and masks internal database errors', async () => {
  const f = await setup();
  const path = '/workspaces/' + f.circle.workspace_slug + '/members';
  const input = { email: 'someone@example.test' };
  await f.a(path, 'POST', input, 201);
  const conflict = await f.a(path, 'POST', input, 409);
  assert.equal(conflict.code, 'constraint_violation');
  assert.equal(conflict.sqlstate, '23505');
  assert.equal(conflict.error, 'Already exists');

  for (const [code, status, message] of [
    ['XX000', 500, 'Internal error'],
    ['53200', 400, 'Invalid request'],
    [undefined, 500, 'Internal error'],
  ] as const) {
    const broken = appFixture({
      async transaction() {
        throw Object.assign(new Error(code ? 'Internal database diagnostic' : 'out of memory'), { code });
      },
    });
    const body = await json(await broken.request('/api/me'), status);
    assert.equal(body.error, message);
  }
});

test('a future numeric head returns head_ahead with the current head and commit ID', async () => {
  const { run, commit } = await setup();
  const first = await commit('CREATE TABLE probe(id int PRIMARY KEY)');
  for (const expected_head of [9999, '9999']) {
    const result = await run('commit', {
      expected_head, message: 'Future head', sql: 'INSERT INTO probe VALUES (1)',
    }, 409);
    assert.deepEqual(result, {
      error: `expected_head 9999 is ahead of the circle's current head ${first.head}; did an earlier commit fail?`,
      status: 409, code: 'head_ahead', head: first.head, head_commit_id: first.commit_id, expected_head: 9999,
    });
  }
  assert.deepEqual((await run('query', { sql: 'SELECT id FROM probe' })).rows, []);
});

test('sqlError recognizes resource limits and narrowly matches uncoded SQL driver errors', async () => {
  for (const code of ['53200', '54001']) {
    const result = sqlError(Object.assign(new Error('Resource limit reached'), { code }));
    assert.equal(result?.status, 400);
    assert.equal(result?.code, 'invalid_sql');
    assert.equal(result?.sqlstate, code);
  }
  // Infrastructure failures in class 53 stay 500s.
  for (const code of ['53100', '53300']) assert.equal(sqlError(Object.assign(new Error('Server limit'), { code })), undefined);
  for (const message of [
    'out of memory',
    'stack depth limit exceeded',
    'unnamed prepared statement does not exist',
    'bind message supplies 0 parameters, but prepared statement "" requires 1',
  ]) {
    assert.equal(sqlError(new Error(message))?.code, 'invalid_sql');
    assert.equal(sqlError(new Error(message), false), undefined);
  }
  assert.equal(sqlError(Object.assign(new Error('out of memory'), { code: 'XX000' })), undefined);
});
