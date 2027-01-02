import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { fixture, json, setup } from './fixture.ts';
import { csp } from '../src/http.ts';

const exchange = (f: ReturnType<typeof fixture>, code: string) =>
  f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + code, 'Content-Type': 'application/json' },
    body: '{}',
  });

test('a workspace-wide setup code works with zero circles and sees circles created afterwards', async () => {
  const f = await setup();
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Omi' }, 201);
  const path = '/workspaces/' + workspace.slug;
  const grant = { label: 'Quick start · Omi', scopes: ['read', 'write'], allowed_circle_ids: [], workspace_id: workspace.id };

  const minted = await f.a('/bootstrap-tokens', 'POST', grant, 201);
  assert.equal(f.sql.prepare('SELECT workspace_id FROM bootstrap_tokens').get()?.workspace_id, workspace.id);
  const out = await json(await exchange(f, minted.bootstrap_token));
  assert.deepEqual(out.circles, []);
  // Nothing is snapshotted: the token carries the workspace, not a circle list.
  const stored = (await f.a('/tokens')).tokens.find((t: { id: string }) => t.id === out.token_id);
  assert.equal(stored.workspace_id, workspace.id);
  assert.deepEqual(stored.allowed_circle_ids, []);

  // Zero circles: discover is an empty list, not an error, and the other workspace stays invisible.
  const empty = await f.call(out.token, 'discover');
  assert.deepEqual(empty.circles, []);
  assert.deepEqual(empty.caller, {
    token_id: out.token_id, label: grant.label, scopes: grant.scopes, write_circle_ids: null, expires_at: null,
    reach: { workspace: workspace.slug }, covers_new_circles: true,
  });
  await f.call(out.token, 'query', { sql: 'SELECT 1' }, 400);

  // A human creates a circle with only a name and a purpose; the same token sees it at once with DDL unlocked.
  const { circle } = await f.a(path + '/circles', 'POST', { name: 'Product', description: 'Omi product facts' }, 201);
  assert.equal(circle.allow_agent_ddl, true);
  const seen = (await f.call(out.token, 'discover')).circles;
  assert.deepEqual(seen.map((c: { slug: string }) => c.slug), ['product']);
  assert.equal(seen[0].description, 'Omi product facts');
  assert.equal(seen[0].allow_agent_ddl, true);
  assert.deepEqual(seen[0].tables.map((t: { name: string }) => t.name), ['files']);
  assert.ok(seen.every((c: { slug: string }) => c.slug !== 'family'));

  // The agent shapes tables and registers an S3 file right away (locking is opt-in).
  const up = await f.call(out.token, 'files', { action: 'request_upload', filename: 'spec.md', mime_type: 'text/markdown', size_bytes: 5 });
  f.objects.set(new URL(up.upload_url).pathname.replace('/put/', ''), 5);
  await f.call(out.token, 'files', { action: 'finalize_upload', file_id: up.file_id });
  const wrote = await f.call(out.token, 'commit', {
    message: 'Add features and register the spec',
    expected_head: seen[0].head_commit_id,
    agent_label: 'Omi Product',
    sql: "CREATE TABLE features (slug text PRIMARY KEY, title text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), review_by timestamptz); " +
      "INSERT INTO features (slug,title) VALUES ('onboarding','Onboarding'); " +
      "INSERT INTO files (file_id,title,mime_type) VALUES ('" + up.file_id + "','Spec','text/markdown')",
  });
  assert.deepEqual(wrote.tables_touched.sort(), ['features', 'files']);
  const rows = await f.call(out.token, 'query', { circle: 'product', sql: 'SELECT title FROM files' });
  assert.deepEqual(rows.rows, [{ title: 'Spec' }]);

  // A second circle appears too, and a member removed from a circle loses it with no token change.
  await f.a(path + '/circles', 'POST', { name: 'Metrics' }, 201);
  assert.deepEqual((await f.call(out.token, 'discover')).circles.map((c: { slug: string }) => c.slug), ['metrics', 'product']);
  f.sql.exec("DELETE FROM circle_members WHERE circle_id=(SELECT id FROM circles WHERE slug='metrics')");
  assert.deepEqual((await f.call(out.token, 'discover')).circles.map((c: { slug: string }) => c.slug), ['product']);
});

