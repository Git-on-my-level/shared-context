import { test } from './runner.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { fixture, setup, origin, json } from './fixture.ts';

test('any verified Google account signs up and owns one workspace named after them', async () => {
  const f = fixture();
  for (const allowed of ['someone@example.test', '', undefined]) {
    f.env.ALLOWED_EMAILS = allowed;
    const email = 'stranger-' + (allowed ?? 'unset').length + '@example.test';
    for (let visit = 0; visit < 2; visit++) {
      const stranger = f.api(await f.login(email));
      const { workspaces } = await stranger('/workspaces');
      assert.deepEqual(workspaces.map((w: { name: string; role: string }) => [w.name, w.role]), [[email.split('@')[0] + '’s workspace', 'owner']]);
      assert.deepEqual((await stranger('/circles')).circles, []);
    }
  }
  const cookie = await f.login('stranger-0@example.test');
  const { value } = JSON.parse(Buffer.from(cookie.split('=')[1].split('.')[0], 'base64url').toString());
  assert.equal(value, (await f.api(cookie)('/me')).user.id);
});
test('verified Google email, state and cookie integrity', async () => {
  const f = fixture();
  f.profile.email_verified = false;
  await f.login('stranger@example.test', 403);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM users').get()?.n, 0);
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
  await json(await f.request('/auth/google?next=https://attacker.test'), 400);
});
test('cookie mutations require same origin and JSON', async () => {
  const { request, cookie } = await setup();
  const origins: Record<string, string>[] = [
    { cookie },
    { cookie, origin: 'https://attacker.test' },
  ];
  for (const headers of origins) {
    await json(await request('/api/tokens', { method: 'POST', headers }), 403);
  }
  await json(await request('/api/tokens', { method: 'POST', headers: { origin, cookie } }), 415);
  await json(await request('/auth/logout', { method: 'POST', headers: { origin, cookie } }));
});
test('OAuth registration, consent, PKCE S256 binding, one-time exchange and revocation', async () => {
  const { request, rpc, a, cookie, circle, call, sql, env } = await setup();
  const challenge = await rpc('invalid', 'ping');
  assert.equal(challenge.status, 401);
  assert.ok(
    challenge.headers
      .get('www-authenticate')
      ?.includes('/.well-known/oauth-protected-resource/mcp'),
  );
  const { resource } = await json(await request('/.well-known/oauth-protected-resource'));
  const meta = await json(await request('/.well-known/oauth-authorization-server'));
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(meta.grant_types_supported, ['authorization_code', 'refresh_token']);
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
  await a('/workspaces', 'POST', { name: 'Another team', slug: 'another-team' }, 201);
  await a('/workspaces/another-team/circles', 'POST', { name: 'Family', slug: 'family' }, 201);
  const consent = await request(path, { headers: { cookie } });
  // The consent page keeps its own narrower CSP; the global HTML wrapper must not replace it.
  assert.match(consent.headers.get('content-security-policy')!, /^default-src 'none'; .*form-action 'self'$/);
  const html = await consent.text();
  assert.match(html, /name="continuation" value="html"/);
  assert.match(html, /Only Family in alice’s workspace</);
  assert.match(html, /Only Family in Another team</);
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
  assert.equal(access.expires_in, 3600);
  assert.match(access.refresh_token, /^scr_[\w-]{43}$/);
  const stored = sql.prepare('SELECT * FROM agent_tokens WHERE id=?').get(oauth.id)!;
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  assert.equal(stored.refresh_token_hash, sha(access.refresh_token));
  assert.equal(stored.oauth_client_id, client_id);
  assert.ok(Math.abs(Date.parse(String(stored.refresh_expires_at)) - Date.now() - 30 * 86400000) < 5000);
  assert.ok(!JSON.stringify(stored).includes(access.refresh_token));
  assert.ok(!JSON.stringify(oauth).includes(String(stored.refresh_token_hash)));
  const refresh = (refresh_token: string, client = client_id) => request('/oauth/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token, client_id: client }),
  });
  const invalid = async (response: Response) => assert.equal((await json(response, 400)).error, 'invalid_grant');
  await invalid(await refresh(access.refresh_token, crypto.randomUUID()));
  await invalid(await refresh('stale'));
  sql.prepare("UPDATE circle_members SET user_id=NULL WHERE circle_id=?").run(circle.id);
  await invalid(await refresh(access.refresh_token));
  sql.prepare("UPDATE circle_members SET user_id=? WHERE circle_id=?").run(oauth.user_id, circle.id);
  await call(access.access_token, 'webhooks', { action: 'create', url: 'https://listener.example.com/events' });
  sql.prepare("UPDATE agent_tokens SET refresh_expires_at='2000-01-01' WHERE id=?").run(oauth.id);
  await invalid(await refresh(access.refresh_token));
  sql.prepare("UPDATE agent_tokens SET expires_at='2000-01-01', refresh_expires_at=? WHERE id=?")
    .run(new Date(Date.now() + 60000).toISOString(), oauth.id);
  assert.equal((await a('/circles/' + circle.id + '/webhooks')).webhooks[0].paused, undefined);
  const invalidated: string[] = [];
  env.HEAD_CACHE = {
    getByName: (name: string) => ({ invalidateAuth: async () => { invalidated.push(name); } }),
  } as unknown as typeof env.HEAD_CACHE;
  const results = await Promise.all([refresh(access.refresh_token), refresh(access.refresh_token)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  await invalid(results.find(r => r.status === 400)!);
  assert.deepEqual(invalidated, ['auth:' + sha(access.access_token)]);
  delete env.HEAD_CACHE;
  const next = await json(results.find(r => r.ok)!);
  assert.notEqual(next.access_token, access.access_token);
  assert.notEqual(next.refresh_token, access.refresh_token);
  assert.equal((await call(next.access_token, 'discover')).caller.token_id, oauth.id);
  assert.equal((await call(next.access_token, 'webhooks', { action: 'list' })).webhooks[0].mine, true);
  const renewed = sql.prepare('SELECT * FROM agent_tokens WHERE id=?').get(oauth.id)!;
  assert.ok(Math.abs(Date.parse(String(renewed.refresh_expires_at)) - Date.now() - 30 * 86400000) < 5000);
  assert.equal(renewed.token_hash, sha(next.access_token));
  assert.equal(renewed.refresh_token_hash, sha(next.refresh_token));
  await invalid(await refresh(access.refresh_token));
  await call(access.access_token, 'discover', {}, 401);
  const last = await json(await refresh(next.refresh_token));
  const audit = (await a('/workspaces/' + circle.workspace_slug + '/audit-log?action=token.rotated')).events;
  assert.equal(audit.length, 2);
  assert.ok(audit.every((e: { actor_token_id: string; target: string }) => e.actor_token_id === oauth.id && e.target === oauth.id));
  for (const secret of [next.access_token, next.refresh_token, renewed.token_hash, renewed.refresh_token_hash])
    assert.ok(!JSON.stringify(audit).includes(secret));
  await call(next.access_token, 'discover', {}, 401);
  await a('/tokens/' + oauth.id, 'DELETE');
  await invalid(await refresh(last.refresh_token));
  await call(last.access_token, 'discover', {}, 401);
});
test('pending email invitations link on first login, live membership and token changes take effect', async () => {
  const { api, login, a, circle, call, run, sql } = await setup();
  const path = '/circles/family/members',
    email = 'bob@example.test';
  const invitation = await a(path, 'POST', { email: 'BOB@example.test', role: 'editor' }, 201);
  assert.equal(invitation.member.user_id, null);
  await a('/circles/family', 'PATCH', { description: 'All timestamps UTC' });
  assert.equal((await run('discover')).circles[0].description, 'All timestamps UTC');
  const b = api(await login(email));
  const me = await b('/me');
  assert.equal(me.circles[0].members_count, 2);
  assert.equal((await a(path)).members[1].user_id, me.user.id);
  await b(path + '/' + email, 'PATCH', { role: 'owner' }, 403);
  await a(path + '/alice@example.test', 'DELETE', undefined, 409);
  const mint = (scopes: string[]) =>
    b('/tokens', 'POST', { label: 'Bob', scopes, allowed_circle_ids: [circle.id] }, 201);
  const read = await mint(['read']);
  const write = await mint(['read', 'write']);
  const data = { message: 'Setup', sql: 'CREATE TABLE t(id int primary key)' };
  await call(read.token, 'commit', data, 403);
  await call(write.token, 'commit', data);
  await a(path + '/' + email, 'PATCH', { role: 'reader' });
  await call(write.token, 'commit', data, 403);
  assert.equal((await call(write.token, 'discover')).circles[0].permissions.write, false);
  await a(path + '/' + email, 'DELETE');
  await call(write.token, 'query', { circle: 'family', sql: 'SELECT * FROM t' }, 401);
  await b('/tokens', 'DELETE', undefined, 404);
  await b('/tokens/' + write.id, 'DELETE', undefined, 404);
  await call(write.token, 'discover', {}, 401);
  sql.prepare("UPDATE agent_tokens SET expires_at='2000-01-01' WHERE id=?").run(read.id);
  await call(read.token, 'discover', {}, 401);
});

test('token secrets are returned once and membership cannot be expanded through a token', async () => {
  const { a, token, api, login, circle, request, cookie } = await setup();
  const { tokens } = await a('/tokens');
  assert.match(token.token, /^sc_[A-Za-z0-9_-]{43}$/);
  assert.ok(!('token' in tokens[0]) && !('token_hash' in tokens[0]));
  await a(
    '/tokens',
    'POST',
    { label: 'Excess', scopes: ['read', 'publish'], allowed_circle_ids: [circle.id] },
    400,
  );
  await a(
    '/tokens',
    'POST',
    {
      label: 'Expired',
      scopes: ['read'],
      allowed_circle_ids: [circle.id],
      expires_at: '2000-01-01T00:00:00Z',
    },
    400,
  );
  const b = api(await login('bob@example.test'));
  await b(
    '/tokens',
    'POST',
    { label: 'Guess', scopes: ['read'], allowed_circle_ids: [circle.id] },
    403,
  );
  await b('/circles/family/members', 'GET', undefined, 404);
  const { member } = await a(
    '/circles/family/members',
    'POST',
    { email: 'bob@example.test', role: 'reader' },
    201,
  );
  assert.equal(member.user_id, (await b('/me')).user.id);
  await b('/circles/family', 'PATCH', { description: 'Denied' }, 403);
  await a('/circles/family', 'PATCH', { name: 'Household' });
  assert.equal((await b('/circles')).circles[0].name, 'Household');
  assert.equal((await request('/api/circles/family/items', { headers: { cookie } })).status, 404);
});

test('logout increments the session epoch and revokes copied and legacy cookies', async () => {
  const f = await setup();
  const payload = Buffer.from(JSON.stringify({ value: 'bootstrap:' + f.user.id, exp: Date.now() + 60000 })).toString('base64url');
  const signature = createHmac('sha256', f.env.SESSION_SECRET).update('__Host-sc.' + payload).digest('base64url');
  const legacy = '__Host-sc=' + payload + '.' + signature;
  // A bootstrap: session from before open signups works whatever ALLOWED_EMAILS says.
  f.env.ALLOWED_EMAILS = 'someone@example.test';
  assert.equal((await f.api(legacy)('/me')).user.id, f.user.id);
  const logout = await f.request('/auth/logout', { method: 'POST', headers: { origin, cookie: f.cookie } });
  assert.deepEqual(await json(logout), { ok: true });
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
  assert.equal(f.sql.prepare('SELECT session_epoch FROM users WHERE id=?').get(f.user.id)?.session_epoch, 2);
  for (const copied of [legacy, f.cookie]) await f.api(copied)('/me', 'GET', undefined, 401);
  await json(await f.request('/auth/logout', { method: 'POST', headers: { origin, cookie: f.cookie } }));
  assert.equal(f.sql.prepare('SELECT session_epoch FROM users WHERE id=?').get(f.user.id)?.session_epoch, 2);
  await f.api(await f.login())('/me');
});

test('OAuth authorize sends stale sessions back to Google and clears the cookie', async () => {
  const f = await setup();
  const redirect_uri = 'https://client.test/back';
  const { client_id } = await json(await f.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Client', redirect_uris: [redirect_uri] }),
  }), 201);
  const path = '/oauth/authorize?' + new URLSearchParams({
    client_id, redirect_uri, response_type: 'code', scope: 'read', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update('x'.repeat(64)).digest('base64url'),
  });
  assert.equal((await f.request(path, { headers: { cookie: f.cookie } })).status, 200);
  const second = await f.login();
  await json(await f.request('/auth/logout', { method: 'POST', headers: { origin, cookie: second } }));
  const signedOut = await f.request(path, { headers: { cookie: f.cookie } });
  const missing = await f.request(path);
  assert.equal(missing.status, 302);
  assert.equal(signedOut.status, 302);
  assert.equal(signedOut.headers.get('location'), missing.headers.get('location'));
  assert.equal(new URL(signedOut.headers.get('location')!, origin).searchParams.get('next'), path);
  assert.match(signedOut.headers.get('set-cookie')!, /^__Host-sc=;.*Max-Age=0.*Path=\/.*Secure/i);
  const tampered = await f.request(path, { headers: { cookie: '__Host-sc=invalid.signature' } });
  assert.equal(tampered.status, 302);
  assert.equal(tampered.headers.get('location'), missing.headers.get('location'));
  assert.match(tampered.headers.get('set-cookie')!, /Max-Age=0/);
});
test('the profile supports either a bearer token or a signed-in person', async () => {
  const f = await setup();
  const authorization = 'Bearer ' + f.token.token;
  const agent = await json(await f.request('/api/me', { headers: { authorization } }));
  assert.equal(agent.user.id, f.user.id);
  assert.equal(agent.token.id, f.token.id);
  const noSession: HeadersInit[] = [{}, { authorization: 'Bearer sc_short' }, { cookie: '__Host-sc=invalid' }];
  for (const headers of noSession)
    assert.deepEqual(await json(await f.request('/api/me', { headers }), 401), { error: 'Login required' });
  assert.equal((await json(await f.request('/api/me', { headers: { authorization, cookie: f.cookie } }))).user.id, f.user.id);
});

