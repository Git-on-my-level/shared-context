import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { openFreshPglite, openPglite } from '../dev/pglite.ts';
import { personName, type User } from '../src/model.ts';
import { preview, createInvite } from '../src/invites.ts';
import { inviteInput } from '../src/model.ts';
import { createWorkspace, primaryWorkspace, workspaces } from '../src/workspaces.ts';
import { appFixture, setupAgent } from './fixture.ts';

test('names shown to others never contain a full email address', async () => {
  const name = (display_name: string) => personName({ display_name, email: 'ada@example.test' });
  assert.equal(name('Ada Lovelace'), 'Ada Lovelace');
  assert.equal(name('ada.l@example.test'), 'ada.l');
  assert.equal(name('Ada (ada@example.test)'), 'Ada (ada');
  assert.equal(name('ada＠example.test'), 'ada', 'full-width @ is folded first');
  assert.equal(name('@example.test'), 'ada', 'an empty name falls back to the mailbox');
});

test('default names, owner_name and invited_by on real Postgres', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    const login = (email: string, display_name: string): Promise<User> =>
      database.transaction((db) => db.login({ email, display_name, avatar_url: null }));
    const grace = await login('grace@example.test', 'Grace Hopper');
    const mail = await login('mail@example.test', 'mail@example.test');
    const long = await login('long@example.test', 'x'.repeat(200));
    const guest = await login('guest@example.test', 'Guest');
    const see = (user: User, slug: string) => database.transaction(async (db) => (await workspaces(db, user, slug))[0]);
    const own = async (user: User) => {
      const { slug } = await database.transaction((db) => primaryWorkspace(db, user));
      assert.match(slug, /^personal-[0-9a-f-]{36}$/);
      return see(user, slug);
    };
    const a = await own(grace);
    assert.deepEqual([a.name, a.owner_name], ['Grace Hopper’s workspace', null]);
    assert.equal((await own(mail)).name, 'mail’s workspace');
    assert.ok((await own(long)).name.length <= 80);

    // Two workspaces with one name are told apart by who shares them.
    const b = await database.transaction((db) => createWorkspace(db, mail, a.name));
    const join = (workspace: string, user: User, role: string, at = '2030-01-01') => pg.query(
      `INSERT INTO workspace_members(workspace_id,email,user_id,role,created_at) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(workspace_id,email) DO UPDATE SET role=excluded.role`, [workspace, user.email, user.id, role, at]);
    await join(a.id, guest, 'member');
    await join(b.id, guest, 'member');
    assert.deepEqual([(await see(guest, a.slug)).owner_name, (await see(guest, b.slug)).owner_name], ['Grace Hopper', 'mail']);

    // Co-owners: the creator stays the named owner, for the co-owner too. An unlinked owner is never named.
    await join(a.id, long, 'owner', '2020-01-01');
    await join(a.id, mail, 'owner', '2021-01-01');
    await pg.query("INSERT INTO workspace_members(workspace_id,email,role,created_at) VALUES($1,'pending@example.test','owner','2019-01-01')", [a.id]);
    assert.equal((await see(guest, a.slug)).owner_name, 'Grace Hopper');
    assert.equal((await see(mail, a.slug)).owner_name, 'Grace Hopper');
    assert.equal((await see(grace, a.slug)).owner_name, null);

    // Ownership moves on: the longest-standing signed-in owner takes over, including from the creator's view.
    await join(a.id, grace, 'member');
    await pg.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [a.id, long.id]);
    assert.equal((await see(guest, a.slug)).owner_name, 'mail');
    assert.equal((await see(grace, a.slug)).owner_name, 'mail');
    assert.equal((await see(mail, a.slug)).owner_name, null);

    const { url } = await database.transaction((db) => createInvite(db, b, mail, inviteInput.parse({}), 'https://hub.test'));
    const shown = await database.transaction((db) => preview(db, url.split('/').pop()!));
    assert.equal(shown.invited_by, 'mail');
    assert.doesNotMatch(JSON.stringify(shown), /@/);
  } finally {
    await pg.close();
  }
});

