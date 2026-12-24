#!/usr/bin/env node
// sc-mcp: stdio bridge for a Shared Context MCP server (Streamable HTTP).
// Zero dependencies. Needs Node 18+ (built-in fetch). Source: GET /sc-mcp.mjs on your hub.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = '1.0.0';
const DEFAULT_URL = 'https://ctx.scalingforever.com/mcp';

// A short, header-safe machine name (env SHARED_CONTEXT_HOST overrides), or '' when unknown.
function machineName() {
  let name = '';
  try {
    name = process.env.SHARED_CONTEXT_HOST || hostname();
  } catch {}
  return name.split('.')[0].replace(/[^\x20-\x7e]/g, '').trim().slice(0, 60);
}

const HELP = [
  'sc-mcp ' + VERSION + ' - stdio bridge for a Shared Context MCP server',
  '',
  'Usage: sc-mcp [--workspace <handle>] [--token-file <path>] [--url <url>]',
  '',
  'Speaks newline-delimited JSON-RPC on stdin/stdout and forwards it to the hub over',
  'Streamable HTTP. Point any stdio MCP client at it, e.g. { "command": "sc-mcp" }.',
  '',
  'Options:',
  '  --url <url>          Hub MCP URL or origin (env SHARED_CONTEXT_URL; default ' + DEFAULT_URL + ')',
  '  --token-file <path>  File holding the token (env SHARED_CONTEXT_TOKEN_FILE)',
  '  --workspace <handle> Use ~/.config/shared-context/<handle>.token (env SHARED_CONTEXT_WORKSPACE)',
  '  --help, --version',
  '',
  'Flags always beat environment variables. Token lookup order:',
  '  1. --token-file <path>',
  '  2. --workspace <handle>      (~/.config/shared-context/<handle>.token)',
  '  3. SHARED_CONTEXT_TOKEN_FILE',
  '  4. SHARED_CONTEXT_TOKEN',
  '  5. SHARED_CONTEXT_WORKSPACE  (~/.config/shared-context/<handle>.token)',
  '  6. ~/.config/shared-context/token',
  'Token files are re-read on a 401, so a rotated token needs no restart.',
  '',
].join('\n');

/** Parse argv (without node and script). Throws on unknown flags or missing values. */
function parseArgs(argv) {
  const out = {};
  const names = { '--url': 'url', '--token-file': 'tokenFile', '--workspace': 'workspace' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--version' || arg === '-v') out.version = true;
    else {
      const eq = arg.indexOf('=');
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (!(flag in names)) throw new Error('Unknown option: ' + arg);
      const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (!value) throw new Error('Missing value for ' + flag);
      out[names[flag]] = flag === '--url' ? normalizeUrl(value) : value;
    }
  }
  return out;
}

/** Accept an origin or a full /mcp URL; always return the /mcp endpoint. */
function normalizeUrl(input) {
  let url;
  try {
    url = new URL(String(input).trim());
  } catch {
    // Use the same diagnostic for malformed URLs and unsupported protocols.
  }
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:')
    throw new Error('Invalid MCP URL: ' + input + '. Use an HTTP(S) URL such as https://hub.example/mcp.');
  url.hash = '';
  url.search = '';
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/mcp') ? path : path + '/mcp';
  return url.toString();
}

/** Where the token comes from: a file (re-readable) or a fixed value. Never reads the network. */
function resolveToken(args, env, home = homedir()) {
  const file = (p, source) => ({ file: p.startsWith('~/') ? join(home, p.slice(2)) : p, source });
  const workspace = (handle, source) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(handle) || handle.includes('..'))
      throw new Error('Invalid workspace handle: ' + handle);
    return { ...file(join(home, '.config', 'shared-context', handle + '.token'), source), handle, home };
  };
  // Flags first: an ambient variable must never redirect an explicit choice to another token.
  if (args.tokenFile) return file(args.tokenFile, '--token-file');
  if (args.workspace) return workspace(args.workspace, '--workspace');
  if (env.SHARED_CONTEXT_TOKEN_FILE) return file(env.SHARED_CONTEXT_TOKEN_FILE, 'SHARED_CONTEXT_TOKEN_FILE');
  const envToken = env.SHARED_CONTEXT_TOKEN?.trim();
  if (envToken || (env.SHARED_CONTEXT_TOKEN !== undefined && !env.SHARED_CONTEXT_WORKSPACE))
    return { value: envToken, source: 'SHARED_CONTEXT_TOKEN' };
  if (env.SHARED_CONTEXT_WORKSPACE) return workspace(env.SHARED_CONTEXT_WORKSPACE, 'SHARED_CONTEXT_WORKSPACE');
  return file(join(home, '.config', 'shared-context', 'token'), 'default home token file');
}

/** Why a token file gave no token, so a missing file, an empty file and a --workspace/default mix-up read differently. */
function whyNoToken(source) {
  const file = source.file;
  if (!existsSync(file)) {
    const fallback = source.handle && join(source.home, '.config', 'shared-context', 'token');
    const note = fallback && existsSync(fallback)
      ? ' ' + fallback + ' exists, but --workspace ' + source.handle + ' only reads ' + file + ' (it never falls back to another token).'
      : '';
    return 'No token file at ' + file + '.' + note + ' Ask your human for a setup prompt, or pass --token-file.';
  }
  try {
    if (!statSync(file).isFile()) return file + ' is not a file. Pass --token-file with a token file.';
    readFileSync(file, 'utf8');
  } catch {
    return 'Cannot read ' + file + ' (permissions?). Check that this user can read it.';
  }
  return file + ' is empty. Ask your human for a setup prompt, or pass --token-file.';
}

