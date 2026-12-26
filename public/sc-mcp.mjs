#!/usr/bin/env node
// sc-mcp: stdio bridge for a Shared Context MCP server (Streamable HTTP).
// Zero dependencies. Needs Node 18+ (built-in fetch). Source: GET /sc-mcp.mjs on your hub.
// The ctx CLI (bin/cli) imports the token, URL and transport code below, so both resolve credentials alike.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// Stamped from package.json by `npm run build:cli`.
export const VERSION = '1.1.0';
export const DEFAULT_URL = 'https://ctx.scalingforever.com/mcp';

/** First 12 hex digits of this file's SHA-256, so two downloads that differ never look alike. */
export function buildId() {
  try {
    return createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12);
  } catch {
    return 'unknown';
  }
}

// A short, header-safe machine name (env SHARED_CONTEXT_HOST overrides), or '' when unknown.
function machineName() {
  let name = '';
  try {
    name = process.env.SHARED_CONTEXT_HOST || hostname();
  } catch {}
  return name.split('.')[0].replace(/[^\x20-\x7e]/g, '').trim().slice(0, 60);
}

const help = () => [
  'sc-mcp ' + VERSION + ' (build ' + buildId() + ') - stdio bridge for a Shared Context MCP server',
  '',
  'Usage: sc-mcp [--workspace <handle>] [--token-file <path>] [--url <url>]',
  '       sc-mcp status [--json] [--offline] [--url <url>] [--config-dir <dir>]',
  '       sc-mcp doctor   (alias for status)',
  '       For data commands (discover, query, commit, history, sync) use the ctx CLI.',
  '',
  'Speaks newline-delimited JSON-RPC on stdin/stdout and forwards it to the hub over',
  'Streamable HTTP. Point any stdio MCP client at it, e.g. { "command": "sc-mcp" }.',
  '',
  'Options:',
  '  --url <url>          Hub MCP URL or origin (env SHARED_CONTEXT_URL; default ' + DEFAULT_URL + ')',
  '  --token-file <path>  File holding the token (env SHARED_CONTEXT_TOKEN_FILE)',
  '  --workspace <handle> Use ~/.config/shared-context/<handle>.token (env SHARED_CONTEXT_WORKSPACE)',
  '  --json               (status only) print the report as JSON',
  '  --offline            (status only) skip the hub round trip; just inspect local files',
  '  --config-dir <dir>   (status only) read tokens from this directory instead of ~/.config/shared-context',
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
  // The first positional argument, if present, picks a subcommand.
  if (argv[0] === 'status' || argv[0] === 'doctor') {
    out.command = 'status';
    argv = argv.slice(1);
  }
  const names = { '--url': 'url', '--token-file': 'tokenFile', '--workspace': 'workspace', '--config-dir': 'configDir' };
  const bools = { '--json': 'json', '--offline': 'offline' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--version' || arg === '-v') out.version = true;
    else if (Object.hasOwn(bools, arg)) out[bools[arg]] = true;
    else {
      const eq = arg.indexOf('=');
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (!Object.hasOwn(names, flag)) throw new Error('Unknown option: ' + arg);
      const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (!value) throw new Error('Missing value for ' + flag);
      out[names[flag]] = flag === '--url' ? normalizeUrl(value) : value;
    }
  }
  return out;
}

/** Accept an origin or a full /mcp URL; always return the /mcp endpoint. */
export function normalizeUrl(input) {
  const raw = String(input).trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    // Use the same diagnostic for malformed URLs and unsupported protocols.
  }
  if (url?.username || url?.password)
    throw new Error('Invalid MCP URL: credentials in the URL are not allowed. Pass tokens via --token-file, --workspace or SHARED_CONTEXT_TOKEN.');
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
    const scrubbed = raw.replace(/((?:[a-z][a-z0-9+.-]*:)?[\\/]{2})[^/?#]*@/gi, '$1[redacted]@');
    throw new Error('Invalid MCP URL: ' + redactForMessage(scrubbed) + '. Use an HTTP(S) URL such as https://hub.example/mcp.');
  }
  url.hash = '';
  url.search = '';
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/mcp') ? path : path + '/mcp';
  return url.toString();
}

