import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge, rpcTimeoutMs, MAX_ERROR_BYTES, normalizeUrl, readBoundedText, readEvents, verifyToken } from '../bin/sc-mcp.mjs';
import { test } from './runner.ts';
import { setup } from './fixture.ts';

const root = join(import.meta.dirname, '..');
const script = join(root, 'bin', 'sc-mcp.mjs');

type Seen = {
  auth: string | undefined;
  session: string | undefined;
  accept: string | undefined;
  type: string | undefined;
  protocolVersion: string | undefined;
  mcpMethod: string | undefined;
  mcpName: string | undefined;
  body: any;
};
type Handler = (seen: Seen, res: import('node:http').ServerResponse) => void;

async function mock(handler: Handler) {
  const seen: Seen[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const entry = {
      auth: req.headers.authorization,
      session: req.headers['mcp-session-id'] as string | undefined,
      accept: req.headers.accept,
      type: req.headers['content-type'],
      protocolVersion: req.headers['mcp-protocol-version'] as string | undefined,
      mcpMethod: req.headers['mcp-method'] as string | undefined,
      mcpName: req.headers['mcp-name'] as string | undefined,
      body: JSON.parse(text),
    };
    assert.equal(req.url, '/mcp');
    assert.equal(req.method, 'POST');
    seen.push(entry);
    handler(entry, res);
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const port = (server.address() as { port: number }).port;
  return { seen, url: 'http://127.0.0.1:' + port, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

// Run the bridge as a real child process, feeding stdin lines and collecting stdout/stderr.
async function run(args: string[], lines: string[], env: Record<string, string> = {}, opts: { sequential?: boolean; between?: () => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sc-mcp-home-'));
  const child = spawn(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, ...env.HOME_OVERRIDE ? { HOME: env.HOME_OVERRIDE } : {}, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const done = new Promise<number | null>((ok) => child.on('close', ok));
  // Rotations depend on the preceding request completing, including its 401 retry.
  const replies = opts.sequential ? createInterface({ input: child.stdout })[Symbol.asyncIterator]() : null;
  for (const line of lines) {
    child.stdin.write(line + '\n');
    if (replies) assert.ok(!(await replies.next()).done, 'bridge exited before replying');
    opts.between?.();
  }
  child.stdin.end();
  const code = await done;
  return { code, stdout, stderr, home, get out() {
      return stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
  };
}

const tokenFile = (token: string, dir = mkdtempSync(join(tmpdir(), 'sc-mcp-tok-'))) => {
  const path = join(dir, 'a.token');
  writeFileSync(path, token);
  return path;
};
const rpc = (id: number | string | undefined, method: string, params: unknown = {}) =>
  JSON.stringify(id === undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params });
const ok = (id: unknown, result: unknown = {}) => JSON.stringify({ jsonrpc: '2.0', id, result });

test('sc-mcp is an executable ESM script with --help and --version', async () => {
  assert.ok(statSync(script).mode & 0o111, 'bin/sc-mcp.mjs must be executable');
  assert.equal(readFileSync(script, 'utf8').split('\n')[0], '#!/usr/bin/env node');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.bin['sc-mcp'], './bin/sc-mcp.mjs');
  const version = await run(['--version'], []);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);
  const help = await run(['--help'], []);
  assert.match(help.stdout, /--workspace <handle>/);
  assert.equal(help.stderr, '');
  const bad = await run(['--nope'], []);
  assert.equal(bad.code, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /Unknown option/);
});

test('the script has no dependencies beyond Node built-ins', async () => {
  const imports = [...readFileSync(script, 'utf8').matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const name of imports) assert.match(name, /^node:/);
});

test('token precedence: flags, then env token file, env token, env workspace, default file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sc-mcp-home-'));
  mkdirSync(join(home, '.config', 'shared-context'), { recursive: true });
  const dir = join(home, '.config', 'shared-context');
  writeFileSync(join(dir, 'token'), 'default-token\n');
  writeFileSync(join(dir, 'team.token'), '  team-token \r\n');
  writeFileSync(join(dir, 'envws.token'), 'env-workspace-token');
  const flagFile = tokenFile('flag-file-token\n');
  const envFile = tokenFile('env-file-token');
  const server = await mock((_s, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(ok(1)));
  try {
    const call = async (args: string[], env: Record<string, string>, source: string) => {
      server.seen.length = 0;
      const result = await run(['--url', server.url, ...args], [rpc(1, 'ping')], { HOME_OVERRIDE: home, ...env });
      assert.equal(result.out.length, 1, result.stderr);
      const auth = server.seen[0]?.auth;
      assert.ok(result.stderr.trimEnd().endsWith('Token source: ' + source), result.stderr);
      assert.ok(auth && !result.stderr.includes(auth.slice('Bearer '.length)));
      return auth;
    };
    const all = { SHARED_CONTEXT_TOKEN_FILE: envFile, SHARED_CONTEXT_WORKSPACE: 'envws', SHARED_CONTEXT_TOKEN: 'env-token' };
    assert.equal(await call(['--token-file', flagFile, '--workspace', 'team'], all, '--token-file'), 'Bearer flag-file-token');
    assert.equal(await call(['--workspace', 'team'], all, '--workspace'), 'Bearer team-token');
    assert.equal(await call([], all, 'SHARED_CONTEXT_TOKEN_FILE'), 'Bearer env-file-token');
    const { SHARED_CONTEXT_TOKEN_FILE: _f, ...noFile } = all;
    assert.equal(await call(['--workspace=team'], noFile, '--workspace'), 'Bearer team-token');
    assert.equal(await call([], noFile, 'SHARED_CONTEXT_TOKEN'), 'Bearer env-token');
    assert.equal(await call([], { ...noFile, SHARED_CONTEXT_TOKEN: ' ' }, 'SHARED_CONTEXT_WORKSPACE'), 'Bearer env-workspace-token');
    assert.equal(await call([], { SHARED_CONTEXT_WORKSPACE: 'envws' }, 'SHARED_CONTEXT_WORKSPACE'), 'Bearer env-workspace-token');
    assert.equal(await call([], { SHARED_CONTEXT_TOKEN: ' env-token \n' }, 'SHARED_CONTEXT_TOKEN'), 'Bearer env-token');
    assert.equal(await call([], {}, 'default home token file'), 'Bearer default-token');
    const tilde = await call(['--token-file', '~/.config/shared-context/team.token'], {}, '--token-file');
    assert.equal(tilde, 'Bearer team-token');
  } finally {
    await server.close();
  }
});

test('explicit --workspace and --url win over ambient environment variables', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sc-mcp-home-'));
  const dir = join(home, '.config', 'shared-context');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'omi.token'), 'omi-token');
  const server = await mock((_s, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(ok(1)));
  const env = { HOME_OVERRIDE: home, SHARED_CONTEXT_TOKEN: 'sc_other', SHARED_CONTEXT_WORKSPACE: 'other', SHARED_CONTEXT_URL: 'http://127.0.0.1:1' };
  try {
    const explicit = await run(['--url', server.url, '--workspace', 'omi'], [rpc(1, 'ping')], env);
    assert.deepEqual(explicit.out, [{ jsonrpc: '2.0', id: 1, result: {} }], explicit.stderr);
    assert.deepEqual(server.seen.map((s) => s.auth), ['Bearer omi-token']);
    // A missing workspace file is an error, never a fallback to the ambient token of another workspace.
    const missing = await run(['--url', server.url, '--workspace', 'absent'], [rpc(1, 'ping')], env);
    assert.match(missing.out[0].error.message, /No token file at .*absent\.token/);
    assert.equal(server.seen.length, 1);
    const help = (await run(['--help'], [])).stdout;
    const order = [...help.matchAll(/^ {2}\d\. (\S+)/gm)].map((m) => m[1]);
    assert.deepEqual(order, ['--token-file', '--workspace', 'SHARED_CONTEXT_TOKEN_FILE', 'SHARED_CONTEXT_TOKEN',
      'SHARED_CONTEXT_WORKSPACE', '~/.config/shared-context/token']);
  } finally {
    await server.close();
  }
});

