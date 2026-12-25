import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { csp } from '../src/http.ts';
import { test } from './runner.ts';
import { fixture } from './fixture.ts';

function pages(landing = true) {
  const f = fixture();
  const fetched: Request[] = [];
  f.env.ASSETS.fetch = async (request) => {
    fetched.push(request);
    const path = new URL(request.url).pathname;
    if (path === '/' || (landing && path === '/landing.html'))
      return new Response(path, { headers: { 'cache-control': 'public, max-age=0' } });
    return new Response(null, { status: 404 });
  };
  return { ...f, fetched };
}

test('GET / serves the landing page or the app by session cookie presence', async () => {
  const f = pages();
  for (const [cookie, body] of [
    ['', '/landing.html'],
    ['__Host-sc-login=pending; other=1', '/landing.html'],
    [await f.login(), '/'],
    // Presence only: the app clears a dead cookie itself.
    ['__Host-sc=stale', '/'],
  ]) {
    const page = await f.request('/?utm_source=x', { headers: cookie ? { cookie } : {} });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), body, cookie);
    assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(page.headers.get('content-security-policy'), csp);
    assert.equal(page.headers.get('vary'), 'Cookie');
    assert.equal(page.headers.get('cache-control'), 'private, no-cache');
  }
  for (const request of f.fetched) {
    assert.equal(request.headers.has('cookie'), false);
    // Cloudflare's html_handling answers /landing.html with a redirect to /landing; it must be followed here.
    assert.equal(request.redirect, 'follow');
  }
  for (const cookie of ['', '__Host-sc=stale']) {
    assert.equal(await (await f.request('/invite/abc', { headers: { cookie } })).text(), '/');
    const signin = await f.request('/signin', { headers: { cookie } });
    assert.equal(signin.status, 200);
    assert.equal(await signin.text(), '/');
    assert.equal(signin.headers.get('content-security-policy'), csp);
    assert.equal(signin.headers.get('cache-control'), 'no-store');
  }
});

test('GET / falls back to the app shell when there is no landing page', async () => {
  const page = await pages(false).request('/');
  assert.equal(page.status, 200);
  assert.equal(await page.text(), '/');
  assert.equal(page.headers.get('content-security-policy'), csp);
});

test('robots.txt opens the landing page and agent docs, and closes private paths', async () => {
  const rules = readFileSync('public/robots.txt', 'utf8').trim().split('\n').map((line) => line.split(': '));
  assert.deepEqual(rules[0], ['User-agent', '*']);
  // Longest matching rule wins (RFC 9309).
  const allowed = (path: string) => rules.slice(1).filter(([, prefix]) => path.startsWith(prefix))
    .sort((a, b) => b[1].length - a[1].length)[0]?.[0] !== 'Disallow';
  for (const path of ['/', '/landing.css', '/landing.js', '/llms.txt', '/agents.md', '/.well-known/mcp.json', '/sc-mcp.mjs', '/ctx.mjs'])
    assert.equal(allowed(path), true, path);
  for (const path of ['/api/me', '/auth/google', '/signin', '/invite/abc', '/oauth/authorize', '/mcp'])
    assert.equal(allowed(path), false, path);
});

test('a stale session 401 renders sign-in directly without clearing or revoking an intervening login', async () => {
  const f = fixture();
  // Tab A sends /api/me with a dead cookie while Tab B signs in; Tab A's delayed 401 must emit no Set-Cookie.
  const staleMe = await f.request('/api/me', { headers: { cookie: '__Host-sc=dead' } });
  const freshCookie = await f.login('fresh@example.test');
  assert.equal(staleMe.status, 401);
  assert.equal(staleMe.headers.get('set-cookie'), null);
  assert.equal((await f.api(freshCookie)('/me')).user.email, 'fresh@example.test');

  // Client boot shows #signin directly on 401 and never posts to a cookie-clearing endpoint.
  const js = readFileSync('public/app.js', 'utf8');
  const bootSource = js.match(/async function boot\(\) \{[\s\S]*?\n}\n/)![0];
  assert.match(bootSource, /if \(e\.status === 401\) return showSignin\(\);/);
  assert.doesNotMatch(bootSource, /\/auth\/(logout|clear-stale)/);
});
