import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { fixture, googleEmail, setup } from './fixture.ts';

const email = 'guest@example.test';

test('bootstrap workspace, creation, rename, both circle routes and isolation', async () => {
  const f = await setup();
  const [primary] = (await f.a('/workspaces')).workspaces;
  assert.equal(primary.role, 'owner');
  assert.equal(primary.circles_count, 1);
  assert.equal(f.circle.workspace_slug, primary.slug);
  assert.equal((await f.run('discover')).circles[0].workspace_slug, primary.slug);
  const single = await f.a('/circles', 'POST', { name: 'Unscoped' }, 201);
  assert.equal(single.circle.workspace_slug, primary.slug);
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Book Club' }, 201);
  assert.equal(workspace.slug, 'book-club');
  const ambiguous = await f.a('/circles', 'POST', { name: 'Ambiguous' }, 400);
  assert.match(ambiguous.error, /\/api\/workspaces\/:slug\/circles/);
  const path = '/workspaces/book-club';
  await f.a('/workspaces', 'POST', { name: 'Duplicate', slug: 'book-club' }, 409);
  await f.a('/workspaces', 'POST', { name: 'Bad', slug: 'INVALID' }, 400);
  assert.equal((await f.a(path, 'PATCH', { name: 'Library' })).workspace.name, 'Library');
  const { circle } = await f.a(path + '/circles', 'POST', { name: 'Novels' }, 201);
  assert.equal(circle.workspace_slug, workspace.slug);
  await f.a('/circles', 'POST', { name: 'Poems', workspace_slug: workspace.slug }, 201);
  assert.equal((await f.a(path + '/circles')).circles.length, 2);
  await f.a(path + '/invites', 'POST', { circle_ids: [f.circle.id] }, 400);
  await f.a(path + '/circles', 'POST', { name: 'No', workspace_slug: primary.slug }, 400);
  const b = f.api(await f.login('bob@example.test'));
  assert.equal((await b('/workspaces')).workspaces.length, 1);
  for (const route of ['/members', '/invites', '/usage', '/circles'])
    await b(path + route, 'GET', undefined, 404);
  await b(path, 'PATCH', { name: 'Denied' }, 404);
  await b(path + '/circles', 'POST', { name: 'Denied' }, 404);
  await b('/circles', 'POST', { name: 'Denied', workspace_slug: workspace.slug }, 404);
  assert.deepEqual((await b('/circles')).circles, []);
});

test('membership roles, pending linking, scoped admin visibility and direct data grants', async () => {
  const f = await setup();
  const path = '/workspaces/' + f.circle.workspace_slug;
  const members = path + '/members';
  const pending = await f.a(members, 'POST', { email: email.toUpperCase(), role: 'member' }, 201);
  assert.equal(pending.member.user_id, null);
  const b = f.api(await f.login(email));
  const me = await b('/me');
  assert.equal((await f.a(members)).members[1].user_id, me.user.id);
  assert.equal((await b('/workspaces')).workspaces[0].role, 'member');
  assert.deepEqual((await b(path + '/circles')).circles, []);
  await b(members, 'GET', undefined, 403);
  await b(members, 'POST', { email: 'friend@example.test', role: 'member' }, 403);
  await b(path, 'PATCH', { name: 'Denied' }, 403);
  await b(path + '/invites', 'POST', {}, 403);
  await b(path + '/circles', 'POST', { name: 'Denied' }, 403);
  await b('/circles', 'POST', { name: 'Denied' }, 403);
  await f.a(members, 'PATCH', { email, role: 'admin' });
  await b(path, 'PATCH', { name: 'Renamed' });
  const metadata = (await b('/circles')).circles[0];
  assert.equal(metadata.permissions.read, false);
  assert.equal(metadata.role, null);
  assert.equal(metadata.description, undefined);
  assert.equal((await b(path + '/circles')).circles[0].slug, 'family');
  const grant = { label: 'Guest', scopes: ['read'], allowed_circle_ids: [f.circle.id] };
  await b('/tokens', 'POST', grant, 403);
  await b('/circles/family/members', 'POST', { email, role: 'reader' }, 201);
  const token = await b('/tokens', 'POST', grant, 201);
  assert.equal((await f.call(token.token, 'discover')).circles[0].role, 'reader');
  await b(path + '/circles', 'POST', { name: 'Admin circle' }, 201);
  await b(members + '/' + googleEmail, 'DELETE', undefined, 403);
  await b(path + '/invites', 'POST', { workspace_role: 'owner' }, 403);
  await f.a(members + '/' + email, 'DELETE');
  await b(path + '/usage', 'GET', undefined, 404);
});

test('last signed-in workspace owner survives deletion, demotion and pending ownership', async () => {
  const f = await setup();
  const path = '/workspaces/' + f.circle.workspace_slug + '/members';
  await f.a(path, 'POST', { email, role: 'owner' }, 201);
  await f.a(path, 'DELETE', { email: googleEmail }, 409);
  await f.a(path + '/' + googleEmail, 'PATCH', { role: 'admin' }, 409);
  assert.equal((await f.a(path)).members[0].role, 'owner');
  const b = f.api(await f.login(email));
  await f.a(path, 'PATCH', { email: googleEmail, role: 'member' });
  await b(path, 'DELETE', { email: googleEmail });
  assert.equal((await b(path)).members.length, 1);
});

test('with an empty bootstrap list, existing accounts and pending circle members can sign in', async () => {
  const f = fixture();
  await f.login();
  f.env.ALLOWED_EMAILS = '';
  await f.login(email, 403);
  const a = f.api(await f.login());
  await a('/circles', 'POST', { name: 'Shared' }, 201);
  await a('/circles/shared/members', 'POST', { email, role: 'reader' }, 201);
  const guest = f.api(await f.login(email));
  assert.equal((await guest('/me')).circles[0].role, 'reader');
  const [workspace] = (await guest('/workspaces')).workspaces;
  assert.equal(workspace.role, 'member');
  assert.equal(workspace.circles_count, 1);
  await guest('/circles', 'POST', { name: 'Mine' }, 403);
  const { workspace: personal } = await guest('/workspaces', 'POST', { name: 'Mine' }, 201);
  const { circle } = await guest('/workspaces/' + personal.slug + '/circles', 'POST', { name: 'Mine' }, 201);
  assert.equal(personal.slug, circle.workspace_slug);
});
