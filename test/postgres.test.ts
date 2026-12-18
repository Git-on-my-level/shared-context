import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { postgres, type SqlConnection } from '../src/postgres.ts';
import { search } from '../src/model.ts';

function recording() {
  const calls: { sql: string; params: unknown[] }[] = [];
  const client: SqlConnection = {
    async connect() {
      calls.push({ sql: 'connect', params: [] });
    },
    async query(sql, params = []) {
      calls.push({ sql, params });
      return { rows: [] };
    },
    async end() {
      calls.push({ sql: 'end', params: [] });
    },
  };
  return { calls, db: postgres(() => client) };
}
test('SQL adapter sets a local principal and binds search inputs before commit', async () => {
  const { calls, db } = recording();
  const user = {
    id: crypto.randomUUID(),
    display_name: 'Example',
    email: 'user@example.test',
    avatar_url: null,
  };
  const circle = crypto.randomUUID();
  const filter = search.parse({
    query: "John's bill",
    kind: 'receipt',
    tags: ['wedding'],
    json_filters: { currency: 'USD' },
    since: '2026-01-01T00:00:00Z',
    pinned: true,
  });
  await db.transaction(async (store) => {
    await store.memberships({ user });
    await store.search(circle, filter);
  });
  assert.deepEqual(
    calls.slice(0, 2).map((c) => c.sql),
    ['connect', 'BEGIN'],
  );
  assert.match(calls[2].sql, /set_config\('sc.user_id',\$1,true\)/);
  assert.deepEqual(calls[2].params, [user.id, '']);
  assert.match(calls[4].sql, /sc_access\(circle_id,false\)/);
  assert.match(calls[4].sql, /ts_rank/);
  assert.doesNotMatch(calls[4].sql, /USD|receipt|John|wedding/);
  assert.deepEqual(calls[4].params, [
    circle,
    filter.query,
    true,
    filter.since,
    filter.kind,
    filter.tags,
    JSON.stringify(filter.json_filters),
    11,
    0,
  ]);
  assert.deepEqual(
    calls.slice(-2).map((c) => c.sql),
    ['COMMIT', 'end'],
  );
});
test('SQL adapter rolls back on failure and closes the connection', async () => {
  const { calls, db } = recording();
  await assert.rejects(
    db.transaction(async (store) => {
      await store.items([crypto.randomUUID()], [crypto.randomUUID()], true);
      throw new Error('cancel');
    }),
    /cancel/,
  );
  assert.match(calls[2].sql, /sc_access\(circle_id,true\) FOR UPDATE/);
  assert.deepEqual(
    calls.slice(-2).map((c) => c.sql),
    ['ROLLBACK', 'end'],
  );
});
