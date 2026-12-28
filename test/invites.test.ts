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
    const start = await f.request('/auth/google?invite=' + link.split('/').pop());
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
  async function assertJoinRedirect(link: string) {
    for (const cookie of ['', f.cookie]) {
      const before = f.calls.length;
      const page = await f.request(link + '/join', { headers: { cookie, accept: 'application/json' } });
      assert.equal(page.status, 302);
      assert.equal(page.headers.get('location'), link);
      assert.equal(page.headers.has('set-cookie'), false);
      assert.equal(f.calls.length, before);
    }
  }
  return { ...f, create, path, begin, assertJoinRedirect };
}

test('workspace invite and member lists validate paging and return the total', async () => {
  const f = await invitations();
  const { invite } = await f.create();
  const clone = f.sql.prepare(`INSERT INTO invites(token_hash,workspace_id,workspace_role,circle_ids,circle_role,created_by,created_at)
    SELECT ?,workspace_id,workspace_role,circle_ids,circle_role,created_by,created_at FROM invites WHERE id=?`);
  for (let i = 0; i < 204; i++) clone.run('invite-' + i, invite.id);
  const first = await f.a(f.path);
  const last = await f.a(f.path + '?offset=200');
  const all = await f.a(f.path + '?limit=500');
  assert.equal(first.total, 205);
  assert.equal(first.invites.length, 200);
  assert.equal(last.total, 205);
  assert.equal(last.invites.length, 5);
  assert.deepEqual([...first.invites, ...last.invites], all.invites);
  assert.deepEqual(await f.a(f.path + '?offset=300'), { invites: [], total: 205 });
  for (const query of ['limit=0', 'limit=501', 'offset=-1', 'offset=1.5'])
    await f.a(f.path + '?' + query, 'GET', undefined, 400);

  const members = '/workspaces/' + f.circle.workspace_slug + '/members';
  await f.a(members, 'POST', { email }, 201);
  const page = await f.a(members + '?limit=1&offset=1');
  assert.equal(page.total, 2);
  assert.equal(page.members.length, 1);
  assert.equal(page.members[0].email, email);
  assert.deepEqual(await f.a(members + '?offset=2'), { members: [], total: 2 });
});

test('invite landing serves the same SPA shell without looking up or redeeming any token', async () => {
  const f = await invitations();
  const active = await f.create({ max_uses: 1 });
  const expired = await f.create();
  f.sql.prepare("UPDATE invites SET expires_at='2000-01-01' WHERE id=?").run(expired.invite.id);
  const shell = '<!doctype html><title>Shared Context</title>';
  f.env.ASSETS.fetch = async request => {
    assert.equal(request.url, origin + '/');
    assert.equal(request.headers.has('cookie'), false);
    return new Response(shell, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'public' } });
  };
  const before = f.calls.length;
  for (const link of [active.link, expired.link, '/invite/bad', '/invite/' + 'z'.repeat(43)]) {
    for (const cookie of ['', f.cookie]) {
      const page = await f.request(link, { headers: { cookie } });
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('content-type'), 'text/html');
      assert.equal(page.headers.get('cache-control'), 'no-store');
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(page.headers.has('set-cookie'), false);
      assert.equal(await page.text(), shell);
    }
  }
  assert.equal(f.calls.length, before);
  await json(await f.request('/invite'), 404);
  await json(await f.request(active.link + '/extra'), 404);
  await json(await f.request(active.link, { method: 'POST' }), 404);
});

