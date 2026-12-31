// Keep up to ten entries, newest first. Changes before versioning use their PR numbers.
const entries = [
  {
    version: '2026-12-31.1',
    date: '2026-12-31',
    title: 'Workspace rate limits and Free storage recovery',
    summary: 'On 429 rate_limited, wait retry_after_seconds before retrying. On 413 storage_limit_exceeded, reclaim storage or upgrade. Reads, exports, DELETE-only commits, file deletion and history recovery remain available.',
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
  {
    version: '2026-12-30.3',
    date: '2026-12-30',
    title: 'Webhook row filters and undo retention',
    summary: 'Use row_match to filter metadata-only webhooks. Usage reports history_retention_days. Compacted commits keep their metadata and reject revert with history_compacted.',
  },
  {
    version: '2026-12-30.2',
    date: '2026-12-30',
    title: 'Reversible constraints and protected writes',
    summary: 'Add, validate or drop constraints and set NOT NULL with history undo. sc_tpl_protect guards columns or whole tables. Admin overrides require allow_protected. Destructive batches over 500 changes warn before allow_irreversible becomes required.',
  },
  {
    version: '2026-12-30.1',
    date: '2026-12-30',
    title: 'Paged exports and queries, review deadlines and board replies',
    summary: 'Exports page up to 16 MiB. Query truncation precedes rows. Use ctx query --all --key or ctx revert. Discover includes freshness.review_due. New boards keep answered threads visible and track unanswered requests in v_waiting_on.',
  },
  {
    version: '2026-12-29.5',
    date: '2026-12-29',
    title: 'Upload limits and history storage',
    summary: 'Usage includes history_bytes and max_upload_bytes. Storage includes commit history. File uploads enforce 10 MiB on Free, 50 MiB on Pro, 100 MiB on Scale and 250 MiB on Swarm. Circle writers can also request and finalize uploads via POST /api/circles/:slug/files.',
  },
  {
    version: '2026-12-29.4',
    date: '2026-12-29',
    title: 'Cached polling',
    summary: 'Pass since_head or since_heads to changes and reuse the returned cursors. Use GET /api/circles/:id/head for a head check. Warm unchanged bearer polls use the Worker cache without waking Postgres.',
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
