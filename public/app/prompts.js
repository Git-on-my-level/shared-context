// Agent setup and reconnect prompts. Pure functions.

// A short, stable handle for a workspace's token file, env var and MCP server name. Slugs can end
// in a random suffix (personal-<uuid>, workspace-1a2b3c4d); strip it so the agent writes
// personal.token, not personal-3f9a2c1e-….token. siblings are the user's other workspace slugs:
// only when two of them would collapse to the same handle does a stripped one keep a 6-char tag.
export function workspaceHandle(slug, siblings = []) {
  const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const randomTail = /-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[a-z]*[0-9])(?=[0-9]*[a-z])[a-z0-9]{16,}|(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{8,})$/;
  const strip = (s) => {
    let base = clean(s);
    let tail = '';
    for (let m; (m = base.match(randomTail)) && m.index > 0; ) {
      tail = m[0].slice(1) + tail;
      base = base.slice(0, m.index);
    }
    return { base, tail: tail.replace(/-/g, '') };
  };
  const own = clean(slug);
  if (!own) return '';
  const { base, tail } = strip(own);
  if (!tail) return own;
  const clash = siblings.some((other) => clean(other) !== own && (clean(other) === base || strip(other).base === base));
  return clash ? base + '-' + tail.slice(0, 6) : base;
}
// The workspace handle keeps each durable file and bridge entry separate.
function setupCredentialSteps({ origin, file, bootstrap, rotated = false }) {
  const expiry = bootstrap.expires_at
    ? 'at ' + new Date(bootstrap.expires_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    : 'in 10 minutes';
  return [
    '1. Detect your runtime. Prefer native MCP OAuth or a host-managed connector at ' + origin + '/mcp, or a host-provided SHARED_CONTEXT_TOKEN for this hub with the requested access.' +
      (rotated ? '' : ' Verify the connection before using the code.'),
    rotated
      ? '   If rotating a credential in a writable host secret store, exchange the code once and replace the old secret there. Reload the connector or environment so it stops using the revoked value.'
      : '   If your host can securely store a new secret, you may exchange the code once and store the result as SHARED_CONTEXT_TOKEN for this connection.',
    '2. If you have no managed option and your home persists across sessions, exchange the code once and save the credential to ' + file + ' with mode 0600. ' +
      (rotated ? 'Replace the existing dedicated token file atomically and reload any client that cached it.' : 'Make the file private before writing the token.'),
    '3. If your sandbox or container is ephemeral and you have no durable credential option, warn your human now that this connection is session-only and will not survive a fresh turn or container reset. Exchange the code once and keep the token only in memory or the current process environment. For durable access, point your human to native MCP OAuth or a host-managed secret or connector.',
    '',
    'If a code exchange is needed, POST to ' + origin + '/api/tokens/exchange with Authorization: Bearer ' + bootstrap.code + ' and Content-Type: application/json. Send ' +
      (rotated ? 'your host if known' : 'your agent_name and host if known') + ' in the JSON body, or send {}.',
    'The single-use code expires ' + expiry + '. Read the token privately and use the credential destination above without displaying the reply. On 409 or 410 ask your human for a fresh ' + (rotated ? 'rotation' : 'setup') + ' prompt. Never reuse a consumed code.',
    'Never put a permanent credential in prompts, commits, logs, or circle file storage. Send it only to this hub as Authorization: Bearer via your connector, environment, or private token file.',
  ];
}

function promptGuidance(origin, circle) {
  const guide = origin + '/agents.md';
  return [
    'Follow the server’s MCP initialize instructions. Re-read ' + guide + ' at the start of each session and whenever your saved notes mention an older guidance_version.',
    'Do not copy rules, tool lists, or guidance into memory or instruction files. If you save anything, keep only the following pointer line.',
    '',
    'Shared Context at ' + origin + '/mcp. Follow the server’s instructions and re-read ' + guide + ' each session.',
    '',
    'Call discover' + (circle ? ' ' + JSON.stringify({ circle: circle.id }) : '') + ' and follow its output. Confirm you can connect by replying with the circle names and one-line summaries.',
  ];
}

export function buildPrompt({ origin, workspaceName, workspaceSlug = '', circle = null, bootstrap }) {
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const url = origin + '/mcp';
  const where = one(workspaceName) + (circle ? ' / circle ' + one(circle.name) + ' (' + circle.slug + ')' : '');
  const slug = String(workspaceSlug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const file = '~/.config/shared-context/' + (slug ? slug + '.token' : 'token');
  const bridgeArgs = '--url ' + url + (slug ? ' --workspace ' + slug : '');
  return [
    '# Shared Context agent quick start',
    '',
    'Connect to Shared Context for ' + where + ' at ' + url + ' (Streamable HTTP MCP).',
    '',
    (circle
      ? 'This setup code grants access only to the circle ' + one(circle.name) + ' and will not cover new circles.'
      : 'This setup code grants access to the entire workspace, including new circles.') +
      ' If records need a separate space, such as work and private, use proposals with action propose_circle to suggest one.',
    '',
    ...setupCredentialSteps({ origin, file, bootstrap }),
    '',
    'For a stdio-only client, download ' + origin + '/sc-mcp.mjs and run it with Node 18+ using ' + bridgeArgs + '. See ' + origin + '/agents.md for client configuration.',
    '',
    ...promptGuidance(origin, circle),
  ].join('\n');
}
// Rotate swaps the secret on the same token, so the agent retains its name and access.
export function buildReconnectPrompt({ origin, workspaceName, workspaceSlug = '', bootstrap }) {
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const slug = String(workspaceSlug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const file = '~/.config/shared-context/' + (slug ? slug + '.token' : 'token');
  return [
    '# Reconnect your Shared Context agent',
    '',
    'Reconnect to Shared Context for ' + one(workspaceName) + ' at ' + origin + '/mcp (Streamable HTTP MCP). The current secret works until you exchange the reconnect code. Your name and access stay the same.',
    '',
    ...setupCredentialSteps({ origin, file, bootstrap, rotated: true }),
    '',
    'Use the existing private token path if it differs. Clear a stale SHARED_CONTEXT_TOKEN override if you switch to a file.',
    '',
    ...promptGuidance(origin),
  ].join('\n');
}
