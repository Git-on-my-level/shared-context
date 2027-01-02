import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { write } from '../src/engine.ts';
import { appFixture, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

async function agents(run: (f: Awaited<ReturnType<typeof twoAgents>>) => Promise<void>) {
  const { pg, database } = await openPglite();
  try {
    await run(await twoAgents(database));
  } finally {
    await pg.close();
  }
}
async function twoAgents(database: Awaited<ReturnType<typeof openPglite>>['database']) {
  const f = await setupAgent(appFixture(database));
  const other = await f.a('/tokens', 'POST',
    { label: 'Other', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] }, 201);
  const as = (token: string) => (sql: string, extra = {}) => f.call(token, 'commit', { sql, message: 'Change', ...extra });
  return { ...f, database, mine: as(f.token.token), theirs: as(other.token) };
}

test('commits and dry runs report rows last changed by another agent', () => agents(async ({ mine, theirs }) => {
  await mine('CREATE TABLE items(id int PRIMARY KEY, title text, note text)');
  const inserted = await mine("INSERT INTO items VALUES (1,'a','x'),(2,'b','y'),(3,'c','z')");
  const own = await mine("UPDATE items SET title='A' WHERE id=1");
  for (const done of [inserted, own]) assert.ok(!('overwrote' in done) && !('overwrote_truncated' in done));

  const sql = "UPDATE items SET title='B', note='new' WHERE id=1; DELETE FROM items WHERE id=2; INSERT INTO items VALUES (4,'d','w')";
  const overwrote = [
    { table: 'items', pk: { id: 1 }, op: 'UPDATE', columns: ['note', 'title'], last_author: 'Agent', last_commit_id: own.commit_id },
    { table: 'items', pk: { id: 2 }, op: 'DELETE', columns: ['id', 'note', 'title'], last_author: 'Agent', last_commit_id: inserted.commit_id },
  ];
  const preview = await theirs(sql, { dry_run: true });
  assert.deepEqual([preview.dry_run, preview.overwrote], [true, overwrote]);
  const args = { idempotency_key: 'overwrite-1' };
  const done = await theirs(sql, args);
  assert.deepEqual(done.overwrote, overwrote);
  assert.ok(!('overwrote_truncated' in done));
  assert.deepEqual((await theirs(sql, args)).overwrote, overwrote, 'a replay keeps the notice');
  // The row is now theirs, so a second update is quiet. The first agent hears about it.
  assert.ok(!('overwrote' in await theirs("UPDATE items SET note='again' WHERE id=1")));
  const [entry] = (await mine("INSERT INTO items VALUES (1,'mine','x') ON CONFLICT (id) DO UPDATE SET title='mine'")).overwrote;
  assert.deepEqual([entry.op, entry.columns, entry.last_author], ['UPDATE', ['title'], 'Other']);
}));

test('overwrites follow key changes, merge repeated changes and ignore rows inserted by the same commit', () => agents(async ({ mine, theirs }) => {
  await mine('CREATE TABLE items(id bigint PRIMARY KEY, title text, note text)');
  const big = '9007199254740993';
  await mine(`INSERT INTO items VALUES (${big},'a','x'),(2,'b','y')`);
  const moved = await theirs(`UPDATE items SET id=10 WHERE id=2; UPDATE items SET title='t' WHERE id=${big}; UPDATE items SET note='n' WHERE id=${big}`);
  assert.deepEqual(moved.overwrote.map(({ pk, columns }: { pk: object; columns: string[] }) => [pk, columns]),
    [[{ id: 10 }, ['id']], [{ id: big }, ['note', 'title']]]);
  await mine('DELETE FROM items WHERE id=10');
  assert.ok(!('overwrote' in await theirs("INSERT INTO items VALUES (10,'n','n'); UPDATE items SET title='m' WHERE id=10")));
}));

test('overwrites distinguish humans from agents', () => agents(async (f) => {
  await f.mine('CREATE TABLE items(id int PRIMARY KEY, title text)');
  const human = (sql: string) => f.database.transaction(async (db) => {
    const p = { user: f.user };
    const circle = (await db.memberships(p)).find(c => c.id === f.circle.id)!;
    return write(db.query, circle, p, { message: 'Human change', sql });
  });
  const first = await human("INSERT INTO items VALUES (1,'a')");
  assert.ok(!('overwrote' in await human("UPDATE items SET title='b'")));
  const agent = await f.mine("UPDATE items SET title='c'");
  assert.equal(agent.overwrote[0].last_author, f.user.email);
  assert.notEqual(agent.overwrote[0].last_commit_id, first.commit_id);
  // The agent acts for the same person, and still counts as another author.
  const again = await human("UPDATE items SET title='d'");
  assert.ok('overwrote' in again);
  assert.deepEqual(again.overwrote, [{
    table: 'items', pk: { id: 1 }, op: 'UPDATE', columns: ['title'], last_author: 'Agent', last_commit_id: agent.commit_id,
  }]);
}));

test('overwrites stop at 25 rows and stay inside the response budget', () => agents(async ({ mine, theirs }) => {
  await mine('CREATE TABLE items(id text PRIMARY KEY, title text)');
  await mine("INSERT INTO items SELECT 'k'||n,'a' FROM generate_series(1,26) n; INSERT INTO items SELECT repeat('x',5000)||n,'long' FROM generate_series(1,20) n");
  const exact = await theirs("UPDATE items SET title='b' WHERE id IN (SELECT 'k'||n FROM generate_series(1,25) n)", { dry_run: true });
  assert.deepEqual([exact.overwrote.length, 'overwrote_truncated' in exact], [25, false]);
  for (const extra of [{ dry_run: true }, {}]) {
    const many = await theirs("UPDATE items SET title='b' WHERE title='a' RETURNING id", extra);
    assert.deepEqual([many.overwrote.length, many.overwrote_truncated], [25, true]);
  }
  const long = await theirs("UPDATE items SET title='c' WHERE title='long' RETURNING *");
  assert.deepEqual(long.overwrote[0].pk, { id: { $truncated_bytes: 5003 } });
  assert.ok(long.returning[0].rows.length > 1);
  assert.ok(Buffer.byteLength(JSON.stringify(long)) <= 32 * 1024);
}));
