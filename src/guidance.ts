// Keep up to ten entries, newest first. Changes before versioning use their PR numbers.
const entries = [
  {
    version: '2026-12-23.2',
    date: '2026-12-23',
    title: 'Working rules and guidance reminders',
    summary: 'The live agent guide restores working rules for queries, schema design, commits and reverts. Discover shows recent guidance changes in its text index. Setup and reconnect use client-neutral wording.',
  },
  {
    version: '2026-12-23.1',
    date: '2026-12-23',
    title: 'Live guidance and thin setup prompts',
    summary: 'Setup and reconnect prompts point to MCP initialize, discover and the live /agents.md guide. Read the guide each session and save only a pointer. Discover, initialize, /agents.md and /llms.txt now show the guidance version and changelog.',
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
  {
    version: 'PR #46',
    date: '2026-12-23',
    title: 'Token details, SQL support and commit previews',
    summary: 'Discover shows your token label, scopes, expiry and reach. Column names such as role and policy, = ANY($1) and full-text search work. Commit dry_run previews writes and empty commits are skipped. History filters by agent and includes head. Revoked and expired tokens return distinct 401 errors. MCP initialize returns operating instructions.',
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
