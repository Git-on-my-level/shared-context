import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, json, origin } from './fixture.ts';
import { namespace } from './cache-fixture.ts';
import { renameQualifiers } from '../src/sql-guard.ts';
import { test } from './runner.ts';

type Entry = { id: string; slug: string; name: string; aliases: string[] };

async function setup(cache = false) {
  const { pg, database } = await openPglite();
  const f = appFixture(database);
  if (cache) f.env.HEAD_CACHE = namespace();
  const owner = f.api(await f.login());
  const { workspace } = await owner('/workspaces', 'POST', { name: 'Acme', slug: 'acme' }, 201);
  const make = async (name: string, ws = 'acme') =>
    (await owner('/workspaces/' + ws + '/circles', 'POST', { name, template: 'starter' }, 201)).circle as Entry;
  const circle = await make('Old Name');
  const mint = async (api = owner, scopes = ['read', 'write', 'admin'], grant: object = { workspace_id: workspace.id }) =>
    (await api('/tokens', 'POST', { label: 'Agent', scopes, ...grant }, 201)).token as string;
  const row = async (id = circle.id) =>
    (await pg.query<{ name: string; slug: string; schema_name: string }>('SELECT name,slug,schema_name FROM circles WHERE id=$1', [id])).rows[0];
  const aliases = async () =>
    (await pg.query<{ alias: string }>('SELECT alias FROM circle_slug_aliases ORDER BY alias')).rows.map(r => r.alias);
  return { ...f, pg, database, owner, workspace, circle, make, mint, row, aliases };
}

test('a renamed circle keeps its id and schema and answers to every former slug', async () => {
  const f = await setup();
  try {
    const narrow = await f.mint(f.owner, ['read', 'write'], { allowed_circle_ids: [f.circle.id] });
    await f.call(narrow, 'commit', { circle: 'old-name', message: 'Notes', sql: "CREATE TABLE notes (id int PRIMARY KEY, body text); INSERT INTO notes VALUES (1,'kept')" });
    const before = await f.row();

    const { circle } = await f.owner('/circles/old-name', 'PATCH', { name: 'New Name', slug: 'new-name' });
    assert.deepEqual([circle.id, circle.name, circle.slug, circle.aliases], [f.circle.id, 'New Name', 'new-name', ['old-name']]);
    assert.deepEqual(await f.row(), { ...before, name: 'New Name', slug: 'new-name' });
    await f.owner('/workspaces/acme', 'PATCH', { slug: 'apex' });

    for (const handle of ['old-name', 'new-name', 'acme/old-name', 'apex/old-name', 'acme/new-name', f.circle.id]) {
      const at = '/circles/' + encodeURIComponent(handle);
      assert.equal((await f.owner(at)).circle.slug, 'new-name', handle);
      for (const path of ['/summary', '/members', '/export', '/webhooks', '/files', '/relations/notes', '/changes'])
        await f.owner(at + path);
      const [found] = (await f.call(narrow, 'discover', { circle: handle, format: 'json' })).circles as Entry[];
      assert.deepEqual([found.id, found.name, found.slug, found.aliases], [f.circle.id, 'New Name', 'new-name', ['old-name']]);
      assert.deepEqual((await f.call(narrow, 'query', { circle: handle, sql: 'SELECT body FROM notes' })).rows, [{ body: 'kept' }]);
      assert.equal((await f.call(narrow, 'history', { action: 'log', circle: handle })).commits.length > 0, true);
      assert.ok((await f.call(narrow, 'search', { circle: handle, query: 'kept' })).matches.length);
      await f.call(narrow, 'changes', { circles: [handle], since_heads: { [f.circle.id]: 0 } });
      const bearer = await f.request('/api' + at + '/query', {
        method: 'POST', headers: { authorization: 'Bearer ' + narrow, 'content-type': 'application/json' }, body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      });
      assert.deepEqual((await json(bearer)).rows, [{ n: 1 }]);
    }
    for (const list of [(await f.owner('/circles')).circles, (await f.owner('/workspaces/apex/circles')).circles, (await f.owner('/discover')).circles,
      (await f.call(narrow, 'discover', { format: 'json' })).circles] as Entry[][])
      assert.deepEqual(list.find(c => c.id === f.circle.id)!.aliases, ['old-name']);
    const text = JSON.stringify(await json(await f.rpc(narrow, 'tools/call', { name: 'discover', arguments: {} })));
    assert.match(text, /new-name/);
    assert.match(text, /former_slugs=old-name/);

    const { events } = await f.owner('/workspaces/apex/audit-log?action=circle.renamed');
    assert.deepEqual(events.map((e: { details: object }) => e.details),
      [{ old_name: 'Old Name', new_name: 'New Name', old_slug: 'old-name', new_slug: 'new-name' }]);
  } finally { await f.pg.close(); }
});