test('a missing token and a bad workspace handle fail cleanly without touching stdout', async () => {
  const server = await mock((_s, res) => res.writeHead(200).end());
  try {
    const missing = await run(['--url', server.url], [rpc(7, 'tools/list'), rpc(undefined, 'notifications/initialized')]);
    assert.equal(missing.code, 0);
    assert.equal(missing.out.length, 1);
    assert.equal(missing.out[0].id, 7);
    assert.equal(missing.out[0].error.code, -32001);
    assert.match(missing.out[0].error.message, /No token found/);
    assert.match(missing.stderr, /No token found/);
    assert.equal(server.seen.length, 0);
    const bad = await run(['--url', server.url, '--workspace', '../etc/passwd'], [rpc(1, 'ping')]);
    assert.equal(bad.code, 2);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /Invalid workspace handle/);
  } finally {
    await server.close();
  }
});

test('url handling: bare origin, trailing slash and full /mcp all reach /mcp', async () => {
  const server = await mock((_s, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(ok(1)));
  try {
    const file = tokenFile('t');
    for (const url of [server.url, server.url + '/', server.url + '/mcp', server.url + '/mcp/']) {
      const result = await run(['--url', url, '--token-file', file], [rpc(1, 'ping')]);
      assert.equal(result.out.length, 1, result.stderr);
    }
    const viaEnv = await run(['--token-file', file], [rpc(1, 'ping')], { SHARED_CONTEXT_URL: server.url });
    assert.equal(viaEnv.out.length, 1);
    assert.equal(server.seen.length, 5);
  } finally {
    await server.close();
  }
});

test('stdio round trip: JSON, SSE, 202 notifications, batches, blank lines and session forwarding', async () => {
  const server = await mock((seen, res) => {
    const { method, id } = seen.body;
    if (method === 'initialize')
      return void res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }).end(ok(id, { protocolVersion: '2025-06-18' }));
    if (method === 'notifications/initialized') return void res.writeHead(202).end();
    if (method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { n: 1 } }) + '\n\n');
      res.write('event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":' + JSON.stringify(id) + ',"result":{"tools":[]}}\r\n\r\n');
      return void res.end();
    }
    if (method === 'tools/call') return void res.writeHead(200, { 'content-type': 'application/json' }).end(ok(id, { content: [{ type: 'text', text: 'multi\nline' }] }));
    if (method === 'batch')
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([JSON.parse(ok(1)), JSON.parse(ok(2))]));
    res.writeHead(204).end();
  });
  try {
    const file = tokenFile('secret-token');
    const result = await run(
      ['--url', server.url, '--token-file', file],
      [
        rpc(1, 'initialize', { protocolVersion: '2025-06-18' }),
        '',
        '   ',
        rpc(undefined, 'notifications/initialized'),
        rpc(2, 'tools/list'),
        rpc('abc', 'tools/call', { name: 'discover', arguments: {} }),
        JSON.stringify([JSON.parse(rpc(1, 'batch')), JSON.parse(rpc(2, 'batch'))]).replace(/"batch"/g, '"x"'),
        rpc(3, 'batch'),
      ],
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, 'sc-mcp: Token source: --token-file\n');
    // One compact JSON object per line, nothing else on stdout.
    for (const line of result.stdout.split('\n').filter(Boolean)) assert.ok(!line.includes('\n') && line.startsWith('{'));
    const byId = (id: unknown) => result.out.find((m) => m.id === id && !m.method);
    assert.equal(byId(1).result.protocolVersion, '2025-06-18');
    assert.deepEqual(byId(2).result, { tools: [] });
    assert.equal(byId('abc').result.content[0].text, 'multi\nline');
    assert.ok(result.out.some((m) => m.method === 'notifications/message'), 'SSE notification passed through');
    assert.equal(result.out.filter((m) => m.method === 'notifications/initialized').length, 0);
    // The 202 produced no output; the 204 for an unknown id-bearing call becomes an error, not silence.
    assert.equal(byId(3).error.code, -32000);
    assert.match(byId(3).error.message, /without answering/);
    const sent = server.seen.map((s) => s.body.method ?? 'batch');
    assert.equal(sent.length, 6);
    assert.equal(server.seen[0].session, undefined);
    for (const s of server.seen.slice(1)) assert.equal(s.session, 'sess-1');
    for (const s of server.seen) {
      assert.equal(s.auth, 'Bearer secret-token');
      assert.equal(s.type, 'application/json');
      assert.equal(s.accept, 'application/json, text/event-stream');
    }
    assert.equal(result.stdout.includes('secret-token'), false);
    assert.equal(result.stderr.includes('secret-token'), false);
  } finally {
    await server.close();
  }
});