/** Where the token comes from: a file (re-readable) or a fixed value. Never reads the network. */
export function resolveToken(args, env, home = homedir()) {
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
export function whyNoToken(source) {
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

export function readTokenFile(path) {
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

/** POST JSON-RPC bodies to the hub with the token and session headers. A 401 re-reads a token file once. */
export function createSender({ url, source, fetchImpl = fetch, client = 'sc-mcp' }) {
  let token = null;
  const secrets = new Set();
  let sessionId = null;

  // Retain every locally-loaded token for the lifetime of this sender so a hub echoing
  // an earlier token after many rotations can never bypass redaction.
  const remember = (value) => {
    if (typeof value === 'string' && value) secrets.add(value);
  };

  const loadToken = () => {
    const next = source.file ? readTokenFile(source.file) : source.value ?? null;
    if (!next)
      throw new BridgeError(
        -32001,
        source.file
          ? 'No token found. ' + whyNoToken(source)
          : 'SHARED_CONTEXT_TOKEN is set but empty.',
      );
    if (!isTokenWellFormed(next))
      throw new BridgeError(
        -32001,
        'The token from ' + source.source + ' is malformed. Store one token on one line.',
      );
    token = next;
    remember(next);
  };

  const machine = machineName();

  const post = (body, { headers, ...init } = {}) =>
    fetchImpl(url, {
      redirect: 'error',
      ...init,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token,
        'User-Agent': client + '/' + VERSION,
        // Lets the human's Agents list show which machine holds this token (display only).
        ...(machine ? { 'X-Agent-Host': machine } : {}),
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        ...headers,
      },
      body,
    });

  async function send(body, init) {
    if (!token) loadToken();
    let response = await post(body, init);
    if (response.status === 401 && source.file) {
      const before = token;
      const reloaded = readTokenFile(source.file);
      if (reloaded && reloaded !== before && isTokenWellFormed(reloaded)) {
        token = reloaded;
        remember(reloaded);
        await response.body?.cancel().catch(() => {});
        response = await post(body, init);
      }
    }
    sessionId = response.headers.get('mcp-session-id') || sessionId;
    if (response.status === 404) sessionId = null;
    return response;
  }

  const redactPayload = (text) => redactSecrets(text, ...secrets);
  const redactValue = (v) =>
    typeof v === 'string'
      ? redactPayload(v)
      : Array.isArray(v)
        ? v.map(redactValue)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).map(([k, val]) => [redactPayload(k), redactValue(val)]))
          : v;

  return {
    send,
    loadToken,
    redact: (text) => redactForMessage(text, ...secrets),
    redactPayload,
    redactExact: (text) => redactExactSecrets(text, ...secrets),
    redactValue,
  };
}

export const MAX_ERROR_BYTES = 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** Read a UTF-8 response body up to maxBytes, canceling the stream immediately if exceeded. */
export async function readBoundedText(response, maxBytes) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) {
      const err = new Error('Response exceeded ' + maxBytes + ' bytes');
      err.code = 'RESPONSE_TOO_LARGE';
      throw err;
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        const err = new Error('Response exceeded ' + maxBytes + ' bytes');
        err.code = 'RESPONSE_TOO_LARGE';
        throw err;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}

function findSseSeparator(buf, limit) {
  let pos = 0;
  while (pos < buf.length) {
    const i = buf.indexOf(0x0a, pos);
    if (i === -1) return null;
    const start = i > 0 && buf[i - 1] === 0x0d ? i - 1 : i;
    if (start > limit) return null;
    if (i + 1 < buf.length && buf[i + 1] === 0x0a) return { start, end: i + 2 };
    if (i + 2 < buf.length && buf[i + 1] === 0x0d && buf[i + 2] === 0x0a) return { start, end: i + 3 };
    pos = i + 1;
  }
  return null;
}

