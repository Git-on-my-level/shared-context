import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { appFixture, json, setup } from './fixture.ts';

test('failed commits carry a stable code: head_conflict vs constraint_violation, and report the rollback', async () => {
  const f = await setup();
  const t = await f.a('/tokens', 'POST', { label: 'W', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] }, 201);
  const circle = f.circle.slug;
  const first = await f.call(t.token, 'commit', {
    circle, expected_head: null, message: 'Seed',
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

  const broken = appFixture({
    async transaction() {
      throw Object.assign(new Error('Internal database diagnostic'), { code: 'XX000' });
    },
  });
  assert.deepEqual(await json(await broken.request('/api/me'), 500), { error: 'Internal error' });
});