test('a read-only workspace token reads but cannot write, and grants are validated', async () => {
  const f = await setup();
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Omi' }, 201);
  await f.a('/workspaces/' + workspace.slug + '/circles', 'POST', { name: 'Docs' }, 201);
  const token = await f.a('/tokens', 'POST', { label: 'Reader', scopes: ['read'], allowed_circle_ids: [], workspace_id: workspace.id }, 201);
  const found = (await f.call(token.token, 'discover')).circles;
  assert.deepEqual(found.map((c: { slug: string }) => c.slug), ['docs']);
  assert.equal(found[0].permissions.write, false);
  await f.call(token.token, 'commit', { message: 'Nope', sql: "INSERT INTO files (file_id,title) VALUES ('" + crypto.randomUUID() + "','x')" }, 403);

  // Exactly one of circles or workspace; strangers cannot grant a workspace they are not in.
  await f.a('/tokens', 'POST', { label: 'None', scopes: ['read'], allowed_circle_ids: [] }, 400);
  await f.a('/tokens', 'POST', { label: 'Both', scopes: ['read'], allowed_circle_ids: [f.circle.id], workspace_id: workspace.id }, 400);
  await f.a('/bootstrap-tokens', 'POST', { label: 'Both', scopes: ['read'], allowed_circle_ids: [f.circle.id], workspace_id: workspace.id }, 400);
  const bob = f.api(await f.login('bob@example.test'));
  await bob('/tokens', 'POST', { label: 'Steal', scopes: ['read'], allowed_circle_ids: [], workspace_id: workspace.id }, 403);
  await bob('/bootstrap-tokens', 'POST', { label: 'Steal', scopes: ['read'], allowed_circle_ids: [], workspace_id: workspace.id }, 403);
  // Per-circle grants still behave exactly as before.
  const legacy = await f.a('/tokens', 'POST', { label: 'One', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  assert.equal(legacy.workspace_id, null);
  assert.deepEqual((await f.call(legacy.token, 'discover')).circles.map((c: { slug: string }) => c.slug), ['family']);
});

test('discover identifies a circle-scoped caller and counts other circles without naming them', async () => {
  const f = await setup();
  const bobEmail = 'bob@example.test';
  const bob = f.api(await f.login(bobEmail));
  await f.a('/circles/family/members', 'POST', { email: bobEmail, role: 'reader' }, 201);
  const expires_at = new Date(Date.now() + 3600_000).toISOString();
  const grant = { label: 'Limited reader', scopes: ['read'], allowed_circle_ids: [f.circle.id], expires_at };
  const token = await bob('/tokens', 'POST', grant, 201);
  assert.equal((await f.call(token.token, 'discover')).caller.other_circles_count, 0);
  await f.a('/circles', 'POST', { name: 'Hidden topic' }, 201);
  await f.a('/circles', 'POST', { name: 'Shared topic' }, 201);
  await f.a('/circles/shared-topic/members', 'POST', { email: bobEmail, role: 'reader' }, 201);
  await f.a('/circles', 'POST', { name: 'Archived topic' }, 201);
  await f.a('/circles/archived-topic/members', 'POST', { email: bobEmail, role: 'reader' }, 201);
  await f.a('/circles/archived-topic/archive', 'POST');
  const { workspace } = await f.a('/workspaces', 'POST', { name: 'Separate workspace' }, 201);
  await f.a('/workspaces/' + workspace.slug + '/circles', 'POST', { name: 'Unrelated' }, 201);
  await f.a('/circles/unrelated/members', 'POST', { email: bobEmail, role: 'reader' }, 201);

  const { result } = await json(await f.rpc(token.token, 'tools/call', {
    name: 'discover', arguments: { circle: f.circle.id },
  }));
  const hint = 'ask the token owner to edit its circle access under Agents in the web UI';
  assert.deepEqual(result.structuredContent.caller, {
    token_id: token.id, label: grant.label, scopes: grant.scopes, write_circle_ids: null, expires_at,
    reach: { circles: [f.circle.slug] }, covers_new_circles: false, other_circles_count: 1, hint,
  });
  assert.deepEqual(result.structuredContent.circles.map((circle: { slug: string }) => circle.slug), ['family']);
  assert.doesNotMatch(JSON.stringify(result), /(?:hidden|archived|shared).topic|unrelated/i);
  const line = result.content[0].text.split('\n').find((s: string) => s.startsWith('caller:'));
  for (const part of [token.id, grant.label, expires_at, '"circles":["family"]', 'outside reach=1', 'covers_new_circles=false', hint])
    assert.ok(line.includes(part), part);
  const rest = await json(await f.request('/api/discover', { headers: { authorization: 'Bearer ' + token.token } }));
  assert.deepEqual(rest.caller, result.structuredContent.caller);
  const archived = await f.call(token.token, 'discover', { include_archived: true });
  assert.equal(archived.caller.other_circles_count, 1);
});

test('new starter circles have the files table and start with agent DDL unlocked (locking is opt-in)', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const { circle } = await a('/circles', 'POST', { name: 'Fresh' }, 201);
  assert.equal(circle.allow_agent_ddl, true);
  assert.equal(circle.description, '');
  const info = (await a('/circles')).circles.find((c: { id: string }) => c.id === circle.id);
  assert.equal(info.allow_agent_ddl, true);
  const token = await a('/tokens', 'POST', { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
  const found = (await f.call(token.token, 'discover', { detail: 'full' })).circles[0];
  assert.deepEqual(found.tables.map((t: { name: string }) => t.name), ['files']);
  assert.deepEqual(found.tables[0].columns.map((c: { name: string }) => c.name),
    ['file_id', 'title', 'mime_type', 'tags', 'owned_by', 'notes', 'created_at']);
  assert.match((await f.call(token.token, 'discover')).guidance, /3.5 typed tables/);
  // Agents can create tables out of the box; locking is opt-in.
  await f.call(token.token, 'commit', { message: 'DDL', sql: 'CREATE TABLE t (id int PRIMARY KEY)' });
  await a('/circles/' + circle.id, 'PATCH', { allow_agent_ddl: false });
  const denied = await f.call(token.token, 'commit', { message: 'DDL blocked', sql: 'CREATE TABLE t2 (id int PRIMARY KEY)' }, 403);
  assert.equal(denied.allow_agent_ddl, false);
});

test('UI keeps strict CSP, drops template picker and schema toggle, and assets revalidate on every load', async () => {
  const f = fixture();
  const page = await f.request('/');
  assert.equal(page.headers.get('content-security-policy'), csp);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal(page.headers.get('cache-control'), 'private, no-cache');
  f.env.ASSETS.fetch = async () => new Response('x', { headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=3600' } });
  assert.equal((await f.request('/app.js')).headers.get('cache-control'), 'no-cache');
  assert.equal((await f.request('/app.css')).headers.get('cache-control'), 'no-cache');
  assert.equal((await f.request('/api/health')).headers.get('cache-control'), 'no-store');

  const js = readFileSync('public/app.js', 'utf8');
  const html = readFileSync('public/index.html', 'utf8');
  for (const gone of ['Agents can change the schema', 'allow-ddl', 'Start from', 'template-list', 'Conventions for agents', 'Copy without token'])
    assert.ok(!js.includes(gone), 'app.js no longer has ' + gone);
  assert.ok(!js.includes("'circle-templates'"));
  assert.match(js, /Purpose \(optional\)/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /\son\w+=|<style|style=/i);
  assert.doesNotMatch(js, /\.setAttribute\(\s*['"]style['"]|\.innerHTML\s*=/);
});