/** Yield each JSON payload of an SSE body. Bounds each SSE block in UTF-8 bytes and cancels the stream on error or early stop. */
export async function* readEvents(body, onBadEvent, maxBufferBytes = MAX_RESPONSE_BYTES) {
  const tooLarge = () => {
    const err = new Error('Event stream message exceeded ' + maxBufferBytes + ' bytes');
    err.code = 'RESPONSE_TOO_LARGE';
    return err;
  };
  const parse = (block) => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data.trim()) return [];
    try {
      return [JSON.parse(data)];
    } catch {
      onBadEvent();
      return [];
    }
  };
  const reader = body.getReader();
  let buf = Buffer.alloc(0);
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let sep;
      while ((sep = findSseSeparator(buf, maxBufferBytes))) {
        const block = buf.subarray(0, sep.start).toString('utf8');
        buf = buf.subarray(sep.end);
        yield* parse(block);
      }
      if (buf.length > maxBufferBytes) throw tooLarge();
    }
    if (buf.length > maxBufferBytes) throw tooLarge();
    if (buf.length) {
      const tail = buf.toString('utf8');
      if (tail.trim()) yield* parse(tail);
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}

const isHeaderValue = (value) => typeof value === 'string' && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);

/** Mirror modern MCP (2026-07-28+) JSON-RPC metadata into the HTTP headers required on /mcp. */
function modernHeaders(message) {
  if (!message || Array.isArray(message) || typeof message !== 'object') return undefined;
  const meta = message.params && typeof message.params === 'object' ? message.params._meta : null;
  const version = meta && typeof meta === 'object' ? meta['io.modelcontextprotocol/protocolVersion'] : undefined;
  if (!isHeaderValue(version)) return undefined;
  const headers = { 'MCP-Protocol-Version': version };
  if (isHeaderValue(message.method)) headers['Mcp-Method'] = message.method;
  if (isHeaderValue(message.params?.name)) headers['Mcp-Name'] = message.params.name;
  return headers;
}

function createBridge({ url, sender, write, log, timeoutMs }) {
  let gate = Promise.resolve();
  const inflight = new Set();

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

  async function forward(message, ids) {
    const headers = modernHeaders(message);
    const init = {
      ...(headers ? { headers } : {}),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    };
    const response = await sender.send(JSON.stringify(message), Object.keys(init).length ? init : undefined);
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const type = (response.headers.get('content-type') || '').toLowerCase();
    if (!response.ok) {
      const text = await readBoundedText(response, MAX_ERROR_BYTES).catch(() => '');
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {}
      const rpc = (m) => m && typeof m === 'object' && m.jsonrpc === '2.0' && (m.error || m.result !== undefined) && (m.id === undefined || m.id === null || typeof m.id === 'string' || typeof m.id === 'number');
      const redactRpcMessage = (m) =>
        Object.fromEntries(
          Object.entries(m).map(([k, val]) => {
            if (k === 'jsonrpc') return [k, val];
            if (k === 'id') return [k, typeof val === 'string' ? sender.redactExact(val) : val];
            return [sender.redactPayload(k), sender.redactValue(val)];
          }),
        );
      if (payload && (Array.isArray(payload) ? payload.length > 0 && payload.every(rpc) : rpc(payload)))
        return emit(Array.isArray(payload) ? payload.map(redactRpcMessage) : redactRpcMessage(payload), new Set());
      const hint = response.status === 401 ? ' (token rejected; ask your human for a fresh setup prompt)' : '';
      const code = typeof payload?.code === 'string' ? ' [' + sender.redact(payload.code) + ']' : '';
      const detail = payload && typeof payload.error === 'string' ? ': ' + sender.redact(payload.error) + code : '';
      log('HTTP ' + response.status + ' from ' + url + detail);
      return fail(ids, -32000, 'Hub returned HTTP ' + response.status + detail + hint);
    }
    const answered = new Set();
    if (type.includes('text/event-stream')) {
      if (response.body)
        for await (const payload of readEvents(response.body, () => log('ignored a non-JSON event from the server')))
          emit(payload, answered);
    } else {
      const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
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
        const reason = error instanceof BridgeError
          ? error.message
          : 'Could not reach ' + url + ': ' + sender.redact(error?.cause?.code || error?.message || String(error));
        log(reason);
        fail(ids, error instanceof BridgeError ? error.code : -32000, reason);
      }
    })();
    // Hold later messages until initialize or server/discover has returned, so they carry its session id.
    if (first && (first.method === 'initialize' || first.method === 'server/discover')) gate = run;
    inflight.add(run);
    run.finally(() => inflight.delete(run));
    return run;
  }

  return { handle, idle: async () => { while (inflight.size) await Promise.allSettled([...inflight]); } };
}