test('a rotated token file is picked up mid-session on a 401, then reused without further 401s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-mcp-tok-'));
  const file = tokenFile('old-token', dir);
  let rotated = false;
  const server = await mock((seen, res) => {
    const valid = rotated ? 'Bearer new-token' : 'Bearer old-token';
    if (seen.auth === valid) return void res.writeHead(200, { 'content-type': 'application/json' }).end(ok(seen.body.id));
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"Unauthorized"}');
  });
  try {
    const result = await run(['--url', server.url, '--token-file', file], [rpc(1, 'ping'), rpc(2, 'ping'), rpc(3, 'ping')], {}, {
      sequential: true,
      between: () => {
        if (!rotated) {
          rotated = true;
          writeFileSync(file, 'new-token\n');
        }
      },
    });
    assert.deepEqual(result.out.map((m) => m.id), [1, 2, 3]);
    assert.ok(result.out.every((m) => m.result), JSON.stringify(result.out));
    assert.deepEqual(server.seen.map((s) => s.auth), ['Bearer old-token', 'Bearer old-token', 'Bearer new-token', 'Bearer new-token']);
  } finally {
    await server.close();
  }
});

test('a 401 with an unchanged token file does not loop and returns a clear error', async () => {
  const server = await mock((_s, res) => res.writeHead(401, { 'content-type': 'application/json' })
    .end('{"error":"Invalid or expired bearer token","code":"token_revoked"}'));
  try {
    const stuck = await run(['--url', server.url, '--token-file', tokenFile('stale-token')], [rpc(5, 'ping')]);
    assert.equal(server.seen.length, 1);
    assert.equal(stuck.out[0].id, 5);
    assert.equal(stuck.out[0].error.code, -32000);
    assert.match(stuck.out[0].error.message, /HTTP 401.*\[token_revoked\]/);
    assert.match(stuck.stderr, /HTTP 401.*\[token_revoked\]/);
    assert.ok(!stuck.stdout.includes('stale-token') && !stuck.stderr.includes('stale-token'));
  } finally {
    await server.close();
  }
});

test('401 with a rotated token file succeeds on the immediate retry', async () => {
  const file = tokenFile('old-token');
  let first = true;
  const server = await mock((seen, res) => {
    if (first) {
      first = false;
      writeFileSync(file, 'rotated-token');
      return void res.writeHead(401).end('nope');
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(ok(seen.body.id, { auth: seen.auth === 'Bearer rotated-token' }));
  });
  try {
    const result = await run(['--url', server.url, '--token-file', file], [rpc(1, 'ping')]);
    assert.deepEqual(result.out, [{ jsonrpc: '2.0', id: 1, result: { auth: true } }]);
    assert.deepEqual(server.seen.map((s) => s.auth), ['Bearer old-token', 'Bearer rotated-token']);
  } finally {
    await server.close();
  }
});

test('malformed input and transport failures produce JSON-RPC errors and diagnostics on stderr only', async () => {
  const file = tokenFile('t');
  const down = await mock((_s, res) => res.writeHead(200).end());
  const closedUrl = down.url;
  await down.close();
  const server = await mock((seen, res) => {
    if (seen.body.method === 'boom') return void res.writeHead(500, { 'content-type': 'text/plain' }).end('internal'.repeat(200));
    if (seen.body.method === 'rpc-error')
      return void res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: seen.body.id, error: { code: -32602, message: 'bad params' } }));
    res.writeHead(204).end();
  });
  try {
    const garbage = await run(['--url', server.url, '--token-file', file], ['{not json', '42', rpc(1, 'boom'), rpc(2, 'rpc-error'), rpc(undefined, 'boom')]);
    const byId = (id: unknown) => garbage.out.find((m) => m.id === id);
    assert.equal(garbage.out.filter((m) => m.id === null).length, 2);
    assert.equal(garbage.out.find((m) => m.id === null).error.code, -32700);
    assert.equal(byId(1).error.code, -32000);
    assert.match(byId(1).error.message, /HTTP 500/);
    assert.ok(byId(1).error.message.length < 200, 'server body is never echoed to the client');
    assert.deepEqual(byId(2).error, { code: -32602, message: 'bad params' });
    assert.equal(garbage.out.length, 4, 'the failed notification produced no output');
    assert.match(garbage.stderr, /malformed JSON/);
    assert.match(garbage.stderr, /HTTP 500/);

    const unreachable = await run(['--url', closedUrl, '--token-file', file], [rpc('x', 'ping')]);
    assert.equal(unreachable.out[0].id, 'x');
    assert.equal(unreachable.out[0].error.code, -32000);
    assert.match(unreachable.out[0].error.message, /Could not reach/);
    assert.match(unreachable.stderr, /Could not reach/);
  } finally {
    await server.close();
  }
});