test('email-bound preview is public, minimal and hash-only in storage and lists', async () => {
  const f = await invitations();
  const i = await f.create({ email, circle_ids: [f.circle.id], workspace_role: 'admin' });
  const digest = createHash('sha256').update(i.token).digest('hex');
  assert.equal(f.sql.prepare('SELECT token_hash FROM invites').get()?.token_hash, digest);
  assert.ok(!('token_hash' in i.invite));
  const listed = JSON.stringify(await f.a(f.path));
  assert.ok(!listed.includes(i.token) && !listed.includes(digest) && !listed.includes('token_hash'));
  const preview = await json(await f.request('/api' + i.api));
  assert.deepEqual(preview, {
    workspace_name: 'alice’s workspace', workspace_slug: f.circle.workspace_slug, workspace_role: 'admin',
    invited_by: 'alice',
    circle_names: ['Family'], email_bound: true, state: 'active',
  });
  assert.deepEqual(await f.a(i.api), preview);
  assert.doesNotMatch(JSON.stringify(preview), /@|example\.test/, 'the public preview never carries an address');
  for (const token of ['bad', 'z'.repeat(43)]) {
    await json(await f.request('/api/invites/' + token), 404);
    await f.assertJoinRedirect('/invite/' + token);
    await f.a('/invites/' + token + '/accept', 'POST', {}, 404);
  }
  for (const input of [{ max_uses: 0 }, { expires_in_days: -1 }, { workspace_role: 'editor' },
    { circle_role: 'admin' }, { email: 'invalid' }, { circle_ids: [f.circle.id, f.circle.id] }])
    await f.a(f.path, 'POST', input, 400);
});

test('invites expire in seven days by default and email, owner or workspace admin invites default to one use', async () => {
  const f = await invitations();
  const sevenDays = 7 * 86400000;
  const start = Date.now();
  for (const [input, maxUses] of [
    [{}, null],
    [{ email }, 1],
    [{ circle_role: 'owner', circle_ids: [f.circle.id] }, 1],
    [{ email, max_uses: 4 }, 4],
    [{ workspace_role: 'owner' }, 1],
    [{ workspace_role: 'admin' }, 1],
    [{ workspace_role: 'owner', max_uses: 3 }, 3],
    [{ workspace_role: 'admin', max_uses: null }, null],
  ] as const) {
    const { invite } = await f.create(input);
    assert.equal(invite.max_uses, maxUses);
    const expiry = Date.parse(invite.expires_at);
    assert.ok(expiry >= start + sevenDays && expiry <= Date.now() + sevenDays);
  }
  const { invite } = await f.create({ email, max_uses: null, expires_in_days: null });
  assert.equal(invite.max_uses, null);
  assert.equal(invite.expires_at, null);
});

test('Google callback binds the invite cookie, checks email and leaves redemption to the Origin-checked POST', async () => {
  const f = await invitations();
  const i = await f.create({ email: email.toUpperCase(), workspace_role: 'admin',
    circle_role: 'reader', circle_ids: [f.circle.id], max_uses: 1, expires_in_days: 1 });
  const complete = await f.begin(i.link);
  await json(await complete(email, '__Host-sc-invite=invalid'), 410);
  await json(await complete('wrong@example.test'), 403);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM users').get()?.n, 1);
  assert.equal((await f.a(f.path)).invites[0].uses_count, 0);
  const response = await complete(email);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), i.link);
  const session = response.headers.getSetCookie().find(c => c.startsWith('__Host-sc='))!;
  const b = f.api(session.split(';')[0]);
  assert.deepEqual((await b('/workspaces')).workspaces, []);
  assert.equal((await f.a(f.path)).invites[0].uses_count, 0);
  await json(await f.request('/api' + i.api + '/accept', {
    method: 'POST', headers: { cookie: session.split(';')[0], origin: 'https://other.test',
      'content-type': 'application/json' }, body: '{}',
  }), 403);
  await b(i.api + '/accept', 'POST', {});
  const [workspace] = (await b('/workspaces')).workspaces;
  assert.equal(workspace.slug, f.circle.workspace_slug);
  assert.equal(workspace.role, 'admin');
  assert.equal((await b('/circles')).circles[0].role, 'reader');
  assert.equal((await f.a(f.path)).invites[0].uses_count, 1);
  assert.equal((await f.a(i.api)).state, 'used_up');
  await f.assertJoinRedirect(i.link);
  await b(i.api + '/accept', 'POST', {}, 410);
  await f.login(email);
});

