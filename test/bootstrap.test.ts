import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from './runner.ts';
import { json, setup } from './fixture.ts';

const exchange = (f: Awaited<ReturnType<typeof setup>>, code: string, init: RequestInit = {}) =>
  f.request('/api/tokens/exchange', {
    method: 'POST',
    ...init,
    // Like curl: no cookie and no Origin header.
    headers: { authorization: 'Bearer ' + code, 'Content-Type': 'application/json', ...init.headers },
    body: init.body ?? '{}',
  });

test('bootstrap codes are short-lived, hash-only and exchange once for a scoped bearer token', async () => {
  const f = await setup();
  const { circle: sibling } = await f.a('/circles', 'POST', { name: 'Sibling' }, 201);
  assert.equal(sibling.workspace_slug, f.circle.workspace_slug);
  const grant = { label: 'Laptop agent', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] };
  const before = Date.now();
  const minted = await f.a('/bootstrap-tokens', 'POST', grant, 201);
  assert.match(minted.bootstrap_token, /^scb_[\w-]{43}$/);
  assert.equal(minted.single_use, true);
  assert.equal(minted.expires_in, 600);
  const ttl = Date.parse(minted.expires_at) - before;
  assert.ok(ttl > 595000 && ttl <= 601000, 'about ten minutes: ' + ttl);
  assert.equal(minted.exchange_url, 'https://hub.test/api/tokens/exchange');
  const stored = f.sql.prepare('SELECT * FROM bootstrap_tokens').all();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].token_hash, createHash('sha256').update(minted.bootstrap_token).digest('hex'));
  assert.ok(!JSON.stringify(stored).includes(minted.bootstrap_token));
  assert.equal(stored[0].workspace_id, null);

  const out = await json(await exchange(f, minted.bootstrap_token));
  assert.match(out.token, /^sc_[\w-]{43}$/);
  assert.deepEqual(out.scopes, ['read', 'write']);
  assert.equal(out.label, 'Laptop agent');
  assert.equal(out.mcp_url, 'https://hub.test/mcp');
  assert.deepEqual(out.circles, [{ id: f.circle.id, slug: 'family', name: 'Family', workspace_slug: f.circle.workspace_slug }]);
  assert.equal(out.token_prefix, out.token.slice(0, 11));
  // The minted token works over MCP and shows up in the human's token list.
  const discovered = await f.call(out.token, 'discover');
  assert.deepEqual(discovered.circles.map((circle: { id: string }) => circle.id), [f.circle.id]);
  await f.call(out.token, 'discover', { circle: f.circle.id });
  assert.equal((await f.call(out.token, 'discover', { circle: sibling.id }, 403)).code, 'token_not_scoped');
  const listed = (await f.a('/tokens')).tokens.find((t: { id: string }) => t.id === out.token_id);
  assert.equal(listed.label, 'Laptop agent');
  const { token: edited } = await f.a('/tokens/' + out.token_id, 'PATCH', { scopes: ['read'] });
  assert.deepEqual(edited.scopes, ['read']);
  assert.deepEqual(edited.allowed_circle_ids, [f.circle.id]);
  assert.equal(edited.workspace_id, null);
  await f.call(out.token, 'commit', { circle: f.circle.id, message: 'x', sql: 'CREATE TABLE t (id int PRIMARY KEY)' }, 403);
  assert.equal((await f.call(out.token, 'discover', { circle: sibling.slug }, 403)).code, 'token_not_scoped');
  assert.equal(f.sql.prepare('SELECT agent_token_id FROM bootstrap_tokens').get()?.agent_token_id, out.token_id);
  assert.ok(f.sql.prepare('SELECT used_at FROM bootstrap_tokens').get()?.used_at);

  // Replay is refused and mints nothing.
  const replay = await json(await exchange(f, minted.bootstrap_token), 409);
  assert.match(replay.error, /already used/);
  assert.equal((await f.a('/tokens')).tokens.length, 2);
});

test('legacy dual-scope bootstrap codes and tokens keep their circle boundary', async () => {
  const f = await setup();
  const { circle: sibling } = await f.a('/circles', 'POST', { name: 'Sibling' }, 201);
  const minted = await f.a('/bootstrap-tokens', 'POST',
    { label: 'Legacy', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] }, 201);
  const workspaceId = f.sql.prepare('SELECT workspace_id FROM circles WHERE id=?').get(f.circle.id)?.workspace_id;
  assert.ok(typeof workspaceId === 'string');
  f.sql.prepare('UPDATE bootstrap_tokens SET workspace_id=? WHERE id=?').run(workspaceId, minted.id);

  const exchanged = await json(await exchange(f, minted.bootstrap_token));
  assert.equal(f.sql.prepare('SELECT workspace_id FROM agent_tokens WHERE id=?').get(exchanged.token_id)?.workspace_id, null);
  f.sql.prepare('UPDATE agent_tokens SET workspace_id=? WHERE id=?').run(workspaceId, exchanged.token_id);
  await f.call(exchanged.token, 'discover', { circle: f.circle.id });
  assert.equal((await f.call(exchanged.token, 'discover', { circle: sibling.id }, 403)).code, 'token_not_scoped');
  const { token } = await f.a('/tokens/' + exchanged.token_id, 'PATCH', { scopes: ['read'] });
  assert.equal(token.workspace_id, null);
  assert.deepEqual(token.allowed_circle_ids, [f.circle.id]);
});

