// ctx: the command-line client for a Shared Context hub. `npm run build:cli` bundles it into public/ctx.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildId, DEFAULT_URL, describePermissions, getUpdateStatus, isTokenWellFormed, maybeScheduleAutoUpdate,
  normalizeUrl, readBoundedText, readTokenFile, redactExactSecrets, redactSecrets, resolveToken, runBridge, runUpdateNow,
  validUpdatePolicy, verifyToken, VERSION, whyNoToken, writeUpdatePolicy,
} from '../sc-mcp.mjs';
import { exportVault, importVault, previewVault } from '../md-sync/migration.ts';
import { VaultRootError } from '../md-sync/vault.ts';
import { createClient, preflight, isWrite, McpError, TransportError, type Client, type TokenSource } from './client.ts';
import { destructiveActions } from '../../src/tool-manifest.ts';
import { catalog, commandHelp, commands, flags, globalFlags, rootHelp } from './help.ts';

type Json = Record<string, unknown>;
const exits = { ok: 0, failed: 1, usage: 2, not_found: 3, conflict: 4, auth: 5, transport: 6, timeout: 8 } as const;

class CliError extends Error {
  readonly exit: number;
  readonly code: string;
  readonly next: string;
  readonly retryable: boolean;

  constructor(kind: keyof typeof exits, message: string, next: string, { code = kind as string, retryable = false } = {}) {
    super(message);
    this.exit = exits[kind];
    this.code = code;
    this.next = next;
    this.retryable = retryable;
  }
}

const DEFAULT_ROWS = 20;
const HUB_ROWS = 500;
// Default lists stay under 4 KB with room for the surrounding fields.
const LIST_BYTES = 3500;
const MAX_INPUT_BYTES = 4 * 1024 * 1024;

type Options = { command?: string; positionals: string[]; values: Record<string, string | undefined> };

let options: Options = { positionals: [], values: {} };
let client: Client | undefined;
let secret: string | null = null;
let observedBuilds: Record<string, string> | undefined;
let observedUrl: string | undefined;

const write = (text: string) => process.stdout.write(text + '\n');
/** One result: compact JSON, or with --text a `key: value` line per field. */
function print(value: unknown) {
  if (typeof value === 'string') return write(value);
  const fields = has('text') && value !== null && typeof value === 'object' && !Array.isArray(value);
  write(fields ? Object.entries(value).map(([key, v]) => key + ': ' + cell(v)).join('\n') : JSON.stringify(value));
}
const has = (name: string) => options.values[name] !== undefined;
/** A runnable follow-up that keeps the caller's token source and hub. */
function again(command: string, circle = '') {
  const kept = ['workspace', 'token-file', 'url'].flatMap((name) => options.values[name] ? ['--' + name, options.values[name]] : []);
  return ['ctx', command, circle, ...kept].filter(Boolean)
    .map((word) => /^[\w./:~@-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'").join(' ');
}

function usage(message: string, next = options.command ? 'ctx help ' + options.command : 'ctx help') {
  return new CliError('usage', message, next);
}

/** Drop absent and empty fields from an envelope. Never applied to stored rows, where null is data. */
const compact = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).filter(([, v]) =>
  v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length))) as Partial<T>;

