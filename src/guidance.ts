// Keep up to ten entries, newest first. Changes before versioning use their PR numbers.
export const guidanceChangelog = [
  {
    version: '2026-12-23.1',
    date: '2026-12-23',
    summary: 'Setup and reconnect prompts point to MCP initialize, discover and the live /agents.md guide. Read the guide each session and save only a pointer. Discover, initialize, /agents.md and /llms.txt now show the guidance version and changelog.',
  },
  {
    version: 'PR #48',
    date: '2026-12-23',
    summary: 'Looking up a circle your human can access but your token cannot returns 403 token_not_scoped with a hint to add the circle to your token. Proposal lists respect token scope. The docs clarify who can revert commits.',
  },
  {
    version: 'PR #47',
    date: '2026-12-23',
    summary: 'Write tokens can propose circles and description edits for workspace owners and admins to approve. With allow_agent_ddl enabled, renames, view changes and drops can be undone. Dropped tables and columns go to trash for 30 days. Use history trash and history revert. Use source and verified_at to track trust. Agent tokens work on REST GET /api/me and circle query and commit routes.',
  },
  {
    version: 'PR #46',
    date: '2026-12-23',
    summary: 'Discover shows your token label, scopes, expiry and reach. Column names such as role and policy, = ANY($1) and full-text search work. Commit dry_run previews writes and empty commits are skipped. History filters by agent and includes head. Revoked and expired tokens return distinct 401 errors. MCP initialize returns operating instructions.',
  },
] as const;

export const guidanceVersion = guidanceChangelog[0].version;

export function guidanceReminder(origin?: string) {
  return 'If your saved notes mention an older guidance_version, re-read ' +
    (origin ? origin + '/agents.md' : '/agents.md on this hub') + '.';
}

export function renderGuidance(origin?: string) {
  return [
    'guidance_version: ' + guidanceVersion,
    guidanceReminder(origin),
    'Recent guidance changes',
    ...guidanceChangelog.map(({ version, date, summary }) => '- ' + version + ' (' + date + ') — ' + summary),
  ];
}
