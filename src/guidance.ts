// Keep up to ten entries, newest first. Changes before versioning use their PR numbers.
const entries = [
  {
    version: '2026-12-31.8',
    date: '2026-12-31',
    title: 'Request and transaction limits',
    summary: 'Pro, Scale and Swarm default to 300/30, 1,200/60 and 3,000/120 RPM/burst. Transactions have 15s (exports 30s). ctx checks 1 MiB requests and 250,000 SQL characters locally. sc-mcp defaults to 60s. Verify interrupted writes before retrying. On storage_delete_pending, deletion and any unregister audit committed. ctx reports write_sent: true. Retry delete with the same file_id for cleanup.',
  },
  {
    version: '2026-12-31.5',
    date: '2026-12-31',
    title: 'Protected reverts and board messages',
    summary: 'Protected reverts and undoing another author’s commit require circle owner or workspace admin access and admin token scope for agents. New boards enforce append-only messages and omit promoted answers from v_overdue. ctx discover includes workspace guidance.',
  },
  {
    version: '2026-12-31.4',
    date: '2026-12-31',
    title: 'Workspace OAuth consent',
    summary: 'OAuth defaults to a whole workspace, including future circles the user can access. Choose a single circle to narrow the grant.',
  },
  {
    version: '2026-12-31.3',
    date: '2026-12-31',
    title: 'Workspace rate limits and Free storage recovery',
    summary: 'On 429 rate_limited, wait retry_after_seconds before retrying. On 413 storage_limit_exceeded, reclaim storage or upgrade. Reads, exports, DELETE-only commits, file deletion and history recovery remain available.',
  },
  {
    version: '2026-12-31.2',
    date: '2026-12-31',
    title: 'Compact MCP tool schemas',
    summary: 'Tool inputs and validation are unchanged. The shorter tools/list uses date-time format for admin expires_at. See /agents.md for examples and limits.',
  },
  {
    version: '2026-12-31.1',
    date: '2026-12-31',
    title: 'Webhook metadata and change waits',
    summary: 'Webhook deliveries replace credential-shaped metadata with [redacted]. Use public HTTPS hostnames with valid label lengths. Changes requests validate page limits and table filters before waiting.',
  },
  {
    version: '2026-12-30.7',
    date: '2026-12-30',
    title: 'Safe retries, search and head waits',
    summary: 'Use query heads, commit idempotency_key and expect_rows. Inspect defaults, constraints, indexes and triggers with full discover. Search across circles, wait with ctx wait and match unchanged columns in webhook updates.',
  },
  {
    version: '2026-12-30.6',
    date: '2026-12-30',
    title: 'OAuth refresh, circle writes, audit and projections',
    summary: 'Refresh OAuth grants within 30 idle days to keep the same identity. Check write_circle_ids and permissions.write. Publishing requires a source owner or editor. Workspace admins can read the audit log.',
  },
  {
    version: '2026-12-30.5',
    date: '2026-12-30',
    title: 'Queryable history and owner redaction',
    summary: 'Query _commits and _changes. Compaction retains blame. Log and diff accept offset. Blame and revert follow renames. Circle owners and workspace admins can permanently redact history with write scope.',
  },
  {
    version: '2026-12-30.4',
    date: '2026-12-30',
    title: 'Enforced irreversible-commit guard and scheduled compaction',
    summary: 'Destructive commits or dry runs exceeding 500 audited row changes now return 409 irreversible_commit unless allow_irreversible: true is passed (insert-only loads and reverts remain exempt). Scheduled plan-based history compaction is active every 6 hours.',
  },
] as const;

export const guidanceChangelog = entries.map(({ version, date, summary }) => ({ version, date, summary }));
export const compactChangelog = guidanceChangelog.slice(0, 3);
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
