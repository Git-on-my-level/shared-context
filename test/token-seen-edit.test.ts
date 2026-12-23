import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { json, setup } from './fixture.ts';
import { migrateTokenSeen } from './local.ts';
import { local } from './local.ts';

type Fixture = Awaited<ReturnType<typeof setup>>;
type Listed = { id: string; last_host: string | null; last_client: string | null; scopes: string[]; workspace_id: string | null; allowed_circle_ids: string[] };

const listed = async (f: Fixture, id: string) =>
  (await f.a('/tokens')).tokens.find((t: Listed) => t.id === id) as Listed;

const mcp = (f: Fixture, token: string, method: string, params: unknown, headers: Record<string, string> = {}) =>
  f.request('/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'Content-Type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

test('005 adds agent_tokens.last_host and last_client additively and reapplies cleanly', async () => {
  const { sql } = local();
  sql.exec(`INSERT INTO users(email,display_name) VALUES('a@example.test','A');
    INSERT INTO agent_tokens(user_id,label,token_prefix,token_hash,allowed_circle_ids,scopes)
    SELECT id,'Old','sc_old','h','[]','["read"]' FROM users;`);
  migrateTokenSeen(sql);
  migrateTokenSeen(sql);
  const row = sql.prepare('SELECT label,last_host,last_client FROM agent_tokens').get();
  assert.deepEqual({ ...row }, { label: 'Old', last_host: null, last_client: null });
  const ddl = readFileSync('migrations/005_token_seen.sql', 'utf8');
  for (const line of ddl.split('\n').filter((l) => /^(CREATE|ALTER)/.test(l))) assert.match(line, /IF NOT EXISTS/, line);
  assert.doesNotMatch(ddl, /\b(DROP|TRUNCATE)\b|^\s*(DELETE|UPDATE)\b/im);
});

test('tokens show the machine and MCP client that last used them, without trusting them for access', async () => {
  const f = await setup();
  const token = await f.a('/tokens', 'POST', { label: 'Laptop', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  assert.equal(token.last_host, null);
  assert.equal(token.last_client, null);

  // The exchange host shows up before the token's first request.
  const { bootstrap_token } = await f.a('/bootstrap-tokens', 'POST', { label: 'Quick start', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const out = await json(await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bootstrap_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_name: 'Scout', host: 'nas-1' }),
  }));
  assert.equal((await listed(f, out.token_id)).last_host, 'nas-1');

  // initialize reports the client; the host header reports the machine.
  await mcp(f, token.token, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'Codex', version: '1.2.3' } }, { 'x-agent-host': 'm5-mbp' });
  let seen = await listed(f, token.id);
  assert.equal(seen.last_host, 'm5-mbp');
  assert.equal(seen.last_client, 'Codex 1.2.3');

  // Later calls without either keep what was recorded; a new machine replaces the host only.
  await f.call(token.token, 'discover');
  seen = await listed(f, token.id);
  assert.deepEqual([seen.last_host, seen.last_client], ['m5-mbp', 'Codex 1.2.3']);
  await mcp(f, token.token, 'tools/list', {}, { 'x-agent-host': 'studio' });
  seen = await listed(f, token.id);
  assert.deepEqual([seen.last_host, seen.last_client], ['studio', 'Codex 1.2.3']);

  // Hostile or oversized values are cleaned and truncated; non-object clientInfo is ignored.
  await mcp(f, token.token, 'initialize', { clientInfo: { name: 'x'.repeat(200), version: 7 } }, { 'x-agent-host': 'h\u0007ost' + 'y'.repeat(200) });
  seen = await listed(f, token.id);
  assert.equal(seen.last_client, 'x'.repeat(40));
  assert.match(seen.last_host!, /^h ?ost/);
  assert.ok(!/[\u0000-\u001f]/.test(seen.last_host!) && seen.last_host!.length <= 60);
  await mcp(f, token.token, 'initialize', { clientInfo: 'nope' });
  assert.equal((await listed(f, token.id)).last_client, 'x'.repeat(40));

  // Display only: a host header never changes what the token can reach.
  assert.equal((await f.call(token.token, 'discover')).circles.length, 1);
});

