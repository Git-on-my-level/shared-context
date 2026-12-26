import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { fixture, json, origin, setup } from './fixture.ts';
import { csp } from '../src/http.ts';
import { guardQuery } from '../src/sql-guard.ts';
import { createApp } from '../src/app.ts';
import { postgres } from '../src/postgres.ts';

test('HTML from static assets gets the strict CSP, other responses do not', async () => {
  const f = fixture();
  const page = await f.request('/');
  assert.equal(page.headers.get('content-security-policy'), csp);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(csp, /script-src 'self'; style-src 'self'/);
  // The invite shell is also served from ASSETS.
  assert.equal((await f.request('/invite/abc')).headers.get('content-security-policy'), csp);
  // JSON keeps no CSP.
  assert.equal((await f.request('/api/me')).headers.get('content-security-policy'), null);
});

test('headerless static assets and SPA shell get MIME types, nosniff and CSP', async () => {
  const f = fixture();
  f.env.ASSETS.fetch = async (request) => {
    const path = new URL(request.url).pathname;
    const files = ['/', '/index.html', '/app.js', '/app.css'];
    return files.includes(path)
      ? new Response(new TextEncoder().encode(path))
      : new Response(null, { status: 404 });
  };
  for (const [path, type, body] of [
    ['/', 'text/html', '/'],
    ['/index.html', 'text/html', '/index.html'],
    ['/workspace/settings', 'text/html', '/'],
    ['/invite/abc', 'text/html', '/'],
    ['/app.js', 'text/javascript', '/app.js'],
    ['/app.css', 'text/css', '/app.css'],
  ]) {
    const response = await f.request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), type + '; charset=utf-8', path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(response.headers.get('content-security-policy'), csp, path);
    assert.equal(await response.text(), body, path);
  }
  assert.equal((await f.request('/missing.js')).status, 404);
});

test('GET /api/health checks the database without leaking errors', async () => {
  const f = fixture();
  const ok = await f.request('/api/health');
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, db: 'ok' });
  const broken = createApp(() => ({
    transaction: async () => {
      throw new Error('connection refused postgres://user:secret@host/db');
    },
  }));
  const down = await broken.request(origin + '/api/health', {}, f.env, {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  });
  assert.equal(down.status, 503);
  const text = await down.text();
  assert.deepEqual(JSON.parse(text), { ok: false, db: 'error' });
  assert.doesNotMatch(text, /secret|postgres/);
});

test('a bare POST to the bootstrap exchange reaches auth instead of failing with 415', async () => {
  const f = await setup();
  const minted = await f.a('/bootstrap-tokens', 'POST',
    { label: 'Laptop', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  // Like `curl -X POST -H "Authorization: Bearer scb_..."`: no Content-Type, no body.
  const invalid = await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer scb_' + 'x'.repeat(43) },
  });
  assert.equal(invalid.status, 401);
  const out = await json(await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + minted.bootstrap_token },
  }));
  assert.match(out.token, /^sc_/);
  // Other API writes still require JSON, and a non-JSON body to the exchange is still refused.
  const text = await f.request('/api/circles', {
    method: 'POST',
    headers: { cookie: f.cookie, origin, 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(text.status, 415);
  const form = await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + minted.bootstrap_token, 'Content-Type': 'text/plain' },
    body: 'x',
  });
  assert.equal(form.status, 415);
  // A headerless POST with a non-empty body (including NUL smuggling) must still be refused with 415.
  const noTypeBody = await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + minted.bootstrap_token },
    body: JSON.stringify({ host: 'bad\u0000host' }),
  });
  assert.equal(noTypeBody.status, 415);
});