test('bearer-only REST calls are limited to token routes and cookie writes still require origin', async () => {
  const f = await setup();
  const headers = { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' };
  const body = JSON.stringify({ sql: 'SELECT 1 AS n' });
  const denied = await json(await f.request('/api/query', { method: 'POST', headers, body }), 403);
  assert.equal(denied.code, 'use_mcp_or_token_route');
  assert.match(denied.error, /GET \/api\/discover.*POST \/api\/circles\/:slug\/query.*POST \/api\/changes/);
  assert.match(denied.error, /POST \/api\/circles\/:slug\/commit.*MCP commit tool/);
  assert.equal((await json(await f.request('/api/circles', { headers }), 403)).code, denied.code);
  assert.equal((await json(await f.request('/api/discover', { method: 'POST', headers, body: '{}' }), 403)).code, denied.code);

  const path = '/api/circles/family/query';
  assert.deepEqual((await json(await f.request(path, { method: 'POST', headers, body }))).rows, [{ n: 1 }]);
  assert.deepEqual((await json(await f.request(path, {
    method: 'POST', headers: { ...headers, origin: 'https://other.test' }, body,
  }))).rows, [{ n: 1 }]);
  const cookieHeaders: Record<string, string>[] = [
    { cookie: f.cookie },
    { cookie: f.cookie, origin: 'https://other.test' },
  ];
  for (const extra of cookieHeaders)
    assert.deepEqual(await json(await f.request(path, { method: 'POST', headers: { ...headers, ...extra }, body }), 403),
      { error: 'Invalid origin' });
});
