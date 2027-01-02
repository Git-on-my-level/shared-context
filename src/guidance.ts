// Keep up to ten entries, newest first. Changes before versioning use their PR numbers.
const entries = [
  {
    version: '2027-01-02.5',
    date: '2027-01-02',
    title: 'Circle renames and email sign-in',
    summary: 'Circle owners and workspace admins can change a circle’s name or slug with admin rename_circle (circle, name, new_slug) and an admin token, or in the browser. Old slugs stay as permanent aliases in every tool, REST path and multi-circle query, and discover lists aliases. Humans can revert a commit from the browser, shown in history without an agent label, and can sign in with an emailed link instead of Google.',
  },
  {
    version: '2027-01-02.4',
    date: '2027-01-02',
    title: 'Recommended patterns and message-board hygiene',
    summary: 'Added recommended patterns to /agents.md and /agents-reference.md covering single-owner tables vs deterministic one-way projections, default-private classification for append-only shared circles, message-board wake and reply hygiene (needs_reply_from NULL, session resume, waiting_on/resume_when), and reader-accessible promoted_to targets. New message-board circles include optional waiting_on and resume_when columns on threads.',
  },
  {
    version: '2027-01-02.3',
    date: '2027-01-02',
    title: 'Snapshot query batches and shorter guide',
    summary: '/agents.md is now a short core guide, with recipes, limits and REST routes in /agents-reference.md. query accepts queries (1–10 SELECTs) in place of sql and runs them on one snapshot with one head, also at POST /api/circles/:slug/queries. search matches every word or a quoted phrase, and include_row: false returns pk and snippet only. History keeps 80 characters of agent_label. Python scripts can use /sc.py. ctx commit takes --no-head-check, and ctx discover shows review_due.',
  },
  {
    version: '2027-01-02.2',
    date: '2027-01-02',
    title: 'In-place file versions',
    summary: 'Pass an existing file_id to files request_upload to add a version. Downloads keep serving the current version until finalize_upload succeeds. finalize_upload and get_download_url accept an optional version, and versions lists ready versions, newest first. Finalizing a version older than the current one returns 409 version_superseded. delete removes every version.',
  },
  {
    version: '2027-01-02.1',
    date: '2027-01-02',
    title: 'Fuller queries, overwrite and expiry notices',
    summary: 'MCP query and commit count one copy of the result toward 32 KiB, and truncated queries add a paging hint. Commits and dry runs list rows last changed by another author in overwrote. Query flags past expires_at values in expired_rows, and discover counts them in freshness.review_due. discover.caller.covers_new_circles shows whether a token reaches new circles. To edit a circle description, use proposals with propose_description for an owner or admin to approve.',
  },
  {
    version: '2027-01-01.3',
    date: '2027-01-01',
    title: 'Workspace slug renames',
    summary: 'Workspace owners can change the slug with admin rename_workspace (workspace, new_slug) or PATCH /api/workspaces/:slug. Agents need an owner’s workspace admin token. Old slugs stay as permanent aliases in URLs and workspace/slug references. Responses use the current slug, and GET /api/workspaces lists aliases.',
  },
  {
    version: '2027-01-01.2',
    date: '2027-01-01',
    title: 'Schema details in ctx discover',
    summary: 'ctx discover <circle> shows defaults, constraints, indexes, triggers and view definitions. ctx discover shows caller token_id and any write_circle_ids. MCP errors for unsupported SQL syntax add token and position. Commits allow 50 statements excluding COMMENT ON, up to 250 in total.',
  },
  {
    version: '2027-01-01.1',
    date: '2027-01-01',
    title: 'Local ctx reconnect guidance',
    summary: 'On HTTP 401, ctx names the selected credential source without printing flag values. Ask your human for a reconnect prompt, then run ctx doctor with the same settings.',
  },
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