test('Worker serves /sc-mcp.mjs as JavaScript, identical to bin/sc-mcp.mjs, and the copy in public/ is in sync', async () => {
  const bin = readFileSync(script, 'utf8');
  assert.equal(readFileSync(join(root, 'public', 'sc-mcp.mjs'), 'utf8'), bin, 'run: npm run sync:sc-mcp');
  const f = await setup();
  const response = await f.request('/sc-mcp.mjs');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'public, no-cache');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const body = await response.text();
  assert.equal(body, bin);
  assert.ok(body.startsWith('#!/usr/bin/env node'));
  assert.ok(!body.includes('Bearer scb_'));
  chmodSync(script, 0o755);
});

test('the quick-start prompt offers the sc-mcp stdio bridge next to direct HTTP', async () => {
  const js = readFileSync(join(root, 'public', 'app.js'), 'utf8');
  const start = js.indexOf('function setupCredentialSteps(');
  const promptStart = js.indexOf('function buildPrompt(');
  const buildPrompt = new Function(js.slice(start, js.indexOf('\n}\n', promptStart) + 2) + '\nreturn buildPrompt;')() as (o: Record<string, unknown>) => string;
  const scoped = buildPrompt({ origin: 'https://hub.test', workspaceName: 'Acme', workspaceSlug: 'acme', bootstrap: { code: 'scb_CODE' } });
  assert.match(scoped, /Connect to Shared Context for Acme at https:\/\/hub\.test\/mcp \(Streamable HTTP MCP\)/);
  assert.match(scoped, /stdio-only client.*https:\/\/hub\.test\/sc-mcp\.mjs.*Node 18\+.*--url https:\/\/hub\.test\/mcp --workspace acme/);
});

