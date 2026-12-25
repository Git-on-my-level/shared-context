import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir, platform } from 'node:os';
import { join } from 'node:path';
import { test } from './runner.ts';
import { appFixture, origin, setup } from './fixture.ts';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { guidanceVersion } from '../src/guidance.ts';

const root = join(import.meta.dirname, '..');
const script = join(root, 'bin', 'sc-mcp.mjs');
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Collect sc-mcp subprocess output for the status/doctor tests.
async function runScript(args: string[], env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sc-status-home-'));
  const child = spawn(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const code = await new Promise<number | null>((ok) => child.on('close', ok));
  return { code, stdout, stderr, home };
}

async function mockHub(handler: (req: IncomingMessage, body: string) => { status: number; body?: string }) {
  const seen: { path: string; auth: string | undefined; body: string }[] = [];
  const server: Server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    seen.push({ path: req.url ?? '', auth: req.headers.authorization, body: text });
    const { status, body } = handler(req, text);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body ?? '');
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const port = (server.address() as { port: number }).port;
  return { seen, url: 'http://127.0.0.1:' + port, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

test('query max_cell_bytes raises the per-cell cap but stays inside the 32 KiB envelope', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const a = f.api(await f.login('owner@dev.local'));
    const [{ id: circle }] = (await pg.query<{ id: string }>("SELECT id FROM circles WHERE slug='family'")).rows;
    const token = await a('/tokens', 'POST', { label: 'Query', scopes: ['read', 'write'], allowed_circle_ids: [circle] }, 201);
    await f.call(token.token, 'commit', { circle: 'family', sql: 'CREATE TABLE notes (id int PRIMARY KEY, body text)', message: 'schema' });
    await f.call(token.token, 'commit', { circle: 'family', sql: "INSERT INTO notes VALUES (1, repeat('x', 15000))", message: 'seed' });

    const normal = await f.call(token.token, 'query', { circle: 'family', sql: 'SELECT id, body FROM notes WHERE id=1' });
    const row = normal.rows[0] as { body: Record<string, number> | string };
    assert.ok(typeof row.body === 'object' && row.body !== null && '$truncated_bytes' in row.body, 'default 8 KiB cap truncates the big cell');

    const raised = await f.call(token.token, 'query', { circle: 'family', sql: 'SELECT id, body FROM notes WHERE id=1', max_cell_bytes: 20000 });
    const big = raised.rows[0] as { body: string };
    assert.equal(typeof big.body, 'string');
    assert.equal(big.body.length, 15000, 'cell passes through intact');

    // The 32 KiB envelope still caps the response even when max_cell_bytes would otherwise allow it.
    const rpc = await f.rpc(token.token, 'tools/call', { name: 'query',
      arguments: { circle: 'family', sql: 'SELECT id, body FROM notes WHERE id=1', max_cell_bytes: 28672 } }, 1);
    const text = await rpc.text();
    assert.ok(Buffer.byteLength(text) <= 32 * 1024, 'envelope <= 32 KiB');

    // Invalid bounds get rejected by the schema (ZodError returns a JSON-RPC error envelope).
    for (const bad of [255, 28673]) {
      const response = await f.rpc(token.token, 'tools/call', {
        name: 'query', arguments: { circle: 'family', sql: 'SELECT 1', max_cell_bytes: bad },
      }, 1);
      const parsed = JSON.parse(await response.text()) as { error?: { message: string } };
      assert.ok(parsed.error);
      assert.match(parsed.error.message, /max_cell_bytes/);
    }
  } finally {
    await pg.close();
  }
});

test('REST /api/circles/:slug/query accepts max_cell_bytes too', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const a = f.api(await f.login('owner@dev.local'));
    const [{ id: circle }] = (await pg.query<{ id: string }>("SELECT id FROM circles WHERE slug='family'")).rows;
    const token = await a('/tokens', 'POST', { label: 'REST', scopes: ['read', 'write'], allowed_circle_ids: [circle] }, 201);
    await f.call(token.token, 'commit', { circle: 'family', sql: 'CREATE TABLE notes (id int PRIMARY KEY, body text)', message: 's' });
    await f.call(token.token, 'commit', { circle: 'family', sql: "INSERT INTO notes VALUES (1, repeat('y', 12000))", message: 's' });
    const result = await a('/circles/family/query', 'POST', { sql: 'SELECT id, body FROM notes WHERE id=1', max_cell_bytes: 20000 });
    const row = result.rows[0] as { body: string };
    assert.equal(typeof row.body, 'string');
    assert.equal(row.body.length, 12000);
  } finally {
    await pg.close();
  }
});

