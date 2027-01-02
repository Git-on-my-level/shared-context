// Boots `npm run dev:local` in-process (PGlite + S3 shim + local sign-in) and drives
// human and agent flows over real HTTP against real Postgres.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from './runner.ts';
import { startDevServer } from '../dev/server.ts';

type Dev = Awaited<ReturnType<typeof startDevServer>>;

async function signIn(dev: Dev, email: string) {
  const start = await fetch(dev.origin + '/auth/google', { redirect: 'manual' });
  assert.equal(start.status, 302);
  const picker = new URL(start.headers.get('location')!, dev.origin);
  assert.equal(picker.pathname, '/__dev/google');
  const login = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const pick = new URL('/__dev/google/pick', dev.origin);
  pick.searchParams.set('state', picker.searchParams.get('state')!);
  pick.searchParams.set('email', email);
  const code = await fetch(pick, { redirect: 'manual' });
  const callback = await fetch(new URL(code.headers.get('location')!), {
    redirect: 'manual',
    headers: { cookie: login },
  });
  const session = callback.headers.getSetCookie().find((c) => c.startsWith('__Host-sc='));
  return { status: callback.status, cookie: session?.split(';')[0] ?? '' };
}

function client(dev: Dev, cookie: string) {
  return async (path: string, method = 'GET', body?: unknown, status = 200) => {
    const r = await fetch(dev.origin + '/api' + path, {
      method,
      headers: { cookie, origin: dev.origin, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    assert.equal(r.status, status, method + ' ' + path + ': ' + text);
    return JSON.parse(text);
  };
}

function mcp(dev: Dev, token: string) {
  let id = 0;
  const rpc = async (method: string, params: unknown = {}) => {
    const r = await fetch(dev.origin + '/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    return { status: r.status, body: await r.json() };
  };
  const call = async (name: string, args: unknown, status = 200) => {
    const { body } = await rpc('tools/call', { name, arguments: args });
    assert.ok(body.result, JSON.stringify(body));
    assert.equal(body.result.isError, status !== 200, JSON.stringify(body.result.structuredContent));
    if (status !== 200) assert.equal(body.result.structuredContent.status, status);
    return body.result.structuredContent;
  };
  return { rpc, call };
}

test('dev:local boots with real migrations, local sign-in and seeded personas', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    assert.deepEqual(dev.applied, ['001_init.sql', '002_workspaces_invites_usage.sql', '003_templates_radar_bootstrap.sql', '004_workspace_tokens.sql', '005_token_seen.sql', '006_projections.sql', '007_webhooks.sql', '008_table_activity.sql', '009_concurrent_commit_seq.sql', '010_membership_root.sql', '011_token_history_rotation.sql', '012_workspace_slugs_archive.sql', '013_session_epoch.sql', '014_proposals_trash.sql', '015_mcp_events.sql', '016_webhook_auth_header.sql', '017_admin_agent_scope.sql', '018_default_workspace_names.sql', '019_workspace_guidance.sql', '020_template_triggers.sql', '021_subscriptions_billing.sql', '022_authorship_hardening.sql', '023_billing_tiers_and_history_storage.sql', '024_runtime_role_separation.sql', '025_protect_trigger_and_irreversible.sql', '026_webhook_row_match_and_compaction.sql', '027_compaction_circle_index.sql', '028_history_skeleton_and_views.sql', '029_durable_oauth_grants_and_audit.sql', '030_commit_idempotency.sql', '031_oauth_workspace_grants.sql', '032_protect_revert_requires_admin.sql', '033_workspace_slug_aliases.sql', '034_file_versions.sql', '035_magic_links.sql', '036_circle_slug_aliases.sql']);
    assert.ok(dev.bootMs < 30000);
    const { rows } = await dev.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_roles WHERE rolname='shared_context_sql_exec'",
    );
    assert.equal(rows[0].n, 1);
    const shell = await fetch(dev.origin + '/', { headers: { cookie: '__Host-sc=any' } });
    assert.match(shell.headers.get('content-security-policy')!, /script-src 'self'/);
    assert.match(await shell.text(), /<script type="module" src="\/app.js">/);
    assert.equal((await fetch(dev.origin + '/api/me')).status, 401);
    // Requests under a foreign Host header are refused.
    const rebound = await dev.fetch(new Request(dev.origin + '/api/me', { headers: { host: 'evil.test' } }));
    assert.equal(rebound.status, 403);
    for (const [email, role] of [
      ['owner@dev.local', 'owner'],
      ['admin@dev.local', 'admin'],
      ['member@dev.local', 'member'],
    ]) {
      const { status, cookie } = await signIn(dev, email);
      assert.equal(status, 302);
      const { workspaces } = await client(dev, cookie)('/workspaces');
      assert.equal(workspaces[0].slug, 'dev');
      assert.equal(workspaces[0].role, role);
    }
    // Anyone can sign up, but the seeded workspace stays closed until they use an invite.
    const invitee = await signIn(dev, 'invitee@dev.local');
    assert.equal(invitee.status, 302);
    const { workspaces } = await client(dev, invitee.cookie)('/workspaces');
    assert.deepEqual(workspaces.map((w: { name: string; role: string }) => [w.name, w.role]), [['invitee’s workspace', 'owner']]);
    const token = dev.seeded!.invite_url.split('/').pop()!;
    const preview = await (await fetch(dev.origin + '/api/invites/' + token)).json();
    assert.equal(preview.workspace_slug, 'dev');
    assert.equal(preview.email_bound, true);
  } finally {
    await dev.close();
  }
});

test('dev:local persists Postgres and files across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-dev-'));
  try {
    let dev = await startDevServer({ port: 0, quiet: true, pgDir: join(dir, 'pg'), s3Dir: join(dir, 's3') });
    assert.ok(dev.seeded);
    await dev.close();
    dev = await startDevServer({ port: 0, quiet: true, pgDir: join(dir, 'pg'), s3Dir: join(dir, 's3') });
    try {
      assert.deepEqual(dev.applied, []);
      assert.equal(dev.seeded, undefined);
      const { rows } = await dev.pg.query<{ n: number }>('SELECT count(*)::int AS n FROM circles');
      assert.equal(rows[0].n, 2);
    } finally {
      await dev.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent flows over real HTTP: MCP tools, SQL history, files, usage and errors', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const owner = client(dev, (await signIn(dev, 'owner@dev.local')).cookie);
    const { circles } = await owner('/me');
    const family = circles.find((c: { slug: string }) => c.slug === 'family');
    const trip = circles.find((c: { slug: string }) => c.slug === 'japan-trip');
    const minted = await owner('/tokens', 'POST', {
      label: 'Laptop agent', scopes: ['read', 'write'], allowed_circle_ids: [family.id],
    }, 201);
    const agent = mcp(dev, minted.token);
    const init = await agent.rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    const tools = (await agent.rpc('tools/list')).body.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(tools, ['discover', 'query', 'search', 'commit', 'history', 'proposals', 'files', 'projections', 'changes', 'webhooks', 'admin']);
    const found = await agent.call('discover', {});
    assert.deepEqual(found.circles.map((c: { slug: string }) => c.slug), ['family']);
    const first = await agent.call('commit', {
      circle: 'family', expected_head: null, message: 'Start directory',
      sql: "CREATE TABLE people (id int PRIMARY KEY, name text NOT NULL, photo uuid); INSERT INTO people VALUES (1,'Huong',NULL),(2,'Minh',NULL)",
    });
    assert.equal(first.row_changes_count, 2);
    const second = await agent.call('commit', {
      circle: 'family', expected_head: first.commit_id, message: 'Rename',
      sql: "UPDATE people SET name='Minh Anh' WHERE id=2",
    });
    await agent.call('commit', { circle: 'family', expected_head: first.commit_id, message: 'Stale', sql: 'DELETE FROM people' }, 409);
    const rows = await agent.call('query', { circle: 'family', sql: 'SELECT id,name FROM people WHERE id>$1 ORDER BY id', params: [0] });
    assert.deepEqual(rows.rows, [{ id: 1, name: 'Huong' }, { id: 2, name: 'Minh Anh' }]);
    const blame = await agent.call('history', { circle: 'family', action: 'blame', table: 'people', pk: { id: 2 } });
    assert.deepEqual(blame.commits.map((c: { id: string }) => c.id), [second.commit_id, first.commit_id]);
    const diff = await agent.call('history', { circle: 'family', action: 'diff', commit_id: second.commit_id });
    assert.deepEqual(diff.changes[0].after_diff, { name: 'Minh Anh' });
    const revert = await agent.call('history', { circle: 'family', action: 'revert', commit_id: second.commit_id });
    assert.equal(revert.reverts_commit_id, second.commit_id);
    assert.equal((await agent.call('query', { circle: 'family', sql: 'SELECT name FROM people WHERE id=2' })).rows[0].name, 'Minh');
    // Agents cannot reach control tables or other circles' schemas from SQL.
    await agent.call('query', { circle: 'family', sql: 'SELECT * FROM public.users' }, 400);
    // Files: request a presigned PUT, upload to the S3 shim, finalize, download.
    const bytes = new TextEncoder().encode('hello, family');
    const file = { filename: 'note.txt', mime_type: 'text/plain', size_bytes: bytes.byteLength };
    const up = await agent.call('files', { circle: 'family', action: 'request_upload', ...file });
    await agent.call('files', { action: 'finalize_upload', file_id: up.file_id }, 409);
    const tampered = await fetch(up.upload_url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: bytes });
    assert.equal(tampered.status, 403);
    const put = await fetch(up.upload_url, { method: 'PUT', headers: up.headers, body: bytes });
    assert.equal(put.status, 200);
    const ready = await agent.call('files', { action: 'finalize_upload', file_id: up.file_id });
    assert.equal(ready.status, 'ready');
    const link = await agent.call('files', { action: 'get_download_url', file_id: up.file_id });
    const download = await fetch(link.download_url);
    assert.equal(download.headers.get('content-type'), 'text/plain');
    assert.equal(await download.text(), 'hello, family');
    // Error cases.
    const oversize = await agent.rpc('tools/call', {
      name: 'files', arguments: { circle: 'family', action: 'request_upload', ...file, size_bytes: 26 * 1024 * 1024 },
    });
    assert.equal(oversize.body.result.structuredContent.status, 413);
    assert.equal(oversize.body.result.structuredContent.code, 'file_too_large');
    const malformed = await agent.rpc('tools/call', { name: 'query', arguments: { circle: 'family' } });
    assert.equal(malformed.body.error.code, -32602);
    assert.equal((await agent.call('discover', { circle: 'japan-trip' }, 403)).code, 'token_not_scoped');
    assert.equal((await agent.call('query', { circle: trip.id, sql: 'SELECT 1' }, 403)).code, 'token_not_scoped');
    assert.equal((await mcp(dev, 'sc_' + 'x'.repeat(43)).rpc('ping')).status, 401);
    // Usage counters reflect committed MCP work once the best-effort writes land.
    await dev.idle();
    const usage = await owner('/workspaces/dev/usage');
    assert.equal(usage.totals_30d.mcp_calls, 13, 'only successful MCP calls count');
    assert.equal(usage.totals_30d.commits, 3);
    assert.equal(usage.totals_30d.bytes_uploaded, bytes.byteLength);
    assert.equal(usage.s3_bytes, bytes.byteLength);
    assert.ok(usage.postgres_bytes > 0, 'real Postgres reports relation sizes');
    assert.equal(usage.by_agent[0].agent_label, 'Laptop agent');
    const daily = await owner('/workspaces/dev/usage/daily');
    assert.equal(daily.days.length, 30);
    assert.deepEqual(daily.days.at(-1), { day: daily.until, api_calls: usage.totals_30d.api_calls + 1,
      mcp_calls: 13, commits: 3, bytes_uploaded: bytes.byteLength });
    // Revocation takes effect on the next request.
    await owner('/tokens/' + minted.id, 'DELETE');
    assert.equal((await agent.rpc('ping')).status, 401);
  } finally {
    await dev.close();
  }
});