test('legacy join redirects for anonymous and signed-in requests without using the invite', async () => {
  const f = await invitations();
  const i = await f.create({ max_uses: 3, circle_ids: [f.circle.id] });
  assert.equal((await f.a(i.api)).email_bound, false);
  assert.equal((await (await f.begin(i.link))(email)).status, 302);
  const guest = f.api(await f.login(email));
  assert.deepEqual((await guest('/me')).circles, []);
  await guest(i.api + '/accept', 'POST', {});
  const accept = i.api + '/accept';
  await f.api('')(accept, 'POST', {}, 401);
  const bob = f.api(await f.login('bob@example.test'));
  assert.deepEqual(await bob(accept, 'POST', {}), { ok: true, workspace_slug: f.circle.workspace_slug });
  assert.equal((await bob('/workspaces')).workspaces.length, 2);
  await f.assertJoinRedirect(i.link);
  assert.equal((await f.a(f.path)).invites[0].uses_count, 2);
  await f.a(accept, 'POST', {});
  assert.equal((await f.a('/me')).circles[0].role, 'owner');
  assert.equal((await f.a('/workspaces')).workspaces[0].role, 'owner');
  assert.equal((await f.a(f.path)).invites[0].uses_count, 3);
  await bob(accept, 'POST', {}, 410);
});

test('revocation and expiry between join and callback block enrollment and leave no account', async () => {
  const f = await invitations();
  for (const state of ['expired', 'revoked']) {
    const i = await f.create();
    const complete = await f.begin(i.link);
    if (state === 'expired')
      f.sql.prepare("UPDATE invites SET expires_at='2000-01-01' WHERE id=?").run(i.invite.id);
    else await f.a(f.path + '/' + i.invite.id, 'DELETE');
    assert.equal((await f.a(i.api)).state, state);
    await json(await complete(email), 410);
    await f.assertJoinRedirect(i.link);
    await f.a(i.api + '/accept', 'POST', {}, 410);
    assert.equal(f.sql.prepare('SELECT count(*) n FROM users WHERE email=?').get(email)?.n, 0);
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
  await guest(good.api + '/accept', 'POST', {});
  assert.deepEqual((await guest('/me')).circles.map((c: { role: string }) => c.role), ['reader', 'reader']);
  const stale = await f.create(input);
  f.sql.prepare('UPDATE circles SET workspace_id=? WHERE id=?').run(workspace.id, circle.id);
  const bob = f.api(await f.login('bob@example.test'));
  await bob(stale.api + '/accept', 'POST', {}, 410);
  assert.deepEqual((await bob('/me')).circles, []);
  assert.equal((await bob('/workspaces')).workspaces.length, 1);
  assert.equal(f.sql.prepare('SELECT uses_count FROM invites WHERE id=?').get(stale.invite.id)?.uses_count, 0);
});

test('preview and accept identify the workspace by slug even when names collide', async () => {
  const f = await invitations();
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'alice’s workspace', slug: 'personal-two' }, 201);
  const first = await f.create();
  const second = await f.a('/workspaces/personal-two/invites', 'POST', {}, 201);
  const token = second.url.split('/').pop();
  const [a, b] = [await f.a(first.api), await f.a('/invites/' + token)];
  assert.equal(a.workspace_name, b.workspace_name);
  assert.equal(a.workspace_slug, f.circle.workspace_slug);
  assert.equal(b.workspace_slug, workspace.slug);
  const bob = f.api(await f.login('bob@example.test'));
  assert.equal((await bob('/invites/' + token + '/accept', 'POST', {})).workspace_slug, 'personal-two');
});

test('redeeming an invite skips archived grants and applies the workspace and active circle grants', async () => {
  const f = await invitations();
  const { circle: active } = await f.a('/circles', 'POST', { name: 'Active', template: 'starter' }, 201);
  const i = await f.create({ circle_ids: [f.circle.id, active.id], max_uses: 1 });
  await f.a('/circles/' + f.circle.id + '/archive', 'POST');
  const join = f.api(await f.login('bob@example.test'));
  assert.deepEqual(await join(i.api + '/accept', 'POST'), {
    ok: true,
    workspace_slug: f.circle.workspace_slug,
    skipped_archived_circles: [{ circle_id: f.circle.id, slug: f.circle.slug }],
  });
  assert.deepEqual((await join('/workspaces/' + f.circle.workspace_slug + '/circles?include_archived=true')).circles
    .map((c: { id: string }) => c.id), [active.id]);
  await join(i.api + '/accept', 'POST', undefined, 410);
});
