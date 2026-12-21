import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from './runner.ts';
import { json, setup } from './fixture.ts';

type Fixture = Awaited<ReturnType<typeof setup>>;
type Listed = { id: string; label: string; token_prefix: string; scopes: string[]; workspace_id: string | null; allowed_circle_ids: string[]; expires_at: string | null; revoked_at: string | null };

const exchange = (f: Fixture, code: string, body: unknown = {}) =>
  f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + code, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const listed = async (f: Fixture, id: string) =>
  (await f.a('/tokens')).tokens.find((t: Listed) => t.id === id) as Listed;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('rotate keeps the token row and grant, kills the old secret at once and hands out a single-use code', async () => {
  const f = await setup();
  const until = new Date(Date.now() + 7 * 86400000).toISOString();
  const made = await f.a('/tokens', 'POST', { label: 'Laptop', scopes: ['read'], allowed_circle_ids: [f.circle.id], expires_at: until }, 201);
  await f.call(made.token, 'discover');
  const before = await listed(f, made.id);

  const rotated = await f.a('/tokens/' + made.id + '/rotate', 'POST', {}, 201);
  assert.match(rotated.bootstrap_token, /^scb_[\w-]{43}$/);
  assert.equal(rotated.single_use, true);
  assert.equal(rotated.expires_in, 600);
  assert.equal(rotated.exchange_url, 'https://hub.test/api/tokens/exchange');
  assert.equal(rotated.token.id, made.id);
  assert.ok(!JSON.stringify(rotated).includes(made.token), 'the old secret is never echoed');
  assert.ok(!('token_hash' in rotated.token));

  // The old secret is dead before the agent reconnects, over MCP.
  await f.call(made.token, 'discover', {}, 401);
  // The code is stored as a hash only.
  const stored = f.sql.prepare('SELECT token_hash,agent_token_id FROM bootstrap_tokens').all();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].token_hash, sha(rotated.bootstrap_token));
  assert.equal(stored[0].agent_token_id, made.id);

  // Self-reported names never override the person's name for a rotated token.
  const out = await json(await exchange(f, rotated.bootstrap_token, { agent_name: 'Imposter', host: 'nas-2' }));
  assert.equal(out.rotated, true);
  assert.equal(out.token_id, made.id);
  assert.match(out.token, /^sc_[\w-]{43}$/);
  assert.notEqual(out.token, made.token);
  assert.equal(out.token_prefix, out.token.slice(0, 11));
  assert.equal(out.label, 'Laptop');
  assert.deepEqual(out.scopes, ['read']);
  assert.equal(out.expires_at, until);
  assert.equal(out.mcp_url, 'https://hub.test/mcp');

  // Same row, same name, grant, permissions and expiry; only the secret and its prefix changed.
  const after = await listed(f, made.id);
  assert.deepEqual(
    { ...after, token_prefix: '', last_used_at: null, last_host: null },
    { ...before, token_prefix: '', last_used_at: null, last_host: null },
  );
  assert.notEqual(after.token_prefix, before.token_prefix);
  assert.equal((await f.a('/tokens')).tokens.length, 2);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM agent_tokens').get()?.n, 2);

  // The new secret works, is still read-only, and the old one stays dead.
  assert.equal((await f.call(out.token, 'discover')).circles[0].slug, 'family');
  await f.call(out.token, 'commit', { sql: 'CREATE TABLE nope(id int)', message: 'Nope' }, 403);
  await f.call(made.token, 'discover', {}, 401);

  // The code works once.
  assert.match((await json(await exchange(f, rotated.bootstrap_token), 409)).error, /already used/);
  await f.call(out.token, 'discover');
});