test('the deployed Worker bundle contains no dev:local code or PGlite', async () => {
  const out = mkdtempSync(join(tmpdir(), 'sc-build-'));
  try {
    const build = spawnSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', out], {
      encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    });
    assert.equal(build.status, 0, build.stderr);
    const bundle = readFileSync(join(out, 'index.js'), 'utf8');
    for (const marker of ['pglite', '__dev/', 'fakeGoogleFetch', 'dev.local'])
      assert.ok(!bundle.includes(marker), 'bundle contains ' + marker);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('discover reports real row counts, a lean payload, and per-bot commit attribution on a shared token', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const owner = client(dev, (await signIn(dev, 'owner@dev.local')).cookie);
    const { circles } = await owner('/me');
    const family = circles.find((c: { slug: string }) => c.slug === 'family');
    const minted = await owner('/tokens', 'POST', {
      label: 'Shared', scopes: ['read', 'write'], allowed_circle_ids: [family.id],
    }, 201);
    const agent = mcp(dev, minted.token);
    const first = await agent.call('commit', {
      circle: 'family', expected_head: null, message: 'Seed', agent_label: '  notes-bot (fake)  ',
      sql: "CREATE TABLE people (id int PRIMARY KEY, name text); INSERT INTO people VALUES (1,'a'),(2,'b'),(3,'c')",
    });
    // A second bot names itself with the header instead.
    const viaHeader = await fetch(dev.origin + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + minted.token, 'content-type': 'application/json', 'x-agent-label': 'sc-bot' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'commit', arguments: {
        circle: 'family', expected_head: first.commit_id, message: 'More', sql: "INSERT INTO people VALUES (4,'d')" } } }),
    });
    assert.equal((await viaHeader.json()).result.isError, false);
    const found = (await agent.call('discover', { circle: 'family' })).circles[0];
    const people = found.tables.find((t: { name: string }) => t.name === 'people');
    assert.equal(people.approx_rows, 4, 'fresh tables are counted without waiting for ANALYZE');
    assert.deepEqual(people.columns[0], { name: 'id', type: 'integer', nullable: false, pk: true });
    assert.ok(!('circle' in found), 'identity is not repeated under circle');
    assert.equal(found.slug, 'family');
    const history = found.tables.find((t: { name: string }) => t.name === '_commits');
    if (history) assert.deepEqual(history.columns, []);
    assert.deepEqual(found.commits.map((c: { author_agent_label: string }) => c.author_agent_label),
      ['Shared (sc-bot)', 'Shared (notes-bot fake)']);
    assert.ok(found.commits.every((c: { author_email: string }) => c.author_email === 'owner@dev.local'));

    // Views: summary lists them with null counts, full adds the SQL definition.
    await agent.call('commit', {
      circle: 'family', message: 'Stale view',
      sql: "CREATE TABLE notes (id int PRIMARY KEY, review_by date); INSERT INTO notes VALUES (1, '2020-01-01'); CREATE VIEW v_stale_queue AS SELECT id FROM notes WHERE review_by < now()",
    });
    const summary = await agent.call('discover', {});
    assert.equal(summary.detail, 'summary');
    const small = summary.circles[0];
    assert.equal(small.commits, undefined);
    assert.ok(small.tables.every((t: { columns?: unknown; definition?: unknown }) => !t.columns && !t.definition));
    assert.deepEqual(small.tables.find((t: { name: string }) => t.name === 'v_stale_queue'), { name: 'v_stale_queue', kind: 'view', approx_rows: null });
    assert.equal(small.tables.find((t: { name: string }) => t.name === 'notes').approx_rows, 1);
    assert.equal(typeof small.head_commit_id, 'string');
    assert.equal(typeof small.allow_agent_ddl, 'boolean');
    const fullTables = (await agent.call('discover', { circle: 'family' })).circles[0].tables;
    const view = fullTables.find((t: { name: string }) => t.name === 'v_stale_queue');
    assert.equal(view.kind, 'view');
    assert.equal(view.approx_rows, null);
    assert.match(view.definition, /FROM notes/);
    assert.match(view.definition, /review_by < now\(\)/);
    assert.ok(!/c_[0-9a-f]{12}/.test(view.definition), 'internal schema name is not leaked');
    assert.equal(fullTables.find((t: { name: string }) => t.name === 'people').definition, undefined);
    const commitsView = fullTables.find((t: { name: string }) => t.name === '_commits');
    if (commitsView) assert.equal(commitsView.approx_rows, 3, '_commits is counted rather than 0');
    assert.equal((await agent.call('discover', { circle: 'family', detail: 'summary' })).circles[0].commits, undefined);
  } finally {
    await dev.close();
  }
});

