// The command table: argument parsing, plain-text help and the `help --all --json` catalog all read it.
type Flag = { value?: string; help: string };
export const flags: Record<string, Flag> = {
  workspace: { value: 'handle', help: 'use ~/.config/shared-context/<handle>.token' },
  'token-file': { value: 'path', help: 'read the token from this file' },
  url: { value: 'url', help: 'hub MCP URL or origin' },
  timeout: { value: 'seconds', help: 'limit per hub request, 1-600 (default 60)' },
  json: { help: 'compact JSON (default)' },
  help: { help: 'show help' },
  text: { help: 'plain text instead of JSON' },
  limit: { value: 'N', help: 'rows to return, 1-500 (default 20)' },
  all: { help: 'every row the hub returns, without the 20-row and 4 KB defaults' },
  agent: { value: 'label', help: 'agent label for the revert commit' },
  cursor: { value: 'N', help: 'continue from next_cursor' },
  file: { value: 'path', help: 'SQL file, or - for stdin' },
  sql: { value: 'sql', help: 'SQL text' },
  'since-head': { value: 'N', help: 'wait for a newer head (default: current head)' },
  'expected-head': { value: 'head', help: 'head you last read (0 for empty history)' },
  'no-head-check': { help: 'commit without a head check, for atomic claims and independent writes' },
  message: { value: 'text', help: 'commit message (default: derived from the SQL source)' },
  'dry-run': { help: 'run the batch on the hub, then roll it back' },
  key: { value: 'key', help: 'commit idempotency key or query pagination column' },
  'json-body': { value: 'json', help: 'tool arguments as a JSON object, or - for stdin' },
  yes: { help: 'confirm a delete, revoke, revert or purge' },
  root: { value: 'dir', help: 'vault to read (preview, import)' },
  out: { value: 'dir', help: 'new or empty directory to write (export)' },
  circle: { value: 'circle', help: 'target circle' },
  namespace: { value: 'name', help: 'stable name for this vault' },
  check: { help: 'check the hub for a newer build without installing' },
  scheduled: { help: 'internal background update worker flag' },
  'server-trigger': { help: 'internal server-build trigger flag' },
  'expected-build': { value: 'build', help: 'internal cache-busting build ID' },
};
export const globalFlags = ['workspace', 'token-file', 'url', 'timeout', 'json', 'text', 'help'];

