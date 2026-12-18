import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture, setup, origin, json } from './fixture.ts';

test('verified Google email, allowlist, state and cookie integrity', async () => {
  const f = fixture();
  await f.login('stranger@example.test', 403);
  f.profile.email_verified = false;
  await f.login(undefined, 403);
  f.profile.email_verified = true;
  const start = await f.request('/auth/google');
  const state = start.headers.get('set-cookie')!.split(';')[0];
  await json(
    await f.request('/auth/google/callback?state=bad&code=test', { headers: { cookie: state } }),
    400,
  );
  const cookie = await f.login('ALICE@example.test');
  assert.equal((await f.api(cookie)('/me')).user.email, 'alice@example.test');
  await f.api(cookie + 'invalid')('/me', 'GET', undefined, 401);
  f.env.ALLOWED_EMAILS = 'someone@example.test';
  await f.api(cookie)('/me', 'GET', undefined, 403);
  await json(await f.request('/auth/google?next=https://attacker.test'), 400);
});
test('cookie mutations require same origin and JSON', async () => {
  const { request, cookie } = await setup();
  const origins: Record<string, string>[] = [{ cookie }, { cookie, origin: 'https://attacker.test' }];
  for (const headers of origins) {
    await json(await request('/api/tokens', { method: 'POST', headers }), 403);
  }
  await json(await request('/api/tokens', { method: 'POST', headers: { origin, cookie } }), 415);
  await json(await request('/auth/logout', { method: 'POST', headers: { origin, cookie } }));
});
test('current role, membership removal, scopes, expiry and immediate bearer revocation', async () => {
  const { db, token, user, circle, run, write, a, create, call } = await setup();
  const item = await create();
  const read = await a(
    '/tokens',
    'POST',
    { label: 'Readonly', scopes: ['read'], allowed_circle_ids: [circle.id] },
    201,
  );
  await call(read.token, 'write_items', { operations: [{ action: 'create', title: 'No' }] }, 403);
  db.state.members.set(user.id + circle.id, 'reader');
  assert.equal((await run('discover')).circles[0].permissions.write, false);
  await write({ action: 'patch', id: item.id, expected_version: 1, title: 'No' }, 403);
  await a('/items/' + item.id + '/archive', 'POST', { expected_version: 1 }, 403);
  db.state.members.delete(user.id + circle.id);
  assert.deepEqual((await run('discover')).circles, []);
  await run('get_items', { ids: [item.id] }, 404);
  await a('/items/' + item.id, 'GET', undefined, 404);
  await a('/tokens/' + token.id, 'DELETE');
  await run('discover', {}, 401);
  for (const t of db.state.tokens.values()) t.expires_at = '2000-01-01T00:00:00Z';
  await call(read.token, 'discover', {}, 401);
});
test('OAuth registration, consent, PKCE S256 binding, one-time exchange and revocation', async () => {
  const { request, rpc, a, cookie, circle, call } = await setup();
  const challenge = await rpc('invalid', 'ping');
  assert.equal(challenge.status, 401);
  assert.ok(
    challenge.headers.get('www-authenticate')?.includes('/.well-known/oauth-protected-resource/mcp'),
  );
  const { resource } = await json(await request('/.well-known/oauth-protected-resource'));
  const meta = await json(await request('/.well-known/oauth-authorization-server'));
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  const register = (uri: string) =>
    request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Client', redirect_uris: [uri] }),
    });
  await json(await register('http://client.test/back'), 400);
  const redirect_uri = 'https://client.test/back';
  const { client_id } = await json(await register(redirect_uri), 201);
  const verifier = 'x'.repeat(64);
  const query = new URLSearchParams({
    client_id,
    redirect_uri,
    resource,
    state: 'hello',
    scope: 'read write',
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const path = '/oauth/authorize?' + query;
  assert.equal((await request(path)).status, 302);
  await json(await request(path.replace('S256', 'plain'), { headers: { cookie } }), 400);
  await json(await request(path.replace('client.test', 'evil.test'), { headers: { cookie } }), 400);
  assert.match(await (await request(path, { headers: { cookie } })).text(), /Family/);
  const post = (circle_id: string) =>
    request(path, {
      method: 'POST',
      headers: { cookie, origin },
      body: new URLSearchParams({ approve: 'yes', circle_id }),
    });
  await json(await post(crypto.randomUUID()), 403);
  const approved = await post(circle.id);
  assert.equal(approved.status, 303);
  const back = new URL(approved.headers.get('location')!);
  assert.equal(back.searchParams.get('state'), 'hello');
  assert.equal(back.origin, 'https://client.test');
  const code = back.searchParams.get('code')!;
  const swap = (extra: Record<string, string> = {}) =>
    request('/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri,
        client_id,
        resource,
        ...extra,
      }),
    });
  const failures: Record<string, string>[] = [
    { resource: 'https://evil.test/mcp' },
    { code_verifier: 'y'.repeat(64) },
    { client_id: crypto.randomUUID() },
    { redirect_uri: redirect_uri + '/other' },
  ];
  for (const invalid of failures) {
    assert.equal((await json(await swap(invalid), 400)).error, 'invalid_grant');
  }
  const access = await json(await swap());
  assert.equal(access.scope, 'read write');
  assert.equal((await call(access.access_token, 'discover')).circles[0].id, circle.id);
  assert.equal((await json(await swap(), 400)).error, 'invalid_grant');
  const oauth = (await a('/tokens')).tokens.find((t: { label: string }) => t.label === 'Client');
  await a('/tokens/' + oauth.id, 'DELETE');
  await call(access.access_token, 'discover', {}, 401);
});
