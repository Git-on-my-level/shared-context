import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { json, origin, setup } from './fixture.ts';
import { test } from './runner.ts';

const browser = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-mode': 'navigate' };

/** The shared shell, and nothing a strict CSP would block. */
async function page(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type')!, /^text\/html/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const csp = response.headers.get('content-security-policy')!;
  assert.match(csp, /^default-src 'none'; .*style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action '(self|none)'$/);
  assert.doesNotMatch(csp, /unsafe|data:|\*/);
  const html = await response.text();
  assert.match(html, /^<!doctype html>\s*<html lang="en">/);
  assert.match(html, /<title>[^<]+ · Shared Context<\/title>/);
  assert.match(html, /name="viewport"/);
  for (const sheet of ['app.css', 'pages.css']) assert.ok(html.includes(`<link rel="stylesheet" href="/${sheet}">`));
  assert.match(html, /class="gate page"/);
  assert.equal(html.match(/<h1>/g)?.length, 1);
  assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=|javascript:/i);
  assert.doesNotMatch(html, /<script(?! src="\/[\w-]+\.js"><\/script>)/);
  return html;
}

async function client(f: Awaited<ReturnType<typeof setup>>, client_name: string, redirect_uri: string) {
  const { client_id } = await json(await f.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name, redirect_uris: [redirect_uri] }),
  }), 201);
  return (extra: Record<string, string> = {}) => '/oauth/authorize?' + new URLSearchParams({
    client_id, redirect_uri, response_type: 'code', scope: 'read write',
    code_challenge_method: 'S256', code_challenge: 'a'.repeat(43), ...extra,
  });
}

test('Consent shows who is asking, where they return and what they get, with values escaped', async () => {
  const f = await setup();
  const url = await client(f, '<img src=x> "A" & B', 'https://client.test:8443/deep/callback?x=1');
  await f.a('/workspaces', 'POST', { name: '<b>Team</b>', slug: 'team-one' }, 201);
  await f.a('/workspaces', 'POST', { name: '<b>Team</b>', slug: 'team-two' }, 201);
  const response = await f.request(url(), { headers: { cookie: f.cookie } });
  assert.equal(response.headers.get('referrer-policy'), 'same-origin');
  const html = await page(response, 200);
  assert.match(html, /Connect &lt;img src=x&gt; &quot;A&quot; &amp; B to Shared Context\?/);
  assert.doesNotMatch(html, /<img|<b>/);
  assert.match(html, /return to <strong>client\.test:8443<\/strong>/);
  assert.doesNotMatch(html, /<strong>[^<]*callback/);
  assert.match(html, /Add, edit and delete/);
  // Same-named workspaces stay separate and distinguishable.
  assert.match(html, /All of &lt;b&gt;Team&lt;\/b&gt; \(team-one\)</);
  assert.match(html, /All of &lt;b&gt;Team&lt;\/b&gt; \(team-two\)</);
  assert.equal(html.match(/<optgroup /g)?.length, 3);
  // The first choice, a whole workspace, is the default.
  assert.match(html.slice(html.indexOf('<select')), /^<select id="grant" name="grant"[^>]*><optgroup [^>]*><option value="workspace:/);
  assert.match(html, /<label for="grant">/);

  const readOnly = await page(await f.request(url({ scope: 'read' }), { headers: { cookie: f.cookie } }), 200);
  assert.match(readOnly, /no changes/);
  assert.doesNotMatch(readOnly, /Add, edit and delete/);

  const local = await client(f, 'CLI', 'http://127.0.0.1:4567/cb');
  assert.match(await page(await f.request(local(), { headers: { cookie: f.cookie } }), 200),
    /<strong>127\.0\.0\.1:4567<\/strong> on this device/);
});

test('Consent marks view-only circles and explains an account with no workspace', async () => {
  const f = await setup();
  const url = await client(f, 'Agent', 'https://client.test/cb');
  const cookie = await f.login('bob@example.test');
  await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'reader' }, 201);
  assert.match(await page(await f.request(url(), { headers: { cookie } }), 200), /Only Family[^<]* \(view only\)</);
  f.sql.prepare("DELETE FROM circle_members WHERE email='bob@example.test'").run();
  f.sql.prepare("DELETE FROM workspace_members WHERE email='bob@example.test'").run();
  const empty = await page(await f.request(url(), { headers: { cookie } }), 200);
  assert.match(empty, /You need a workspace first/);
  assert.doesNotMatch(empty, /<form|name="approve"/);
});