function parse(argv: string[]): Options {
  const words: string[] = [];
  const seen: string[] = [];
  const values: Options['values'] = {};
  const names: Record<string, string> = { '-h': 'help', '-m': 'message', '--version': 'version', '-v': 'version' };
  const nameOf = (token: string) =>
    (Object.hasOwn(names, token) ? names[token] : undefined) ??
    (token.startsWith('--') && Object.hasOwn(flags, token.slice(2)) ? token.slice(2) : undefined);
  const isFlag = (token: string) => token === '--output' || nameOf(token) !== undefined;
  let bad: string | undefined;
  let outputArg: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      words.push(token);
      continue;
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const flag = eq > 0 ? token.slice(0, eq) : token;
    let name = nameOf(flag);
    // --output is json|text everywhere, and the older spelling of --out for sync export.
    if (flag === '--output') {
      const value = eq > 0 ? token.slice(eq + 1) : argv[i + 1];
      if (!value || (eq <= 0 && isFlag(value))) bad ??= 'Missing value for --output';
      else {
        if (eq <= 0) i++;
        const format = value === 'json' || value === 'text';
        name = format ? value : 'out';
        if (!format) outputArg = value;
        seen.push(name);
        values[name] = value;
      }
      continue;
    }
    if (!name) {
      bad ??= 'Unknown flag: ' + flag;
      continue;
    }
    seen.push(name);
    if (!flags[name]?.value) {
      if (eq > 0) bad ??= flag + ' takes no value';
      values[name] = 'true';
      continue;
    }
    const value = eq > 0 ? token.slice(eq + 1) : argv[i + 1];
    // A flag in the value's place means the value was forgotten. Taking it would silently drop, say, --dry-run.
    if (!value || (eq <= 0 && isFlag(value))) bad ??= 'Missing value for ' + flag;
    else {
      values[name] = value;
      if (eq <= 0) i++;
    }
  }
  if (values.version && !words.length) words.push('version');
  if (words[0] === 'help') {
    words.shift();
    values.help = 'true';
    words.splice(1); // `help sync import` is help for sync.
  }
  const [command, ...positionals] = words;
  options = { command: Object.hasOwn(commands, command ?? '') ? command : undefined, positionals, values };
  if (command !== undefined && !options.command) throw usage('Unknown command: ' + command);
  if (values.help) return options;
  if (bad) throw usage(bad);
  if (!options.command) {
    if (seen.length) throw usage('Name a command');
    values.help = 'true';
    return options;
  }
  const spec = commands[options.command];
  if (outputArg !== undefined && options.command !== 'sync')
    throw usage('--output must be json or text, not ' + outputArg);
  const extra = seen.find((name) => name !== 'version' && !globalFlags.includes(name) && !spec.flags.includes(name));
  if (extra) throw usage('--' + extra + ' is not a flag of ctx ' + command);
  if (values.json && values.text) throw usage('Use either --json or --text');
  if (values.url !== undefined) {
    try { normalizeUrl(values.url); }
    catch (error) { throw usage((error as Error).message, 'ctx help doctor'); }
  }
  timeoutMs(); // Reject a bad --timeout even where nothing is sent.
  if (positionals.length > spec.max) throw usage('Unexpected argument: ' + positionals[spec.max]);
  if (spec.bareHelp && argv.length === 1) values.help = 'true';
  return options;
}

function integer(name: string, min: number, max: number, fallback: number) {
  const text = options.values[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max) throw usage('--' + name + ' must be ' + min + '-' + max + ', not ' + text);
  return value;
}

const timeoutMs = () => integer('timeout', 1, 600, 60) * 1000;

function required(index: number, label: string) {
  const value = options.positionals[index];
  if (!value?.trim()) throw usage('Missing ' + label);
  return value;
}

async function input(source: string, label: string) {
  if (source === '-') {
    if (process.stdin.isTTY) throw usage(label + ' - needs input piped to stdin');
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > MAX_INPUT_BYTES) throw usage(label + ' stdin exceeds ' + MAX_INPUT_BYTES / 1024 / 1024 + ' MiB');
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  try {
    return readFileSync(source, 'utf8');
  } catch (error) {
    throw new CliError('not_found', 'Cannot read ' + source + ' (' + (error as NodeJS.ErrnoException).code + ')', 'ctx help ' + options.command);
  }
}

function hub() {
  const { values } = options;
  try {
    const args = { workspace: values.workspace, tokenFile: values['token-file'] };
    return {
      url: normalizeUrl(values.url ?? (process.env.SHARED_CONTEXT_URL || DEFAULT_URL)) as string,
      source: resolveToken(args, process.env) as TokenSource & { handle?: string; home?: string },
    };
  } catch (error) {
    throw usage((error as Error).message, 'ctx help doctor');
  }
}

/** The hub URL and a token that is safe to put in a header. Reads local files only. */
function credentials() {
  const { url, source } = hub();
  secret = source.file ? readTokenFile(source.file) : source.value || null;
  if (!secret) {
    let known: string[] = [];
    try {
      known = readdirSync(join(homedir(), '.config', 'shared-context')).filter((name) => /^[\w.-]+\.token$/.test(name)).sort();
    } catch {}
    const other = known.map((name) => name.slice(0, -'.token'.length)).find((handle) => handle !== source.handle);
    throw new CliError('not_found', source.file ? (whyNoToken(source) as string).split(/ (?:Ask|Pass|Check) /)[0] : 'SHARED_CONTEXT_TOKEN is set but empty',
      other ? 'ctx doctor --workspace ' + other : 'ctx help doctor', { code: 'missing_token' });
  }
  if (!isTokenWellFormed(secret))
    throw new CliError('auth', 'The token from ' + source.source + ' is malformed. Store one sc_ token on one line', again('doctor'), { code: 'invalid_token_format' });
  return { url, source };
}

