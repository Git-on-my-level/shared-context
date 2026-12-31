import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from './runner.ts';
import { fixture, json, origin, setup } from './fixture.ts';

const b64url = (input: string | Buffer) =>
  Buffer.from(input).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
function signed(secret: string, purpose: string, value: string, expiresInSeconds: number) {
  const payload = b64url(JSON.stringify({ value, exp: Date.now() + expiresInSeconds * 1000 }));
  return payload + '.' + b64url(createHmac('sha256', secret).update(purpose + '.' + payload).digest());
}

test('signed sessions reject expiry, tampering, malformed input and cross-purpose substitution', async () => {
  const f = await setup();
  const api = f.api(f.cookie);
  assert.equal((await api('/me')).user.id, f.user.id);
  const make = (seconds: number, purpose = '__Host-sc') =>
    '__Host-sc=' + signed(f.env.SESSION_SECRET, purpose, f.user.id, seconds);
  for (const [, cookie] of [
    ['expired', make(-1)],
    ['wrong purpose', make(3600, '__Host-sc-login')],
    ['extra segment', make(3600) + '.extra'],
    ['truncated', make(3600).slice(0, -8)],
    ['not base64', '__Host-sc=%%%.%%%'],
  ] as const) {
    await f.api(cookie)('/me', 'GET', undefined, 401);
  }
});

test('login state expiry, tampering, missing code and cross-purpose cookies are rejected', async () => {
  const f = fixture();
  const start = await f.request('/auth/google');
  assert.equal(start.status, 302);
  const login = JSON.stringify({ state: 'state', next: '/', verifier: 'verifier' });
  const make = (seconds: number, purpose = '__Host-sc-login') =>
    '__Host-sc-login=' + signed(f.env.SESSION_SECRET, purpose, login, seconds);
  for (const cookie of [make(-1), make(600, '__Host-sc'), make(600) + '.extra']) {
    const response = await f.request('/auth/google/callback?code=test&state=state', {
      headers: { cookie },
    });
    assert.equal(response.status, 400);
  }
  const valid = make(600);
  await json(
    await f.request('/auth/google/callback?state=state', { headers: { cookie: valid } }),
    400,
  );
});

test('OAuth redirect validation, exact registration matching and loopback exceptions', async () => {
  const f = await setup();
  const register = (uri: string) =>
    f.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Edge client', redirect_uris: [uri] }),
    });
  for (const uri of [
    'http://client.test/callback',
    'http://localhost.evil.test/callback',
    'https://user@client.test/callback',
    'https://client.test/callback#fragment',
    'javascript:alert(1)',
    'not-a-url',
  ]) {
    assert.equal((await register(uri)).status, 400, uri);
  }
  for (const uri of ['http://localhost:3000/callback', 'http://127.0.0.1/callback', 'http://[::1]/callback']) {
    assert.equal((await register(uri)).status, 201, uri);
  }

  const redirect_uri = 'https://client.test/callback';
  const { client_id } = await json(await register(redirect_uri), 201);
  const challenge = createHash('sha256').update('v'.repeat(64)).digest('base64url');
  const authorize = (uri: string) =>
    '/oauth/authorize?' +
    new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: uri,
      code_challenge_method: 'S256',
      code_challenge: challenge,
    });
  assert.equal((await f.request(authorize(redirect_uri), { headers: { cookie: f.cookie } })).status, 200);
  for (const uri of [
    redirect_uri + '/',
    redirect_uri.replace('client.test', 'client.test.evil.test'),
    redirect_uri.replace('https:', 'http:'),
    redirect_uri.toUpperCase(),
  ]) {
    const response = await f.request(authorize(uri), { headers: { cookie: f.cookie } });
    assert.equal(response.status, 400, uri);
  }
});