test('The hand-off page uses the shared shell and keeps the callback contract', async () => {
  const f = await setup();
  const url = await client(f, 'Agent', 'https://client.test/cb');
  const response = await f.request(url({ state: 's' }), {
    method: 'POST', headers: { ...browser, cookie: f.cookie, origin },
    body: new URLSearchParams({ approve: 'yes', grant: 'circle:' + f.circle.id, continuation: 'html' }),
  });
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const html = await page(response, 200);
  assert.match(html, /id="callback" href="https:\/\/client\.test\/cb\?code=[\w-]{43}&amp;state=s" rel="noreferrer"/);
  assert.match(html, /<script src="\/oauth-continue\.js"><\/script>/);
});

test('Browser navigations get error pages with the same status, and other callers keep JSON', async () => {
  const f = await setup();
  const url = await client(f, 'Agent', 'https://client.test/cb');
  const unregistered = url({ redirect_uri: 'https://evil.test/cb' });
  const cases: [string, number, RegExp][] = [
    ['/oauth/authorize', 400, /connection link won’t work/],
    [url({ scope: 'read write admin' }), 400, /connection link won’t work/],
    [unregistered, 400, /Connection blocked/],
    ['/auth/google?next=https://evil.test', 400, /sign-in link won’t work/],
    ['/auth/google?invite=' + 'x'.repeat(43), 404, /Invite not found/],
    ['/auth/google/callback', 400, /sign-in expired/],
    ['/auth/google/callback?error=access_denied', 400, /Sign-in canceled/],
    ['/oauth/unknown', 404, /Page not found/],
    ['/auth/unknown', 404, /Page not found/],
  ];
  for (const [path, expected, title] of cases) {
    const plain = await f.request(path, { headers: { cookie: f.cookie } });
    const status = plain.status;
    assert.match(plain.headers.get('content-type')!, /^application\/json/, path);
    const body = await plain.json() as { error: string };
    assert.ok(body.error, path);
    assert.equal(status, expected, path);
    const html = await page(await f.request(path, { headers: { ...browser, cookie: f.cookie } }), status);
    assert.match(html, title, path);
    assert.match(html, /href="\/">Go to Shared Context/);
    assert.doesNotMatch(html, /evil\.test|invalid_request|Invalid input/, path);
    // Accept alone is enough for browsers without fetch metadata; a script's fetch is not a visit.
    await page(await f.request(path, { headers: { accept: 'text/html', cookie: f.cookie } }), status);
    const scripted = await f.request(path, { headers: { accept: 'text/html', 'sec-fetch-mode': 'cors', cookie: f.cookie } });
    assert.deepEqual(await scripted.json(), body, path);
  }
  for (const [path, headers] of [
    ['/oauth/token', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['/oauth/register', { 'content-type': 'application/json' }],
  ] as const) {
    const response = await f.request(path, { method: 'POST', headers: { ...browser, ...headers }, body: '{}' });
    assert.equal(response.status, 400);
    assert.match(response.headers.get('content-type')!, /^application\/json/);
  }
  await json(await f.request('/api/unknown', { headers: browser }), 404);
});

test('Failed approvals explain the way back, and internal errors stay private', async () => {
  const f = await setup();
  const url = await client(f, 'Agent', 'https://client.test/cb');
  const post = (headers: Record<string, string>, grant = 'workspace:' + crypto.randomUUID()) => f.request(url(), {
    method: 'POST', headers: { ...browser, ...headers },
    body: new URLSearchParams({ approve: 'yes', grant, continuation: 'html' }),
  });
  const again = /href="\/oauth\/authorize\?[^"]+">/;
  const ended = await page(await post({ origin }), 401);
  assert.match(ended, /session ended/);
  assert.match(ended, again);
  assert.match(await page(await post({ cookie: f.cookie, origin }), 403), /no longer have access/);
  assert.match(await page(await post({ cookie: f.cookie, origin: 'https://evil.test' }), 403), /couldn’t confirm/);

  f.sql.exec('ALTER TABLE oauth_clients RENAME TO hidden_clients');
  const broken = await f.request(url(), { headers: { ...browser, cookie: f.cookie } });
  assert.doesNotMatch(await page(broken, broken.status), /oauth_clients|SQL|no such/i);
  assert.ok(broken.status >= 400);
});

test('A maintenance freeze keeps its status and Retry-After on the page', async () => {
  const f = await setup();
  f.env.MAINTENANCE_FREEZE = '1';
  const response = await f.request('/auth/google', { headers: browser });
  assert.equal(response.headers.get('retry-after'), '30');
  assert.match(await page(response, 503), /Back in a moment/);
});

test('Server-rendered page styles need no images the consent CSP blocks', async () => {
  const css = readFileSync('public/pages.css', 'utf8');
  assert.doesNotMatch(css, /url\(|@import/);
  assert.match(css, /\.page-select select \{[^}]*background-image: none/);
  // Every page- class the renderer uses is styled.
  const source = readFileSync('src/pages.ts', 'utf8');
  for (const name of new Set(source.match(/(?<=class="[^"]*)\bpage-[a-z]+/g))) assert.ok(css.includes('.' + name), name);
});