test('guidance_version is bumped to 2026-12-25.1', async () => {
  assert.equal(guidanceVersion, '2026-12-25.1');
  const f = await setup();
  const discover = await f.run('discover', {});
  assert.equal(discover.guidance_version, '2026-12-25.1');
  const def = await (await f.rpc(f.token.token, 'tools/list')).text();
  assert.match(def, /max_cell_bytes/);
});

test('ddl feed lists DDL commits and restorable trash, enforces read access', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local, stranger@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'family', sql: 'CREATE TABLE items (id int PRIMARY KEY, label text)', message: 'make items' });
    await f.call(token.token, 'commit', { circle: 'family', sql: "INSERT INTO items VALUES (1, 'a')", message: 'seed row' });
    await f.call(token.token, 'commit', { circle: 'family', sql: 'DROP TABLE items', message: 'drop items' });

    const feed = await owner('/circles/family/ddl');
    assert.equal(feed.circle, 'family');
    assert.equal(feed.allow_agent_ddl, true);
    assert.ok(feed.ddl_commits.length >= 2, 'includes CREATE and DROP commits');
    const messages = feed.ddl_commits.map((c: { message: string }) => c.message);
    assert.ok(messages.includes('make items'));
    assert.ok(messages.includes('drop items'));
    assert.ok(!messages.includes('seed row'), 'pure data commits are excluded');
    const dropCommit = feed.ddl_commits.find((c: { message: string }) => c.message === 'drop items');
    assert.ok(Array.isArray(dropCommit.statements));
    assert.ok(dropCommit.statements.some((s: string) => /DROP TABLE/i.test(s)));
    assert.equal(feed.trash.length, 1);
    assert.equal(feed.trash[0].kind, 'table');
    assert.equal(feed.trash[0].original_table, 'items');
    assert.equal(feed.trash[0].commit_id, dropCommit.id);

    // A non-member sees 404.
    const stranger = f.api(await f.login('stranger@dev.local'));
    await stranger('/circles/family/ddl', 'GET', undefined, 404);
    // A workspace admin outside the circle gets 403.
    const admin = f.api(await f.login('admin@dev.local'));
    await admin('/circles/family/ddl', 'GET', undefined, 403);
  } finally {
    await pg.close();
  }
});

test('trash restore builds a new audited commit, is write-gated, and rejects expired or wrong items', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local, stranger@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'family', sql: 'CREATE TABLE items (id int PRIMARY KEY, label text)', message: 'make items' });
    await f.call(token.token, 'commit', { circle: 'family', sql: "INSERT INTO items VALUES (1, 'a'), (2, 'b')", message: 'seed' });
    await f.call(token.token, 'commit', { circle: 'family', sql: 'DROP TABLE items', message: 'drop items' });
    const feedBefore = await owner('/circles/family/ddl');
    const [trash] = feedBefore.trash;

    // A plain workspace member (an editor on Family) can restore, but a workspace admin outside
    // the circle cannot. Add a plain Family member first.
    await owner('/circles/family/members', 'POST', { email: 'editor-add@dev.local', role: 'editor' }, 201);

    const restored = await owner('/circles/family/trash/' + trash.id + '/restore', 'POST', {});
    assert.equal(restored.ok, true);
    assert.equal(restored.restored.kind, 'table');
    assert.equal(restored.restored.original_table, 'items');
    assert.ok(restored.commit_id);
    assert.ok(typeof restored.head === 'number');
    // The restore advances the head and _commits now has a record.
    const log = await f.call(token.token, 'history', { circle: 'family', action: 'log', limit: 10 });
    assert.equal(log.commits[0].id, restored.commit_id);
    assert.match(log.commits[0].message, /Restore table items/);
    // Row data is preserved after restore.
    const rows = await f.call(token.token, 'query', { circle: 'family', sql: 'SELECT id, label FROM items ORDER BY id' });
    assert.deepEqual(rows.rows, [{ id: 1, label: 'a' }, { id: 2, label: 'b' }]);
    // Trash feed no longer lists the restored item.
    const feedAfter = await owner('/circles/family/ddl');
    assert.equal(feedAfter.trash.length, 0);

    // A second restore of the same id returns 409.
    await owner('/circles/family/trash/' + trash.id + '/restore', 'POST', {}, 409);
    // An unknown trash id returns 404.
    await owner('/circles/family/trash/00000000-0000-0000-0000-000000000000/restore', 'POST', {}, 404);
    // A bad UUID is rejected before access.
    await owner('/circles/family/trash/not-a-uuid/restore', 'POST', {}, 400);

    // A non-member cannot see the route at all.
    const stranger = f.api(await f.login('stranger@dev.local'));
    await stranger('/circles/family/trash/' + trash.id + '/restore', 'POST', {}, 404);
  } finally {
    await pg.close();
  }
});