function connect() {
  const creds = credentials();
  observedUrl = creds.url;
  return client = createClient({
    ...creds,
    timeoutMs: timeoutMs(),
    onServerBuild: (builds) => {
      observedBuilds = { ...observedBuilds, ...builds };
    },
  });
}

/** Rows for one page: the asked-for count, or the 20-row and 4 KB defaults. */
function pageOf<T>(items: T[]) {
  const limit = has('all') ? Infinity : integer('limit', 1, HUB_ROWS, DEFAULT_ROWS);
  const maxBytes = has('all') || has('limit') ? Infinity : LIST_BYTES;
  const kept: T[] = [];
  let bytes = 0;
  for (const item of items) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (kept.length >= limit || (kept.length && bytes > maxBytes)) break;
    kept.push(item);
  }
  return kept;
}

const cell = (value: unknown) =>
  (value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value))
    .replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
/** Tab-separated lines. Notes such as truncation follow as # lines. */
function table(rows: Json[], notes: Json = {}) {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const lines = rows.length ? [columns, ...rows.map((row) => columns.map((name) => row[name]))] : [];
  return [...lines.map((line) => line.map(cell).join('\t')),
    ...Object.entries(notes).map(([key, value]) => '# ' + key + ': ' + cell(value))].join('\n');
}
function show(list: string, result: Json) {
  const { [list]: rows, ...rest } = result;
  print(has('text') ? table((rows ?? []) as Json[], rest) : result);
}

type Column = { name: string; type: string; pk?: boolean };
type Table = { name: string; kind: string; approx_rows: number | null; comment?: string | null; columns?: Column[]; columns_total?: number;
  defaults?: Record<string, string>; constraints?: { name: string; definition: string; validated: boolean }[];
  indexes?: Json[]; triggers?: Json[]; definition?: string;
};
type Circle = {
  workspace_slug: string; slug: string; description: string; head: number; allow_agent_ddl: boolean; permissions: { write: boolean };
  tables?: Table[]; tables_total: number; tables_next_offset?: number;
  freshness?: { last_commit_at: string | null; stale_count: number | null; unregistered_files_count: number | null; files_table_issue?: string;
    review_due?: { total: number; by_table: Record<string, number> } | null };
};
type Discovery = { workspace_guidance?: Record<string, string>; circles: Circle[]; hint?: string; caller?: { token_id?: string; label: string; scopes: string[]; write_circle_ids?: string[] | null; expires_at: string | null; reach: unknown; covers_new_circles?: boolean } };
const clip = (text: string | null | undefined, max: number) => text && text.length > max ? text.slice(0, max - 1) + '…' : text;

function describe(c: Circle) {
  return compact({
    circle: c.workspace_slug + '/' + c.slug, head: c.head, write: c.permissions.write, ddl: c.allow_agent_ddl, tables_total: c.tables_total,
    last_commit_at: c.freshness?.last_commit_at, stale: c.freshness?.stale_count || undefined,
    unregistered_files: c.freshness?.unregistered_files_count || undefined, files_table_issue: c.freshness?.files_table_issue,
    review_due: c.freshness?.review_due?.total ? c.freshness.review_due : undefined,
  });
}