// The directory sc-mcp searches for *.token files, honouring --config-dir and the standard home.
function tokensDirectory({ configDir, home = homedir() }) {
  return configDir
    ? (configDir.startsWith('~/') ? join(home, configDir.slice(2)) : configDir)
    : join(home, '.config', 'shared-context');
}

// Report file-mode permissions for a token file. Group- or world-readable tokens are reported.
export function describePermissions(path) {
  if (platform() === 'win32') return { mode: null, world_readable: false, group_readable: false, safe: true };
  try {
    const mode = statSync(path).mode & 0o777;
    const worldReadable = (mode & 0o004) !== 0;
    const groupReadable = (mode & 0o040) !== 0;
    return { mode, world_readable: worldReadable, group_readable: groupReadable, safe: !worldReadable && !groupReadable };
  } catch {
    return { mode: null, world_readable: false, group_readable: false, safe: false };
  }
}

// Workspace handle from a token file name: strips the .token extension.
function handleFromFile(name) {
  return name === 'token' ? '' : name.replace(/\.token$/, '');
}

// Inspect the local MCP harness configs, read-only. Reports presence of a shared-context* entry.
function inspectHarnessConfigs({ home = homedir() } = {}) {
  const out = [];
  // Claude Code reads ~/.claude.json and ~/.claude-*/.claude.json; a plain file suffices.
  const claudePaths = [join(home, '.claude.json')];
  try {
    for (const name of readdirSync(home)) {
      if (/^\.claude-/.test(name)) claudePaths.push(join(home, name, '.claude.json'));
    }
  } catch {}
  for (const path of claudePaths) {
    if (!existsSync(path)) continue;
    let parsed;
    try { parsed = JSON.parse(readFileSync(path, 'utf8')); }
    catch { out.push({ harness: 'claude-code', path, present: false, error: 'invalid JSON' }); continue; }
    const serversAt = (node) => node && typeof node === 'object'
      ? (node.mcpServers && typeof node.mcpServers === 'object' ? Object.keys(node.mcpServers) : [])
      : [];
    const projects = parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object'
      ? Object.values(parsed.projects) : [];
    const all = [...serversAt(parsed), ...projects.flatMap(serversAt)];
    const names = all.filter((name) => /^(shared[-_ ]?context|sc-mcp)/i.test(name));
    out.push({ harness: 'claude-code', path, present: names.length > 0, servers: names });
  }
  const codex = join(home, '.codex', 'config.toml');
  if (existsSync(codex)) {
    let text = '';
    try { text = readFileSync(codex, 'utf8'); } catch {}
    const names = [...text.matchAll(/\[\s*mcp_servers\.([\w-]+)\s*\]/g)].map((m) => m[1])
      .filter((name) => /^(shared[-_ ]?context|sc-mcp)/i.test(name));
    out.push({ harness: 'codex', path: codex, present: names.length > 0, servers: names });
  }
  const gemini = join(home, '.gemini', 'settings.json');
  if (existsSync(gemini)) {
    let parsed;
    try { parsed = JSON.parse(readFileSync(gemini, 'utf8')); } catch { parsed = null; }
    const servers = parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object'
      ? Object.keys(parsed.mcpServers).filter((name) => /^(shared[-_ ]?context|sc-mcp)/i.test(name)) : [];
    out.push({ harness: 'gemini', path: gemini, present: servers.length > 0, servers });
  }
  return out;
}

// A well-formed token is printable ASCII without whitespace, control chars or non-Latin1 bytes:
// those would smuggle header boundaries or trigger a ByteString TypeError in fetch().
export function isTokenWellFormed(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= 4096 && !/[^\x21-\x7e]/.test(token);
}

// Strip exact secret token values (and unremembered well-formed hub tokens) in one pass
// without altering unrelated short identifiers or truncating.
export function redactExactSecrets(text, ...secrets) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  const list = [...new Set(secrets.filter((s) => typeof s === 'string' && s))].sort((a, b) => b.length - a.length);
  if (list.length) {
    const pattern = new RegExp(list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    out = out.replace(pattern, '[redacted]');
  }
  out = out.replace(/(?<![A-Za-z0-9])scb?_(?=[\w-]{0,80}[a-z])(?=[\w-]{0,80}[A-Z])[\w-]{43}(?![A-Za-z0-9])/g, '[redacted]');
  return out;
}