test('webhooks, projections and saved multi-circle queries survive a rename', async () => {
  const f = await setup();
  try {
    const target = await f.make('Target Circle');
    const token = await f.mint();
    const sql = 'CREATE TABLE contacts (id int PRIMARY KEY, name text)';
    for (const circle of ['old-name', 'target-circle']) await f.call(token, 'commit', { circle, message: 'Contacts', sql });
    await f.call(token, 'projections', { action: 'create', source_circle: 'old-name', target_circle: 'target-circle', view_name: 'shared', select_sql: 'SELECT id, name FROM contacts' });
    await f.call(token, 'webhooks', { action: 'create', circle: 'old-name', url: 'https://receiver.example.com/x', ignore_self: false });
    const saved = "SELECT old_name.contacts.name AS old_name, 'old_name.contacts' AS label FROM old_name.contacts WHERE id=1";
    const joined = 'SELECT a.name FROM "old_name".contacts a LEFT JOIN target_circle.contacts b ON b.id = a.id WHERE EXISTS (SELECT 1 FROM old_name.contacts)';

    const renamed = await f.call(token, 'admin', { action: 'rename_circle', circle: 'acme/old-name', name: 'Fresh', new_slug: 'fresh' });
    assert.deepEqual(renamed, { ok: true, circle: 'acme/fresh', circle_id: f.circle.id, name: 'Fresh', slug: 'fresh', aliases: ['old-name'] });
    await f.call(token, 'admin', { action: 'rename_circle', circle: 'target-circle', new_slug: 'target' });

    f.deliveries.length = 0;
    await f.call(token, 'commit', { circle: 'old-name', message: 'Ada', sql: "INSERT INTO contacts VALUES (1,'Ada')" });
    assert.equal(f.deliveries.length, 1);
    assert.match(f.deliveries[0].body, /"fresh"/);
    assert.deepEqual((await f.call(token, 'query', { circle: 'target-circle', sql: 'SELECT name FROM shared' })).rows, [{ name: 'Ada' }]);
    assert.ok(JSON.stringify(await f.call(token, 'projections', { action: 'list', circle: 'target-circle' })).includes('shared'));

    const circles = ['old-name', 'target-circle'];
    assert.deepEqual((await f.call(token, 'query', { circles, sql: joined })).rows, [{ name: 'Ada' }]);
    assert.deepEqual((await f.call(token, 'query', { circles: ['fresh', 'target'], sql: joined })).rows, [{ name: 'Ada' }]);
    assert.deepEqual((await f.call(token, 'query', { circles, sql: saved.replace('old_name.contacts.name', 'name') })).rows,
      [{ old_name: 'Ada', label: 'old_name.contacts' }]);
    const batch = await f.call(token, 'query', { circles, queries: [{ name: 'a', sql: joined }, { name: 'b', sql: 'SELECT name FROM fresh.contacts WHERE id=$1', params: [1] }] });
    assert.deepEqual(batch.results.map((r: { rows: unknown[] }) => r.rows), [[{ name: 'Ada' }], [{ name: 'Ada' }]]);
    assert.equal(target.slug, 'target-circle');
  } finally { await f.pg.close(); }
});

test('renameQualifiers changes only the schema of a table reference', async () => {
  const names = new Map([['old', 'fresh']]);
  for (const sql of ['SELECT old FROM notes', "SELECT 'old.t' FROM x.t", 'SELECT t.old FROM x.t'])
    assert.equal(renameQualifiers(sql, names), sql);
  assert.equal(renameQualifiers("SELECT a->>'k' FROM OLD.t old WHERE old.id >= 1.5", names), "SELECT a ->> 'k' FROM fresh . t old WHERE old . id >= 1.5");
});

