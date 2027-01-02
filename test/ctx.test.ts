import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDevServer } from '../dev/server.ts';
import { createClient, isWrite, McpError, TransportError } from '../bin/cli/client.ts';
import { bundleCtx, renderCliManifest, stampScMcp } from '../scripts/build-cli.mjs';
import { issue } from '../src/auth.ts';
import { tokenInput } from '../src/model.ts';
import { origin, setup } from './fixture.ts';
import { test } from './runner.ts';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const ctxBin = join(root, 'bin', 'ctx');
const bridgeBin = join(root, 'bin', 'sc-mcp.mjs');
const commandNames = ['discover', 'query', 'wait', 'commit', 'history', 'revert', 'doctor', 'sync', 'mcp', 'call', 'update', 'version'];

function newHome(tokens: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ctx-home-'));
  const dir = join(home, '.config', 'shared-context');
  mkdirSync(dir, { recursive: true });
  for (const [name, token] of Object.entries(tokens)) writeFileSync(join(dir, name), token, { mode: 0o600 });
  return { home, dir };
}

type RunOptions = { env?: Record<string, string>; stdin?: string; home?: string; script?: string; cwd?: string };
async function run(args: string[], { env = {}, stdin = '', home = newHome().home, script = ctxBin, cwd }: RunOptions = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd, env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  const code = await new Promise<number | null>((ok) => child.on('close', ok));
  return { code, stdout, stderr };
}
type Run = Awaited<ReturnType<typeof run>>;

/** Assert the error contract and return the parsed line. */
function failed(result: Run, exit: number, code?: string) {
  assert.equal(result.code, exit, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(Buffer.byteLength(result.stderr) <= 1024, result.stderr);
  assert.equal(result.stderr.indexOf('\n'), result.stderr.length - 1, 'one line');
  const error = JSON.parse(result.stderr);
  assert.deepEqual(Object.keys(error), ['code', 'message', 'retryable', 'write_sent', 'next']);
  assert.match(error.next, /^ctx /);
  if (code) assert.equal(error.code, code);
  return error as { code: string; message: string; retryable: boolean; write_sent: boolean; next: string };
}
function ok(result: Run) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.indexOf('\n'), result.stdout.length - 1, 'one compact line');
  return JSON.parse(result.stdout);
}