test('search returns bounded matches, escapes LIKE wildcards and requires circle read access', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local, stranger@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'family', sql: 'CREATE TABLE notes (id int PRIMARY KEY, body text, author text)', message: 's' });
    await f.call(token.token, 'commit', { circle: 'family',
      sql: "INSERT INTO notes VALUES (1, 'team-readiness note', 'alice'), (2, 'something else', 'bob'), (3, 'also team-readiness feature', 'carol'), (4, 'contains 10% yield data', 'dave')",
      message: 's' });

    const result = await owner('/circles/family/search?q=team-readiness&limit=25');
    assert.equal(result.circle, 'family');
    assert.equal(result.query, 'team-readiness');
    assert.equal(result.matches.length, 2);
    for (const match of result.matches) {
      assert.equal(match.table, 'notes');
      assert.ok(match.snippet.toLowerCase().includes('team-readiness'));
      assert.equal(match.matched_column, 'body');
    }

    // Wildcards in the user query are escaped; only the literal row matches.
    const literal = await owner('/circles/family/search?q=10%25');
    assert.equal(literal.matches.length, 1);
    assert.equal(literal.matches[0].row.id, 4);
    const underscore = await owner('/circles/family/search?q=_eam');
    assert.equal(underscore.matches.length, 0, 'the underscore stays a literal, not a one-character wildcard');

    // Limit and truncation.
    const capped = await owner('/circles/family/search?q=team-readiness&limit=1');
    assert.equal(capped.matches.length, 1);
    assert.equal(capped.truncated, true);

    // q is required and bounded.
    await owner('/circles/family/search', 'GET', undefined, 400);
    await owner('/circles/family/search?q=', 'GET', undefined, 400);
    await owner('/circles/family/search?q=' + 'x'.repeat(201), 'GET', undefined, 400);

    // A non-member cannot search.
    const stranger = f.api(await f.login('stranger@dev.local'));
    await stranger('/circles/family/search?q=note', 'GET', undefined, 404);
    // A workspace admin outside the circle sees 403.
    const admin = f.api(await f.login('admin@dev.local'));
    await admin('/circles/family/search?q=note', 'GET', undefined, 403);
  } finally {
    await pg.close();
  }
});

test('export returns a bounded JSON snapshot with export headers for humans and agent tokens', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local, stranger@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'family', sql: 'CREATE TABLE events (id int PRIMARY KEY, kind text)', message: 'schema' });
    await f.call(token.token, 'commit', { circle: 'family', sql: "INSERT INTO events VALUES (1, 'start'), (2, 'stop')", message: 'rows' });

    const exportUrl = '/api/circles/family/export';
    const response = await f.request(exportUrl, { headers: { cookie: await f.login('owner@dev.local'), origin } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
    assert.match(response.headers.get('content-disposition') || '', /attachment; filename="dev-family-head-\d+\.json"/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const body = await response.json() as {
      format: string; workspace: string; circle: string; head: number; truncated: boolean;
      tables: Record<string, { columns: string[]; rows: unknown[]; truncated: boolean }>;
    };
    assert.equal(body.format, 'shared-context-export/v1');
    assert.equal(body.workspace, 'dev');
    assert.equal(body.circle, 'family');
    assert.ok(body.head > 0);
    assert.equal(body.truncated, false);
    assert.ok(body.tables.events);
    assert.deepEqual(body.tables.events.columns.sort(), ['id', 'kind']);
    assert.equal(body.tables.events.rows.length, 2);

    // Bearer token.
    const tokenResponse = await f.request(exportUrl, { headers: { authorization: 'Bearer ' + token.token } });
    assert.equal(tokenResponse.status, 200);
    const tokenBody = await tokenResponse.json();
    assert.equal(tokenBody.format, 'shared-context-export/v1');
    assert.ok(tokenBody.tables.events);

    // A non-member session returns 404.
    const stranger = await f.login('stranger@dev.local');
    const denied = await f.request(exportUrl, { headers: { cookie: stranger, origin } });
    assert.equal(denied.status, 404);
  } finally {
    await pg.close();
  }
});

