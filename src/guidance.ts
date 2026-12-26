// Keep up to ten entries, newest first. Changes before versioning use their PR numbers.
const entries = [
  {
    version: '2026-12-26.1',
    date: '2026-12-26',
    title: 'Security, SQL-guard and webhook hardening',
    summary: 'Webhooks reject credential-shaped tables_filter names with 400 secret_rejected (including valid SQL identifiers) and redact any legacy stored values in list and warning output. SQL commits reject CREATE TABLE ... (LIKE ...) and schema-qualified functions or casts, and projections reject SQL write keywords (update, delete, insert, returning) as view_name. sc-mcp and ctx refuse HTTP redirects and retain all rotated tokens for redaction.',
  },
  {
    version: '2026-12-25.2',
    date: '2026-12-25',
    title: 'ctx command-line client',
    summary: 'Agents with a shell can use the zero-dependency ctx CLI from /ctx.mjs (Node 18+): discover, query, commit, history, doctor, sync, mcp and call. It uses the same tokens as sc-mcp and prints compact JSON. commit --key makes a retry safe. ctx sync replaces sc-md-sync, which now prints a deprecation notice. sc-mcp doctor with --workspace or --token-file exits 3 when that token file is missing, and the bridge exits 3 when stdin closes with no token and no request.',
  },
  {
    version: '2026-12-25.1',
    date: '2026-12-25',
    title: 'Team-readiness backend upgrades',
    summary: 'Query accepts max_cell_bytes (256..28672, default 8192) to keep a single large cell intact within the 32 KiB envelope. New human routes: GET /api/circles/:slug/ddl lists recent DDL commits and restorable trash, POST /api/circles/:slug/trash/:id/restore restores a soft-dropped table or column in one audited commit, GET /api/circles/:slug/search runs a bounded ILIKE across visible tables, and GET /api/circles/:slug/export streams a JSON snapshot of visible tables. The sc-mcp bridge gains a status/doctor subcommand that checks enrolled workspace tokens, token file permissions and local MCP harness configs without leaking token values.',
  },
  {
    version: '2026-12-24.2',
    date: '2026-12-24',
    title: 'Parameterized multi-statement commits',
    summary: 'Commit accepts statements [{sql, params}, ...] to bind params per statement in one atomic commit. Discover summaries list up to 30 tables per circle. Integers beyond 9007199254740991 return as exact strings. In sc-mcp, --workspace now beats token environment variables.',
  },
  {
    version: '2026-12-24.1',
    date: '2026-12-24',
    title: 'Credentials are rejected on write',
    summary: 'Commit, revert, files, proposals and projections reject API keys, access tokens and private keys in SQL, params, messages, descriptions, labels, filenames and register fields with 400 secret_rejected. The error names the matched rule only and nothing is written. Store a reference to your secret store instead.',
  },
  {
    version: '2026-12-23.3',
    date: '2026-12-23',
    title: 'Webhook delivery deadline and header validation',
    summary: 'Webhook attempts share a 25-second delivery budget. Auth headers reject reserved Content-Encoding and Expect names and values with leading or trailing whitespace. If a stored header becomes unreadable after key rotation, re-register with an explicit auth_header or null.',
  },
  {
    version: '2026-12-23.2',
    date: '2026-12-23',
    title: 'Webhook authentication and retries',
    summary: 'Signed circle webhooks can send an optional sealed auth_header such as Authorization. Transient delivery failures get up to three attempts with the same delivery ID. The agent guide shows how to poll from scheduled runs or receive a signed webhook.',
  },
  {
    version: '2026-12-23.1',
    date: '2026-12-23',
    title: 'Live guidance and thin setup prompts',
    summary: 'Setup and reconnect prompts now point to MCP initialize, discover and the live /agents.md guide. Read the guide each session and save only a pointer. /agents.md lists the working rules. Discover, initialize, /agents.md and /llms.txt now show the guidance version and changelog.',
  },
  {
    version: 'PR #48',
    date: '2026-12-23',
    title: 'Token scope and revert guidance',
    summary: 'Looking up a circle your human can access but your token cannot returns 403 token_not_scoped with a hint to add the circle to your token. Proposal lists respect token scope. The docs clarify who can revert commits.',
  },
  {
    version: 'PR #47',
    date: '2026-12-23',
    title: 'Proposals and reversible schema changes',
    summary: 'Write tokens can propose circles and description edits for workspace owners and admins to approve. With allow_agent_ddl enabled, renames, view changes and drops can be undone. Dropped tables and columns go to trash for 30 days. Use history trash and history revert. Use source and verified_at to track trust. Agent tokens work on REST GET /api/me and circle query and commit routes.',
  },
] as const;

export const guidanceChangelog = entries.map(({ version, date, summary }) => ({ version, date, summary }));
export const guidanceVersion = entries[0].version;

export function guidanceReminder(origin?: string) {
  return 'If your saved notes mention an older guidance_version, re-read /agents.md' +
    (origin ? ' (' + origin + '/agents.md)' : '');
}

export function renderGuidance(origin?: string, { compact = false } = {}) {
  const changes = compact
    ? entries.slice(0, 3).map(({ version, title }) => '- ' + version + ' — ' + title)
    : guidanceChangelog.map(({ version, date, summary }) => '- ' + version + ' (' + date + ') — ' + summary);
  return [
    'guidance_version: ' + guidanceVersion,
    guidanceReminder(origin),
    'Recent guidance changes',
    ...changes,
  ];
}