// Strip any leaked token text or Bearer/sc_ prefix from a string without truncating it.
function redactSecrets(text, ...secrets) {
  let out = redactExactSecrets(text, ...secrets);
  // Also catch the forms that frequently appear in error text even when the raw secret is not here.
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  out = out.replace(/\bscb?_[\w-]+/g, '[redacted]');
  return out;
}

// Strip any leaked token text or Bearer/sc_ prefix from a diagnostic string, keeping it short.
export function redactForMessage(text, ...secrets) {
  return redactSecrets(text, ...secrets).slice(0, 160);
}

// Verify one token against a hub origin via /api/me. Never echoes the token value in any message,
// and never passes a malformed token string to fetch (which would raise an Error quoting the raw
// bytes in its message).
export async function verifyToken(url, token, { fetchImpl = fetch, client = 'sc-mcp', timeoutMs = 8000 } = {}) {
  if (!isTokenWellFormed(token)) {
    return { ok: false, status: null, code: 'invalid_token_format', error: 'invalid_token_format' };
  }
  const origin = new URL(url);
  origin.pathname = origin.pathname.replace(/\/mcp\/?$/, '') + '/api/me';
  origin.search = '';
  origin.hash = '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(origin.toString(), {
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'User-Agent': client + '/' + VERSION },
      signal: controller.signal,
    });
    let text = '';
    try { text = await readBoundedText(response, MAX_ERROR_BYTES); }
    catch (readError) {
      if (readError?.code === 'RESPONSE_TOO_LARGE') {
        return { ok: false, status: response.status, code: 'invalid_response', error: 'response_too_large' };
      }
      return { ok: false, status: response.status, code: 'network_error',
        error: redactForMessage(readError?.cause?.code || readError?.message || 'network_error', token) };
    }
    if (!response.ok) {
      // A hostile hub may echo the bearer token inside the JSON error body (`code` or `error`).
      // Redact every string pulled from the parsed body before it can land in stored state or logs.
      let code = null;
      let bodyError = null;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (typeof parsed.code === 'string') code = redactForMessage(parsed.code, token);
          if (typeof parsed.error === 'string') bodyError = redactForMessage(parsed.error, token);
        }
      } catch {}
      return { ok: false, status: response.status, code, ...(bodyError ? { error: bodyError } : {}) };
    }
    // The server always returns an application/json body with a `user` object. Reject anything
    // that is not a JSON object (truncated, HTML redirect, "OK", empty 200 from an intercepting
    // proxy) so a doctor never reports a bogus 200 as valid.
    let data;
    try { data = JSON.parse(text); }
    catch { return { ok: false, status: response.status, code: 'invalid_response', error: 'invalid_response' }; }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, status: response.status, code: 'invalid_response', error: 'invalid_response' };
    }
    // Accept the hub's bearer `/api/me` shape (`{ user, token: { id, ... } }`, where `circles` is
    // omitted or an array) or the session shape (`{ user: { id }, circles: [...] }`). Bodies like
    // `{"circles":[]}` or `{"token":{}}` have no valid identity and must reject as invalid_response.
    const hasCirclesArray = Array.isArray(data.circles);
    const tokenObject = data.token !== null && typeof data.token === 'object' && !Array.isArray(data.token) ? data.token : null;
    const userObject = data.user !== null && typeof data.user === 'object' && !Array.isArray(data.user) ? data.user : null;
    const hasValidTokenId = tokenObject && typeof tokenObject.id === 'string' && tokenObject.id.trim().length > 0;
    const hasValidUserId = userObject && typeof userObject.id === 'string' && userObject.id.trim().length > 0;
    const validBearerMe = hasValidTokenId && (data.circles === undefined || hasCirclesArray);
    const validSessionMe = hasValidUserId && hasCirclesArray;
    if (!(validBearerMe || validSessionMe)) {
      return { ok: false, status: response.status, code: 'invalid_response', error: 'invalid_response' };
    }
    // Every string pulled from the parsed `/api/me` body is redacted. A compromised hub that echoes
    // the bearer token inside `label`, `workspace_id` or anywhere else must not land it in the
    // status report that the caller then prints or saves to disk.
    const circleCount = hasCirclesArray ? data.circles.length : null;
    return {
      ok: true,
      status: response.status,
      token_label: typeof tokenObject?.label === 'string' ? redactForMessage(tokenObject.label, token) : null,
      token_scopes: Array.isArray(tokenObject?.scopes)
        ? tokenObject.scopes.filter((s) => typeof s === 'string').map((s) => redactForMessage(s, token))
        : null,
      token_workspace_id: typeof tokenObject?.workspace_id === 'string' ? redactForMessage(tokenObject.workspace_id, token) : null,
      allowed_circles: Array.isArray(tokenObject?.allowed_circle_ids) ? tokenObject.allowed_circle_ids.length : null,
      accessible_circles: circleCount,
    };
  } catch (error) {
    return { ok: false, status: null, code: 'network_error',
      error: redactForMessage(error?.cause?.code || error?.message || 'network_error', token) };
  } finally {
    clearTimeout(timeout);
  }
}