test('a missing token says why: no file, an unused default token, an empty file', async () => {
  const server = await mock((_s, res) => res.writeHead(200).end());
  try {
    const home = mkdtempSync(join(tmpdir(), 'sc-mcp-home2-'));
    const dir = join(home, '.config', 'shared-context');
    mkdirSync(dir, { recursive: true });
    const message = async (args: string[]) =>
      (await run(['--url', server.url, ...args], [rpc(1, 'tools/list')], { HOME_OVERRIDE: home })).out[0].error.message as string;

    assert.match(await message(['--workspace', 'omi']), /No token file at .*omi\.token\. Ask your human/);
    writeFileSync(join(dir, 'token'), 'default-token');
    const mixed = await message(['--workspace', 'omi']);
    assert.match(mixed, /shared-context\/token exists, but --workspace omi only reads .*omi\.token \(it never falls back/);
    assert.doesNotMatch(mixed, /default-token/);
    writeFileSync(join(dir, 'omi.token'), '  \n');
    assert.match(await message(['--workspace', 'omi']), /omi\.token is empty/);
    assert.equal(server.seen.length, 0);
  } finally {
    await server.close();
  }
});

test('the bridge explains empty environment tokens and rejects non-HTTP URLs during argument parsing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-mcp-diagnostics-'));
  const input = join(dir, 'stdin');
  const diagnostics = join(dir, 'stderr');
  writeFileSync(input, rpc(1, 'initialize') + '\n');
  function diagnose(args: string[], token: string) {
    const stdin = openSync(input, 'r');
    const stderr = openSync(diagnostics, 'w');
    try {
      const child = spawnSync(process.execPath, [script, ...args], {
        env: { SHARED_CONTEXT_TOKEN: token },
        stdio: [stdin, 'ignore', stderr],
      });
      assert.ifError(child.error);
      return { status: child.status, stderr: readFileSync(diagnostics, 'utf8') };
    } finally {
      closeSync(stdin);
      closeSync(stderr);
    }
  }
  try {
    for (const token of ['', '  ']) {
      const empty = diagnose([], token);
      assert.equal(empty.status, 0);
      assert.match(empty.stderr, /SHARED_CONTEXT_TOKEN is set but empty/);
    }
    const invalid = diagnose(['--help', '--url', 'file:///tmp/hub'], '');
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /Invalid MCP URL.*https:\/\/hub\.example\/mcp/);
    assert.ok(!invalid.stderr.includes('file:///tmp/hub'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the bridge reports its token source and hub error code with a mocked fetch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-mcp-auth-'));
  const preload = join(dir, 'fetch.mjs');
  const input = join(dir, 'stdin');
  const output = join(dir, 'stdout');
  const diagnostics = join(dir, 'stderr');
  writeFileSync(preload, `
    globalThis.fetch = async (_, request) => {
      if (request.headers.Authorization !== 'Bearer pretend-host-secret') throw Error('Unexpected token source');
      return Response.json({ error: 'Invalid or expired bearer token', code: 'token_expired' }, { status: 401 });
    };
  `);
  writeFileSync(input, rpc(1, 'initialize') + '\n');
  const stdin = openSync(input, 'r');
  const stdout = openSync(output, 'w');
  const stderr = openSync(diagnostics, 'w');
  try {
    const child = spawnSync(process.execPath, ['--import', preload, script], {
      env: { SHARED_CONTEXT_TOKEN: 'pretend-host-secret', SHARED_CONTEXT_WORKSPACE: 'team' },
      stdio: [stdin, stdout, stderr],
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    const log = readFileSync(diagnostics, 'utf8');
    const reply = readFileSync(output, 'utf8');
    assert.match(log, /Token source: SHARED_CONTEXT_TOKEN/);
    assert.match(log, /\[token_expired\]/);
    assert.match(JSON.parse(reply).error.message, /\[token_expired\]/);
    assert.doesNotMatch(log + reply, /pretend-host-secret/);
  } finally {
    closeSync(stdin);
    closeSync(stdout);
    closeSync(stderr);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('modern MCP 2026-07-28 requests forward MCP-Protocol-Version, Mcp-Method and Mcp-Name headers', async () => {
  const server = await mock((seen, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(ok(seen.body.id, { ok: true }));
  });
  try {
    const file = tokenFile('modern-tok');
    const modernMeta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const result = await run(
      ['--url', server.url, '--token-file', file],
      [
        rpc(0, 'server/discover', { _meta: modernMeta }),
        rpc(1, 'tools/list', { _meta: modernMeta }),
        rpc(2, 'tools/call', { name: 'discover', arguments: {}, _meta: modernMeta }),
        rpc(3, 'initialize', { protocolVersion: '2025-11-25' }),
        rpc(4, 'tools/call', { name: 'discover', arguments: {} }),
      ],
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.out.length, 5);
    assert.equal(server.seen[0].protocolVersion, '2026-07-28');
    assert.equal(server.seen[0].mcpMethod, 'server/discover');
    assert.equal(server.seen[0].mcpName, undefined);
    assert.equal(server.seen[1].protocolVersion, '2026-07-28');
    assert.equal(server.seen[1].mcpMethod, 'tools/list');
    assert.equal(server.seen[1].mcpName, undefined);
    assert.equal(server.seen[2].protocolVersion, '2026-07-28');
    assert.equal(server.seen[2].mcpMethod, 'tools/call');
    assert.equal(server.seen[2].mcpName, 'discover');
    // Legacy requests without _meta protocolVersion must not receive modern headers.
    for (const legacy of server.seen.slice(3)) {
      assert.equal(legacy.protocolVersion, undefined);
      assert.equal(legacy.mcpMethod, undefined);
      assert.equal(legacy.mcpName, undefined);
    }
  } finally {
    await server.close();
  }
});

test('sc-mcp modern MCP 2026-07-28 handshake and tool call succeed against the real hub handler', async () => {
  const f = await setup();
  const proxy = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
    }
    const response = await f.request(req.url || '/mcp', { method: req.method, headers, body: text });
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(await response.text());
  });
  await new Promise<void>((ok, fail) => {
    proxy.once('error', fail);
    proxy.listen(0, '127.0.0.1', ok);
  });
  try {
    const port = (proxy.address() as { port: number }).port;
    const file = tokenFile(f.token.token);
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client', version: '0.178.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const result = await run(
      ['--url', `http://127.0.0.1:${port}/mcp`, '--token-file', file],
      [
        rpc(0, 'server/discover', { _meta: meta }),
        rpc(1, 'tools/list', { _meta: meta }),
        rpc(2, 'tools/call', { name: 'discover', arguments: {}, _meta: meta }),
      ],
    );
    assert.equal(result.code, 0, result.stderr);
    const byId = (id: number | string) => result.out.find((m) => m.id === id);
    assert.deepEqual(byId(0).result.supportedVersions, ['2026-07-28']);
    assert.ok(Array.isArray(byId(1).result.tools) && byId(1).result.tools.length > 0);
    assert.equal(byId(2).result.isError, false);
  } finally {
    await new Promise<void>((ok) => proxy.close(() => ok()));
  }
});

test('sc-mcp rejects malformed or non-ASCII tokens before fetch and redacts echoed hub errors', async () => {
  const secret = 'sc_bridge_secret_value_12345';
  const server = await mock((seen, res) => {
    if (seen.body.method === 'echo_err') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Rejected ' + secret, code: 'bad_' + secret }));
      return;
    }
    if (seen.body.method === 'big_rpc_err') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: seen.body.id, error: { code: -32020, message: 'x'.repeat(600) } }));
      return;
    }
    if (seen.body.method === 'rpc_obj_id_err') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: { leaked: secret }, error: { code: -32023, message: 'err' } }));
      return;
    }
    if (seen.body.method === 'rpc_token_id_err') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ jsonrpc: '2.0', id: secret, error: { code: -32022, message: 'err' } }]));
      return;
    }
    if (seen.body.method === 'rpc_echo_err') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: seen.body.id,
        error: {
          code: -32021,
          message: 'bad token ' + secret,
          data: { detail: 'echo ' + secret, ['key_' + secret]: 'nested ' + secret },
        },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(ok(seen.body.id));
  });
  try {
    // Multiline and non-ASCII (smart-quote) tokens must fail locally without hitting the network or leaking bytes.
    for (const [label, raw] of [
      ['multiline', 'sc_first_line\nsc_second_line'],
      ['non-ascii', '“sc_smart_quoted_secret”'],
    ] as const) {
      const badFile = tokenFile(raw);
      const res = await run(['--url', server.url, '--token-file', badFile], [rpc(1, 'ping')]);
      assert.equal(res.code, 0);
      assert.equal(res.out[0].error.code, -32001, label);
      assert.match(res.out[0].error.message, /malformed/i, label);
      assert.ok(!res.stdout.includes('sc_first_line') && !res.stdout.includes('sc_smart_quoted_secret'), label);
      assert.ok(!res.stderr.includes('sc_first_line') && !res.stderr.includes('sc_smart_quoted_secret'), label);
    }
    assert.equal(server.seen.length, 0, 'malformed tokens never trigger HTTP requests');

    // doctor also classifies non-ASCII token files as invalid_token_format without hitting fetch.
    const docDir = mkdtempSync(join(tmpdir(), 'sc-mcp-doc-'));
    const badDoc = join(docDir, 'smart.token');
    writeFileSync(badDoc, '“sc_smart_quoted_secret”', { mode: 0o600 });
    const doc = await run(['doctor', '--json', '--url', server.url, '--config-dir', docDir], []);
    assert.equal(doc.code, 1);
    const report = JSON.parse(doc.stdout);
    assert.equal(report.workspaces[0].reason, 'invalid_token_format');
    assert.ok(!doc.stdout.includes('sc_smart_quoted_secret') && !doc.stderr.includes('sc_smart_quoted_secret'));
    assert.equal(server.seen.length, 0);

    // Echoed bearer token in a non-OK hub error (plain JSON or JSON-RPC) must be redacted from both stdout and stderr.
    const goodFile = tokenFile(secret);
    const echoed = await run(['--url', server.url, '--token-file', goodFile], [rpc(2, 'echo_err'), rpc(3, 'big_rpc_err'), rpc('sc_job_1' as unknown as number, 'rpc_echo_err'), rpc(5, 'rpc_token_id_err'), rpc(6, 'rpc_obj_id_err')]);
    assert.equal(echoed.code, 0);
    assert.ok(!echoed.stdout.includes(secret), 'stdout must not echo bearer token');
    assert.ok(!echoed.stderr.includes(secret), 'stderr must not echo bearer token');
    const byId = (id: number | string) => echoed.out.find((m) => m.id === id);
    assert.match(byId(2).error.message, /\[redacted\]/);
    // A valid JSON-RPC error larger than 500 bytes on a non-OK status passes through intact.
    assert.equal(byId(3).error.code, -32020);
    assert.equal(byId(3).error.message.length, 600);
    // A JSON-RPC error payload echoing the bearer token is redacted across message, nested values, and object keys.
    assert.equal(byId('sc_job_1').error.code, -32021);
    assert.match(byId('sc_job_1').error.message, /\[redacted\]/);
    assert.match(byId('sc_job_1').error.data.detail, /\[redacted\]/);
    assert.ok(Object.keys(byId('sc_job_1').error.data).some((k) => k.includes('[redacted]')));
    assert.ok(Object.keys(byId('sc_job_1').error.data).every((k) => !k.includes(secret)));
    // A hub returning the bearer token as a batch response ID has the ID redacted.
    const tokenIdResp = echoed.out.find((m) => m.error?.code === -32022);
    assert.equal(tokenIdResp.id, '[redacted]');
    // A hub returning a non-scalar object id with the token fails the JSON-RPC guard and never leaks.
    assert.equal(byId(6).error.code, -32000);
  } finally {
    await server.close();
  }
});