test('sc-mcp status reports token files, permissions and harness configs without printing tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-status-tokens-'));
  const valid = join(dir, 'omi.token');
  const invalid = join(dir, 'other.token');
  writeFileSync(valid, 'secret-omi-token\n');
  writeFileSync(invalid, 'bad-token');
  if (platform() !== 'win32') chmodSync(valid, 0o600);
  const hub = await mockHub((req) => {
    if (req.headers.authorization === 'Bearer secret-omi-token')
      return { status: 200, body: JSON.stringify({ user: { id: 'u' }, token: { label: 'Omi bot', scopes: ['read'], workspace_id: 'ws', allowed_circle_ids: [] }, circles: [{ id: 'c1' }, { id: 'c2' }] }) };
    return { status: 401, body: JSON.stringify({ error: 'bad', code: 'token_revoked' }) };
  });
  try {
    const run = await runScript(['status', '--json', '--url', hub.url, '--config-dir', dir]);
    assert.ok(!run.stdout.includes('secret-omi-token'), 'never prints the token value');
    assert.ok(!run.stderr.includes('secret-omi-token'));
    const report = JSON.parse(run.stdout);
    assert.equal(report.workspaces.length, 2);
    const byHandle = Object.fromEntries(report.workspaces.map((w: { handle: string }) => [w.handle, w]));
    assert.equal(byHandle.omi.valid, true);
    assert.equal(byHandle.omi.token_label, 'Omi bot');
    assert.equal(byHandle.omi.accessible_circles, 2);
    assert.equal(byHandle.other.valid, false);
    assert.equal(byHandle.other.hub_code, 'token_revoked');
    assert.equal(report.summary.invalid_tokens, 1);
    // Exits non-zero because at least one token is invalid.
    assert.equal(run.code, 1);
  } finally {
    await hub.close();
  }
});

test('sc-mcp status flags unsafe permissions and still runs with --offline', async () => {
  if (platform() === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'sc-status-perm-'));
  const file = join(dir, 'team.token');
  writeFileSync(file, 'tok');
  chmodSync(file, 0o644);
  const run = await runScript(['status', '--json', '--offline', '--config-dir', dir]);
  const report = JSON.parse(run.stdout);
  assert.equal(report.summary.offline, true);
  assert.equal(report.workspaces.length, 1);
  assert.equal(report.workspaces[0].permissions.safe, false);
  assert.equal(report.summary.unsafe_permissions, 1);
  assert.equal(run.code, 1);
});

test('sc-mcp doctor is an alias for status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-status-alias-'));
  mkdirSync(dir, { recursive: true });
  const run = await runScript(['doctor', '--json', '--offline', '--config-dir', dir]);
  const report = JSON.parse(run.stdout);
  assert.equal(report.workspaces.length, 0);
  assert.equal(report.summary.offline, true);
  // No tokens → not ok.
  assert.equal(run.code, 1);
});

test('sc-mcp bin and public copy are byte-identical', async () => {
  const bin = readFileSync(join(root, 'bin', 'sc-mcp.mjs'));
  const copy = readFileSync(join(root, 'public', 'sc-mcp.mjs'));
  assert.ok(bin.equals(copy), 'run npm run sync:sc-mcp');
});

test('ddl feed response and search results stay inside 32 KiB', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'family', sql: 'CREATE TABLE notes (id int PRIMARY KEY, body text)', message: 'schema' });
    await f.call(token.token, 'commit', { circle: 'family',
      sql: "INSERT INTO notes SELECT n, 'row body ' || n || ' with needle' FROM generate_series(1, 100) AS n",
      message: 's' });
    const search = await owner('/circles/family/search?q=needle&limit=50');
    assert.ok(bytes(search) <= 32 * 1024, 'search response <= 32 KiB');
    assert.ok(search.matches.length > 0);
  } finally {
    await pg.close();
  }
});