async function discover() {
  const [circle] = options.positionals;
  const cursor = integer('cursor', 0, 1e6, 0);
  integer('limit', 1, HUB_ROWS, DEFAULT_ROWS);
  const hub = connect();
  if (!circle) {
    const { circles, caller, workspace_guidance } = await hub.call<Discovery>('discover', {});
    const page = pageOf(circles.slice(cursor).map((c) => ({ ...describe(c), ...compact({ description: clip(c.description, 160) }) })));
    const more = cursor + page.length < circles.length;
    return show('circles', {
      ...compact({ workspace_guidance }), circles: page, circles_total: circles.length,
      ...(more ? { truncated: true, next_cursor: cursor + page.length } : {}),
      ...(caller ? { caller: {
        ...compact({ token_id: caller.token_id, label: caller.label, scopes: caller.scopes, expires_at: caller.expires_at, reach: caller.reach, covers_new_circles: caller.covers_new_circles }),
        // Keep []: it means the token cannot write to any circle. Null means no restriction.
        ...(caller.write_circle_ids ? { write_circle_ids: caller.write_circle_ids } : {}),
      } } : {}),
    });
  }
  let first: Circle | undefined;
  let workspace_guidance: Discovery['workspace_guidance'];
  const tables: Json[] = [];
  let detailsOmitted = false;
  let next: number | undefined = cursor;
  do {
    const { circles: [c], workspace_guidance: notes, hint }: Discovery = await hub.call('discover', { circle, ...(next ? { tables_offset: next } : {}) });
    if (!c) throw new McpError('Circle not found: ' + circle, { status: 404 });
    first ??= c;
    workspace_guidance ??= notes;
    detailsOmitted ||= !!hint?.includes('Catalog details omitted');
    tables.push(...(c.tables ?? []).map((t) => compact({
      name: t.name, kind: t.kind === 'table' ? undefined : t.kind, rows: t.approx_rows,
      // * marks a primary key column.
      columns: (t.columns ?? []).map((col) => col.name + (col.pk ? '*' : '') + ' ' + col.type),
      columns_total: t.columns_total, comment: clip(t.comment, 160),
      defaults: Object.keys(t.defaults ?? {}).length ? t.defaults : undefined,
      constraints: t.constraints, indexes: t.indexes, triggers: t.triggers, definition: t.definition,
    })));
    const prev: number = next ?? 0;
    next = typeof c.tables_next_offset === 'number' && Number.isSafeInteger(c.tables_next_offset) && c.tables_next_offset > prev
      ? c.tables_next_offset
      : undefined;
  } while (has('all') && next !== undefined);
  const page = pageOf(tables);
  const end = cursor + page.length;
  show('tables', {
    ...describe(first), ...compact({ workspace_guidance, description: first.description }), tables: page,
    ...(end < first.tables_total && page.length ? { truncated: true, next_cursor: end } : {}),
    ...(detailsOmitted ? { hint: 'Catalog details omitted. Name tables with ctx call discover --json-body \'{"circle":"<circle>","tables":["<table>"]}\'' } : {}),
  });
}

type Result = { head?: number; rows: Json[]; truncated?: boolean; truncated_by?: string; matched_at_least?: number; expired_rows?: { count: number; column: string; indices: number[] } };
async function queryAll(circle: string, sql: string, key: string) {
  if (!has('all') || has('limit')) throw usage('Use --key with --all and omit --limit');
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(key)) throw usage('--key must be a single column name');
  const hub = connect();
  const source = sql.trim().replace(/;$/, '');
  const column = `"${key}"`;
  const head = async () => (await hub.call<Discovery>('discover', { circle, detail: 'summary', tables: [] })).circles[0]?.head;
  const start = await head();
  const rows: Json[] = [];
  const expired: number[] = [];
  const seen = new Set<string | number>();
  let cursor: string | number | undefined;
  const fail = (message: string) => new CliError('failed', message, 'ctx help query', { code: 'pagination_failed' });
  for (let page = 0; page < 10000; page++) {
    const where = cursor === undefined ? '' : ` WHERE ${column} > $1`;
    const result = await hub.call<Result>('query', {
      circle, sql: `SELECT * FROM (\n${source}\n) AS _sc_q${where} ORDER BY ${column} ASC NULLS FIRST`,
      ...(cursor === undefined ? {} : { params: [cursor] }),
    });
    if (!result.rows.length && result.truncated) throw fail('Truncated page returned no cursor');
    // Page indices become positions in the combined rows.
    for (const i of result.expired_rows?.indices ?? []) expired.push(rows.length + i);
    for (const row of result.rows) {
      const value = row[key];
      if (typeof value !== 'string' && typeof value !== 'number')
        throw fail('--key must select a non-null string or number on every row');
      // PostgreSQL determines text order (including collations and bigint strings).
      if (seen.has(value) || (typeof value === 'number' && typeof cursor === 'number' && value <= cursor))
        throw fail('Pagination key did not advance. Use a unique key');
      if (Object.values(row).some(v => v && typeof v === 'object' && '$truncated_bytes' in v))
        throw fail('A cell was truncated. Select smaller columns or use circle export');
      seen.add(value);
      cursor = value;
      rows.push(row);
    }
    if (!result.truncated) {
      const end = await head();
      const warning = start === undefined || end === undefined ? 'Could not verify circle head during pagination'
        : start !== end ? `Circle head moved from ${start} to ${end} during pagination. Rows may be inconsistent` : undefined;
      return show('rows', {
        ...(warning ? { warning } : {}),
        ...(expired.length ? { expired_rows: { count: expired.length, column: 'expires_at', indices: expired } } : {}), rows,
      });
    }
  }
  throw fail('Pagination exceeded 10000 pages. Narrow the query');
}