type Reply = { result?: unknown; error?: { code: number; message: string } } | ((res: ServerResponse) => void);
/** A Streamable HTTP MCP hub. `tool` answers tools/call. */
async function mockHub(tool: (name: string, args: any) => Reply, { sse = false, auth }: { sse?: boolean; auth?: (token: string) => boolean } = {}) {
  const calls: { name: string; args: any }[] = [];
  const methods: string[] = [];
  const headers: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    headers.push(req.headers);
    const json = (status: number, body: unknown, extra = {}) =>
      void res.writeHead(status, { 'content-type': 'application/json', ...extra }).end(JSON.stringify(body));
    if (auth && !auth(String(req.headers.authorization).slice(7)))
      return json(401, { error: 'Invalid token ' + req.headers.authorization, code: 'token_revoked' });
    if (req.url === '/api/me') return json(200, { user: { id: 'u' }, token: { id: 't', label: 'Bot', scopes: ['read'] } });
    if (req.url?.startsWith('/api/circles/c/head')) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      calls.push({ name: 'head', args: Object.fromEntries(params) });
      if (!params.has('since_head')) return json(200, { head: 7 });
      if (params.get('since_head') === '8') return setTimeout(() => json(200, { head: 8, changed: false }), 1100);
      return json(200, { head: 8, changed: true });
    }
    assert.equal(req.url, '/mcp');
    const { id, method, params } = JSON.parse(text);
    methods.push(method);
    if (method === 'initialize') return json(200, { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } }, { 'mcp-session-id': 's1' });
    if (method === 'notifications/initialized') return void res.writeHead(202).end();
    calls.push({ name: params.name, args: params.arguments });
    const reply = tool(params.name, params.arguments);
    if (typeof reply === 'function') return reply(res);
    if (!sse) return json(200, { jsonrpc: '2.0', id, ...reply });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n');
    // The stream stays open: the client must stop at its own reply.
    res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n\n');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const { home, dir } = newHome({ 'team.token': 'team-token\n' });
  return {
    url, calls, methods, headers, home, dir,
    run: (args: string[], options: RunOptions = {}) =>
      run([...args], { home, ...options, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team', ...options.env } }),
    close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}
const value = (structuredContent: unknown, isError = false): Reply => ({ result: { content: [{ type: 'text', text: 'see structuredContent' }], structuredContent, isError } });

test('build outputs are current, self-contained and stamped from package.json', { timeout: 30_000 }, async () => {
  const served = readFileSync(join(root, 'public', 'ctx.mjs'), 'utf8');
  const bridge = readFileSync(bridgeBin, 'utf8');
  assert.ok(served === await bundleCtx(), 'run: npm run build:cli');
  assert.ok(bridge === stampScMcp(), 'run: npm run build:cli');
  assert.equal(
    readFileSync(join(root, 'src', 'cli-manifest.ts'), 'utf8'),
    renderCliManifest({ version: pkg.version, ctxSource: served, scMcpSource: bridge }),
    'run: npm run build:cli',
  );
  assert.equal(realpathSync(ctxBin), join(root, 'public', 'ctx.mjs'));
  assert.deepEqual(pkg.bin, { ctx: './bin/ctx', 'sc-mcp': './bin/sc-mcp.mjs', 'sc-md-sync': './bin/sc-md-sync.ts' });
  const imports = [...served.matchAll(/^import .*from "([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(imports.length);
  for (const name of imports) assert.match(name, /^node:/);

  const f = await setup();
  for (const path of ['/ctx', '/ctx.mjs']) {
    const response = await f.request(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.ok(await response.text() === served);
  }
  assert.ok((await (await f.request('/agents.md')).text()).includes(origin + '/ctx.mjs'));

  const version = ok(await run(['version']));
  assert.equal(version.version, pkg.version);
  assert.match(version.build, /^[0-9a-f]{12}$/);
  assert.deepEqual(ok(await run(['--version'])), version);
  assert.equal((await run(['--version'], { script: bridgeBin })).stdout, pkg.version + '\n');
  // An edited download reports another build under the same version.
  const copy = join(newHome().home, 'ctx.mjs');
  writeFileSync(copy, served + '\n// edited\n');
  assert.notEqual(ok(await run(['version'], { script: copy })).build, version.build);
});

test('help is small plain text on stdout with exit 0 and never contacts the hub', { timeout: 30_000 }, async () => {
  const hub = await mockHub(() => value({}));
  try {
    const help = await hub.run(['--help']);
    assert.match(help.stdout, /^ctx - /);
    for (const name of commandNames) assert.match(help.stdout, new RegExp('^  ' + name + ' ', 'm'));
    await Promise.all([[], ['-h'], ['help']].map(async (args) => assert.deepEqual(await hub.run(args), help)));
    assert.deepEqual([help.code, help.stderr], [0, '']);
    assert.ok(Buffer.byteLength(help.stdout) <= 2048);
    await Promise.all(commandNames.map(async (name) => {
      const leaf = await hub.run([name, '--help']);
      assert.deepEqual([leaf.code, leaf.stderr], [0, ''], name);
      assert.ok(leaf.stdout.startsWith('ctx ' + name + ' - '), leaf.stdout);
      assert.ok(Buffer.byteLength(leaf.stdout) <= 1536, name);
      assert.deepEqual(await hub.run(['help', name]), leaf);
      assert.deepEqual(await hub.run(['-h', name]), leaf);
      // A bare command that can write prints its help.
      if (['commit', 'revert', 'sync', 'call'].includes(name)) assert.deepEqual(await hub.run([name]), leaf);
    }));
    const complete = await hub.run(['commit', 'c', '--sql', 'DELETE FROM t', '--expected-head', '1', '--help']);
    assert.match(complete.stdout, /^ctx commit - /);
    assert.deepEqual(ok(await hub.run(['help', '--all', '--json'])).commands.map((c: { name: string }) => c.name), commandNames);
    assert.equal(hub.headers.length, 0);
  } finally {
    await hub.close();
  }
});

test('unknown or malformed input exits 2 before any request', { timeout: 30_000 }, async () => {
  const hub = await mockHub(() => value({}));
  const write = ['commit', 'c', '--expected-head', '1'];
  try {
    await Promise.all(([
      [['bogus'], /bogus/], [['help', 'bogus'], /bogus/], [['constructor'], /constructor/], [['--bogus'], /--bogus/],
      [['query', 'c', 'SELECT 1', '--bogus'], /--bogus/], [['query'], /<circle>/], [['query', 'c'], /<sql>/],
      [['query', 'c', 'SELECT 1', 'extra'], /extra/], [['query', 'c', 'SELECT 1', '--limit', '0'], /--limit/],
      [['query', 'c', 'SELECT 1', '--limit=x'], /--limit/], [['history'], /<circle>/], [['history', 'c', '--all'], /--all/],
      [['query', 'c', 'SELECT 1', '--json', '--text'], /--json or --text/], [['discover', '--output', 'yaml'], /yaml/],
      [['--json'], /command/], [['doctor', '--json=1'], /--json/],
      [['commit', 'c', '--sql', 'x'], /--expected-head/], [[...write], /SQL once/], [[...write, '--sql', 'x', '-'], /SQL once/],
      [[...write, 'DELETE'], /DELETE/], [[...write, '--sql', ' '], /empty/], [['commit', 'c', '--sql', 'x', '--expected-head', 'abc'], /abc/],
      [[...write, '--sql', 'x', '--key', 'a b'], /--key/], [['version', '--timeout', '0'], /--timeout/], [['doctor', '--timeout', '601'], /--timeout/],
      // A forgotten value must not swallow --dry-run and turn a preview into a write.
      [[...write, '--sql', 'x', '--message', '--dry-run'], /--message/],
      [['sync', 'bogus'], /bogus/], [['sync', 'import', '--root', '.'], /--circle/], [['sync', 'export', '--root', '.'], /--out/],
      [['call', 'files'], /--json-body/], [['call', 'files', '--json-body', '[1]'], /JSON object/],
      [['discover', '--workspace', '../x'], /\.\.\/x/], [['discover', '--url', 'file:///x'], /Invalid MCP URL/],
    ] as [string[], RegExp][]).map(async ([args, message]) => assert.match(failed(await hub.run(args), 2, 'usage').message, message, args.join(' '))));
    assert.equal(hub.headers.length, 0);
  } finally {
    await hub.close();
  }
});

test('token lookup matches sc-mcp, and a missing or malformed token fails before any request', { timeout: 30_000 }, async () => {
  const hub = await mockHub(() => value({ rows: [] }));
  const { home, dir } = newHome({ token: 'default-token', 'team.token': 'team-token', 'env.token': 'env-ws-token', 'empty.token': '\n', 'two.token': 'a\nb' });
  const file = join(dir, 'team.token');
  try {
    const auth = async (args: string[], env: Record<string, string>) => {
      hub.headers.length = 0;
      ok(await run(['query', 'c', 'SELECT 1', '--url', hub.url, ...args], { home, env }));
      return String(hub.headers[0].authorization);
    };
    const all = { SHARED_CONTEXT_TOKEN_FILE: join(dir, 'token'), SHARED_CONTEXT_TOKEN: 'env-token', SHARED_CONTEXT_WORKSPACE: 'env' };
    assert.equal(await auth(['--token-file', file, '--workspace', 'env'], all), 'Bearer team-token');
    assert.equal(await auth(['--workspace', 'team'], all), 'Bearer team-token');
    assert.equal(await auth([], all), 'Bearer default-token');
    assert.equal(await auth([], { ...all, SHARED_CONTEXT_TOKEN_FILE: '' }), 'Bearer env-token');
    assert.equal(await auth([], { SHARED_CONTEXT_WORKSPACE: 'env' }), 'Bearer env-ws-token');
    assert.equal(await auth([], {}), 'Bearer default-token');
    assert.equal(hub.headers[1]['mcp-session-id'], 's1');
    assert.match(String(hub.headers[0]['user-agent']), new RegExp('^ctx/' + pkg.version));

    hub.headers.length = 0;
    for (const args of [['query', 'c', 'SELECT 1'], ['doctor'], ['sync', 'import', '--root', '.', '--circle', 'c', '--namespace', 'n']]) {
      // The ambient token belongs to another workspace and must not stand in.
      const error = failed(await run([...args, '--url', hub.url, '--workspace', 'absent'], { home, env: { SHARED_CONTEXT_TOKEN: 'other' } }), 3, 'missing_token');
      assert.match(error.message, /absent\.token/);
      assert.equal(error.next, 'ctx doctor --workspace empty', 'names a workspace that has a token file');
    }
    failed(await run(['doctor', '--workspace', 'empty'], { home }), 3, 'missing_token');
    failed(await run(['doctor', '--workspace', 'two'], { home }), 5, 'invalid_token_format');
    failed(await run(['doctor'], { home, env: { SHARED_CONTEXT_TOKEN: ' ' } }), 3, 'missing_token');
    assert.equal(hub.headers.length, 0);
  } finally {
    await hub.close();
  }
});

test('generic 401s identify only the selected local source and give reconnect steps', async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Invalid or expired bearer token' }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const { home, dir } = newHome({ token: 'private-default', 'private-team.token': 'private-file' });
    const file = join(dir, 'private-team.token');
    const cases: [string[], Record<string, string>, string][] = [
      [['discover'], {}, 'default home token file'],
      [['discover', '--workspace', 'private-team'], { SHARED_CONTEXT_TOKEN: 'private-env' }, '--workspace'],
      [['doctor', '--token-file', file, '--url', url], {}, '--token-file'],
      [['wait', 'private-circle'], { SHARED_CONTEXT_TOKEN_FILE: file }, 'SHARED_CONTEXT_TOKEN_FILE'],
      [['discover'], { SHARED_CONTEXT_TOKEN: 'private-env' }, 'SHARED_CONTEXT_TOKEN'],
      [['discover'], { SHARED_CONTEXT_WORKSPACE: 'private-team' }, 'SHARED_CONTEXT_WORKSPACE'],
    ];
    for (const [args, env, source] of cases) {
      const result = await run(args, { home, env: { SHARED_CONTEXT_URL: url, ...env } });
      const error = failed(result, 5, 'auth');
      assert.ok(error.message.includes('from ' + source + ' rejected'), error.message);
      assert.match(error.message, /HTTP 401.*reconnect prompt.*ctx doctor/);
      assert.doesNotMatch(result.stderr, /private-|127[.]0[.]0[.]1|revoked|rotated|expired/i);
      assert.equal(error.next, args.some((arg) => arg.startsWith('--')) ? 'ctx help doctor' : 'ctx doctor');
      assert.equal(error.retryable, false);
      assert.equal(error.write_sent, false);
    }
  } finally {
    server.close();
  }
});

test('a rotated token file is re-read on 401, and a rejected token exits 5 without leaking', { timeout: 30_000 }, async () => {
  let valid = 'team-token';
  const hub = await mockHub(() => value({ rows: [{ ok: 1 }] }), {
    auth: (token) => {
      if (valid === 'rotated-token') writeFileSync(join(hub.dir, 'team.token'), valid);
      return token === valid;
    },
  });
  try {
    valid = 'rotated-token';
    assert.deepEqual(ok(await hub.run(['query', 'c', 'SELECT 1'])), { rows: [{ ok: 1 }] });
    assert.deepEqual(hub.headers.slice(0, 2).map((h) => h.authorization), ['Bearer team-token', 'Bearer rotated-token']);
    valid = 'another-token';
    for (const args of [['query', 'c', 'SELECT 1'], ['doctor']]) {
      const result = await hub.run(args);
      assert.equal(failed(result, 5, 'token_revoked').retryable, false);
      assert.ok(!result.stderr.includes('rotated-token'));
    }
  } finally {
    await hub.close();
  }
});

test('query --all --key binds cursors, reports head movement and rejects unsafe or stuck pages', async () => {
  let head = 1;
  let stuck = false;
  const first = "a'b";
  const hub = await mockHub((name, args) => {
    if (name === 'discover') return value({ circles: [{ head: head++ }] });
    if (name === 'history') return value({ head: 3 });
    return value(!args.params || stuck ? { rows: [{ id: first }], truncated: true, truncated_by: 'bytes' }
      : { rows: [{ id: 'b' }], truncated: false });
  });
  try {
    const query = ['query', 'c', 'SELECT id FROM t;', '--all', '--key'];
    failed(await hub.run([...query, 'id;drop']), 2);
    failed(await hub.run(['query', 'c', 'SELECT id FROM t', '--key', 'id']), 2);
    assert.equal(hub.calls.length, 0);
    const result = ok(await hub.run([...query, 'id']));
    assert.match(result.warning, /head moved from 1 to 2/);
    assert.deepEqual(result.rows, [{ id: first }, { id: 'b' }]);
    assert.match(hub.calls[2].args.sql, /WHERE "id" > \$1 ORDER BY "id" ASC/);
    assert.deepEqual(hub.calls[2].args.params, [first]);
    stuck = true;
    failed(await hub.run([...query, 'id']), 1, 'pagination_failed');
    ok(await hub.run(['revert', 'c', 'abc', '--agent', 'editor']));
    assert.deepEqual(hub.calls.at(-1), { name: 'history', args: {
      circle: 'c', action: 'revert', commit_id: 'abc', agent_label: 'editor',
    } });
  } finally {
    await hub.close();
  }
});

test('query keeps expiry notices on ordinary and keyed pages', async () => {
  const past = '2020-01-01T00:00:00+00:00';
  let expires = true;
  const notice = (...indices: number[]) => expires ? { expired_rows: { count: indices.length, column: 'expires_at', indices } } : {};
  const pages = [
    [{ id: 1, expires_at: null }, { id: 2, expires_at: past }, { id: 3, expires_at: null }],
    [{ id: 4, expires_at: past }, { id: 5, expires_at: past }],
  ];
  const hub = await mockHub((name, args) => {
    if (name === 'discover') return value({ circles: [{ head: 1 }] });
    return value(args.params ? { ...notice(0, 1), rows: pages[1], truncated: false }
      : { ...notice(1), rows: pages[0], truncated: true, truncated_by: 'bytes' });
  });
  try {
    const keyed = ['query', 'c', 'SELECT * FROM t', '--all', '--key', 'id'];
    assert.deepEqual(ok(await hub.run(keyed)), {
      expired_rows: { count: 3, column: 'expires_at', indices: [1, 3, 4] }, rows: pages.flat(),
    });
    const plain = ['query', 'c', 'SELECT * FROM t'];
    assert.deepEqual(ok(await hub.run(plain)).expired_rows, { count: 1, column: 'expires_at', indices: [1] });
    assert.ok(!('expired_rows' in ok(await hub.run([...plain, '--limit', '1']))), 'the expired row was cut');
    expires = false;
    assert.deepEqual(ok(await hub.run(keyed)), { rows: pages.flat() });
  } finally {
    await hub.close();
  }
});

test('query accepts flags anywhere, bounds rows and keeps null cells', { timeout: 30_000 }, async () => {
  const rows = Array.from({ length: 30 }, (_, id) => ({ id, note: null }));
  const hub = await mockHub((_name, args) => value({
    circle: { slug: 'c' }, untrusted_content: true, truncated: false,
    rows: args.sql === 'wide' ? rows.map(({ id }) => ({ id, text: 'x'.repeat(900) })) : args.sql === 'tab' ? [{ a: 'x\ty\nz', b: { c: 1 } }] : rows,
  }), { sse: true });
  try {
    const result = await hub.run(['query', 'c', 'SELECT 1']);
    const page = ok(result);
    assert.deepEqual(page, { rows: rows.slice(0, 20), truncated: true, truncated_by: 'limit', returned: 20, matched_at_least: 30 });
    for (const args of [['--json', 'query', 'c', 'SELECT 1'], ['query', '--output', 'json', 'c', 'SELECT 1'], ['query', 'c', '--output=json', '--', 'SELECT 1']])
      assert.equal((await hub.run(args)).stdout, result.stdout);
    assert.equal(ok(await hub.run(['query', '--limit', '3', 'c', 'SELECT 1'])).rows.length, 3);
    assert.deepEqual(ok(await hub.run(['query', 'c', 'SELECT 1', '--all'])), { rows });
    const wide = await hub.run(['query', 'c', 'wide']);
    assert.ok(Buffer.byteLength(wide.stdout) <= 4096);
    assert.equal(ok(wide).truncated, true);
    assert.equal(ok(await hub.run(['query', 'c', '-'], { stdin: 'wide' })).truncated, true);
    const tab = await hub.run(['--text', 'query', 'c', 'tab']);
    assert.equal(tab.stdout, 'a\tb\nx\\ty\\nz\t{"c":1}\n');
    assert.match((await hub.run(['query', 'c', 'SELECT 1', '--output', 'text'])).stdout, /\n# truncated: true\n/);
    assert.deepEqual(hub.methods.slice(0, 3), ['initialize', 'notifications/initialized', 'tools/call']);
  } finally {
    await hub.close();
  }
});

test('wait resolves the initial head, long-polls and exits 124 on timeout', async () => {
  const hub = await mockHub(() => value({}));
  try {
    assert.deepEqual(ok(await hub.run(['wait', 'c'])), { changed: true, head: 8, since_head: 7 });
    assert.deepEqual(hub.calls.map(call => call.args), [{}, { since_head: '7', wait_seconds: '25' }]);
    const timeout = await hub.run(['wait', 'c', '--since-head', '8', '--timeout', '1']);
    assert.equal(timeout.code, 124);
    assert.deepEqual(JSON.parse(timeout.stdout), { changed: false, head: 8, since_head: 8 });
    failed(await hub.run(['wait', 'c', '--since-head', '-1']), 2);
  } finally {
    await hub.close();
  }
});

test('commit sends SQL and server-side keys while preserving legacy [key:...] replay during deprecation', { timeout: 30_000 }, async () => {
  let prior: unknown[] = [];
  const hub = await mockHub((name) => name === 'query'
    ? value({ rows: prior })
    : value({ circle: {}, source_actor: 'x', untrusted_content: true, head: 8, commit_id: 'abc', truncated: false, returning: [] }));
  const file = join(hub.home, 'change.sql');
  writeFileSync(file, 'UPDATE t SET a=1');
  try {
    const base = ['commit', 'c', '--expected-head', '7'];
    assert.deepEqual(ok(await hub.run([...base, '--file', file])), { head: 8, commit_id: 'abc' });
    ok(await hub.run([...base, '--dry-run', '--sql=UPDATE t SET a=2', '-m', 'Why']));
    ok(await hub.run([...base, '-'], { stdin: 'UPDATE t SET a=3' }));
    ok(await hub.run([...base, '--file', '-', '--key', 'k1'], { stdin: 'UPDATE t SET a=4' }));
    assert.deepEqual(hub.calls.filter((c) => c.name === 'commit').map((c) => c.args), [
      { circle: 'c', sql: 'UPDATE t SET a=1', message: 'ctx commit: change.sql', expected_head: 7 },
      { circle: 'c', sql: 'UPDATE t SET a=2', message: 'Why', expected_head: 7, dry_run: true },
      { circle: 'c', sql: 'UPDATE t SET a=3', message: 'ctx commit: UPDATE t SET a=3', expected_head: 7 },
      { circle: 'c', sql: 'UPDATE t SET a=4', message: 'ctx commit: UPDATE t SET a=4', idempotency_key: 'k1', expected_head: 7 },
    ]);
    assert.deepEqual(hub.calls.map(c => c.name), ['commit', 'commit', 'commit', 'query', 'commit']);
    prior = [{ id: 'legacy-1', created_at: '2026-01-01' }];
    hub.calls.length = 0;
    const legacy = ok(await hub.run([...base, '--file', file, '--key', 'k1']));
    assert.equal(legacy.replayed, true);
    assert.equal(legacy.commit_id, 'legacy-1');
    assert.equal(legacy.committed_at, '2026-01-01');
    assert.match(String(legacy.notice), /deprecated/i);
    assert.deepEqual(hub.calls.map(c => c.name), ['query']);
    failed(await hub.run([...base, '--file', file + '.missing']), 3, 'not_found');
  } finally {
    await hub.close();
  }
});

test('hub errors map to exit codes, and write_sent is true only when a write may have landed', { timeout: 30_000 }, async () => {
  let reply: Reply = value({});
  const hub = await mockHub(() => reply);
  const read = ['query', 'c', 'SELECT 1'];
  const write = ['commit', 'c', '--expected-head', '7', '--sql', 'UPDATE t SET a=1'];
  const tool = (status: number, details = {}) => value({ error: 'No: ' + 'é'.repeat(400), status, ...details }, true);
  try {
    for (const [answer, exit, code, retryable] of [
      [tool(400, { code: 'invalid_sql' }), 1, 'invalid_sql', false],
      [tool(403, { code: 'token_not_scoped' }), 5, 'token_not_scoped', false],
      [tool(404), 3, 'not_found', false],
      [tool(409, { code: 'head_conflict', head: 9 }), 4, 'head_conflict', false],
      [tool(409, { code: 'lock_conflict', retryable: true }), 4, 'lock_conflict', true],
      [{ error: { code: -32602, message: 'Invalid arguments: x' } }, 2, 'usage', false],
    ] as [Reply, number, string, boolean][]) {
      reply = answer;
      const error = failed(await hub.run(write), exit, code);
      assert.deepEqual([error.retryable, error.write_sent], [retryable, false], code);
    }
    reply = value({ error: 'Head changed.', status: 409, code: 'head_conflict', head: 9 }, true);
    const stale = failed(await hub.run([...write, '--workspace', 'team']), 4);
    assert.match(stale.message, /Current head: 9/);
    assert.equal(stale.next, 'ctx history c --workspace team');

    reply = (res) => void res.writeHead(500).end('oops');
    assert.deepEqual([failed(await hub.run(read), 6)].map((e) => [e.retryable, e.write_sent]), [[true, false]]);
    assert.deepEqual([failed(await hub.run(write), 6)].map((e) => [e.retryable, e.write_sent]), [[false, true]]);
    reply = (res) => void res.destroy();
    assert.deepEqual([failed(await hub.run(read), 6, 'transport')].map((e) => [e.retryable, e.write_sent]), [[true, false]]);
    assert.deepEqual([failed(await hub.run(write), 6, 'outcome_unknown')].map((e) => [e.retryable, e.write_sent]), [[false, true]]);
    reply = () => {};
    const [slowRead, slowWrite, slowPreview] = await Promise.all([read, write, [...write, '--dry-run']].map((args) => hub.run([...args, '--timeout', '1'])));
    assert.deepEqual([failed(slowRead, 8, 'timeout')].map((e) => [e.retryable, e.write_sent]), [[true, false]]);
    assert.deepEqual([failed(slowWrite, 8, 'outcome_unknown')].map((e) => [e.retryable, e.write_sent]), [[false, true]]);
    assert.equal(failed(slowPreview, 8, 'timeout').write_sent, false);
  } finally {
    await hub.close();
  }
  const refused = failed(await hub.run(write), 6, 'transport');
  assert.deepEqual([refused.retryable, refused.write_sent], [true, false]);
  failed(await hub.run(['doctor']), 6, 'transport');
});

test('ctx reports a committed file deletion and directs retries to cleanup', async () => {
  const body = { action: 'delete', file_id: crypto.randomUUID(), unregister: true };
  const hub = await mockHub(() => value({
    error: 'Storage delete failed', status: 502, code: 'storage_delete_pending', retryable: true, file_id: body.file_id,
  }, true));
  try {
    const result = await hub.run(['call', 'files', '--workspace', 'team', '--json-body', '-', '--yes'],
      { stdin: JSON.stringify(body) });
    const error = failed(result, 6, 'storage_delete_pending');
    assert.equal(error.write_sent, true);
    assert.equal(error.retryable, true);
    assert.match(error.message, /committed.*cleanup.*same file_id/i);
    assert.equal(error.next, 'ctx call files --workspace team --json-body - --yes');
    assert.deepEqual(hub.calls, [{ name: 'files', args: body }]);
  } finally {
    await hub.close();
  }
});

test('call reaches any tool and needs --yes for destructive actions', { timeout: 30_000 }, async () => {
  const hub = await mockHub((name) => name === 'bogus' ? { error: { code: -32602, message: 'Unknown tool' } } : value({ hooks: [], raw: null }));
  try {
    assert.deepEqual(ok(await hub.run(['call', 'webhooks', '--json-body', '{"action":"list"}'])), { hooks: [], raw: null });
    ok(await hub.run(['call', '--json-body', '-', 'changes'], { stdin: '{"circle":"c"}' }));
    assert.deepEqual(hub.calls, [{ name: 'webhooks', args: { action: 'list' } }, { name: 'changes', args: { circle: 'c' } }]);
    const remove = ['call', 'webhooks', '--json-body', '{"action":"delete","webhook_id":"w"}'];
    failed(await hub.run(remove), 4, 'confirmation_required');
    failed(await hub.run(['call', 'history', '--json-body', '{"action":"redact","commit_id":"c"}']), 4, 'confirmation_required');
    assert.equal(hub.calls.length, 2);
    ok(await hub.run([...remove, '--yes']));
    assert.equal(hub.calls.length, 3);
    assert.match(failed(await hub.run(['call', 'bogus', '--json-body', '{}']), 2).message, /bogus/);
  } finally {
    await hub.close();
  }
});

test('doctor reports a healthy setup and flags a token file others can read', { timeout: 30_000 }, async () => {
  const hub = await mockHub(() => value({}));
  try {
    const report = ok(await hub.run(['doctor']));
    assert.equal(report.ok, true);
    assert.equal(report.label, 'Bot');
    assert.equal(report.token_source, 'SHARED_CONTEXT_WORKSPACE');
    assert.equal(report.version, pkg.version);
    assert.ok(!JSON.stringify(report).includes('team-token'));
    if (process.platform === 'win32') return;
    chmodSync(join(hub.dir, 'team.token'), 0o644);
    failed(await hub.run(['doctor']), 4, 'unsafe_permissions');
  } finally {
    await hub.close();
  }
});

test('every command accepts --text and --output text in any position', { timeout: 30_000 }, async () => {
  const hub = await mockHub((name) => value(name === 'commit' ? { head: 8, commit_id: 'abc' }
    : { circles: [], commits: [], rows: [], hooks: [{ id: 1 }], note: 'a\nb' }));
  const vault = mkdtempSync(join(tmpdir(), 'ctx-vault-'));
  writeFileSync(join(vault, 'a.md'), 'text');
  const cases: Record<string, [string[], RegExp]> = {
    discover: [[], /^# circles_total: 0$/m], query: [['c', 'SELECT 1'], /^\n$/], history: [['c'], /^\n$/],
    wait: [['c'], /^changed: true$/m],
    commit: [['c', '--sql', 'UPDATE t SET a=1', '--expected-head', '7'], /^head: 8\ncommit_id: abc\n$/],
    revert: [['c', 'abc'], /^note: a\\nb$/m],
    doctor: [[], /^ok: true$/m], sync: [['preview', '--root', vault], /^files: 1\nchanges: \{"add":1\}$/m],
    call: [['webhooks', '--json-body', '{"action":"list"}'], /^hooks: \[\{"id":1\}\]\nnote: a\\nb$/m],
    mcp: [[], /^$/], update: [['status'], /^tool: ctx$/m], version: [[], /^ctx \d/],
  };
  try {
    assert.deepEqual(Object.keys(cases).sort(), [...commandNames].sort());
    for (const [name, [args, expected]] of Object.entries(cases)) {
      const after = await hub.run([name, ...args, '--text']);
      assert.equal(after.code, 0, name + after.stderr);
      assert.match(after.stdout, expected, name);
      for (const same of [['--text', name, ...args], [name, '--output', 'text', ...args], ['--output=text', name, ...args]])
        assert.deepEqual(await hub.run(same), after, same.join(' '));
    }
  } finally {
    await hub.close();
  }
});

test('doctor and mcp honor --timeout', { timeout: 30_000 }, async () => {
  // Answers after 1.5 s, so only a limit below that can fail.
  const server = createServer((_req, res) => void setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {}, token: { id: 't' } })), 1500));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const env = { SHARED_CONTEXT_TOKEN: 'tok', SHARED_CONTEXT_URL: 'http://127.0.0.1:' + (server.address() as { port: number }).port };
  const stdin = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
  try {
    const [short, long, bridge, patient] = await Promise.all([
      run(['doctor', '--timeout', '1'], { env }), run(['--timeout=10', 'doctor'], { env }),
      run(['mcp', '--timeout', '1'], { env, stdin }), run(['mcp'], { env, stdin }),
    ]);
    const error = failed(short, 8, 'timeout');
    assert.match(error.message, /within 1s/);
    assert.equal(error.retryable, true);
    assert.equal(ok(long).ok, true);
    assert.match(JSON.parse(bridge.stdout).error.message, /timeout/);
    assert.ok(JSON.parse(patient.stdout).result);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

test('ctx mcp and sc-mcp behave alike, and a bridge that never had a token exits 3', { timeout: 30_000 }, async () => {
  const hub = await mockHub(() => value({ rows: [] }));
  const lines = [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/call', params: { name: 'query', arguments: {} } }]
    .map((m) => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join('');
  try {
    const [cli, bridge] = await Promise.all([
      hub.run(['mcp', '--workspace', 'team'], { stdin: lines }),
      hub.run(['--workspace', 'team'], { stdin: lines, script: bridgeBin }),
    ]);
    assert.equal(cli.code, 0);
    assert.equal(cli.stdout, bridge.stdout);
    assert.equal(cli.stdout.trim().split('\n').length, 2);
    assert.equal(cli.stderr.replace('ctx mcp: ', 'sc-mcp: '), bridge.stderr);
    for (const [args, script] of [[['mcp'], ctxBin], [[], bridgeBin]] as const) {
      const absent = await hub.run([...args, '--workspace', 'absent'], { script });
      assert.deepEqual([absent.code, absent.stdout], [3, '']);
      assert.match(absent.stderr, /No token file at .*absent\.token/);
      // A client that asked something still gets its answer as JSON-RPC, with exit 0 as before.
      const asked = await hub.run([...args, '--workspace', 'absent'], { script, stdin: lines });
      assert.equal(asked.code, 0);
      assert.equal(JSON.parse(asked.stdout.split('\n')[0]).error.code, -32001);
      assert.equal((await hub.run([...args], { script })).code, 0, 'an idle client with a token is fine');
    }
    // Other valid tokens do not hide the missing one that was asked for.
    const doctor = await hub.run(['doctor', '--json', '--workspace', 'absent'], { script: bridgeBin });
    assert.equal(doctor.code, 3);
    assert.equal(JSON.parse(doctor.stdout).workspaces.find((w: { handle: string }) => w.handle === 'absent').reason, 'missing');
  } finally {
    await hub.close();
  }
});

test('ctx works against the real hub: discover, commit, replay, query, history and sync', { timeout: 60_000 }, async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const guidance = 'Read before writing. '.repeat(190) + 'End of guidance.';
    const { token } = await dev.database.transaction(async (db) => {
      await db.query("UPDATE workspaces SET guidance=$1 WHERE slug='dev'", [guidance]);
      const [circle] = await db.query<{ id: string; created_by: string }>("UPDATE circles SET allow_agent_ddl=true WHERE slug='family' RETURNING id, created_by");
      return issue(db, { user: (await db.user(circle.created_by))! }, tokenInput.parse({ label: 'CLI', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }));
    });
    const { home } = newHome({ 'dev.token': token });
    const ctx = (args: string[], stdin?: string) => run([...args, '--workspace', 'dev'], { home, stdin, env: { SHARED_CONTEXT_URL: dev.origin } });
    assert.deepEqual(ok(await ctx(['doctor'])).scopes, ['read', 'write']);
    const listed = ok(await ctx(['discover']));
    assert.deepEqual(listed.workspace_guidance, { dev: guidance });
    for (const args of [[], ['family']]) {
      const text = await ctx(['discover', ...args, '--text']);
      assert.equal(text.code, 0, text.stderr);
      assert.ok(text.stdout.includes('# workspace_guidance: ' + JSON.stringify({ dev: guidance })));
    }
    assert.deepEqual(listed.circles.map((c: { circle: string; head: number }) => [c.circle, c.head]), [['dev/family', 0]]);
    const create = ['commit', 'family', '--sql', 'CREATE TABLE notes (id int PRIMARY KEY, title text)', '--expected-head', '0', '--key', 'create-notes'];
    assert.equal(ok(await ctx([...create, '--dry-run'])).would_commit, true);
    const created = ok(await ctx(create));
    assert.equal(created.head, 1);
    const replay = ok(await ctx(create));
    assert.deepEqual([replay.idempotent_replay, replay.commit_id], [true, created.commit_id]);
    assert.equal(ok(await ctx(['commit', 'family', '-', '--expected-head', '1'], "INSERT INTO notes VALUES (1, 'a'), (2, NULL)")).head, 2);
    failed(await ctx(['commit', 'family', '--sql', 'DELETE FROM notes', '--expected-head', '1']), 4, 'head_conflict');
    const circle = ok(await ctx(['discover', 'family']));
    assert.deepEqual(circle.workspace_guidance, { dev: guidance });
    assert.deepEqual(circle.tables.find((t: { name: string }) => t.name === 'notes'), { name: 'notes', rows: 2, columns: ['id* integer', 'title text'] });
    const first = ok(await ctx(['discover', 'family', '--limit', '1']));
    assert.equal(first.next_cursor, 1);
    assert.deepEqual([...first.tables, ...ok(await ctx(['discover', 'family', '--cursor', '1'])).tables], circle.tables);
    assert.deepEqual(ok(await ctx(['query', 'family', 'SELECT * FROM notes ORDER BY id'])), { head: 2, rows: [{ id: 1, title: 'a' }, { id: 2, title: null }] });
    failed(await ctx(['query', 'family', 'SELECT * FROM nope']), 1, 'invalid_sql');
    failed(await ctx(['query', 'nope', 'SELECT 1']), 3);
    const log = ok(await ctx(['history', 'family', '--limit', '1']));
    assert.deepEqual([log.commits[0].head, log.truncated], [2, true]);
    const all = ok(await ctx(['query', 'family', 'SELECT id FROM generate_series(1,1001) AS id;', '--all', '--key', 'id']));
    assert.deepEqual(all.rows, Array.from({ length: 1001 }, (_, i) => ({ id: i + 1 })));
    const reverted = ok(await ctx(['revert', 'family', log.commits[0].commit_id, '--agent', 'editor']));
    assert.equal(reverted.reverts_commit_id, log.commits[0].commit_id);
    assert.deepEqual(ok(await ctx(['query', 'family', 'SELECT * FROM notes'])).rows, []);
    ok(await ctx(['commit', 'family', '-', '--expected-head', '3'], `CREATE TABLE tasks (id int PRIMARY KEY, slug text UNIQUE,
      status text DEFAULT 'open' CHECK (status IN ('open', 'done')), note_id int REFERENCES notes(id));
      CREATE INDEX by_status ON tasks (status);
      CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION sc_tpl_protect('slug');
      CREATE VIEW open_tasks AS SELECT id FROM tasks WHERE status = 'open'`));
    const detailed = ok(await ctx(['discover', 'family', '--all'])).tables;
    const find = (name: string) => detailed.find((t: { name: string }) => t.name === name);
    const tasks = find('tasks');
    assert.deepEqual(tasks.defaults, { status: "'open'::text" });
    const definitions = tasks.constraints.map((c: { definition: string }) => c.definition).join('\n');
    assert.match(definitions, /CHECK .*'open'.*'done'/);
    assert.match(definitions, /FOREIGN KEY \(note_id\) REFERENCES .*notes\(id\)/);
    assert.match(definitions, /UNIQUE \(slug\)/);
    for (const c of tasks.constraints) assert.deepEqual([Object.keys(c).sort(), c.validated], [['definition', 'name', 'validated'], true]);
    assert.ok(tasks.indexes.some((i: { name: string }) => i.name === 'by_status'));
    assert.deepEqual(tasks.triggers, [{ name: 'guard', timing: 'BEFORE', events: ['UPDATE', 'DELETE'], function: 'sc_tpl_protect', args: ['slug'] }]);
    assert.match(find('open_tasks').definition, /FROM tasks/);
    assert.ok(!('constraints' in find('open_tasks')));
    assert.deepEqual(Object.keys(find('notes')), ['name', 'rows', 'columns'], 'empty details are omitted');
    const detailText = await ctx(['discover', 'family', '--all', '--text']);
    const [header, ...lines] = detailText.stdout.split('\n').filter((l) => !l.startsWith('#')).map((l) => l.split('\t'));
    for (const key of ['defaults', 'constraints', 'indexes', 'triggers', 'definition']) assert.ok(header.includes(key), key);
    assert.ok(lines.find(([name]) => name === 'tasks')![header.indexOf('constraints')].includes('CHECK'));
    failed(await ctx(['call', 'bogus', '--json-body', '{}']), 2);

    const vault = join(home, 'vault');
    mkdirSync(vault);
    writeFileSync(join(vault, 'a.md'), '[[b]] [[missing]]');
    writeFileSync(join(vault, 'b.md'), 'text');
    const scope = ['--circle', 'family', '--namespace', 'v'];
    assert.deepEqual(ok(await ctx(['sync', 'import', '--root', vault, ...scope])).changes, { add: 2 });
    const again = ok(await ctx(['sync', 'preview', '--root', vault, ...scope]));
    assert.deepEqual(again.changes, { unchanged: 2 });
    assert.deepEqual(again.link_problems, [{ source_path: 'a.md', raw: '[[missing]]', state: 'unresolved' }]);
    const out = join(home, 'out');
    assert.equal(ok(await ctx(['sync', 'export', '--output', out, ...scope])).files, 2);
    assert.equal(readFileSync(join(out, 'a.md'), 'utf8'), '[[b]] [[missing]]');
  } finally {
    await dev.close();
  }
});

test('ctx shows review_due, keeps long SQL errors and can commit without a head check', async () => {
  const detail = 'column "missing" does not exist ' + 'x'.repeat(500) + ' END';
  let review_due: unknown = { total: 2, by_table: { notes: 2 } };
  const hub = await mockHub((tool, args) => tool === 'discover'
    ? value({ circles: [{ workspace_slug: 'w', slug: 'c', description: '', head: 7, allow_agent_ddl: true, permissions: { write: true },
      tables: [], tables_total: 0, freshness: { last_commit_at: null, stale_count: 0, unregistered_files_count: 0, review_due } }] })
    : tool === 'commit' ? value({ commit_id: 'c1', head: 8, sent: Object.keys(args) })
    : value({ error: detail, status: 400, code: 'invalid_sql' }, true));
  try {
    assert.deepEqual(ok(await hub.run(['discover'])).circles[0].review_due, review_due);
    assert.deepEqual(ok(await hub.run(['discover', 'c'])).review_due, review_due);
    review_due = null;
    assert.equal('review_due' in ok(await hub.run(['discover', 'c'])), false);
    assert.equal(failed(await hub.run(['query', 'c', 'SELECT missing']), 1, 'invalid_sql').message, detail);
    const claim = ['commit', 'c', '--sql', 'UPDATE t SET a=1', '--no-head-check'];
    assert.ok(!ok(await hub.run(claim)).sent.includes('expected_head'));
    assert.match(failed(await hub.run([...claim, '--expected-head', '7']), 2, 'usage').message, /either/);
  } finally {
    await hub.close();
  }
});

test('ctx report terminates within 1,024 bytes with heavily escaped next flags and accepts uppercase --expected-head NULL', async () => {
  // A --token-file path <= 100 bytes raw can expand to six times its size once JSON-escaped (\u0001 = 6 bytes).
  // Use a malformed token so credentials() puts --token-file into `next` via again('doctor').
  const { home } = newHome();
  const relWeirdPath = './' + '\x01'.repeat(40);
  writeFileSync(join(home, relWeirdPath), 'bad\ntoken');
  const escaped = await run(['doctor', '--token-file', relWeirdPath], { home, cwd: home });
  assert.equal(escaped.code, 5);
  assert.ok(Buffer.byteLength(escaped.stderr.trim()) <= 1024, 'error line stays within 1,024 bytes: ' + escaped.stderr);
  const parsed = JSON.parse(escaped.stderr.trim());
  assert.equal(parsed.code, 'invalid_token_format');
  assert.equal(parsed.next, 'ctx help');

  // --expected-head NULL (uppercase) sends JSON null, matching the case-insensitive validator.
  const hub = await mockHub((tool, args) => {
    if (tool === 'commit') {
      assert.strictEqual(args.expected_head, null);
      return value({ commit_id: 'c1', head: 1 });
    }
    return value({});
  });
  try {
    const out = ok(await hub.run(['commit', 'family', '--sql', 'SELECT 1', '--expected-head', 'NULL']));
    assert.equal(out.head, 1);
  } finally {
    await hub.close();
  }
});

test('ctx redacts custom and rotated tokens in error codes/messages, enforces 1,024-byte cap on control-char codes, and hardens CLI parsing', async () => {
  // 1. Hostile hub echoing a custom non-sc_ bearer token and control chars inside HTTP error code/body.
  const secretToken = 'custom-secret-value-98765';
  const rotatedToken = 'rotated-secret-value-54321';
  const { home, dir } = newHome({ 'team.token': secretToken + '\n' });
  let mode: 'echo' | 'control' | 'rotate_echo' = 'echo';
  let hits = 0;
  const hostile = createServer(async (req, res) => {
    for await (const _ of req) {}
    hits++;
    if (mode === 'echo') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'denied ' + secretToken, code: 'err_' + secretToken }));
      return;
    }
    if (mode === 'control') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad', code: '\x01'.repeat(40) }));
      return;
    }
    if (hits === 1) {
      writeFileSync(join(dir, 'team.token'), rotatedToken + '\n', { mode: 0o600 });
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'expired' }));
      return;
    }
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'echoed ' + rotatedToken + ' and ' + secretToken, code: 'c_' + rotatedToken }));
  });
  await new Promise<void>((done) => hostile.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (hostile.address() as { port: number }).port;
  try {
    const echoRes = await run(['discover'], { home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' } });
    const echoErr = failed(echoRes, 5);
    assert.ok(!echoRes.stderr.includes(secretToken), 'stderr must not leak custom token in code or message: ' + echoRes.stderr);
    assert.match(echoErr.code, /\[redacted\]/);

    mode = 'control';
    const ctrlRes = await run(['discover'], { home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' } });
    const ctrlErr = failed(ctrlRes, 1, 'failed');
    assert.ok(Buffer.byteLength(ctrlRes.stderr) <= 1024, ctrlRes.stderr);
    assert.equal(ctrlErr.code, 'failed');

    mode = 'rotate_echo';
    hits = 0;
    const rotRes = await run(['discover'], { home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' } });
    failed(rotRes, 5);
    assert.ok(!rotRes.stderr.includes(rotatedToken), 'stderr must not leak 401-reloaded token: ' + rotRes.stderr);
    assert.ok(!rotRes.stderr.includes(secretToken), 'stderr must not leak pre-reload token: ' + rotRes.stderr);
  } finally {
    await new Promise<void>((done) => { hostile.close(() => done()); hostile.closeAllConnections(); });
  }

  // 2. --output before sync works, --output --dry-run does not swallow --dry-run, and >MAX_SAFE_INTEGER --expected-head exits 2.
  const hub = await mockHub(() => value({}));
  try {
    const overflow = failed(await hub.run(['commit', 'family', '--sql', 'SELECT 1', '--expected-head', '99999999999999999999']), 2, 'usage');
    assert.match(overflow.message, /--expected-head/);
    const swallow = failed(await hub.run(['commit', 'family', '--sql', 'SELECT 1', '--expected-head', '1', '--output', '--dry-run']), 2, 'usage');
    assert.match(swallow.message, /Missing value for --output/);
    const beforeSync = failed(await hub.run(['--output', './out-dir', 'sync', 'export']), 2, 'usage');
    assert.match(beforeSync.message, /--circle and --namespace/);
    assert.equal(hub.headers.length, 0);
  } finally {
    await hub.close();
  }

  // 3. createClient recovers after a transient initialize failure and safely handles null/plain-text isError replies.
  let initAttempts = 0;
  const mockClient = createClient({
    url: 'http://hub.test/mcp',
    source: { value: 'custom-client-secret-42', source: 'test' },
    fetchImpl: (async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.method === 'initialize') {
        initAttempts++;
        if (initAttempts === 1) throw new Error('connect failed custom-client-secret-42');
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25' } }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.params?.name === 'null_err') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { isError: true, structuredContent: null } }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'boom custom-client-secret-42' }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  await assert.rejects(() => mockClient.call('discover', {}), (err: unknown) => {
    assert.ok(err instanceof Error && !err.message.includes('custom-client-secret-42'));
    return true;
  });
  await assert.rejects(() => mockClient.call('null_err', {}), (err: unknown) => {
    assert.ok(err instanceof McpError);
    assert.deepEqual(err.details, {});
    assert.equal(err.message, 'MCP tool failed');
    return true;
  });
  await assert.rejects(() => mockClient.call('plain_err', {}), (err: unknown) => {
    assert.ok(err instanceof McpError);
    assert.equal(err.message, 'boom [redacted]');
    assert.deepEqual(err.details, {});
    return true;
  });
  assert.equal(initAttempts, 2, 'client retried initialize after transient error');
});

test('F1: ctx and createClient recursively redact rotated tokens echoed in details.head and nested isError fields, coerce retryable, and block redirects', { timeout: 30_000 }, async () => {
  // Initial token is a prefix of the rotated token to also exercise longest-first redaction.
  const initialToken = 'custom-tok-4444';
  const rotatedToken = 'custom-tok-4444-rotated-9999';
  const { home, dir } = newHome({ 'team.token': initialToken + '\n' });
  let mode: 'rotate_head_echo' | 'empty_auth_code' | 'redirect' = 'rotate_head_echo';
  let redirectFollowed = false;
  let mcpHits = 0;
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    if (req.url === '/elsewhere') {
      redirectFollowed = true;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (mode === 'redirect') {
      res.writeHead(302, { location: '/elsewhere' }).end();
      return;
    }
    if (mode === 'empty_auth_code' && req.url === '/api/me') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'denied ' + initialToken, code: '' }));
      return;
    }
    const { id, method } = JSON.parse(text);
    mcpHits++;
    if (mcpHits === 1) {
      writeFileSync(join(dir, 'team.token'), rotatedToken + '\n', { mode: 0o600 });
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'expired' }));
      return;
    }
    if (method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's-rot' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25' } }));
      return;
    }
    if (method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        structuredContent: {
          status: 409,
          code: 'head_conflict',
          error: 'Head changed',
          head: rotatedToken,
          retryable: 'huge-' + 'x'.repeat(400),
          nested: { [rotatedToken]: [initialToken, rotatedToken] },
        },
      },
    }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  try {
    // 1. CLI end-to-end: rotated token echoed in details.head must never leak to stderr, and huge non-bool retryable stays boolean & <= 1,024 bytes.
    const rotRes = await run(['commit', 'family', '--sql', 'SELECT 1', '--expected-head', '1'], {
      home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' },
    });
    const rotErr = failed(rotRes, 4, 'head_conflict');
    assert.equal(rotErr.retryable, false);
    assert.match(rotErr.message, /Current head: \[redacted\]/);
    assert.ok(!rotRes.stderr.includes(rotatedToken), 'stderr leaked rotated token: ' + rotRes.stderr);
    assert.ok(!rotRes.stderr.includes(initialToken), 'stderr leaked initial token: ' + rotRes.stderr);
    assert.ok(!rotRes.stderr.includes('-rotated-9999'), 'stderr partially leaked longer rotated token: ' + rotRes.stderr);

    // 2. doctor with empty auth code preserves "auth" code rather than falling back to "failed".
    mode = 'empty_auth_code';
    writeFileSync(join(dir, 'team.token'), initialToken + '\n', { mode: 0o600 });
    const docAuth = await run(['doctor'], { home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' } });
    failed(docAuth, 5, 'auth');
    assert.ok(!docAuth.stderr.includes(initialToken));

    // 3. doctor refuses 302 redirects without following them.
    mode = 'redirect';
    const docRedir = await run(['doctor'], { home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' } });
    failed(docRedir, 6, 'transport');
    assert.equal(redirectFollowed, false);

    // 4. --output as a missing-value neighbor is not swallowed by --message or --output.
    const msgSwallow = failed(await run(['commit', 'family', '--sql', 'SELECT 1', '--expected-head', '1', '--message', '--output'], {
      home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' },
    }), 2, 'usage');
    assert.match(msgSwallow.message, /Missing value for --message/);
    const outSwallow = failed(await run(['discover', '--output', '--output', 'json'], {
      home, env: { SHARED_CONTEXT_URL: url, SHARED_CONTEXT_WORKSPACE: 'team' },
    }), 2, 'usage');
    assert.match(outSwallow.message, /Missing value for --output/);
  } finally {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  }

  // 5. Direct createClient unit test: rotated token in structuredContent details (head, reason, nested keys/values) is recursively redacted,
  // non-numeric RPC error code is dropped, and non-object transport rejections produce TransportError instead of TypeError.
  const tokFile = join(dir, 'direct.token');
  writeFileSync(tokFile, initialToken + '\n', { mode: 0o600 });
  let step = 0;
  const direct = createClient({
    url: 'http://hub.test/mcp',
    source: { file: tokFile, source: '--token-file' },
    fetchImpl: (async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      step++;
      if (step === 1) {
        writeFileSync(tokFile, rotatedToken + '\n', { mode: 0o600 });
        return new Response(JSON.stringify({ error: 'expired' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      if (body.method === 'initialize')
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.params?.name === 'conflict') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            isError: true,
            structuredContent: {
              status: 409,
              code: 'c_' + rotatedToken,
              error: 'stale ' + initialToken,
              head: rotatedToken,
              reason: 'old ' + initialToken,
              nested: { [rotatedToken]: [{ [initialToken]: rotatedToken }] },
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.params?.name === 'rpc_bad_code') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: rotatedToken, message: 'bad ' + rotatedToken },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw null;
    }) as typeof fetch,
  });
  await assert.rejects(() => direct.call('conflict', {}), (err: unknown) => {
    assert.ok(err instanceof McpError);
    assert.equal(err.details.head, '[redacted]');
    assert.equal(err.details.reason, 'old [redacted]');
    assert.equal(err.details.code, 'c_[redacted]');
    assert.equal(err.message, 'stale [redacted]');
    const raw = JSON.stringify(err.details);
    assert.ok(!raw.includes(rotatedToken) && !raw.includes(initialToken) && !raw.includes('-rotated-9999'), raw);
    assert.deepEqual(err.details.nested, { '[redacted]': [{ '[redacted]': '[redacted]' }] });
    return true;
  });
  await assert.rejects(() => direct.call('rpc_bad_code', {}), (err: unknown) => {
    assert.ok(err instanceof McpError);
    assert.equal(err.details.rpc, undefined);
    assert.equal(err.message, 'bad [redacted]');
    return true;
  });
  await assert.rejects(() => direct.call('null_throw', {}), (err: unknown) => {
    assert.ok(err instanceof TransportError);
    return true;
  });
});

test('ctx discover keeps the caller identity and write limits and says when the hub omitted catalog details', { timeout: 30_000 }, async () => {
  let write_circle_ids: string[] | null = ['circle-1'];
  let covers_new_circles = false;
  let hint: string | undefined = 'Catalog details omitted. Request fewer tables.';
  const hub = await mockHub((_, args) => value({
    circles: args.circle ? [{ workspace_slug: 'w', slug: 'c', head: 1, permissions: { write: true }, tables: [{ name: 't', kind: 'table', approx_rows: 0, defaults: {}, constraints: [] }], tables_total: 1 }] : [],
    caller: { token_id: 'token-1', label: 'Bot', scopes: ['read'], expires_at: null, reach: { workspace: 'w' }, covers_new_circles, write_circle_ids }, hint,
  }));
  try {
    const caller = { token_id: 'token-1', label: 'Bot', scopes: ['read'], reach: { workspace: 'w' }, covers_new_circles };
    assert.deepEqual(ok(await hub.run(['discover'])).caller, { ...caller, write_circle_ids });
    assert.match((await hub.run(['discover', '--text'])).stdout, /^# caller: .*"token_id":"token-1".*"write_circle_ids":\["circle-1"\]/m);
    write_circle_ids = []; // No circle writes at all, so it must not look unrestricted.
    assert.deepEqual(ok(await hub.run(['discover'])).caller, { ...caller, write_circle_ids });
    write_circle_ids = null;
    covers_new_circles = true;
    assert.deepEqual(ok(await hub.run(['discover'])).caller, { ...caller, covers_new_circles });
    const omitted = ok(await hub.run(['discover', 'c']));
    assert.match(omitted.hint, /^Catalog details omitted.*ctx call discover/);
    assert.deepEqual(omitted.tables, [{ name: 't', rows: 0 }]);
    hint = undefined;
    assert.ok(!('hint' in ok(await hub.run(['discover', 'c']))));
  } finally {
    await hub.close();
  }
});

test('Pass 6 CLI hardening: non-advancing discover pagination terminates, error.next redacts secrets, isWrite scopes read actions, and CRLF SQL strips CR from default message', { timeout: 30_000 }, async () => {
  // 1. isWrite scopes readActions to known tools so unknown tools and commit with action:'list' count as writes.
  assert.equal(isWrite('unknown_tool', { action: 'list' }), true);
  assert.equal(isWrite('commit', { action: 'list', sql: 'SELECT 1' }), true);
  assert.equal(isWrite('commit', { dry_run: true, sql: 'SELECT 1' }), false);
  assert.equal(isWrite('webhooks', { action: 'list' }), false);
  assert.equal(isWrite('files', { action: 'versions' }), false);
  assert.equal(isWrite('history', { action: 'log' }), false);
  assert.equal(isWrite('files', { action: 'delete' }), true);

  // 2. discover --all terminates even if the hub returns a non-advancing tables_next_offset.
  let discoverHits = 0;
  let lastCommitMessage = '';
  const hub = await mockHub((name, args) => {
    if (name === 'discover') {
      discoverHits++;
      return value({
        circles: [{
          workspace_slug: 'w', slug: 'c', description: '', head: 1, allow_agent_ddl: true,
          permissions: { write: true }, tables: [], tables_total: 5,
          tables_next_offset: args.tables_offset ?? 0, // stalls at current offset
        }],
      });
    }
    if (name === 'commit') {
      lastCommitMessage = String(args.message ?? '');
      return value({ commit_id: 'c1', head: 2 });
    }
    return value({ error: 'Not found', status: 404 }, true);
  });
  try {
    const stalled = ok(await hub.run(['discover', 'c', '--all']));
    assert.equal(discoverHits, 1, 'discover --all must stop when tables_next_offset does not advance');
    assert.deepEqual(stalled.tables, []);

    // 3. CRLF SQL strips \r from default auto-derived commit message.
    ok(await hub.run(['commit', 'c', '-', '--expected-head', '1'], { stdin: 'INSERT INTO t VALUES (1)\r\nINSERT INTO t VALUES (2)\r\n' }));
    assert.equal(lastCommitMessage, 'ctx commit: INSERT INTO t VALUES (1)');
    assert.ok(!lastCommitMessage.includes('\r'));

    // 4. Secrets passed in circle / CLI args are redacted in stderr error.next as well as message.
    const fakeHubTok = 'sc_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9r';
    const leaked = await hub.run(['query', fakeHubTok, 'SELECT 1']);
    const err = failed(leaked, 3, 'not_found');
    assert.ok(!leaked.stderr.includes(fakeHubTok), 'stderr must not leak hub token in next: ' + leaked.stderr);
    assert.ok(!err.next.includes(fakeHubTok));
  } finally {
    await hub.close();
  }
});

test('Pass 7 CLI hardening: prototype-named flag values work, credential URLs fail eagerly without leaking, and stdin is bounded', { timeout: 30_000 }, async () => {
  let lastMessage = '';
  const hub = await mockHub((name, args) => {
    if (name === 'commit') {
      lastMessage = String(args.message ?? '');
      return value({ commit_id: 'c1', head: 2 });
    }
    return value({ rows: [] });
  });
  try {
    // 1. Prototype property names (toString, constructor, valueOf) are accepted as ordinary flag values.
    ok(await hub.run(['commit', 'c', '--message', 'toString', '--sql', 'INSERT INTO t VALUES (1)', '--expected-head', '1']));
    assert.equal(lastMessage, 'toString');
    ok(await hub.run(['commit', 'c', '-m', 'constructor', '--sql', 'INSERT INTO t VALUES (1)', '--expected-head', '1']));
    assert.equal(lastMessage, 'constructor');

    // 2. Credential-bearing --url fails eagerly in parse() (including non-HTTP(S) and malformed URLs)
    // and never leaks the credentials into error.message or error.next.
    for (const credUrl of [
      'https://alice:hunter2secret@hub.test/mcp',
      'ftp://alice:hunter2secret@hub.test/mcp',
      'https://alice:hunter2secret@bad:99999/mcp',
      'https:/alice:hunter2secret@bad host/mcp',
    ]) {
      const badUrl = await run(['commit', 'c', '--sql', 'SELECT 1', '--url', credUrl]);
      const err = failed(badUrl, 2, 'usage');
      assert.match(err.message, /Invalid MCP URL/);
      assert.ok(!badUrl.stderr.includes('hunter2secret'), 'stderr leaked URL credentials: ' + badUrl.stderr);
      assert.ok(!badUrl.stderr.includes('alice'), 'stderr leaked URL username: ' + badUrl.stderr);
    }

    // 3. Stdin larger than 4 MiB exits 2 without buffering unboundedly or hitting the hub.
    const bigStdin = 'a'.repeat(4 * 1024 * 1024 + 1024);
    const over = await hub.run(['commit', 'c', '-', '--expected-head', '1'], { stdin: bigStdin });
    failed(over, 2, 'usage');
    assert.match(over.stderr, /stdin exceeds 4 MiB/);
  } finally {
    await hub.close();
  }
});

test('ctx rejects oversized SQL and encoded request bytes before initialization or key lookup', async () => {
  const hub = await mockHub(() => value({}));
  try {
    const sql = 'x'.repeat(250_001);
    for (const args of [['query', 'c', '-'], ['commit', 'c', '--expected-head', '1', '--key', 'k', '-']]) {
      const error = failed(await hub.run(args, { stdin: sql }), 2);
      assert.equal(error.write_sent, false);
      assert.match(error.message, /250,000/);
    }
    const call = ['call', 'commit', '--json-body', '-'];
    const oversized = failed(await hub.run(call, { stdin: JSON.stringify({ params: ['é'.repeat(524_288)] }) }), 2);
    assert.match(oversized.message, /1 MiB/);
    assert.equal(oversized.write_sent, false);
    assert.deepEqual(hub.methods, []);
    ok(await hub.run(call, { stdin: JSON.stringify({ sql: sql.slice(1) }) }));
    assert.equal(hub.calls.length, 1);
  } finally {
    await hub.close();
  }
});