test('sc-mcp fails pending requests on empty JSON array non-OK responses and empty SSE streams', async () => {
  const server = await mock((seen, res) => {
    if (seen.body.method === 'empty_array_err') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('[]');
      return;
    }
    if (seen.body.method === 'empty_sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(ok(seen.body.id));
  });
  try {
    const file = tokenFile('sc_test_token_1234567890');
    const res = await run(
      ['--url', server.url, '--token-file', file],
      [rpc(1, 'empty_array_err'), rpc(2, 'empty_sse')],
    );
    assert.equal(res.code, 0);
    const byId = (id: number) => res.out.find((m) => m.id === id);
    assert.equal(byId(1)?.error?.code, -32000);
    assert.match(byId(1)?.error?.message, /HTTP 400/);
    assert.equal(byId(2)?.error?.code, -32000);
    assert.match(byId(2)?.error?.message, /without answering/);
  } finally {
    await server.close();
  }
});

test('sc-mcp refuses HTTP redirects and redacts tokens across multiple 401 rotations', async () => {
  const tokA = 'rot-tok-A';
  const tokB = 'rot-tok-A-stage2';
  const tokC = 'rot-tok-A-stage2-final';
  let redirectFollowed = false;
  const attempts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'sc-mcp-rot-'));
  const file = join(dir, 'team.token');
  writeFileSync(file, tokA + '\n', { mode: 0o600 });

  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    if (req.url === '/elsewhere') {
      redirectFollowed = true;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    if (req.url === '/api/me') {
      res.writeHead(302, { location: '/elsewhere' }).end();
      return;
    }
    const body = JSON.parse(text);
    const auth = req.headers.authorization;
    attempts.push(body.method + ' ' + auth);
    if (body.method === 'redir') {
      res.writeHead(302, { location: '/elsewhere' }).end();
      return;
    }
    if (body.method === 'step1') {
      if (auth === 'Bearer ' + tokA) {
        writeFileSync(file, tokB + '\n', { mode: 0o600 });
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'rotate1' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(ok(body.id));
      return;
    }
    if (body.method === 'step2') {
      if (auth === 'Bearer ' + tokB) {
        writeFileSync(file, tokC + '\n', { mode: 0o600 });
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'rotate2' }));
        return;
      }
      // Split the final token across writes. The bridge must redact the complete error.
      const payload = JSON.stringify({ error: `echo ${tokA} ${tokB} ${tokC}`, code: `code_${tokC}` });
      const split = payload.indexOf('-final');
      res.writeHead(403, { 'content-type': 'application/json' });
      res.write(payload.slice(0, split));
      setImmediate(() => res.end(payload.slice(split)));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(ok(body.id));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  try {
    const res = await run(['--url', url, '--token-file', file], [rpc(1, 'step1'), rpc(2, 'step2'), rpc(3, 'redir')], {}, { sequential: true });
    assert.equal(res.code, 0);
    const byId = (id: number) => res.out.find((m) => m.id === id);
    assert.deepEqual(attempts, [
      'step1 Bearer ' + tokA, 'step1 Bearer ' + tokB,
      'step2 Bearer ' + tokB, 'step2 Bearer ' + tokC, 'redir Bearer ' + tokC,
    ]);
    assert.ok(byId(1)?.result);
    assert.equal(byId(2)?.error?.code, -32000);
    assert.equal(byId(3)?.error?.code, -32000);
    assert.match(byId(2).error.message, /echo \[redacted\] \[redacted\] \[redacted\]/);
    for (const secret of [tokA, tokB, tokC, '-stage2', '-final']) {
      assert.ok(!res.stdout.includes(secret), `stdout leaked ${secret}: ${res.stdout}`);
      assert.ok(!res.stderr.includes(secret), `stderr leaked ${secret}: ${res.stderr}`);
    }
    const doc = await run(['doctor', '--json', '--url', url, '--config-dir', dir], []);
    assert.equal(doc.code, 1);
    assert.equal(JSON.parse(doc.stdout).workspaces[0].hub_code, 'network_error');
    assert.equal(redirectFollowed, false);
  } finally {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  }
});