test('a rename keeps the slug, circle references and workspace-wide tokens working', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const [before] = (await f.a('/workspaces')).workspaces;
    assert.equal(before.guidance, '');
    await f.a('/workspaces/' + before.slug, 'PATCH', { guidance: 'Keep this note' });
    before.guidance = 'Keep this note';
    const wide = await f.a('/tokens', 'POST', { label: 'Wide', scopes: ['read', 'write'], workspace_id: before.id }, 201);
    const key = before.slug + '/family';
    const read = async () => (await f.call(wide.token, 'query', { circle: key, sql: 'SELECT 1 AS n' })).rows;
    const rows = await read();
    const { workspace } = await f.a('/workspaces/' + before.slug, 'PATCH', { name: 'Renamed' });
    assert.deepEqual([workspace.slug, workspace.name], [before.slug, 'Renamed']);
    assert.deepEqual((await f.a('/workspaces')).workspaces, [{ ...before, name: 'Renamed' }]);
    assert.deepEqual(await read(), rows);
    const found = await f.call(wide.token, 'discover', { circle: key });
    assert.equal(found.circles[0].workspace_slug, before.slug);
    assert.equal((await f.a('/workspaces/' + before.slug + '/circles')).circles[0].slug, 'family');
  } finally {
    await pg.close();
  }
});

test('migration 018 renames only untouched default workspaces and is re-runnable', { timeout: 60_000 }, async () => {
  const { pg } = await openFreshPglite();
  try {
    const user = async (email: string, name: string) =>
      (await pg.query<{ id: string }>('INSERT INTO users(email,display_name) VALUES($1,$2) RETURNING id', [email, name])).rows[0].id;
    const grace = await user('grace@example.test', 'Grace Hopper');
    const mail = await user('mail@example.test', ' mail@example.test ');
    const fullwidth = await user('ada@example.test', 'ada＠example.test');
    const dirty = await user('dirty@example.test', ' <Bob>\u2066\t"B"@example.test ');
    const blank = await user('blank@example.test', '  ');
    const long = await user('long@example.test', 'y'.repeat(100));
    const expected: Record<string, string> = {};
    const add = async (creator: string, want: string, { name = 'Personal', slug = 'personal-' + crypto.randomUUID(), role = 'owner' } = {}) => {
      const { rows: [w] } = await pg.query<{ id: string }>('INSERT INTO workspaces(slug,name,created_by) VALUES($1,$2,$3) RETURNING id', [slug, name, creator]);
      await pg.query('INSERT INTO workspace_members(workspace_id,email,user_id,role) SELECT $1,email,id,$3 FROM users WHERE id=$2', [w.id, creator, role]);
      expected[slug] = want;
    };
    await add(grace, 'Grace Hopper’s workspace');
    await add(mail, 'mail’s workspace');
    await add(fullwidth, 'ada’s workspace');
    await add(dirty, 'Bob B’s workspace');
    await add(long, 'y'.repeat(60) + '’s workspace');
    await add(grace, 'Family HQ', { name: 'Family HQ' });
    await add(grace, 'Personal', { slug: 'personal-two' });
    await add(grace, 'Personal', { role: 'member' });
    await add(blank, 'Personal');
    const sql = readFileSync('migrations/018_default_workspace_names.sql', 'utf8');
    for (let run = 0; run < 2; run++) {
      await pg.exec('BEGIN;\n' + sql + '\nCOMMIT;');
      const { rows } = await pg.query<{ slug: string; name: string }>('SELECT slug,name FROM workspaces');
      assert.deepEqual(Object.fromEntries(rows.map((r) => [r.slug, r.name])), expected);
    }
  } finally {
    await pg.close();
  }
});