test('PATCH /api/tokens/:id edits access in place without re-minting the secret', async () => {
  const f = await setup();
  const workspace_id = String(f.sql.prepare('SELECT workspace_id FROM circles WHERE id=?').get(f.circle.id)?.workspace_id);
  const token = await f.a('/tokens', 'POST', { label: 'Bot', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const path = '/tokens/' + token.id;
  const permissions = async () => (await f.call(token.token, 'discover')).circles[0].permissions;
  assert.deepEqual(await permissions(), { read: true, write: false });

  // Read only -> read & write, same circles.
  const up = (await f.a(path, 'PATCH', { scopes: ['read', 'write'] })).token;
  assert.deepEqual(up.scopes, ['read', 'write']);
  assert.deepEqual(up.allowed_circle_ids, [f.circle.id]);
  assert.equal(up.token_prefix, token.token_prefix);
  assert.ok(!JSON.stringify(up).includes(token.token));
  assert.deepEqual(await permissions(), { read: true, write: true });

  // Specific circles -> entire workspace, and a rename in the same request.
  const whole = (await f.a(path, 'PATCH', { workspace_id, label: 'Bot, everywhere' })).token;
  assert.equal(whole.workspace_id, workspace_id);
  assert.deepEqual(whole.allowed_circle_ids, []);
  assert.equal(whole.label, 'Bot, everywhere');
  assert.equal((await f.call(token.token, 'discover')).circles.length, 1);

  // Entire workspace -> specific circles, and back to read only.
  const some = (await f.a(path, 'PATCH', { allowed_circle_ids: [f.circle.id], scopes: ['read'] })).token;
  assert.equal(some.workspace_id, null);
  assert.deepEqual(some.allowed_circle_ids, [f.circle.id]);
  assert.deepEqual(some.scopes, ['read']);
  assert.deepEqual(await permissions(), { read: true, write: false });
  assert.deepEqual(await listed(f, token.id), { ...(await listed(f, token.id)), scopes: ['read'], workspace_id: null });

  // Invalid edits change nothing.
  await f.a(path, 'PATCH', { workspace_id, allowed_circle_ids: [f.circle.id] }, 400);
  await f.a(path, 'PATCH', { workspace_id: null }, 400);
  await f.a(path, 'PATCH', { allowed_circle_ids: [] }, 400);
  await f.a(path, 'PATCH', { scopes: ['write'] }, 400);
  await f.a(path, 'PATCH', { scopes: [] }, 400);
  await f.a(path, 'PATCH', { allowed_circle_ids: [crypto.randomUUID()] }, 403);
  await f.a(path, 'PATCH', { workspace_id: crypto.randomUUID() }, 403);
  await f.a(path, 'PATCH', { expires_at: null }, 400);
  await f.a(path, 'PATCH', {}, 400);
  const after = await listed(f, token.id);
  assert.deepEqual([after.scopes, after.workspace_id, after.allowed_circle_ids], [['read'], null, [f.circle.id]]);

  // Only the owner, as a human, on a live token.
  const bob = f.api(await f.login('bob@example.test'));
  await bob(path, 'DELETE', undefined, 404);
  await f.a('/tokens/' + crypto.randomUUID(), 'DELETE', undefined, 404);
  await bob(path, 'PATCH', { scopes: ['read', 'write'] }, 404);
  const asAgent = await f.request('/api/tokens/' + token.id, {
    method: 'PATCH',
    headers: { authorization: 'Bearer ' + token.token, origin: 'https://hub.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopes: ['read', 'write'] }),
  });
  assert.equal((await json(asAgent, 403)).code, 'use_mcp_or_token_route');
  await f.a(path, 'DELETE');
  await f.a(path, 'DELETE', undefined, 404);
  await f.a(path, 'PATCH', { scopes: ['read', 'write'] }, 404);
});

test('agents tab shows where a token was last seen and offers in-place access edits under the strict CSP', async () => {
  const js = readFileSync('public/app.js', 'utf8');
  assert.match(js, /t\.last_host/);
  assert.match(js, /t\.last_client/);
  assert.match(js, /btn\('Edit access'/);
  assert.match(js, /'tokens\/' \+ enc\(t\.id\), 'PATCH', \{\s*\.\.\.grant\(data\)\.body,\s*scopes:/);
  assert.doesNotMatch(js, /\.setAttribute\(\s*['"]style['"]|\.innerHTML\s*=/);
  // New token and Edit access share one set of reach controls.
  assert.equal(js.split('function grantFields(').length, 2);
});