test('rotate preserves a workspace-wide read and write token and a newer code replaces an older one', async () => {
  const f = await setup();
  const ws = f.sql.prepare('SELECT workspace_id FROM circles').get()?.workspace_id as string;
  const made = await f.a('/tokens', 'POST', { label: 'Everywhere', scopes: ['read', 'write'], allowed_circle_ids: [], workspace_id: ws }, 201);
  const first = await f.a('/tokens/' + made.id + '/rotate', 'POST', {}, 201);
  const second = await f.a('/tokens/' + made.id + '/rotate', 'POST', {}, 201);
  await json(await exchange(f, first.bootstrap_token), 409);
  const out = await json(await exchange(f, second.bootstrap_token));
  assert.deepEqual(out.scopes, ['read', 'write']);
  const after = await listed(f, made.id);
  assert.equal(after.workspace_id, ws);
  assert.deepEqual(after.allowed_circle_ids, []);
  assert.deepEqual(after.scopes, ['read', 'write']);
  await f.call(out.token, 'commit', { sql: 'CREATE TABLE rotated_ok(id int PRIMARY KEY)', message: 'Create rotated_ok' });
  await f.call(made.token, 'discover', {}, 401);
});

test('an expired reconnect code leaves the old secret dead and the next rotate recovers the agent', async () => {
  const f = await setup();
  const made = await f.a('/tokens', 'POST', { label: 'Agent two', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const lost = await f.a('/tokens/' + made.id + '/rotate', 'POST', {}, 201);
  f.sql.exec("UPDATE bootstrap_tokens SET expires_at='" + new Date(Date.now() - 1000).toISOString() + "'");
  assert.match((await json(await exchange(f, lost.bootstrap_token), 410)).error, /expired/);
  await f.call(made.token, 'discover', {}, 401);
  const again = await f.a('/tokens/' + made.id + '/rotate', 'POST', {}, 201);
  const out = await json(await exchange(f, again.bootstrap_token));
  assert.equal((await f.call(out.token, 'discover')).circles.length, 1);
});

test('rotate is human-only, owner-only and refuses revoked, expired or unknown tokens', async () => {
  const f = await setup();
  const made = await f.a('/tokens', 'POST', { label: 'Agent', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const url = '/api/tokens/' + made.id + '/rotate';
  const post = (headers: Record<string, string>, path = url) =>
    f.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });

  // No session, cross-site and bearer-token callers cannot rotate.
  assert.equal((await post({ origin: 'https://hub.test' })).status, 401);
  assert.equal((await post({ cookie: f.cookie, origin: 'https://evil.test' })).status, 403);
  assert.equal((await post({ authorization: 'Bearer ' + f.token.token, origin: 'https://hub.test' })).status, 401);
  // Nothing was touched by the refused attempts.
  await f.call(made.token, 'discover');
  assert.equal(f.sql.prepare('SELECT count(*) n FROM bootstrap_tokens').get()?.n, 0);

  // Another person cannot rotate it: same 404 as revoke or edit.
  const bob = f.api(await f.login('bob@example.test'));
  await bob('/tokens/' + made.id + '/rotate', 'POST', {}, 404);
  await f.call(made.token, 'discover');

  // Unknown and malformed ids.
  await f.a('/tokens/' + crypto.randomUUID() + '/rotate', 'POST', {}, 404);
  await f.a('/tokens/not-a-uuid/rotate', 'POST', {}, 400);

  // Expired tokens cannot be rotated back to life.
  const soon = await f.a('/tokens', 'POST', { label: 'Soon', scopes: ['read'], allowed_circle_ids: [f.circle.id], expires_at: new Date(Date.now() + 60000).toISOString() }, 201);
  f.sql.exec("UPDATE agent_tokens SET expires_at='" + new Date(Date.now() - 1000).toISOString() + "' WHERE id='" + soon.id + "'");
  await f.a('/tokens/' + soon.id + '/rotate', 'POST', {}, 409);

  // Revoked tokens are gone, and revoking after a rotate also kills the pending code.
  const pending = await f.a('/tokens/' + made.id + '/rotate', 'POST', {}, 201);
  await f.a('/tokens/' + made.id, 'DELETE');
  await json(await exchange(f, pending.bootstrap_token), 409);
  await f.a('/tokens/' + made.id + '/rotate', 'POST', {}, 404);
  assert.equal((await listed(f, made.id)).revoked_at !== null, true);
  await f.call(made.token, 'discover', {}, 401);
});