async function runStatus(args, { home = homedir(), env = process.env, fetchImpl = fetch, stdout, stderr } = {}) {
  const url = args.url ?? normalizeUrl(env.SHARED_CONTEXT_URL || DEFAULT_URL);
  const dir = tokensDirectory({ configDir: args.configDir, home });
  const files = [];
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.token')) files.push(join(dir, name));
    }
  } catch {}
  // Also discover the default `<config-dir>/token` file (if present), matching sc-mcp's own
  // default token lookup. Without this, a status run would never notice that the default token
  // file is missing permissions or is otherwise broken.
  const defaultTokenPath = join(dir, 'token');
  try {
    const stat = statSync(defaultTokenPath);
    if (stat.isFile() && !files.includes(defaultTokenPath)) files.push(defaultTokenPath);
  } catch {
    // Not present or not readable at stat time: treat the next readFileSync as the source of truth.
  }
  // A token file chosen explicitly must exist: another workspace's valid token never stands in for it.
  const wanted = args.tokenFile || args.workspace
    ? resolveToken(args, env, home).file : null;
  const selected = wanted && !args.tokenFile && args.configDir ? join(dir, args.workspace + '.token') : wanted;
  if (selected && !files.includes(selected)) files.push(selected);
  const missing = !!selected && !existsSync(selected);
  files.sort();
  const workspaces = [];
  for (const path of files) {
    const handle = handleFromFile(basename(path));
    let token = null;
    let readError = null;
    try { token = readFileSync(path, 'utf8').trim(); }
    catch (error) { readError = error; }
    if (readError?.code === 'ENOENT') {
      workspaces.push({ handle, path, readable: false, valid: false, reason: 'missing' });
      continue;
    }
    if (readError) {
      // An unreadable token file is reported as an error, and the status exits non-zero.
      workspaces.push({ handle, path, readable: false, valid: false, reason: 'unreadable',
        error: redactForMessage(readError?.cause?.code || readError?.message || 'unreadable') });
      continue;
    }
    const permissions = describePermissions(path);
    if (!token) {
      workspaces.push({ handle, path, readable: true, valid: false, permissions, reason: 'empty' });
      continue;
    }
    if (!isTokenWellFormed(token)) {
      // A multi-line or control-character token file is reported as invalid before any fetch so
      // the raw bytes never land in an error message or in an HTTP header.
      workspaces.push({ handle, path, readable: true, valid: false, permissions,
        reason: 'invalid_token_format', hub_code: 'invalid_token_format' });
      continue;
    }
    if (args.offline) {
      workspaces.push({ handle, path, readable: true, valid: null, permissions, reason: 'offline' });
      continue;
    }
    const verified = await verifyToken(url, token, { fetchImpl });
    workspaces.push({ handle, path, readable: true, permissions, valid: verified.ok, hub_status: verified.status, hub_code: verified.code ?? null,
      token_label: verified.token_label ?? null, token_scopes: verified.token_scopes ?? null,
      token_workspace_id: verified.token_workspace_id ?? null,
      allowed_circles: verified.allowed_circles ?? null,
      accessible_circles: verified.accessible_circles ?? null,
      error: verified.error ? redactForMessage(verified.error, token) : null });
  }
  const harnesses = inspectHarnessConfigs({ home });
  const unsafe = workspaces.some((w) => w.permissions && !w.permissions.safe);
  const anyUnreadable = workspaces.some((w) => w.readable === false);
  const anyValid = workspaces.some((w) => args.offline ? w.readable : w.valid === true);
  const invalid = workspaces.some((w) => w.valid === false && w.readable);
  const ok = workspaces.length > 0 && !unsafe && !invalid && !anyUnreadable && anyValid;
  const report = {
    version: VERSION,
    build: buildId(),
    url,
    tokens_dir: dir,
    workspaces,
    harnesses,
    summary: {
      total_tokens: workspaces.length,
      valid_tokens: workspaces.filter((w) => w.valid === true).length,
      invalid_tokens: workspaces.filter((w) => w.valid === false).length,
      unreadable_tokens: workspaces.filter((w) => w.readable === false).length,
      unsafe_permissions: workspaces.filter((w) => w.permissions && !w.permissions.safe).length,
      enrolled_harnesses: harnesses.filter((h) => h.present).length,
      offline: !!args.offline,
    },
    ok,
  };
  if (args.json) {
    stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    stdout.write('sc-mcp ' + VERSION + ' status\n');
    stdout.write('Hub: ' + url + (args.offline ? ' (offline; hub not contacted)' : '') + '\n');
    stdout.write('Tokens dir: ' + dir + '\n');
    if (!workspaces.length) stdout.write('No token files found under ' + dir + '\n');
    for (const w of workspaces) {
      const label = w.handle || '(default)';
      const perm = w.permissions && w.permissions.mode !== null
        ? ' mode=' + w.permissions.mode.toString(8).padStart(3, '0') + (w.permissions.safe ? '' : ' UNSAFE')
        : '';
      const state = w.valid === true ? 'valid' : w.valid === null ? 'offline' : 'invalid' + (w.reason ? ' (' + w.reason + ')' : '');
      stdout.write('- ' + label + ' [' + state + ']' + perm +
        (w.token_label ? ' label="' + w.token_label + '"' : '') +
        (w.accessible_circles !== null && w.accessible_circles !== undefined ? ' circles=' + w.accessible_circles : '') +
        (w.hub_code ? ' code=' + w.hub_code : '') + '\n');
    }
    stdout.write('Harness configs:\n');
    for (const h of harnesses) {
      stdout.write('- ' + h.harness + ' ' + h.path + ' ' + (h.present ? 'enrolled (' + h.servers.join(', ') + ')' : 'no shared-context entry') + '\n');
    }
    stdout.write(ok ? 'OK\n' : 'Problems found\n');
  }
  stderr && stderr.write('sc-mcp: status ' + (ok ? 'ok' : 'problems') + '\n');
  return ok ? 0 : missing ? 3 : 1;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write('sc-mcp: ' + error.message + '\n\n' + help());
    process.exitCode = 2;
    return;
  }
  if (args.help) return void process.stdout.write(help());
  if (args.version) return void process.stdout.write(VERSION + '\n');
  if (args.command === 'status') {
    try {
      process.exitCode = await runStatus(args, { stdout: process.stdout, stderr: process.stderr });
    } catch (error) {
      process.stderr.write('sc-mcp: ' + error.message + '\n');
      process.exitCode = 2;
    }
    return;
  }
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
  process.exitCode = await runBridge({ url, source, log });
}

/** Serve stdio until stdin closes. Returns 3 when there was no token and no request to report that to. */
export async function runBridge({ url, source, log, timeoutMs = 0 }) {
  log('Token source: ' + source.source);
  const sender = createSender({ url, source });
  const bridge = createBridge({ url, sender, log, timeoutMs, write: (m) => process.stdout.write(JSON.stringify(m) + '\n') });
  let received = false;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    received ||= !!line.trim();
    void bridge.handle(line);
  }
  await bridge.idle();
  if (received) return 0;
  try {
    sender.loadToken();
    return 0;
  } catch (error) {
    log(error.message);
    return 3;
  }
}

function isEntry() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return true;
  }
}

// The build defines CTX_BUNDLE, where this file is a library inside ctx.mjs.
if (typeof CTX_BUNDLE === 'undefined' && isEntry()) await main();