test('real Postgres: files list, delete and the pending sweep, and a compact discover index', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const owner = client(dev, (await signIn(dev, 'owner@dev.local')).cookie);
    const { circles } = await owner('/me');
    const family = circles.find((c: { slug: string }) => c.slug === 'family');
    const rw = mcp(dev, (await owner('/tokens', 'POST', { label: 'RW', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201)).token);
    const ro = mcp(dev, (await owner('/tokens', 'POST', { label: 'RO', scopes: ['read'], allowed_circle_ids: [family.id] }, 201)).token);
    const bytes = new TextEncoder().encode('a,b\n1,2\n');
    const file = { filename: 'probe.csv', mime_type: 'text/csv', size_bytes: bytes.byteLength };
    const up = await rw.call('files', { circle: 'family', action: 'request_upload', ...file });
    assert.equal((await fetch(up.upload_url, { method: 'PUT', headers: up.headers, body: bytes })).status, 200);
    await rw.call('files', { action: 'finalize_upload', file_id: up.file_id });
    const abandoned = await rw.call('files', { circle: 'family', action: 'request_upload', ...file, filename: 'abandoned.csv' });
    // Registered false, then true once the row is committed to the circle's files table.
    // The seeded circle has no files table yet, so registration is unknown (null) until one exists.
    let list = await rw.call('files', { circle: 'family', action: 'list' });
    assert.equal(list.files[0].registered, null);
    const shaped = await rw.call('commit', { circle: 'family', expected_head: null, message: 'Files table',
      sql: 'CREATE TABLE files (file_id uuid PRIMARY KEY, title text NOT NULL)' });
    list = await rw.call('files', { circle: 'family', action: 'list' });
    assert.deepEqual(list.files.map((f: { file_id: string; registered: boolean }) => [f.file_id, f.registered]), [[up.file_id, false]]);
    assert.match(list.files[0].created_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    await rw.call('commit', { circle: 'family', expected_head: shaped.commit_id, message: 'Register probe',
      sql: "INSERT INTO files(file_id,title) VALUES ('" + up.file_id + "','Probe')" });
    list = await rw.call('files', { circle: 'family', action: 'list', status: 'all' });
    assert.deepEqual(list.files.map((f: { file_id: string; registered: boolean }) => [f.file_id, f.registered]).sort(),
      [[up.file_id, true], [abandoned.file_id, false]].sort());
    // The abandoned row is swept once it is older than two hours; a recent pending row is kept.
    await dev.pg.query("UPDATE files SET created_at = now() - interval '3 hours' WHERE id=$1", [abandoned.file_id]);
    list = await rw.call('files', { circle: 'family', action: 'list', status: 'all' });
    assert.deepEqual(list.files.map((f: { file_id: string }) => f.file_id), [up.file_id]);
    // Delete: read-only token refused, then the object, the row and a warning for the registered file_id.
    await ro.call('files', { circle: 'family', action: 'delete', file_id: up.file_id }, 403);
    const gone = await rw.call('files', { action: 'delete', file_id: up.file_id });
    assert.deepEqual([gone.deleted, gone.filename, gone.status_was], [true, 'probe.csv', 'ready']);
    assert.match(gone.warning, /files table/);
    assert.equal((await fetch(up.upload_url, { method: 'GET' })).status, 403);
    assert.equal((await fetch((await rw.call('files', { circle: 'family', action: 'request_upload', ...file })).upload_url, { method: 'GET' })).status, 403);
    assert.equal((await rw.call('files', { circle: 'family', action: 'list', status: 'all' })).files.length, 1);
    await rw.call('files', { action: 'delete', file_id: up.file_id }, 404);
    const rows = await dev.pg.query<{ n: number }>('SELECT count(*)::int AS n FROM files WHERE id=$1', [up.file_id]);
    assert.equal(rows.rows[0].n, 0);
    // discover: text index is small, structuredContent has everything.
    const raw = (await rw.rpc('tools/call', { name: 'discover', arguments: { circle: 'family', detail: 'full' } })).body.result;
    assert.match(raw.content[0].text, /^discover \(full\)/);
    assert.ok(raw.content[0].text.length < JSON.stringify(raw.structuredContent).length * 0.4);
    assert.ok(raw.structuredContent.circles[0].tables.every((t: { columns?: unknown[] }) => Array.isArray(t.columns)));
  } finally {
    await dev.close();
  }
});