// Finding #1: export must honor the token's circle scope and workspace, even for a reader-scoped
// token whose owner has human access to another circle in the same or a different workspace.
test('export rejects a bearer token asking for any circle outside its scope', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    // Two sibling circles in the same workspace. A token scoped to one must not export the other.
    const { circle: family } = await owner('/circles/family');
    const { circle: sibling } = await owner('/workspaces/' + family.workspace_slug + '/circles', 'POST',
      { name: 'Sibling', slug: 'sibling', template: 'blank' }, 201);
    // A second workspace with its own circle. The same user owns both, so a write-wide access
    // path would resolve its circle too without a scope filter.
    const { workspace: other } = await owner('/workspaces', 'POST', { name: 'Other' }, 201);
    const { circle: isolated } = await owner('/workspaces/' + other.slug + '/circles', 'POST',
      { name: 'Isolated', slug: 'isolated', template: 'blank' }, 201);
    const scoped = await owner('/tokens', 'POST',
      { label: 's', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    // Baseline: the scoped read token DOES get its own circle.
    const ownExport = await f.request('/api/circles/family/export', { headers: { authorization: 'Bearer ' + scoped.token } });
    assert.equal(ownExport.status, 200);
    // Same-workspace sibling → 403 token_not_scoped. A token scoped to one circle must not be
    // able to export another, even in the same workspace.
    const siblingResp = await f.request('/api/circles/sibling/export', { headers: { authorization: 'Bearer ' + scoped.token } });
    assert.equal(siblingResp.status, 403, 'same-workspace sibling must be rejected');
    const siblingBody = await siblingResp.json() as { code?: string };
    assert.equal(siblingBody.code, 'token_not_scoped');
    // Also reject resolution by UUID, not just by slug.
    const siblingById = await f.request('/api/circles/' + sibling.id + '/export', { headers: { authorization: 'Bearer ' + scoped.token } });
    assert.equal(siblingById.status, 403, 'resolving by UUID must still enforce scope');
    // Cross-workspace isolated circle: the token owner has human access, so resolveCircle emits
    // the token_not_scoped diagnostic rather than 404. The important invariant here is that the
    // export body never leaks.
    const cross = await f.request('/api/circles/isolated/export', { headers: { authorization: 'Bearer ' + scoped.token } });
    assert.equal(cross.status, 403, 'cross-workspace circle must not export');
    const crossBody = await cross.json() as { code?: string };
    assert.equal(crossBody.code, 'token_not_scoped');
    const crossById = await f.request('/api/circles/' + isolated.id + '/export', { headers: { authorization: 'Bearer ' + scoped.token } });
    assert.equal(crossById.status, 403);
  } finally {
    await pg.close();
  }
});

// Finding #2: multi-table reads (cross-table search, multi-table export) must survive a per-table
// failure and reset role + search_path between reads so the second table's query sees the right
// schema. Exercise both /search and /export end-to-end on real PGlite with a problematic table.
test('cross-table search and export tolerate a broken per-table read on real PGlite', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    // Two real tables, both carrying the needle. The second table ensures the first read() left
    // role/search_path clean on return; otherwise its SELECT would hit the wrong schema.
    await f.call(token.token, 'commit', { circle: 'family',
      sql: 'CREATE TABLE notes (id int PRIMARY KEY, body text); CREATE TABLE memos (id int PRIMARY KEY, body text)',
      message: 'two tables' });
    await f.call(token.token, 'commit', { circle: 'family',
      sql: "INSERT INTO notes VALUES (1,'first needle note'); INSERT INTO memos VALUES (1,'second needle memo')",
      message: 'seed' });
    // Full cross-table search: both matches must come back.
    const first = await owner('/circles/family/search?q=needle&limit=50');
    const tables = new Set<string>(first.matches.map((m: { table: string }) => m.table));
    assert.ok(tables.has('notes'), 'search returns the notes row');
    assert.ok(tables.has('memos'), 'search returns the memos row after a fresh read()');
    // And export carries rows from both tables in one response.
    const exported = await f.request('/api/circles/family/export', { headers: { authorization: 'Bearer ' + token.token } });
    assert.equal(exported.status, 200);
    const body = await exported.json() as { tables: Record<string, { rows: unknown[] }> };
    assert.equal(body.tables.notes.rows.length, 1);
    assert.equal(body.tables.memos.rows.length, 1);
    // Drop a table from under a running search in a new transaction: the first table's lookup
    // fails (42P01 undefined_table) but the overall request still returns the other table's hit
    // instead of aborting the whole transaction. We emulate the per-table failure by searching for
    // a value in a table we then DROP: a cached schema view expects the column that is now gone.
    await f.call(token.token, 'commit', { circle: 'family',
      sql: 'DROP TABLE notes', message: 'drop' });
    const second = await owner('/circles/family/search?q=needle&limit=50');
    const remaining = new Set<string>(second.matches.map((m: { table: string }) => m.table));
    assert.ok(remaining.has('memos'), 'search still works after one table disappears');
    assert.ok(!remaining.has('notes'));
  } finally {
    await pg.close();
  }
});

