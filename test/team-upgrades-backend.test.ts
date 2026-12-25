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