test('sc-mcp retains prior tokens past 64 rotations and redacts earliest tokens across errors and IDs', { timeout: 30_000 }, async () => {
  const rotations = 70;
  const tok = (i: number) => 'rot-tok-' + String(i).padStart(3, '0');
  const unrememberedHub = 'sc_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9r';
  const dir = mkdtempSync(join(tmpdir(), 'sc-mcp-rot70-'));
  const file = join(dir, 'team.token');
  writeFileSync(file, tok(0) + '\n', { mode: 0o600 });

  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    const auth = req.headers.authorization;
    if (body.method?.startsWith('rot_')) {
      const idx = Number(body.method.slice(4));
      if (auth === 'Bearer ' + tok(idx)) {
        writeFileSync(file, tok(idx + 1) + '\n', { mode: 0o600 });
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'rotate ' + idx }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(ok(body.id, { auth_ok: auth === 'Bearer ' + tok(idx + 1) }));
      return;
    }
    if (body.method === 'echo_plain') {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({
        error: `echo ${tok(0)} ${tok(35)} ${tok(rotations)} bad_${unrememberedHub}`,
        code: `c_${tok(0)}`,
      }));
      return;
    }
    if (body.method === 'echo_rpc') {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        error: {
          code: -32021,
          message: `oldest ${tok(0)} latest ${tok(rotations)}`,
          data: { nested: `mid ${tok(35)}`, ['k_' + tok(0)]: tok(0) },
        },
      }));
      return;
    }
    if (body.method === 'echo_id') {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify([
        { jsonrpc: '2.0', id: tok(0), error: { code: -32022, message: 'id echo' } },
        { jsonrpc: '2.0', id: unrememberedHub, error: { code: -32023, message: 'unremembered id echo' } },
      ]));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(ok(body.id));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const home = mkdtempSync(join(tmpdir(), 'sc-mcp-home70-'));
  try {
    const child = spawn(process.execPath, [script, '--url', url, '--token-file', file], {
      env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let buf = '';
    const queue: string[] = [];
    let waiter: ((line: string) => void) | null = null;
    child.stdout.on('data', (d) => {
      const s = String(d);
      stdout += s;
      buf += s;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (waiter) {
          const resolve = waiter;
          waiter = null;
          resolve(line);
        } else {
          queue.push(line);
        }
      }
    });
    child.stderr.on('data', (d) => (stderr += d));
    const done = new Promise<number | null>((resolve) => child.on('close', resolve));
    const nextLine = async () => {
      const reply = queue.length
        ? queue.shift()!
        : await new Promise<string>((resolve) => { waiter = resolve; });
      return JSON.parse(reply);
    };
    const ask = async (line: string) => {
      child.stdin.write(line + '\n');
      return nextLine();
    };

    for (let i = 0; i < rotations; i++) {
      const r = await ask(rpc(i + 1, 'rot_' + i));
      assert.deepEqual(r.result, { auth_ok: true }, 'rotation ' + i);
    }
    const plain = await ask(rpc(1001, 'echo_plain'));
    const rpcErr = await ask(rpc(1002, 'echo_rpc'));
    const idErr = await ask(rpc(1003, 'echo_id'));
    const idErr2 = await nextLine();
    child.stdin.end();
    assert.equal(await done, 0);

    assert.equal(plain.error.code, -32000);
    assert.match(plain.error.message, /\[redacted\]/);
    assert.equal(rpcErr.error.code, -32021);
    assert.match(rpcErr.error.message, /\[redacted\]/);
    assert.match(rpcErr.error.data.nested, /\[redacted\]/);
    assert.ok(Object.keys(rpcErr.error.data).some((k) => k.includes('[redacted]')));
    assert.equal(idErr.id, '[redacted]');
    assert.equal(idErr2.id, '[redacted]');

    for (const secret of [tok(0), tok(35), tok(rotations), unrememberedHub]) {
      assert.ok(!stdout.includes(secret), `stdout leaked ${secret}`);
      assert.ok(!stderr.includes(secret), `stderr leaked ${secret}`);
    }
  } finally {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('Pass 7 bridge hardening: parseArgs prototype safety, normalizeUrl credentials/redaction, and bounded HTTP/SSE reads', async () => {
  // 1. parseArgs rejects Object.prototype property names as unknown options instead of mutating parsed options.
  for (const bad of [['toString'], ['constructor=1'], ['__proto__=1'], ['valueOf']]) {
    const res = spawnSync(process.execPath, [script, ...bad], { encoding: 'utf8' });
    assert.equal(res.status, 2, bad.join(' '));
    assert.match(res.stderr, /Unknown option/);
  }

  // 2. normalizeUrl rejects credentials in URLs (including non-HTTP(S) and malformed URLs) and redacts tokens in invalid URL errors.
  for (const credUrl of [
    'https://user:supersecret@hub.test/mcp',
    'ftp://alice:supersecret@hub.test/mcp',
  ]) {
    assert.throws(
      () => normalizeUrl(credUrl),
      (err: unknown) => err instanceof Error && /credentials in the URL are not allowed/.test(err.message) &&
        !err.message.includes('supersecret') && !err.message.includes('alice'),
    );
  }
  for (const malformedCred of [
    'https://alice:supersecret@bad:99999/mcp',
    'https:/alice:supersecret@bad host/mcp',
    'ftp://user:p@ssword@bad host/mcp',
  ]) {
    assert.throws(
      () => normalizeUrl(malformedCred),
      (err: unknown) => err instanceof Error && /Invalid MCP URL/.test(err.message) &&
        !err.message.includes('supersecret') && !err.message.includes('p@ssword') && !err.message.includes('alice') && !err.message.includes('user'),
    );
  }
  const leaked = 'sc_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9r';
  assert.throws(
    () => normalizeUrl('ftp://' + leaked + '.invalid'),
    (err: unknown) => err instanceof Error && /Invalid MCP URL/.test(err.message) && !err.message.includes(leaked),
  );

  // 3. readBoundedText and verifyToken reject oversized bodies and cancel the underlying stream immediately.
  let canceled = false;
  let pulls = 0;
  const bigStream = () => new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(600 * 1024));
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });

  await assert.rejects(() => readBoundedText(bigStream(), MAX_ERROR_BYTES), /Response exceeded/);
  assert.equal(canceled, true);
  assert.equal(pulls, 2);

  canceled = false;
  pulls = 0;
  const check = await verifyToken('https://hub.test/mcp', 'valid-token', { fetchImpl: async () => bigStream() });
  assert.equal(check.ok, false);
  assert.equal(check.code, 'invalid_response');
  assert.equal(check.error, 'response_too_large');
  assert.equal(canceled, true);

  // 4. readEvents enforces UTF-8 byte limits on terminated blocks and EOF tails before JSON.parse, and cancels the stream.
  const multibyte = '€'.repeat(400); // 400 JS chars, 1200 UTF-8 bytes (> 1024)
  for (const suffix of ['\n\n', '']) {
    let sseCanceled = false;
    let badEventCalls = 0;
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: {"text":"${multibyte}"}${suffix}`));
        controller.enqueue(new TextEncoder().encode('data: {"after":true}\n\n'));
      },
      cancel() { sseCanceled = true; },
    });
    await assert.rejects(async () => {
      for await (const _ of readEvents(sse, () => { badEventCalls++; }, 1024)) {
        // should reject before yielding or parsing
      }
    }, /Event stream message exceeded/);
    assert.equal(badEventCalls, 0);
    assert.equal(sseCanceled, true, 'stream must cancel on oversize SSE block (suffix=' + JSON.stringify(suffix) + ')');
  }

  // Multi-byte UTF-8 split across chunks still parses cleanly when under maxBufferBytes.
  const splitPayload = new TextEncoder().encode('data: {"ok":"café €"}\n\n');
  const splitSse = new ReadableStream({
    start(controller) {
      controller.enqueue(splitPayload.subarray(0, 17));
      controller.enqueue(splitPayload.subarray(17));
      controller.close();
    },
  });
  const parsed: unknown[] = [];
  for await (const ev of readEvents(splitSse, () => { throw Error('unexpected bad event'); }, 1024)) parsed.push(ev);
  assert.deepEqual(parsed, [{ ok: 'café €' }]);
});

test('stdio bounds ordinary RPCs and allows long tools a margin, including batches', async () => {
  const call = (name: string, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
  assert.equal(rpcTimeoutMs(call('query', { timeout_seconds: 900 })), 60_000);
  assert.equal(rpcTimeoutMs(call('export')), 120_000);
  assert.equal(rpcTimeoutMs(call('wait', { timeout_seconds: 300 })), 310_000);
  assert.equal(rpcTimeoutMs([call('query'), call('export', { timeout_ms: 120_000 })]), 130_000);
});

test('stdio timeout warns only unanswered writes to check their outcome', async () => {
  const errors: string[] = [];
  const bridge = createBridge({
    url: 'https://example.test', timeoutMs: 10, log() {},
    write: (m: any) => errors.push(m.error.message),
    sender: {
      redact: String,
      send: (_body: string, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
        const timer = setTimeout(() => reject(Error('missing timeout')), 1000);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); });
      }),
    },
  });
  await bridge.handle(JSON.stringify([
    ['query'], ['commit'], ['history', 'revert'], ['files', 'finalize_upload'],
  ].map(([name, action], id) => ({ id, method: 'tools/call', params: { name, arguments: { action } } }))));
  assert.equal(errors.length, 4);
  assert.match(errors[0], /timeout/i);
  assert.doesNotMatch(errors[0], /outcome unknown/i);
  for (const message of errors.slice(1)) assert.match(message, /outcome unknown.*before retrying/i);
});