test('creating circles and workspaces with the same name picks a free slug; explicit clashes say so', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const make = async (body: object, status = 201) => (await a('/circles', 'POST', body, status));
  assert.equal((await make({ name: 'Family' })).circle.slug, 'family');
  assert.equal((await make({ name: 'Family' })).circle.slug, 'family-2');
  assert.equal((await make({ name: 'Family!' })).circle.slug, 'family-3');
  const clash = await make({ name: 'Anything', slug: 'family' }, 409);
  assert.match(clash.error, /slug "family" is already taken/);
  const ws = (name: string, slug?: string, status = 201) => a('/workspaces', 'POST', { name, slug }, status);
  assert.equal((await ws('Team')).workspace.slug, 'team');
  assert.equal((await ws('Team')).workspace.slug, 'team-2');
  assert.match((await ws('X', 'team', 409)).error, /already taken/);
});

test('radar counts a DDL-only commit as activity even though it changes no rows', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE people (id int PRIMARY KEY, name text)', 'Add people table');
  const ws = (await f.a('/workspaces')).workspaces[0];
  const [c] = (await f.a('/workspaces/' + ws.slug + '/radar')).circles;
  // writes_* are row changes by design; commits_* and freshness carry schema-only activity.
  assert.equal(c.commits_7d, 1);
  assert.equal(c.rows_written_7d, 0);
  assert.equal(c.freshness, 'active');
  assert.equal(c.trend, 'new');
});


test('SQL guard validates qualified relations inside grouped joins', async () => {
  const join = 'SELECT a.id FROM (other_schema.t AS a JOIN b ON a.id = b.id)';
  for (const sql of [join, join.replace('FROM (', 'FROM ((') + ')',
    'SELECT a.id FROM (other_schema.t a JOIN b AS other_schema ON a.id = other_schema.id)',
    'SELECT a.id FROM x, (other_schema.t a JOIN b ON a.id = b.id)']) {
    assert.throws(() => guardQuery(sql), /Cross-schema references/);
  }
  assert.doesNotThrow(() => guardQuery(join.replace('other_schema.t', 't')));
  assert.doesNotThrow(() => guardQuery(join, new Map([['other_schema', 'c_000000000000']])));
});

test('CLI static asset routes preserve 304 Not Modified from ASSETS', async () => {
  const f = fixture();
  f.env.ASSETS.fetch = async (req: RequestInfo | URL) => {
    const inm = req instanceof Request ? req.headers.get('if-none-match') : null;
    if (inm === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    return new Response('// body', { status: 200, headers: { etag: '"v1"' } });
  };
  for (const path of ['/sc-mcp.mjs', '/ctx.mjs', '/ctx']) {
    const response = await f.request(path, { headers: { 'if-none-match': '"v1"' } });
    assert.equal(response.status, 304, path);
    assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  }
});

test('freeSlug allocates unique slugs for repeated 63-character display names', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const longName = 'a'.repeat(63);
  const first = (await a('/circles', 'POST', { name: longName }, 201)).circle.slug;
  const second = (await a('/circles', 'POST', { name: longName }, 201)).circle.slug;
  const third = (await a('/circles', 'POST', { name: longName }, 201)).circle.slug;
  assert.equal(first, 'a'.repeat(63));
  assert.equal(second, 'a'.repeat(61) + '-2');
  assert.equal(third, 'a'.repeat(61) + '-3');
});

test('postgres transaction preserves original errors and committed results when cleanup fails', async () => {
  const brokenRollback = postgres(() => ({
    async connect() {},
    async query(sql) {
      if (sql === 'ROLLBACK') throw new Error('socket closed on rollback');
      return { rows: [] };
    },
    async end() { throw new Error('socket closed on end'); },
  }));
  await assert.rejects(
    () => brokenRollback.transaction(async () => { throw new Error('original failure'); }),
    /original failure/,
  );

  const brokenEnd = postgres(() => ({
    async connect() {},
    async query() { return { rows: [] }; },
    async end() { throw new Error('socket closed after commit'); },
  }));
  assert.equal(await brokenEnd.transaction(async () => 'committed'), 'committed');
});