async function query() {
  const circle = required(0, '<circle>');
  let sql = required(1, '"<sql>"');
  if (sql === '-') sql = await input('-', 'sql');
  if (!sql.trim()) throw usage('The SQL is empty');
  integer('limit', 1, HUB_ROWS, DEFAULT_ROWS);
  if (has('key')) preflight('query', { circle, sql });
  if (has('key')) return queryAll(circle, sql, options.values.key!);
  const { head, rows, truncated, truncated_by, matched_at_least, expired_rows } = await connect().call<Result>('query', { circle, sql });
  const page = pageOf(rows);
  const cut = page.length < rows.length;
  const expired = expired_rows?.indices.filter((i) => i < page.length) ?? [];
  show('rows', {
    ...(head === undefined ? {} : { head }),
    ...(expired.length ? { expired_rows: { ...expired_rows, count: expired.length, indices: expired } } : {}),
    ...(cut || truncated ? {
      truncated: true, truncated_by: cut ? (page.length === integer('limit', 1, HUB_ROWS, DEFAULT_ROWS) ? 'limit' : 'default 4 KB') : truncated_by,
      returned: page.length, matched_at_least: matched_at_least ?? rows.length,
    } : {}),
    rows: page,
  });
}

async function wait() {
  const circle = required(0, '<circle>');
  const { url } = credentials();
  const endpoint = new URL(url);
  endpoint.pathname = endpoint.pathname.replace(/\/mcp$/, '/api/circles/' + encodeURIComponent(circle) + '/head');
  const deadline = Date.now() + integer('timeout', 1, 600, 300) * 1000;
  let since = has('since-head') ? integer('since-head', 0, Number.MAX_SAFE_INTEGER, 0) : undefined;
  let head = since;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    if (since !== undefined) {
      endpoint.searchParams.set('since_head', String(since));
      endpoint.searchParams.set('wait_seconds', String(Math.min(25, Math.ceil(remaining / 1000))));
    }
    const signal = AbortSignal.timeout(remaining);
    try {
      const response = await fetch(endpoint, { headers: { authorization: 'Bearer ' + secret }, redirect: 'error', signal });
      if (!response.ok) throw new McpError('Head request returned HTTP ' + response.status, { status: response.status });
      const body = JSON.parse(await readBoundedText(response, 32768)) as { head: number; changed?: boolean };
      if (!Number.isSafeInteger(body.head) || body.head < 0) throw new TransportError('Invalid circle head');
      head = body.head;
      if (since !== undefined && head > since) return print({ changed: true, head, since_head: since });
      if (since !== undefined && body.changed === undefined) throw new McpError('Hub does not support wait_seconds');
      since ??= head;
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof McpError || error instanceof TransportError) throw error;
      throw new TransportError('Could not read circle head');
    }
  }
  print({ changed: false, head: head ?? null, since_head: since });
  process.exitCode = 124;
}