test('bootstrap exchange rejects expired, unknown and malformed codes and supports body and text forms', async () => {
  const f = await setup();
  const grant = { label: 'Agent', scopes: ['read'], allowed_circle_ids: [f.circle.id] };
  const expired = await f.a('/bootstrap-tokens', 'POST', grant, 201);
  f.sql.exec(`UPDATE bootstrap_tokens SET expires_at='${new Date(Date.now() - 1000).toISOString()}'`);
  assert.match((await json(await exchange(f, expired.bootstrap_token), 410)).error, /expired/);
  await json(await exchange(f, 'scb_' + 'x'.repeat(43)), 401);
  assert.deepEqual(await json(await exchange(f, 'sc_' + 'x'.repeat(43)), 401), { error: 'Invalid bootstrap token' });
  const missing = await json(await f.request('/api/tokens/exchange', { method: 'POST' }), 401);
  assert.match(missing.error, /Send the scb_ code as Authorization: Bearer <code>/);
  await json(await f.request('/api/tokens/exchange', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}',
  }), 415);

  // JSON body form, from a page on another origin (no cookies are consulted).
  const body = await f.a('/bootstrap-tokens', 'POST', grant, 201);
  const viaBody = await json(await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: 'https://elsewhere.test' },
    body: JSON.stringify({ bootstrap_token: body.bootstrap_token }),
  }));
  assert.deepEqual(viaBody.scopes, ['read']);
  const reader = await f.call(viaBody.token, 'commit', { message: 'x', sql: 'CREATE TABLE t (id int PRIMARY KEY)' }, 403);
  assert.match(reader.error, /Write access required/);

  // Accept: text/plain returns only the secret, for `curl -o ~/.config/shared-context/token`.
  const text = await f.a('/bootstrap-tokens', 'POST', grant, 201);
  const raw = await exchange(f, text.bootstrap_token, { headers: { accept: 'text/plain' } });
  assert.equal(raw.status, 200);
  assert.match(raw.headers.get('content-type')!, /^text\/plain/);
  const secret = await raw.text();
  assert.match(secret, /^sc_[\w-]{43}\n$/);
  assert.equal((await f.call(secret.trim(), 'discover')).circles.length, 1);
});

test('bootstrap minting needs a signed-in member and exchange revalidates membership', async () => {
  const f = await setup();
  const grant = { label: 'Agent', scopes: ['read'], allowed_circle_ids: [f.circle.id] };
  const anonymous = await f.request('/api/bootstrap-tokens', {
    method: 'POST', headers: { origin: 'https://hub.test', 'Content-Type': 'application/json' }, body: JSON.stringify(grant),
  });
  assert.equal(anonymous.status, 401);
  const crossSite = await f.request('/api/bootstrap-tokens', {
    method: 'POST', headers: { cookie: f.cookie, origin: 'https://evil.test', 'Content-Type': 'application/json' },
    body: JSON.stringify(grant),
  });
  assert.equal(crossSite.status, 403);
  const bob = f.api(await f.login('bob@example.test'));
  await bob('/bootstrap-tokens', 'POST', grant, 403);
  await f.a('/bootstrap-tokens', 'POST', { ...grant, scopes: ['write'] }, 400);
  await f.a('/bootstrap-tokens', 'POST', { ...grant, expires_at: '2000-01-01T00:00:00Z' }, 400);
  // An agent bearer token cannot mint setup codes for itself.
  const agent = await f.request('/api/bootstrap-tokens', {
    method: 'POST', headers: { authorization: 'Bearer ' + f.token.token, origin: 'https://hub.test', 'Content-Type': 'application/json' },
    body: JSON.stringify(grant),
  });
  assert.equal((await json(agent, 403)).code, 'use_mcp_or_token_route');

  // Membership removed between mint and exchange: no token is minted.
  await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
  const code = await bob('/bootstrap-tokens', 'POST', grant, 201);
  await f.a('/circles/family/members/bob@example.test', 'DELETE');
  await json(await exchange(f, code.bootstrap_token), 403);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM agent_tokens').get()?.n, 1);

  // The grant's own expiry is carried onto the minted bearer token.
  const until = new Date(Date.now() + 3600000).toISOString();
  const timed = await f.a('/bootstrap-tokens', 'POST', { ...grant, expires_at: until }, 201);
  const minted = await json(await exchange(f, timed.bootstrap_token));
  assert.equal(minted.expires_at, until);
});

test('concurrent exchanges of one code mint exactly one token', async () => {
  const f = await setup();
  const { bootstrap_token } = await f.a('/bootstrap-tokens', 'POST',
    { label: 'Race', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const results = await Promise.all(Array.from({ length: 4 }, () => exchange(f, bootstrap_token)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM agent_tokens WHERE label='Race'").get()?.n, 1);
});