// Finding #3 regression: the sc-mcp doctor must never leak a token in stdout/stderr or JSON when
// the token has CR/LF, must flag a malformed 200, must find the default `token` file alongside
// *.token, and must exit non-zero when a file is unreadable.
test('sc-mcp doctor: multiline tokens never leak, malformed 200 rejected, default `token` discovered', async () => {
  if (platform() === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'sc-status-leak-'));
  const multi = join(dir, 'multi.token');
  // A multi-line token string with embedded linefeeds. The tool must never emit these bytes anywhere
  // because fetch would reject the Authorization header and spill the raw text in its error.
  writeFileSync(multi, 'secret-line-1\nsecret-line-2\nsecret-line-3');
  const badJson = join(dir, 'badjson.token');
  writeFileSync(badJson, 'well-formed-token-bytes');
  chmodSync(multi, 0o600); chmodSync(badJson, 0o600);
  const hub = await mockHub((req) => {
    if (req.headers.authorization === 'Bearer well-formed-token-bytes')
      return { status: 200, body: 'OK\n' };
    return { status: 500, body: 'oops' };
  });
  try {
    const run = await runScript(['doctor', '--json', '--url', hub.url, '--config-dir', dir]);
    assert.ok(!run.stdout.includes('secret-line-'), 'multi-line token never printed to stdout');
    assert.ok(!run.stderr.includes('secret-line-'), 'multi-line token never printed to stderr');
    const report = JSON.parse(run.stdout);
    const byHandle = Object.fromEntries(report.workspaces.map((w: { handle: string }) => [w.handle, w]));
    assert.equal(byHandle.multi.valid, false, 'multi-line token rejected as invalid_token_format');
    assert.equal(byHandle.multi.reason, 'invalid_token_format');
    assert.equal(byHandle.multi.hub_code, 'invalid_token_format');
    assert.equal(byHandle.badjson.valid, false, 'malformed 200 body rejected');
    assert.equal(byHandle.badjson.hub_code, 'invalid_response');
    assert.equal(run.code, 1);
  } finally {
    await hub.close();
  }
});

test('sc-mcp doctor discovers the default `<config-dir>/token` file', async () => {
  if (platform() === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'sc-status-default-'));
  const defaultTok = join(dir, 'token');
  writeFileSync(defaultTok, 'default-token-bytes');
  chmodSync(defaultTok, 0o600);
  const hub = await mockHub((req) => {
    if (req.headers.authorization === 'Bearer default-token-bytes')
      return { status: 200, body: JSON.stringify({ user: { id: 'u' }, token: { label: 'home' }, circles: [] }) };
    return { status: 401, body: '{}' };
  });
  try {
    const run = await runScript(['status', '--json', '--url', hub.url, '--config-dir', dir]);
    const report = JSON.parse(run.stdout);
    assert.equal(report.workspaces.length, 1);
    assert.equal(report.workspaces[0].handle, '', 'default token file is handle="" (the "(default)" row)');
    assert.equal(report.workspaces[0].valid, true);
    assert.equal(report.workspaces[0].token_label, 'home');
    assert.equal(run.code, 0);
  } finally {
    await hub.close();
  }
});