test('real Postgres: a workspace-wide setup code works at zero circles and follows new circles', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const owner = client(dev, (await signIn(dev, 'owner@dev.local')).cookie);
    const { workspace } = await owner('/workspaces', 'POST', { name: 'Omi' }, 201);
    const minted = await owner('/bootstrap-tokens', 'POST', {
      label: 'Quick start', scopes: ['read', 'write'], allowed_circle_ids: [], workspace_id: workspace.id,
    }, 201);
    const exchanged = await fetch(dev.origin + '/api/tokens/exchange', {
      method: 'POST', headers: { authorization: 'Bearer ' + minted.bootstrap_token, 'content-type': 'application/json' }, body: '{}',
    });
    const out = await exchanged.json();
    assert.equal(exchanged.status, 200, JSON.stringify(out));
    assert.deepEqual(out.circles, []);
    const agent = mcp(dev, out.token);
    assert.deepEqual((await agent.call('discover', {})).circles, []);
    const { circle } = await owner('/workspaces/' + workspace.slug + '/circles', 'POST', { name: 'Product', description: 'Omi facts' }, 201);
    const found = (await agent.call('discover', {})).circles;
    assert.deepEqual(found.map((c: { slug: string }) => c.slug), ['product']);
    assert.equal(found[0].allow_agent_ddl, true);
    assert.deepEqual(found[0].tables.map((t: { name: string }) => t.name).filter((n: string) => n !== '_commits' && n !== '_changes'), ['files']);
    const wrote = await agent.call('commit', {
      circle: 'product', expected_head: circle.head_commit_id, message: 'Shape',
      sql: 'CREATE TABLE features (slug text PRIMARY KEY, title text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()); INSERT INTO features (slug,title) VALUES (\'a\',\'A\')',
    });
    assert.deepEqual(wrote.tables_touched, ['features']);
  } finally {
    await dev.close();
  }
});