function readTokenFile(path) {
  try {
    const token = readFileSync(path, 'utf8').trim();
    return token || null;
  } catch {
    return null;
  }
}

const BridgeError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};

function createBridge({ url, source, write, log, fetchImpl = fetch }) {
  let token = source.value ?? null;
  let sessionId = null;
  let gate = Promise.resolve();
  const inflight = new Set();

  const loadToken = () => {
    if (source.file) token = readTokenFile(source.file);
    if (!token)
      throw new BridgeError(
        -32001,
        source.file
          ? 'No token found. ' + whyNoToken(source)
          : 'SHARED_CONTEXT_TOKEN is set but empty.',
      );
  };

  const machine = machineName();

  const post = (body) =>
    fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token,
        'User-Agent': 'sc-mcp/' + VERSION,
        // Lets the human's Agents list show which machine holds this token (display only).
        ...(machine ? { 'X-Agent-Host': machine } : {}),
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body,
    });

  async function send(body) {
    if (!token) loadToken();
    let response = await post(body);
    if (response.status === 401 && source.file) {
      const before = token;
      token = readTokenFile(source.file);
      if (token && token !== before) {
        await response.body?.cancel().catch(() => {});
        response = await post(body);
      } else token = before;
    }
    return response;
  }

  const idsOf = (message) =>
    (Array.isArray(message) ? message : [message])
      .filter((m) => m && typeof m === 'object' && m.method && m.id !== undefined && m.id !== null)
      .map((m) => m.id);

  const fail = (ids, code, message) => {
    for (const id of ids) write({ jsonrpc: '2.0', id, error: { code, message } });
  };

  // Emit parsed JSON-RPC payloads; remember which response ids were delivered.
  const emit = (payload, answered) => {
    for (const m of Array.isArray(payload) ? payload : [payload]) {
      if (m && typeof m === 'object' && m.id !== undefined && !m.method) answered.add(m.id);
      write(m);
    }
  };

  async function readEvents(body, answered) {
    const decoder = new TextDecoder();
    let buffer = '';
    const flush = (block) => {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data.trim()) return;
      try {
        emit(JSON.parse(data), answered);
      } catch {
        log('ignored a non-JSON event from the server');
      }
    };
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      let m;
      while ((m = /\r?\n\r?\n/.exec(buffer))) {
        flush(buffer.slice(0, m.index));
        buffer = buffer.slice(m.index + m[0].length);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) flush(buffer);
  }

  async function forward(message, ids) {
    const response = await send(JSON.stringify(message));
    const sid = response.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const type = (response.headers.get('content-type') || '').toLowerCase();
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 500);
      if (response.status === 404 && sessionId) sessionId = null;
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {}
      const rpc = (m) => m && typeof m === 'object' && m.jsonrpc === '2.0' && (m.error || m.result !== undefined);
      if (payload && (Array.isArray(payload) ? payload.every(rpc) : rpc(payload))) return emit(payload, new Set());
      const hint = response.status === 401 ? ' (token rejected; ask your human for a fresh setup prompt)' : '';
      const code = typeof payload?.code === 'string' ? ' [' + payload.code + ']' : '';
      const detail = payload && typeof payload.error === 'string' ? ': ' + payload.error + code : '';
      log('HTTP ' + response.status + ' from ' + url + detail);
      return fail(ids, -32000, 'Hub returned HTTP ' + response.status + detail + hint);
    }
    const answered = new Set();
    if (type.includes('text/event-stream')) await readEvents(response.body, answered);
    else {
      const text = await response.text();
      if (text.trim()) emit(JSON.parse(text), answered);
    }
    fail(ids.filter((id) => !answered.has(id)), -32000, 'Hub closed the response without answering');
  }

  /** Handle one raw stdin line. Returns a promise that settles when its response was written. */
  function handle(line) {
    if (!line.trim()) return Promise.resolve();
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log('ignored malformed JSON on stdin');
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return Promise.resolve();
    }
    if (message === null || typeof message !== 'object') {
      write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return Promise.resolve();
    }
    const ids = idsOf(message);
    const first = Array.isArray(message) ? message[0] : message;
    const waitFor = gate;
    const run = (async () => {
      await waitFor.catch(() => {});
      try {
        await forward(message, ids);
      } catch (error) {
        const reason = error instanceof BridgeError ? error.message : 'Could not reach ' + url + ': ' + (error?.cause?.code || error?.message || error);
        log(reason);
        fail(ids, error instanceof BridgeError ? error.code : -32000, reason);
      }
    })();
    // Hold later messages until initialize has returned, so they carry its session id.
    if (first && first.method === 'initialize') gate = run;
    inflight.add(run);
    run.finally(() => inflight.delete(run));
    return run;
  }

  return { handle, idle: async () => { while (inflight.size) await Promise.allSettled([...inflight]); } };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write('sc-mcp: ' + error.message + '\n\n' + HELP);
    process.exitCode = 2;
    return;
  }
  if (args.help) return void process.stdout.write(HELP);
  if (args.version) return void process.stdout.write(VERSION + '\n');
  const log = (text) => process.stderr.write('sc-mcp: ' + text + '\n');
  let url, source;
  try {
    url = args.url ?? normalizeUrl(process.env.SHARED_CONTEXT_URL || DEFAULT_URL);
    source = resolveToken(args, process.env);
  } catch (error) {
    log(error.message);
    process.exitCode = 2;
    return;
  }
  log('Token source: ' + source.source);
  const bridge = createBridge({ url, source, log, write: (m) => process.stdout.write(JSON.stringify(m) + '\n') });
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) void bridge.handle(line);
  await bridge.idle();
}

await main();