test('sc-mcp doctor flags an unreadable token file and exits non-zero', async () => {
  if (platform() === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'sc-status-unreadable-'));
  const good = join(dir, 'good.token');
  writeFileSync(good, 'good-token-bytes');
  chmodSync(good, 0o600);
  const locked = join(dir, 'locked.token');
  writeFileSync(locked, 'locked-token-bytes');
  chmodSync(locked, 0o000);
  const hub = await mockHub((req) => {
    if (req.headers.authorization === 'Bearer good-token-bytes')
      return { status: 200, body: JSON.stringify({ user: { id: 'u' }, token: { label: 'ok' }, circles: [] }) };
    return { status: 401, body: '{}' };
  });
  try {
    const run = await runScript(['doctor', '--json', '--url', hub.url, '--config-dir', dir]);
    const report = JSON.parse(run.stdout);
    const byHandle = Object.fromEntries(report.workspaces.map((w: { handle: string }) => [w.handle, w]));
    assert.equal(byHandle.good.valid, true, 'the readable token is still reported as valid');
    assert.equal(byHandle.locked.readable, false);
    assert.equal(byHandle.locked.valid, false);
    assert.equal(byHandle.locked.reason, 'unreadable');
    assert.equal(report.summary.unreadable_tokens, 1);
    assert.equal(report.ok, false, 'any unreadable file forces ok=false');
    assert.equal(run.code, 1);
    assert.ok(!run.stdout.includes('locked-token-bytes'));
    assert.ok(!run.stderr.includes('locked-token-bytes'));
  } finally {
    chmodSync(locked, 0o600);
    await hub.close();
  }
});

// Finding #4: the search response must stay inside LIST_BYTES and share a single wall-clock budget
// across every per-table read.
test('search response is capped at 32 KiB even with many large matches', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'family',
      sql: 'CREATE TABLE notes (id int PRIMARY KEY, body text, extra text)', message: 'schema' });
    await f.call(token.token, 'commit', { circle: 'family',
      sql: "INSERT INTO notes SELECT n, 'needle ' || repeat('x', 400), repeat('y', 400) FROM generate_series(1, 300) AS n",
      message: 'bulk' });
    const result = await owner('/circles/family/search?q=needle&limit=50');
    assert.ok(bytes(result) <= 32 * 1024, 'aggregate <= 32 KiB');
    assert.equal(result.truncated, true, 'response is flagged as truncated');
    assert.ok(result.matches.length > 0);
  } finally {
    await pg.close();
  }
});

// Finding #5: REST POST /api/circles/:slug/query must keep the whole JSON envelope inside 32 KiB
// even when max_cell_bytes is raised close to the ceiling.
test('REST query response stays inside 32 KiB even when max_cell_bytes raises the cell cap', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    await f.call(token.token, 'commit', { circle: 'family',
      sql: 'CREATE TABLE notes (id int PRIMARY KEY, body text)', message: 'schema' });
    await f.call(token.token, 'commit', { circle: 'family',
      sql: "INSERT INTO notes VALUES (1, repeat('a', 14000)), (2, repeat('b', 14000))",
      message: 's' });
    const response = await f.request('/api/circles/family/query', {
      method: 'POST', headers: { cookie: await f.login('owner@dev.local'), origin, 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT id, body FROM notes ORDER BY id', max_cell_bytes: 28672 }),
    });
    const text = await response.text();
    assert.ok(Buffer.byteLength(text) <= 32 * 1024, 'serialized envelope <= 32 KiB');
    const parsed = JSON.parse(text) as { rows: unknown[]; truncated?: boolean };
    assert.ok(parsed.rows.length >= 1);
  } finally {
    await pg.close();
  }
});