async function commit() {
  const { values, positionals } = options;
  const circle = required(0, '<circle>');
  if (positionals[1] !== undefined && positionals[1] !== '-') throw usage('Unexpected argument: ' + positionals[1] + '. Pass SQL with --sql or --file');
  const sources = [values.file, values.sql, positionals[1]].filter((v) => v !== undefined);
  if (sources.length !== 1) throw usage('Pass the SQL once: --file <path>, --sql "<sql>" or - for stdin');
  const head = values['expected-head'];
  if (has('no-head-check') ? head !== undefined : head === undefined)
    throw usage(head === undefined ? 'Missing --expected-head. Read the current head first, or pass --no-head-check for an atomic claim'
      : 'Use either --expected-head or --no-head-check', again('discover', circle));
  if (head !== undefined && (!/^(?:\d+|null|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(head) || (/^\d+$/.test(head) && !Number.isSafeInteger(Number(head)))))
    throw usage('--expected-head must be a head number or commit ID, not ' + head);
  const { key } = values;
  if (key !== undefined && !/^[\w.:-]{1,128}$/.test(key)) throw usage('--key takes 1-128 letters, digits, dots, colons, dashes or underscores');
  const sql = values.sql !== undefined && values.sql !== '-' ? values.sql : await input(values.file ?? '-', '--file');
  if (!sql.trim()) throw usage('The SQL is empty');
  const title = values.message ?? 'ctx commit: ' + (values.file && values.file !== '-' ? basename(values.file) : sql.trim().split(/\r?\n/)[0]).slice(0, 100);
  if (title.length > 500) throw usage('--message is too long');

  const args = {
    circle, sql, message: title, idempotency_key: key,
    ...(head === undefined ? {} : { expected_head: /^\d+$/.test(head) ? Number(head) : head.toLowerCase() === 'null' ? null : head }),
    ...(has('dry-run') ? { dry_run: true } : {}),
  };
  if (key && !has('dry-run')) preflight('commit', args);
  const hub = connect();
  if (key && !has('dry-run')) {
    // Deprecation window: honor legacy message-tagged [key:...] commits created before migration 030.
    const suffix = ' [key:' + key + ']';
    const { rows: [prior] } = await hub.call<Result>('query', {
      circle,
      sql: 'SELECT id, created_at FROM _commits WHERE right(message, length($1::text)) = $1::text AND reverts_commit_id IS NULL ORDER BY created_at DESC LIMIT 1',
      params: [suffix],
    });
    if (prior) {
      return print({
        replayed: true,
        commit_id: prior.id,
        committed_at: prior.created_at,
        notice: 'Matched legacy message-tagged [key:...] commit; new keyed commits use server-side idempotency_key (legacy fallback is deprecated).',
      });
    }
  }
  const { circle: _c, source_actor: _s, untrusted_content: _u, ...result } = await hub.call<Json>('commit', args);
  print(compact({ ...result, ...(result.idempotent_replay ? { replayed: true } : {}), truncated: result.truncated || undefined }));
}

type Commit = { id: string; head: number; message: string; author_email?: string; author_agent_label?: string; created_at: string;
  tables_touched?: string[]; row_changes_count?: number };
async function revert() {
  const circle = required(0, '<circle>');
  const commit_id = required(1, '<commit_id>');
  const agent_label = options.values.agent;
  print(await connect().call('history', { circle, action: 'revert', commit_id, agent_label }));
}

async function history() {
  const circle = required(0, '<circle>');
  const limit = integer('limit', 1, HUB_ROWS, DEFAULT_ROWS);
  const { commits, truncated } = await connect().call<{ commits: Commit[]; truncated?: boolean }>('history', {
    circle, action: 'log', limit: Math.min(limit + 1, HUB_ROWS),
  });
  const page = pageOf(commits.map((c) => compact({
    head: c.head, commit_id: c.id, at: c.created_at, by: c.author_agent_label ?? c.author_email, message: clip(c.message, 200),
    tables: c.tables_touched, row_changes: c.row_changes_count,
  })));
  show('commits', { commits: page, ...(truncated || page.length < commits.length ? { truncated: true, returned: page.length } : {}) });
}

function rejectedToken(code?: string) {
  // Only the resolver's fixed source label is safe here. again() would echo flag values.
  const { source } = hub();
  const message = 'HTTP 401: token from ' + source.source + ' rejected. Ask your human for a reconnect prompt, then run ctx doctor with the same settings.';
  return new CliError('auth', message, has('token-file') || has('workspace') || has('url') ? 'ctx help doctor' : 'ctx doctor', { code });
}

async function doctor() {
  const { url, source } = credentials();
  observedUrl = url;
  const me = await verifyToken(url, secret, {
    client: 'ctx',
    timeoutMs: timeoutMs(),
    onServerBuild: (builds: Record<string, string>) => {
      observedBuilds = { ...observedBuilds, ...builds };
    },
  }) as {
    ok: boolean; status: number | null; code: string | null; error?: string; token_label?: string; token_scopes?: string[]; accessible_circles?: number;
  };
  if (!me.ok) {
    if (me.status === 401) throw rejectedToken(me.code || undefined);
    const why = [me.status && 'HTTP ' + me.status, me.error ?? me.code].filter(Boolean).join(': ');
    if (me.status === 403)
      throw new CliError('auth', 'The hub rejected the token from ' + source.source + ' (' + why + '). Ask your human for a reconnect prompt', again('doctor'), { code: me.code || 'auth' });
    if (/abort/i.test(me.error ?? '')) throw new CliError('timeout', 'No answer from ' + url + ' within ' + timeoutMs() / 1000 + 's', again('doctor'), { retryable: true });
    throw new CliError('transport', 'No usable answer from ' + url + ' (' + why + ')', again('doctor'), { retryable: me.status === null || me.status >= 500 });
  }
  const { safe } = source.file ? describePermissions(source.file) : { safe: true };
  if (!safe) throw new CliError('conflict', 'Auth works, but other users can read ' + source.file + '. Run chmod 600 on it', again('doctor'), { code: 'unsafe_permissions' });
  const result = compact({
    ok: true, url, token_source: source.source, token_file: source.file, label: me.token_label, scopes: me.token_scopes,
    circles: me.accessible_circles, version: VERSION, build: buildId(),
  });
  print(result);
}

type Report = Awaited<ReturnType<typeof previewVault>>;
/** Counts plus the rows that need attention. */
function summarize({ files, comparison, excluded, duplicate_basenames, retained, blockers }: Report) {
  const changes: Record<string, number> = {};
  const problems: Json[] = [];
  for (const { source_path, change, edges = [] } of files) {
    changes[change] = (changes[change] ?? 0) + 1;
    for (const { raw, state } of edges) if (state !== 'resolved') problems.push({ source_path, raw, state });
  }
  const lists = { blockers, link_problems: problems, excluded, duplicate_basenames, retained };
  const result: Json = { comparison, files: files.length, changes };
  let room = LIST_BYTES;
  for (const [name, all] of Object.entries(lists)) {
    const kept: unknown[] = [];
    for (const item of all) {
      room -= Buffer.byteLength(JSON.stringify(item)) + 1;
      if (room < 0 || kept.length === DEFAULT_ROWS) break;
      kept.push(item);
    }
    if (kept.length) result[name] = kept;
    if (kept.length < all.length) Object.assign(result, { truncated: true, [name + '_total']: all.length });
  }
  return result;
}

async function sync() {
  const { values: { root, out, circle, namespace }, positionals: [action] } = options;
  if (!['preview', 'import', 'export'].includes(action)) throw usage(action ? 'Unknown sync action: ' + action : 'Name preview, import or export');
  if (action === 'export' ? !out : !root) throw usage('Missing ' + (action === 'export' ? '--out <dir>' : '--root <dir>'));
  if (action === 'export' ? root : out) throw usage((root ? '--root' : '--out') + ' is not used by ctx sync ' + action);
  if (action === 'preview' && !circle && !namespace) {
    const report = await previewVault({ root: root! });
    return print(has('all') ? report : summarize(report));
  }
  if (!circle?.trim() || !namespace?.trim()) throw usage('Pass both --circle and --namespace');
  const scope = { circle, namespace, transport: connect() };
  if (action === 'export') {
    const { output, files } = await exportVault({ output: out!, ...scope });
    return print({ output, files: has('all') ? files : files.length });
  }
  const report = action === 'preview' ? await previewVault({ root: root!, scope }) : await importVault({ root: root!, ...scope });
  print(has('all') ? report : summarize(report));
}

async function call() {
  const tool = required(0, '<tool>');
  let text = options.values['json-body'];
  if (text === undefined) throw usage('Missing --json-body');
  if (text === '-') text = await input('-', '--json-body');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw usage('--json-body must be a JSON object');
  const args = body as Json;
  if (destructiveActions.has(String(args.action)) && isWrite(tool, args) && !has('yes'))
    throw new CliError('conflict', tool + ' ' + args.action + ' removes or reverses data. Repeat the command with --yes to confirm', 'ctx help call', { code: 'confirmation_required' });
  print(await connect().call(tool, args));
}

async function mcp() {
  const { url, source } = hub();
  process.exitCode = await runBridge({
    url,
    source,
    tool: 'ctx',
    scriptPath: fileURLToPath(import.meta.url),
    ...(has('timeout') ? { timeoutMs: timeoutMs() } : {}),
    log: (text: string) => process.stderr.write('ctx mcp: ' + text + '\n'),
  });
}

async function update() {
  const [sub = 'status', policyArg] = options.positionals;
  const scriptPath = fileURLToPath(import.meta.url);
  if (sub === 'status') {
    if (policyArg !== undefined || has('check') || has('scheduled') || has('server-trigger'))
      throw usage('ctx update status takes no extra arguments', 'ctx help update');
    return print(getUpdateStatus({ tool: 'ctx', scriptPath }));
  }
  if (sub === 'policy') {
    if (!validUpdatePolicy(policyArg) || has('check') || has('scheduled') || has('server-trigger'))
      throw usage('Usage: ctx update policy auto|notify|off', 'ctx help update');
    return print(writeUpdatePolicy(policyArg));
  }
  if (sub === 'now') {
    if (policyArg !== undefined) throw usage('Unexpected argument: ' + policyArg, 'ctx help update');
    const url = normalizeUrl(options.values.url ?? (process.env.SHARED_CONTEXT_URL || DEFAULT_URL)) as string;
    try {
      const result = await runUpdateNow({
        tool: 'ctx',
        url,
        scriptPath,
        check: has('check'),
        scheduled: has('scheduled'),
        serverTrigger: has('server-trigger'),
        expectedBuild: options.values['expected-build'],
      });
      return print(result);
    } catch (error) {
      const err = error as Error & { stage?: string; code?: string };
      if (err.stage === 'install_check') {
        throw new CliError('conflict', err.message, 'ctx update status', { code: err.code || 'unmanaged' });
      }
      throw new CliError('transport', err.message, 'ctx update status', { code: err.stage || 'update_failed', retryable: true });
    }
  }
  throw usage('Unknown update action: ' + sub + '. Use status, now, or policy', 'ctx help update');
}

const run: Record<string, () => unknown> = {
  discover, query, wait, commit, history, revert, doctor, sync, mcp, call, update,
  version: () => print(has('text') ? 'ctx ' + VERSION + ' (build ' + buildId() + ')' : { version: VERSION, build: buildId() }),
};

function explain(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const { command, positionals, values } = options;
  const circle = command === 'call' || command === 'sync' ? values.circle : positionals[0];
  const inspect = again(circle ? 'history' : 'discover', circle);
  const wrote = !!client?.wrote;
  // With a key, repeating a write is safe even when its outcome is unknown.
  const safe = !wrote || !!values.key;
  if (error instanceof TransportError)
    return wrote
      ? new CliError(error.timeout ? 'timeout' : 'transport', error.message + '. The write may have been applied', inspect, { code: 'outcome_unknown', retryable: safe })
      : new CliError(error.timeout ? 'timeout' : 'transport', error.message, again('doctor'), { retryable: true });
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof McpError) {
    const { status = 0, rpc } = error.details;
    const code = typeof error.details.code === 'string' && error.details.code ? error.details.code : undefined;
    const head = typeof error.details.head === 'number' || typeof error.details.head === 'string' ? error.details.head : undefined;
    const retryable = error.details.retryable === true;
    if (code === 'storage_delete_pending')
      return new CliError('transport', 'Deletion committed. Retry cleanup with the same delete JSON on stdin (same file_id).',
        again('call', 'files') + ' --json-body - --yes', { code, retryable: true });
    if (rpc === -32602) return usage(message + (message === 'Unknown tool' ? ': ' + positionals[0] : ''));
    if (status === 401) return rejectedToken(code);
    if (status === 403) return new CliError('auth', message, again('discover'), { code });
    if (status === 404) return new CliError('not_found', message + (circle && !message.includes(circle) ? ' (' + circle + ')' : ''), again('discover'), { code });
    if (status === 409 || status === 410) return new CliError('conflict', message + (head === undefined ? '' : ' Current head: ' + head), inspect, { code, retryable });
    if (status === 429 || status >= 500 || rpc === -32603) return new CliError('transport', message, wrote ? inspect : again('doctor'), { code, retryable: safe });
    return new CliError('failed', message, command ? 'ctx help ' + command : 'ctx help', { code, retryable });
  }
  if (error instanceof VaultRootError) return usage(message);
  return new CliError('failed', message, 'ctx help ' + command);
}

