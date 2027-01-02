// The one place that says what each MCP tool and action does. The server picks its
// transaction mode, locks and annotations from this table. `npm run build:cli` writes the
// read-only part into bin/sc-mcp.mjs, which ships as a single file and cannot import it.
export type ActionContract = {
  /** Runs in a read-only transaction, so an interrupted call cannot have changed anything. */
  readOnly: boolean;
  /** Removes or reverses data. The CLI asks for --yes. */
  destructive?: boolean;
  /** Takes the membership lock, then locks the calling token, before authorizing. */
  lockToken?: boolean;
};
export type ToolContract = ActionContract & {
  /** Published MCP annotation for a tool that can write. Omitted hints mean the client assumes the worst. */
  destructiveHint?: boolean;
  /** Present when the tool's `action` argument selects the operation. */
  actions?: Record<string, ActionContract>;
};

const read = { readOnly: true };
const write = { readOnly: false };
const destroy = { readOnly: false, destructive: true };

export const toolManifest = {
  discover: read,
  query: read,
  search: read,
  commit: { ...write, destructiveHint: false },
  history: {
    ...write, destructiveHint: true,
    actions: { log: read, diff: read, blame: read, trash: read, revert: destroy, purge_trash: destroy, redact: destroy },
  },
  proposals: {
    ...write,
    actions: { list: read, propose_circle: write, propose_description: write },
  },
  files: {
    ...write, destructiveHint: true,
    actions: {
      // Listing sweeps expired pending uploads.
      list: write,
      versions: read, get_download_url: read, request_upload: write, finalize_upload: write, delete: destroy,
    },
  },
  projections: {
    ...write,
    actions: { list: read, create: write, revoke: destroy },
  },
  changes: read,
  webhooks: {
    ...write, destructiveHint: true,
    actions: { list: read, create: { ...write, lockToken: true }, delete: destroy },
  },
  admin: {
    ...write, destructiveHint: true,
    actions: {
      list_tokens: read,
      set_workspace_guidance: { ...write, lockToken: true },
      rename_workspace: { ...write, lockToken: true },
      rename_circle: { ...write, lockToken: true },
      mint_setup_code: { ...write, lockToken: true },
      revoke_token: { ...destroy, lockToken: true },
      set_circle_ddl: { ...write, lockToken: true },
      archive_circle: { ...destroy, lockToken: true },
      unarchive_circle: { ...write, lockToken: true },
      decide_proposal: { ...destroy, lockToken: true },
    },
  },
} satisfies Record<string, ToolContract>;

export type ToolName = keyof typeof toolManifest;
const tools: Record<string, ToolContract> = toolManifest;

/** The contract for one call. Undefined for an unknown tool or action, which callers must treat as a write. */
export function callContract(tool: unknown, action?: unknown): ActionContract | undefined {
  if (typeof tool !== 'string' || !Object.hasOwn(tools, tool)) return;
  const { actions, ...contract } = tools[tool];
  if (!actions) return contract;
  return typeof action === 'string' && Object.hasOwn(actions, action) ? actions[action] : undefined;
}

/** Action names that remove or reverse data in any tool. */
export const destructiveActions = new Set(Object.values(tools).flatMap(({ actions = {} }) =>
  Object.keys(actions).filter(name => actions[name].destructive)));

/** JavaScript source for the table embedded in bin/sc-mcp.mjs. */
export function renderReadOnlyTable() {
  const names = Object.keys(tools);
  const list = (values: string[]) => '[' + values.map(value => `'${value}'`).join(', ') + ']';
  return [
    'const readTools = new Set(' + list(names.filter(name => tools[name].readOnly)) + ');',
    'const readActions = {',
    ...names.flatMap(name => {
      const { actions } = tools[name];
      return actions ? [`  ${name}: new Set(${list(Object.keys(actions).filter(action => actions[action].readOnly))}),`] : [];
    }),
    '};',
  ].join('\n');
}