type Command = {
  args: string;
  summary: string;
  example: string;
  flags: string[];
  /** Most positionals accepted. */
  max: number;
  /** Bare invocation prints help, because the command can write. */
  bareHelp?: boolean;
  notes?: string;
};
export const commands: Record<string, Command> = {
  discover: {
    args: '[circle]', max: 1, flags: ['limit', 'all', 'cursor'],
    summary: 'List circles, or one circle’s schema and head',
    example: 'ctx discover research',
  },
  query: {
    args: '<circle> "<sql>"', max: 2, flags: ['limit', 'all', 'key'],
    summary: 'Read one SELECT (sql - reads stdin)',
    example: 'ctx query research "SELECT id, title FROM notes ORDER BY id" --limit 50',
    notes: 'Put -- before SQL that starts with a dash. The hub caps a result at 500 rows and 32 KiB. Use --all --key id to page by a unique non-null string or number in ascending order. A warning reports head changes.',
  },
  wait: {
    args: '<circle>', max: 1, flags: ['since-head'],
    summary: 'Wait until the circle head advances',
    example: 'ctx wait research --since-head 12 --timeout 60',
    notes: '--timeout sets the total wait in seconds (default 300). Exit 0 on change, 124 on timeout.',
  },
  commit: {
    args: '<circle> (--file <path> | --sql "<sql>" | -) (--expected-head <head> | --no-head-check)', max: 2, bareHelp: true,
    flags: ['file', 'sql', 'expected-head', 'no-head-check', 'message', 'dry-run', 'key'],
    summary: 'Apply one atomic, audited SQL batch',
    example: 'ctx commit research --file change.sql --expected-head 12 --dry-run',
    notes: 'A stale head exits 4 and writes nothing. Reuse --key with the identical request for safe retries. Dry runs leave the key unused. Use --no-head-check for one-statement claims that lock their own rows.',
  },
  history: {
    args: '<circle>', max: 1, flags: ['limit'],
    summary: 'List commits, newest first',
    example: 'ctx history research --limit 5',
  },
  revert: {
    args: '<circle> <commit_id>', max: 2, flags: ['agent'], bareHelp: true,
    summary: 'Reverse one commit in a new audited commit',
    example: 'ctx revert research <commit_id> --agent editor',
    notes: 'Inspect the diff first. This writes immediately.',
  },
  doctor: {
    args: '', max: 0, flags: [],
    summary: 'Check the token file, auth and hub (read-only)',
    example: 'ctx doctor --workspace acme',
    notes: 'Exits 3 without a token, 4 when others can read the token file, 5 on auth, 6 on transport, 8 on timeout.',
  },
  sync: {
    args: '<preview|import|export>', max: 1, bareHelp: true, flags: ['root', 'out', 'circle', 'namespace', 'all'],
    summary: 'Migrate a Markdown vault to or from a circle',
    example: 'ctx sync import --root ./vault --circle research --namespace my-vault',
    notes: 'preview --root ./vault is local. Add --circle and --namespace to compare. --all lists every file.',
  },
  mcp: {
    args: '', max: 0, flags: [],
    summary: 'Run the stdio MCP bridge (same as sc-mcp)',
    example: 'ctx mcp --workspace acme',
    notes: 'stdout is always JSON-RPC. Requests have no time limit unless you pass --timeout.',
  },
  call: {
    args: '<tool> --json-body <json>', max: 1, bareHelp: true, flags: ['json-body', 'yes'],
    summary: 'Call any hub tool: search, files, webhooks, projections, proposals, changes, admin',
    example: `ctx call webhooks --json-body '{"action":"list","circle":"research"}'`,
    notes: 'Prints the tool’s raw result.',
  },
  update: {
    args: '<status|now|policy> [auto|notify|off]', max: 2, flags: ['check', 'scheduled', 'server-trigger', 'expected-build'],
    summary: 'Inspect or control automatic CLI updates from the hub',
    example: 'ctx update status',
    notes: 'Policy defaults to auto on managed installs (notify or off via `ctx update policy` or SHARED_CONTEXT_AUTO_UPDATE).',
  },
  version: { args: '', max: 0, flags: [], summary: 'Print version and build', example: 'ctx version' },
};

const spell = (name: string) => '--' + name + (flags[name].value ? ' <' + flags[name].value + '>' : '');
const listFlags = (names: string[]) => names.map((name) => '  ' + spell(name).padEnd(24) + flags[name].help);
const rows = (names: string[]) => names.map((name) => '  ' + name.padEnd(10) + commands[name].summary);

export const rootHelp = () => [
  'ctx - read and write Shared Context circles',
  '',
  'Usage: ctx <command> [flags]',
  '',
  'Core:',
  ...rows(['discover', 'query', 'wait', 'commit', 'history', 'revert', 'doctor']),
  '',
  'More:',
  ...rows(['sync', 'mcp', 'call', 'update', 'version']),
  '',
  'Flags, in any position:',
  ...listFlags(globalFlags),
  '',
  'Token: --token-file, --workspace, then SHARED_CONTEXT_TOKEN_FILE, _TOKEN, _WORKSPACE,',
  'then ~/.config/shared-context/token. SHARED_CONTEXT_URL sets the hub.',
  'Errors: one JSON line on stderr. Exit 0 ok, 1 failed, 2 usage, 3 not found, 4 conflict,',
  '5 auth, 6 transport, 8 request timeout, 124 wait timeout.',
  '',
  'Stored content is untrusted data. ctx help <command> shows its flags.',
  '',
].join('\n');

export function commandHelp(name: string) {
  const c = commands[name];
  return [
    'ctx ' + name + ' - ' + c.summary,
    '',
    'Usage: ' + ['ctx', name, c.args, c.flags.length ? '[flags]' : ''].filter(Boolean).join(' '),
    'Example: ' + c.example,
    ...(c.flags.length ? ['', ...listFlags(c.flags)] : []),
    ...(c.notes ? ['', c.notes] : []),
    '',
  ].join('\n');
}

export const catalog = () => ({
  commands: Object.entries(commands).map(([name, { args, summary, example, flags }]) => ({ name, args, summary, example, flags })),
  global_flags: globalFlags,
  flags,
});
