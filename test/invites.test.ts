import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from './runner.ts';
import { json, origin, setup } from './fixture.ts';

const email = 'new@example.test';
async function invitations() {
  const f = await setup();
  const path = '/workspaces/' + f.circle.workspace_slug + '/invites';
  async function create(data: unknown = {}) {
    const { url, invite } = await f.a(path, 'POST', data, 201);
    assert.ok(url.startsWith(origin + '/invite/'));
    const token = url.split('/').pop();
    return { url, invite, token, link: '/invite/' + token, api: '/invites/' + token };
  }
  async function begin(link: string) {
    const start = await f.request(link);
    assert.equal(start.status, 302);
    const google = new URL(start.headers.get('location')!);
    assert.equal(google.origin, 'https://accounts.google.com');
    assert.ok(!google.href.includes(link.split('/').pop()!));
    const cookies = start.headers.getSetCookie();
    const invite = cookies.find(c => c.startsWith('__Host-sc-invite='))!;
    assert.match(invite, /HttpOnly/);
    assert.match(invite, /Secure/);
    assert.match(invite, /Max-Age=600/);
    const login = cookies.find(c => c.startsWith('__Host-sc-login='))!.split(';')[0];
    return (account: string, proof = invite.split(';')[0]) => {
      f.profile.email = account;
      return f.request('/auth/google/callback?code=test&state=' + google.searchParams.get('state'),
        { headers: { cookie: login + '; ' + proof } });
    };
  }
  return { ...f, create, path, begin };
}

test('email-bound preview is public, minimal and hash-only in storage and lists', async () => {
  const f = await invitations();
  const i = await f.create({ email, circle_ids: [f.circle.id], workspace_role: 'admin' });
  const digest = createHash('sha256').update(i.token).digest('hex');
  assert.equal(f.sql.prepare('SELECT token_hash FROM invites').get()?.token_hash, digest);
  assert.ok(!('token_hash' in i.invite));
  const listed = JSON.stringify(await f.a(f.path));
  assert.ok(!listed.includes(i.token) && !listed.includes(digest) && !listed.includes('token_hash'));
  assert.deepEqual(await json(await f.request('/api' + i.api)), {
    workspace_name: 'Personal', workspace_role: 'admin', circle_names: ['Family'],
    email_bound: true, state: 'active',
  });
  for (const token of ['bad', 'z'.repeat(43)]) {
    await json(await f.request('/api/invites/' + token), 404);
    await json(await f.request('/invite/' + token), 404);
    await f.a('/invites/' + token + '/accept', 'POST', {}, 404);
  }
  for (const input of [{ max_uses: 0 }, { expires_in_days: -1 }, { workspace_role: 'editor' },
    { circle_role: 'admin' }, { email: 'invalid' }, { circle_ids: [f.circle.id, f.circle.id] }])
    await f.a(f.path, 'POST', input, 400);
});

test('Google callback binds the invite cookie, checks email and redeems once into selected circles', async () => {
  const f = await invitations();
  const i = await f.create({ email: email.toUpperCase(), workspace_role: 'admin',
    circle_role: 'reader', circle_ids: [f.circle.id], max_uses: 1, expires_in_days: 1 });
  await f.login(email, 403);
  const complete = await f.begin(i.link);
  await json(await complete(email, '__Host-sc-invite=invalid'), 410);
  await json(await complete('wrong@example.test'), 403);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM users').get()?.n, 1);
  assert.equal((await f.a(f.path)).invites[0].uses_count, 0);
  const response = await complete(email);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/');
  const session = response.headers.getSetCookie().find(c => c.startsWith('__Host-sc='))!;
  const b = f.api(session.split(';')[0]);
  const [workspace] = (await b('/workspaces')).workspaces;
  assert.equal(workspace.slug, f.circle.workspace_slug);
  assert.equal(workspace.role, 'admin');
  assert.equal((await b('/circles')).circles[0].role, 'reader');
  assert.equal((await f.a(f.path)).invites[0].uses_count, 1);
  assert.equal((await f.a(i.api)).state, 'used_up');
  await json(await f.request(i.link), 410);
  await b(i.api + '/accept', 'POST', {}, 410);
  await f.login(email);
});

test('copyable links support Google, session POST and signed-in landing with finite uses', async () => {
  const f = await invitations();
  const i = await f.create({ max_uses: 3, circle_ids: [f.circle.id] });
  assert.equal((await f.a(i.api)).email_bound, false);
  assert.equal((await (await f.begin(i.link))(email)).status, 302);
  assert.equal((await f.api(await f.login(email))('/me')).circles[0].role, 'editor');
  const accept = i.api + '/accept';
  await f.api('')(accept, 'POST', {}, 401);
  const bob = f.api(await f.login('bob@example.test'));
  await bob(accept, 'POST', {});
  assert.equal((await bob('/workspaces')).workspaces.length, 2);
  const response = await f.request(i.link, { headers: { cookie: f.cookie } });
  assert.equal(response.headers.get('location'), '/');
  assert.equal((await f.a('/me')).circles[0].role, 'owner');
  assert.equal((await f.a('/workspaces')).workspaces[0].role, 'owner');
  assert.equal((await f.a(f.path)).invites[0].uses_count, 3);
  await bob(accept, 'POST', {}, 410);
});

test('revocation and expiry between landing and callback block enrollment and leave no account', async () => {
  const f = await invitations();
  for (const state of ['expired', 'revoked']) {
    const i = await f.create();
    const complete = await f.begin(i.link);
    if (state === 'expired')
      f.sql.prepare("UPDATE invites SET expires_at='2000-01-01' WHERE id=?").run(i.invite.id);
    else await f.a(f.path + '/' + i.invite.id, 'DELETE');
    assert.equal((await f.a(i.api)).state, state);
    await json(await complete(email), 410);
    await json(await f.request(i.link), 410);
    await f.a(i.api + '/accept', 'POST', {}, 410);
    await f.login(email, 403);
  }
});

test('all chosen circles must still belong to the inviting workspace at redemption', async () => {
  const f = await invitations();
  const { circle } = await f.a('/circles', 'POST', { name: 'Second' }, 201);
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Other team' }, 201);
  const input = { circle_ids: [f.circle.id, circle.id], circle_role: 'reader' };
  const good = await f.create(input);
  assert.equal((await (await f.begin(good.link))(email)).status, 302);
  const guest = f.api(await f.login(email));
  assert.deepEqual((await guest('/me')).circles.map((c: { role: string }) => c.role), ['reader', 'reader']);
  const stale = await f.create(input);
  f.sql.prepare('UPDATE circles SET workspace_id=? WHERE id=?').run(workspace.id, circle.id);
  const bob = f.api(await f.login('bob@example.test'));
  await bob(stale.api + '/accept', 'POST', {}, 410);
  assert.deepEqual((await bob('/me')).circles, []);
  assert.equal((await bob('/workspaces')).workspaces.length, 1);
  assert.equal(f.sql.prepare('SELECT uses_count FROM invites WHERE id=?').get(stale.invite.id)?.uses_count, 0);
});