test('Browser consent continues by navigation to the exact registered callback', async () => {
  const f = await setup();
  const redirect_uris = ['https://client.test/callback?x=1', 'http://[::1]:8964/callback'];
  const { client_id } = await json(await f.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: '<Client>', redirect_uris }),
  }), 201);
  for (const redirect_uri of redirect_uris) {
    const query = new URLSearchParams({
      client_id, redirect_uri, response_type: 'code', scope: 'read', state: 'a&b',
      code_challenge_method: 'S256', code_challenge: 'a'.repeat(43),
    });
    const post = (source?: string) => f.request('/oauth/authorize?' + query, {
      method: 'POST',
      headers: { cookie: f.cookie, ...(source ? { origin: source } : {}) },
      body: new URLSearchParams({ approve: 'yes', circle_id: f.circle.id, continuation: 'html' }),
    });
    assert.equal((await post()).status, 403);
    assert.equal((await post('https://other.test')).status, 403);
    query.set('redirect_uri', 'https://client.test/other');
    assert.equal((await post(origin)).status, 400);
    query.set('redirect_uri', redirect_uri);
    const page = await post(origin);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(page.headers.get('content-security-policy')!, /script-src 'self'.*form-action 'none'/);
    const html = await page.text();
    assert.match(html, /<script src="\/oauth-continue.js"><\/script>/);
    assert.match(html, /rel="noreferrer">Continue to &lt;Client&gt;/);
    const target = new URL(html.match(/id="callback" href="([^"]+)"/)![1].replaceAll('&amp;', '&'));
    assert.match(target.searchParams.get('code')!, /^[\w-]{43}$/);
    assert.equal(target.searchParams.get('state'), 'a&b');
    target.searchParams.delete('code');
    target.searchParams.delete('state');
    assert.equal(target.href, redirect_uri);
  }
});

test('OAuth consent enforces origin, scope shape, code expiry and one-time PKCE exchange', async () => {
  const f = await setup();
  const redirect_uri = 'https://client.test/callback';
  const { client_id } = await json(
    await f.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Expiry client', redirect_uris: [redirect_uri] }),
    }),
    201,
  );
  const verifier = 'v'.repeat(64);
  const resource = origin + '/mcp';
  const path =
    '/oauth/authorize?' +
    new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri,
      resource,
      scope: 'read write',
      state: 'csrf-state',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
  const writeOnly = await f.request(path.replace('read+write', 'write'), { headers: { cookie: f.cookie } });
  assert.equal(writeOnly.status, 400);
  const badOrigins: Record<string, string>[] = [
    { cookie: f.cookie },
    { cookie: f.cookie, origin: 'https://attacker.test' },
  ];
  for (const headers of badOrigins) {
    const response = await f.request(path, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ approve: 'yes', circle_id: f.circle.id }),
    });
    assert.equal(response.status, 403);
  }
  const approved = await f.request(path, {
    method: 'POST',
    headers: { cookie: f.cookie, origin },
    body: new URLSearchParams({ approve: 'yes', circle_id: f.circle.id }),
  });
  assert.equal(approved.status, 303);
  const redirect = new URL(approved.headers.get('location')!);
  assert.equal(redirect.searchParams.get('state'), 'csrf-state');
  const code = redirect.searchParams.get('code')!;
  const exchange = () =>
    f.request('/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri,
        resource,
        code,
        code_verifier: verifier,
      }),
    });
  const digest = createHash('sha256').update(code).digest('hex');
  f.sql.prepare("UPDATE oauth_codes SET expires_at='2000-01-01T00:00:00.000Z' WHERE code_hash=?").run(digest);
  assert.equal((await json(await exchange(), 400)).error, 'invalid_grant');

  const second = await f.request(path, {
    method: 'POST',
    headers: { cookie: f.cookie, origin },
    body: new URLSearchParams({ approve: 'yes', circle_id: f.circle.id }),
  });
  const secondCode = new URL(second.headers.get('location')!).searchParams.get('code')!;
  const exchangeSecond = () =>
    f.request('/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri,
        resource,
        code: secondCode,
        code_verifier: verifier,
      }),
    });
  const access = await json(await exchangeSecond());
  assert.match(access.access_token, /^sc_[\w-]{43}$/);
  assert.equal((await json(await exchangeSecond(), 400)).error, 'invalid_grant');
});
