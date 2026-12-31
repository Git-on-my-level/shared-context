import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, json, origin, setup, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

async function oauth(f: Awaited<ReturnType<typeof setupAgent>>, cookie = f.cookie) {
  const redirect_uri = 'https://client.test/back';
  const { client_id } = await json(await f.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'OAuth agent', redirect_uris: [redirect_uri] }),
  }), 201);
  const code_verifier = 'v'.repeat(64);
  const path = '/oauth/authorize?' + new URLSearchParams({
    client_id, redirect_uri, scope: 'read write', response_type: 'code', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
  });
  const consent = async () => (await f.request(path, { headers: { cookie } })).text();
  const approve = async (selection: Record<string, string>, status = 303, duplicate?: string) => {
    const body = new URLSearchParams({ approve: 'yes', ...selection });
    if (duplicate) body.append('grant', duplicate);
    const response = await f.request(path, { method: 'POST', headers: { cookie, origin }, body });
    assert.equal(response.status, status);
    return status === 303 ? new URL(response.headers.get('location')!).searchParams.get('code')! : '';
  };
  const token = async (params: Record<string, string>, status: number) => json(await f.request('/oauth/token', {
    method: 'POST', body: new URLSearchParams({ client_id, ...params }),
  }), status);
  const exchange = (code: string, status = 200) => token({
    grant_type: 'authorization_code', code, redirect_uri, code_verifier,
  }, status);
  const refresh = (refresh_token: string, status = 200) => token({ grant_type: 'refresh_token', refresh_token }, status);
  return { consent, approve, exchange, refresh };
}

test('OAuth defaults to one whole workspace and follows live access through refresh and revocation', async () => {
  const f = await setup();
  const { circle, a, call } = f;
  const workspaceId = (await a('/workspaces')).workspaces[0].id;
  const { workspace } = await a('/workspaces', 'POST', { name: 'Other', slug: 'other' }, 201);
  const other = (await a('/workspaces/other/circles', 'POST', { name: 'Other circle' }, 201)).circle;
  const auth = await oauth(f);
  const page = await auth.consent();
  const grant = page.match(/<option value="([^"]+)">Whole workspace/)![1];
  assert.equal(grant, 'workspace:' + workspaceId);
  assert.ok(page.includes('workspace:' + workspace.id));
  await auth.approve({ grant, circle_id: circle.id }, 400);
  await auth.approve({ grant }, 400, 'circle:' + circle.id);
  await auth.approve({ workspace_id: workspaceId, circle_id: circle.id }, 400);
  await auth.approve({}, 400);
  await auth.approve({ grant: 'workspace:' + crypto.randomUUID() }, 403);
  const access = await auth.exchange(await auth.approve({ grant }));
  const narrow = await auth.exchange(await auth.approve({ grant: 'circle:' + circle.id }));
  const discover = async (token: string) => (await call(token, 'discover')).circles.map((row: {id: string}) => row.id);
  assert.deepEqual(await discover(access.access_token), [circle.id]);
  const future = (await a('/workspaces/' + circle.workspace_slug + '/circles', 'POST', { name: 'Later' }, 201)).circle;
  assert.deepEqual(await discover(access.access_token), [circle.id, future.id]);
  assert.deepEqual(await discover(narrow.access_token), [circle.id]);
  await call(access.access_token, 'query', { circle: other.id, sql: 'SELECT 1' }, 403);
  for (const [id, status] of [[future.id, 200], [other.id, 403]] as const) {
    await json(await f.request('/api/circles/' + id + '/query', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + access.access_token, 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT 1 AS id' }),
    }), status);
  }
  const me = await json(await f.request('/api/me', { headers: { authorization: 'Bearer ' + access.access_token } }));
  assert.equal(me.token.workspace_id, workspaceId);
  assert.deepEqual(me.token.allowed_circle_ids, []);
  const list = await a('/workspaces/' + circle.workspace_slug + '/tokens');
  assert.ok(list.tokens.some((t: {id: string}) => t.id === me.token.id));
  const otherList = await a('/workspaces/other/tokens');
  assert.equal(otherList.tokens.length, 0);
  const next = await auth.refresh(access.refresh_token);
  await call(access.access_token, 'discover', {}, 401);
  assert.deepEqual(await discover(next.access_token), [circle.id, future.id]);
  await a('/tokens/' + me.token.id, 'DELETE');
  await call(next.access_token, 'discover', {}, 401);
  await auth.refresh(next.refresh_token, 400);
});

test('Migrated Postgres accepts legacy circle codes and workspace codes under the runtime role', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const auth = await oauth(f);
    const workspaceId = (await f.a('/workspaces')).workspaces[0].id;
    const legacy = await auth.approve({ circle_id: f.circle.id });
    await pg.exec('SET ROLE shared_context_app');
    const grant = await auth.approve({ grant: 'workspace:' + workspaceId });
    const circleToken = await auth.exchange(legacy);
    const workspaceToken = await auth.exchange(grant);
    const me = async (access: string) => (await json(await f.request('/api/me', {
      headers: { authorization: 'Bearer ' + access },
    }))).token;
    assert.deepEqual((await me(circleToken.access_token)).allowed_circle_ids, [f.circle.id]);
    assert.equal((await me(workspaceToken.access_token)).workspace_id, workspaceId);
    await auth.exchange(grant, 400);
  } finally {
    await pg.close();
  }
});

test('Empty workspaces support renewal and exchange checks current membership', async () => {
  const f = await setup();
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Empty', slug: 'empty' }, 201);
  const auth = await oauth(f);
  const grant = 'workspace:' + workspace.id;
  const access = await auth.exchange(await auth.approve({ grant }));
  const next = await auth.refresh(access.refresh_token);
  assert.deepEqual((await f.call(next.access_token, 'discover')).circles, []);
  const pending = await auth.approve({ grant });
  f.sql.prepare('DELETE FROM workspace_members WHERE workspace_id=?').run(workspace.id);
  await auth.exchange(pending, 403);
  await auth.refresh(next.refresh_token, 400);
});

test('Circle-only guests can delegate a reader grant but cannot grant the workspace or write', async () => {
  const f = await setup();
  const workspaceId = (await f.a('/workspaces')).workspaces[0].id;
  const email = 'bob@example.test';
  const cookie = await f.login(email);
  await f.a('/circles/family/members', 'POST', { email, role: 'reader', circle_only: true }, 201);
  const auth = await oauth(f, cookie);
  const page = await auth.consent();
  assert.ok(page.includes('circle:' + f.circle.id));
  assert.ok(!page.includes('workspace:' + workspaceId));
  await auth.approve({ grant: 'workspace:' + workspaceId }, 403);
  const access = await auth.exchange(await auth.approve({ grant: 'circle:' + f.circle.id }));
  const { circles } = await f.call(access.access_token, 'discover');
  assert.equal(circles.length, 1);
  assert.equal(circles[0].permissions.write, false);
  await f.call(access.access_token, 'commit', { circle: f.circle.id, sql: 'DELETE FROM notes', message: 'Write' }, 403);
  const pending = await auth.approve({ grant: 'circle:' + f.circle.id });
  await f.a('/circles/family/members/' + email, 'DELETE');
  await auth.exchange(pending, 403);
  await auth.refresh(access.refresh_token, 400);
});