/** One JSON line of at most 1,024 bytes. The message gives way first, then a long follow-up. */
function report(error: CliError) {
  const redact = (text: string) => redactSecrets(client ? client.redact(text) : text, secret) as string;
  const redactNext = (text: string) => (client ? client.redactExact(text) : redactExactSecrets(text, secret)) as string;
  const code = redact(error.code).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 40) || 'failed';
  let message = redact(error.message);
  let next = redactNext(error.next);
  if (Buffer.byteLength(next) > 100) next = 'ctx help ' + (options.command ?? '');
  if (/[\x00-\x1f\x7f]/.test(next)) next = 'ctx help';
  const line = () => JSON.stringify({ code, message, retryable: error.retryable, write_sent: !!client?.wrote, next: next.trim() });
  // The newline is the last byte.
  while (Buffer.byteLength(line()) > 1023 && message) {
    const body = [...message.replace(/…$/, '')];
    message = body.length > 4 ? body.slice(0, -4).join('') + '…' : '';
  }
  if (Buffer.byteLength(line()) > 1023) next = 'ctx help';
  process.stderr.write(line() + '\n');
  process.exitCode = error.exit;
}

// A closed pipe, as in `ctx query … | head -1`, is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});

try {
  const { command, values } = parse(process.argv.slice(2));
  if (values.help)
    process.stdout.write(!command && values.all && values.json ? JSON.stringify(catalog()) + '\n' : command ? commandHelp(command) : rootHelp());
  else {
    await run[command!]();
    if (
      observedUrl &&
      command &&
      command !== 'update' &&
      command !== 'version' &&
      command !== 'mcp' &&
      !values['dry-run']
    ) {
      maybeScheduleAutoUpdate({
        tool: 'ctx',
        url: observedUrl,
        serverBuilds: observedBuilds,
        scriptPath: fileURLToPath(import.meta.url),
      });
    }
  }
} catch (error) {
  report(explain(error));
}