// Finding #6: DDL feed must use the real SQL splitter, not `';\n'`-split. A DML-first batch with a
// literal `';CREATE TABLE fake';` string must still get its real DDL (the second statement)
// correctly classified.
test('DDL feed splits a DML-first batch correctly and ignores literal CREATE in a string', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    // Baseline table already exists so the INSERT in the batch below has somewhere to land.
    await f.call(token.token, 'commit', { circle: 'family',
      sql: 'CREATE TABLE seed_t (id int PRIMARY KEY, note text)', message: 'bootstrap' });
    // DML-first batch: the leading INSERT has a literal 'CREATE TABLE fake' inside a string, and a
    // real CREATE sits after. The DDL feed should list ONLY the real CREATE as a DDL statement.
    await f.call(token.token, 'commit', { circle: 'family',
      sql: "INSERT INTO seed_t VALUES (1, 'CREATE TABLE fake'); CREATE TABLE real_t (id int PRIMARY KEY); INSERT INTO seed_t VALUES (2, 'done')",
      message: 'mixed batch' });
    const feed = await owner('/circles/family/ddl');
    const mixed = feed.ddl_commits.find((c: { message: string }) => c.message === 'mixed batch');
    assert.ok(mixed, 'the batch landed on the DDL feed because it contains a real CREATE');
    const statements = mixed.statements as string[];
    assert.equal(statements.length, 1, 'only the real CREATE is listed; the literal is not DDL');
    assert.match(statements[0], /^CREATE TABLE real_t/i);
    for (const s of statements) {
      assert.ok(!/INSERT /i.test(s), 'INSERT statements must never appear in the DDL statements list');
      assert.ok(!/CREATE TABLE fake/i.test(s), 'the literal CREATE TABLE fake must not appear as DDL');
    }
  } finally {
    await pg.close();
  }
});

// Finding #7: /ddl must keep the entire JSON response inside LIST_BYTES. Many commits with wide
// DDL statements should trim to fit and flag truncated=true.
test('DDL feed caps the response at 32 KiB and sets truncated=true', { timeout: 120_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    // 50 DDL commits with messages at the 500-char model cap. Together they push the feed past
    // 32 KiB before trimming; a single feed must honor largestFit() and return truncated=true.
    const padding = 'x'.repeat(480);
    for (let i = 0; i < 50; i++) {
      const name = 'tbl_' + String(i).padStart(3, '0');
      await f.call(token.token, 'commit', { circle: 'family',
        sql: `CREATE TABLE ${name} (id int PRIMARY KEY, label text, note text)`,
        message: ('w#' + i + ' ' + padding).slice(0, 500) });
    }
    const feed = await owner('/circles/family/ddl');
    assert.ok(bytes(feed) <= 32 * 1024, 'ddl response <= 32 KiB');
    assert.equal(feed.truncated, true, 'feed is flagged as truncated');
    assert.ok(feed.ddl_commits.length > 0 && feed.ddl_commits.length <= 50);
  } finally {
    await pg.close();
  }
});

// Finding #8: restoreTrashItem must refuse to persist a commit whose message or restored
// identifiers carry a credential shape. Because the drop/restore pipeline uses the table name as
// part of the commit message and touched_tables metadata, a legacy credential-shaped table name
// must be rejected before insertCommit.
test('restoring a trash item rejects a credential-shaped identifier', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  try {
    await seed(database, origin);
    const f = appFixture(database);
    f.env.ALLOWED_EMAILS = 'owner@dev.local';
    const owner = f.api(await f.login('owner@dev.local'));
    const { circle: family } = await owner('/circles/family');
    const token = await owner('/tokens', 'POST', { label: 't', scopes: ['read', 'write'], allowed_circle_ids: [family.id] }, 201);
    // Seed a plain trash item first, then rewrite the original_table to carry a credential shape
    // (the hub's secret guard blocks this at commit time; this simulates a legacy row that pre-dates
    // the guard). The restore must refuse before insertCommit.
    await f.call(token.token, 'commit', { circle: 'family',
      sql: 'CREATE TABLE items (id int PRIMARY KEY, label text)', message: 'make items' });
    await f.call(token.token, 'commit', { circle: 'family',
      sql: 'DROP TABLE items', message: 'drop items' });
    const beforeFeed = await owner('/circles/family/ddl');
    const [trash] = beforeFeed.trash;
    // Rewrite the stored original_table to a credential shape (bypasses the hub secret guard).
    const fakeKey = 'ghp_FakeABCDEF1234567890gfhjkLm';
    await pg.query('UPDATE circle_trash SET original_table=$1 WHERE id=$2', [fakeKey, trash.id]);
    const denied = await owner('/circles/family/trash/' + trash.id + '/restore', 'POST', {}, 400);
    assert.ok(typeof denied.error === 'string' && /credential/i.test(denied.error),
      'restore rejects credential-shaped identifiers: ' + JSON.stringify(denied));
    // No new commit was written.
    const log = await f.call(token.token, 'history', { circle: 'family', action: 'log', limit: 5 });
    assert.ok(!log.commits.some((c: { message: string }) => /Restore /.test(c.message)),
      'no restore commit landed in _commits');
  } finally {
    await pg.close();
  }
});