test('slugs and aliases cannot collide, and a circle can reclaim its own', async () => {
  const f = await setup();
  try {
    const rename = (slug: string, status = 200, at = 'old-name') => f.owner('/circles/' + at, 'PATCH', { slug }, status);
    await f.make('Other');
    for (const bad of ['Bad', '-bad', 'a'.repeat(64)]) await rename(bad, 400);
    await f.owner('/circles/old-name', 'PATCH', {}, 400);
    assert.match((await rename('other', 409)).error, /"other" is already taken/);
    await rename('old-name');
    assert.deepEqual(await f.aliases(), []);
    await rename('second');
    await rename('old-name', 409, 'other');
    await f.owner('/workspaces/acme/circles', 'POST', { name: 'X', slug: 'old-name' }, 409);
    assert.equal((await f.make('Old Name')).slug, 'old-name-2');
    await rename('third', 200, 'second');
    assert.deepEqual(await f.aliases(), ['old-name', 'second']);
    // Addressed by the very slug it takes back.
    const back = (await rename('old-name')).circle as Entry;
    assert.deepEqual([back.slug, [...back.aliases].sort()], ['old-name', ['second', 'third']]);
    // The same slug is free in another workspace, where an alias of this one grants nothing.
    await f.owner('/workspaces', 'POST', { name: 'Beta', slug: 'beta' }, 201);
    const twin = await f.make('Second', 'beta');
    assert.equal(twin.slug, 'second');
    await f.owner('/circles/second', 'GET', undefined, 400);
    assert.equal((await f.owner('/circles/beta%2Fsecond')).circle.id, twin.id);
    assert.equal((await f.owner('/circles/acme%2Fsecond')).circle.id, f.circle.id);
    // Deleting a circle frees its former slugs.
    await f.owner('/circles/old-name', 'PATCH', { description: 'Only this' });
    const { events } = await f.owner('/workspaces/acme/audit-log?action=circle.updated');
    assert.deepEqual(events.map((e: { details: object }) => e.details), [{ fields: ['description'] }]);
    await f.owner('/circles/' + f.circle.id + '/archive', 'POST', {});
    await f.owner('/circles/' + f.circle.id, 'DELETE');
    assert.deepEqual(await f.aliases(), []);
  } finally { await f.pg.close(); }
});

test('only circle owners and workspace admins rename, with an admin token that reaches the circle', async () => {
  const f = await setup();
  try {
    const bob = f.api(await f.login('bob@example.test'));
    await bob('/circles/' + f.circle.id, 'PATCH', { slug: 'stolen' }, 404);
    await f.owner('/workspaces/acme/members', 'POST', { email: 'bob@example.test' }, 201);
    await f.owner('/circles/old-name/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
    await bob('/circles/old-name', 'PATCH', { slug: 'stolen' }, 403);
    const call = (token: string, status: number, extra: object = { new_slug: 'stolen' }) =>
      f.call(token, 'admin', { action: 'rename_circle', circle: 'old-name', ...extra }, status);
    await f.owner('/workspaces/acme/members/bob@example.test', 'PATCH', { role: 'admin' });
    const bobToken = await f.mint(bob);
    await f.owner('/workspaces/acme/members/bob@example.test', 'PATCH', { role: 'member' });
    await call(bobToken, 403);
    const other = await f.make('Other');
    await call(await f.mint(f.owner, ['read', 'write', 'admin'], { allowed_circle_ids: [other.id] }), 403);
    await call(await f.mint(f.owner, ['read', 'write']), 403);
    const invalid = await json(await f.rpc(await f.mint(), 'tools/call', { name: 'admin', arguments: { action: 'rename_circle', circle: 'old-name' } }));
    assert.match(invalid.error.message, /name|new_slug/);
    await f.owner('/circles/old-name/members/bob@example.test', 'PATCH', { role: 'owner' });
    assert.equal((await bob('/circles/old-name', 'PATCH', { slug: 'bobs' })).circle.slug, 'bobs');
    // Name alone leaves the slug and its aliases untouched.
    await call(await f.mint(), 200, { name: 'Just a name' });
    assert.deepEqual([(await f.row()).slug, await f.aliases()], ['bobs', ['old-name']]);
  } finally { await f.pg.close(); }
});

test('a rename invalidates cached polls, which then answer both slugs', async () => {
  const f = await setup(true);
  try {
    const token = await f.mint();
    const poll = async (slug: string) => {
      const response = await f.request('/api/circles/' + slug + '/head', { headers: { authorization: 'Bearer ' + token, origin } });
      await json(response);
      return response.headers.get('x-head-cache');
    };
    await poll('old-name');
    assert.equal(await poll('old-name'), 'hit');
    await f.owner('/circles/old-name', 'PATCH', { slug: 'fresh' });
    assert.deepEqual([await poll('fresh'), await poll('fresh'), await poll('old-name')], ['miss', 'hit', 'hit']);
  } finally { await f.pg.close(); }
});
