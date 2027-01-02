import * as z from 'zod';
import { upload, type Upload } from './s3.ts';
import { assertNoSecrets, findSecret } from './secret-guard.ts';

export class Problem extends Error {
  details: Record<string, unknown>;
  status: 400 | 401 | 403 | 404 | 410 | 409 | 413 | 415 | 502 | 504;
  constructor(status: Problem['status'], message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.details = details;
    this.status = status;
  }
}
export function check(
  condition: unknown,
  status: Problem['status'],
  message: string,
): asserts condition {
  if (!condition) throw new Problem(status, message);
}
export function found<T>(value: T | undefined | null): T {
  check(value != null, 404, 'Not found or inaccessible');
  return value;
}
// Unknown fields and record keys are caller text, so a credential sent as a key must not be echoed.
const safeKey = (key: PropertyKey) => findSecret(String(key)) ? '[redacted_secret_key]' : String(key);
export function validationIssues(error: z.ZodError) {
  return error.issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys' && issue.path[0] === 'auth_header')
      return [{ field: 'auth_header', message: 'auth_header: Only name and value are allowed' }];
    const path = issue.path.map(safeKey);
    let { message } = issue;
    let paths = [path.join('.')];
    if (issue.code === 'unrecognized_keys') {
      const keys = issue.keys.map(safeKey);
      paths = keys.map((key) => [...path, key].join('.'));
      // Zod's own message quotes the raw keys.
      message = 'Unrecognized key' + (keys.length > 1 ? 's' : '') + ': ' + keys.map((key) => '"' + key + '"').join(', ');
    }
    return paths.map((field) => ({ field, message: field ? field + ': ' + message : message }));
  });
}

export const id = z.uuid();
const label = z.string().trim().min(1).max(80);
const invalidAgentLabel = 'Must not contain @, control characters, or leading or trailing whitespace';
function validAgentLabel(value: string, trim = false) {
  return !/[@\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.normalize('NFKC')) && (trim || value === value.trim());
}
export const tokenLabel = z.string().refine((value) => validAgentLabel(value), invalidAgentLabel);
export function checkAgentLabel(value: unknown, field: string, trim = false) {
  if (typeof value === 'string') check(validAgentLabel(value, trim), 400, field + ': ' + invalidAgentLabel);
}
export const slug = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
  .max(63);
export const circleInput = z.strictObject({
  slug: slug.optional(),
  name: label,
  description: z.string().max(4000).optional(),
});
export const circlePatch = circleInput.partial().extend({ allow_agent_ddl: z.boolean().optional() })
  .refine(v => Object.values(v).some(value => value !== undefined), 'Supply a name, slug, description or allow_agent_ddl');
const role = z.enum(['owner', 'editor', 'reader']);
export const email = z.email().max(254).toLowerCase();
export const membership = z.strictObject({ email, role });
export const workspaceGuidance = z.string().trim().max(4096);
export const workspacePatch = z.strictObject({
  name: label.optional(),
  guidance: workspaceGuidance.optional(),
  slug: slug.optional(),
}).refine(v => Object.values(v).some(value => value !== undefined), 'Supply name, guidance or slug');
export const workspaceInput = z.strictObject({ name: label, slug: slug.optional() });
const workspaceRole = z.enum(['owner', 'admin', 'member']);
export const workspaceMember = z.strictObject({ email, role: workspaceRole });
export const inviteInput = z.strictObject({
  email: email.nullable().default(null),
  workspace_role: workspaceRole.default('member'),
  circle_ids: z.array(id.toLowerCase()).refine(ids => new Set(ids).size === ids.length).default([]),
  circle_role: role.default('editor'),
  max_uses: z.int().positive().max(2147483647).nullable().optional(),
  expires_in_days: z.int().positive().max(3650).nullable().default(7),
});
export type Workspace = {
  id: string;
  slug: string;
  // Former slugs, oldest first. They keep resolving to this workspace.
  aliases: string[];
  name: string;
  guidance: string;
  role: z.infer<typeof workspaceRole>;
  plan: string;
  plan_source: import('./plans.ts').PlanSource;
  stripe_subscription_status: string | null;
  stripe_current_period_end: string | null;
  stripe_cancel_at_period_end: boolean;
  has_stripe_customer: boolean;
  has_stripe_subscription: boolean;
  storage_limit_bytes: number;
  monthly_ops_limit: number;
  circles_count: number;
  // Who shares this workspace with the caller. Null when it is the caller's own.
  owner_name: string | null;
};
export const circleKey = z.string().min(1).max(127);
export const circleSelector = { circle: circleKey.describe('slug|workspace/slug|id').optional() };
export const circleNotFound = 'Circle not found or inaccessible. Use the circle slug, workspace/slug, or id from discover.';
export function foundCircle<T>(value: T | undefined): T {
  check(value !== undefined, 404, circleNotFound);
  return value;
}
// Former slugs of the workspace row aliased as `w`, for columns that feed resolveCircle.
export const workspaceAliases = (w: string) =>
  `ARRAY(SELECT alias FROM workspace_slug_aliases WHERE workspace_id=${w}.id) AS workspace_aliases`;
// Former slugs of the circle row aliased as `c`, oldest first.
export const circleAliases = (c: string) =>
  `ARRAY(SELECT alias FROM circle_slug_aliases WHERE circle_id=${c}.id ORDER BY created_at,alias) AS aliases`;
type WorkspaceHandles = { workspace_slug: string; workspace_aliases?: string[] };
export const workspaceSlugs = (w: WorkspaceHandles) => [w.workspace_slug, ...(w.workspace_aliases ?? [])];
// A former slug counts the same as a live one, so a bare slug shared by two workspaces stays ambiguous
// after one of them is renamed instead of silently pointing at the other.
export function matchesCircle(c: WorkspaceHandles & { id?: string; slug?: string; aliases?: string[] }, key: string) {
  return c.id === key || [c.slug, ...(c.aliases ?? [])].some(slug =>
    slug === key || workspaceSlugs(c).some(w => w + '/' + slug === key));
}
export function resolveCircle<T extends Pick<Circle, 'id' | 'slug' | 'aliases' | 'workspace_slug' | 'workspace_aliases'>>(
  circles: T[], key: string, scope?: { agent: Token; memberships: Circle[] },
): T {
  const byId = circles.find((c) => c.id === key);
  if (byId) return byId;
  const matches = circles.filter((c) => matchesCircle(c, key));
  if (matches.length > 1) {
    const handles = matches.map((c) => c.workspace_slug + '/' + c.slug).sort();
    throw new Problem(400, 'Ambiguous circle "' + key + '". Disambiguate with workspace/slug: ' + handles.join(', '));
  }
  // Diagnose a scope miss only after token resolution fails and the human can resolve the key.
  if (!matches.length && scope) {
    const { agent, memberships } = scope;
    const humanMatches = memberships.filter((c) => matchesCircle(c, key));
    const circle = humanMatches.find((c) => c.id === key) ?? (humanMatches.length === 1 ? humanMatches[0] : undefined);
    if (circle && !reaches(agent, circle)) {
      const sameWorkspace = memberships.some(c => c.workspace_id === circle.workspace_id && reaches(agent, c));
      const guidance = sameWorkspace
        ? 'The token owner can add it or choose Entire workspace under Agents in the web UI.'
        : 'The token owner can connect a token for this circle or choose Entire workspace under Agents in the web UI.';
      throw new Problem(403, 'This token is not scoped to this circle. ' + guidance, { code: 'token_not_scoped' });
    }
  }
  return foundCircle(matches[0]);
}

export function requireActiveCircle(archivedAt: Date | string | null) {
  if (archivedAt) throw new Problem(409, 'Circle is archived', { code: 'circle_archived' });
}

// Serialize non-commit writes against archive without taking the commit head lock.
export async function lockCircleArchive(q: Query, id: string) {
  await q('SELECT pg_advisory_xact_lock_shared(hashtext($1))', ['circle_archive:' + id]);
}

export async function lockActiveCircle(q: Query, id: string) {
  await lockCircleArchive(q, id);
  const [row] = await q<Pick<Circle, 'archived_at'>>('SELECT archived_at FROM circles WHERE id=$1', [id]);
  if (row) requireActiveCircle(row.archived_at);
}

// Run one sub-operation inside a Postgres SAVEPOINT so an error rolls back cleanly without
// aborting the surrounding transaction, and cleanup failures never mask the original error.
export async function savepoint<T>(q: Query, name: string, fn: () => Promise<T>): Promise<T> {
  await q('SAVEPOINT ' + name);
  try {
    const value = await fn();
    await q('RELEASE SAVEPOINT ' + name);
    return value;
  } catch (error) {
    await q('ROLLBACK TO SAVEPOINT ' + name).catch(() => {});
    await q('RELEASE SAVEPOINT ' + name).catch(() => {});
    throw error;
  }
}

// Read-only probes can share one savepoint. A failed probe rolls back SQL state
// to the start of the group. Earlier results live in JS and remain usable.
export function readProbes<T>(q: Query, name: string, run: (probe: <R>(fn: () => Promise<R>) => Promise<R>) => Promise<T>) {
  return savepoint(q, name, () => run(async fn => {
    try {
      return await fn();
    } catch (error) {
      await q('ROLLBACK TO SAVEPOINT ' + name);
      throw error;
    }
  }));
}

// Call inside a savepoint so rollback restores the timeout on failure.
export async function withProbeTimeout<T>(q: Query, fn: () => Promise<T>) {
  await q("SET LOCAL statement_timeout = '1500ms'");
  const value = await fn();
  await q('RESET statement_timeout');
  return value;
}

export const timedProbe = <T>(q: Query, name: string, fn: () => Promise<T>): Promise<T | null> =>
  savepoint(q, name, () => withProbeTimeout(q, fn)).catch(() => null);

// Keep leading whitespace so guard diagnostics use the caller's character positions.
const maxSql = 250_000;
const sql = z.string().refine((value) => value.trim().length <= maxSql, 'SQL must be at most 250,000 characters');
const sqlParams = z.array(z.unknown()).max(100).optional();
// format "json" also puts the full JSON in content[0].text, for clients that show only text and ignore structuredContent.
export const discover = z.strictObject({
  ...circleSelector,
  detail: z.enum(['summary', 'full']).optional(),
  include_archived: z.boolean().optional(),
  tables: z.array(z.string().trim().min(1).max(63)).max(100).optional(),
  tables_offset: z.int().min(0).optional(),
  format: z.enum(['index', 'json']).optional(),
}).refine((v) => v.tables_offset === undefined || v.circle !== undefined, {
  path: ['tables_offset'], message: 'Supply circle when paging tables',
});
export const singleQuery = z.strictObject({
  ...circleSelector,
  circles: z.array(circleKey).min(1).max(100).optional(),
  sql,
  params: sqlParams,
  max_cell_bytes: z.int().min(256).max(28672).optional(),
});
export const queryBatch = z.array(z.strictObject({ name: z.string().trim().min(1).max(64).optional(), sql, params: sqlParams })).min(1).max(10);
export const query = singleQuery.extend({ sql: sql.optional(), queries: queryBatch.optional() })
  .refine(v => (v.sql === undefined) !== (v.queries === undefined), { path: ['sql'], message: 'Supply either sql or queries' })
  .refine(v => v.queries === undefined || v.params === undefined, { path: ['params'], message: 'Put params inside each entry of queries' });
export const search = z.strictObject({
  ...circleSelector,
  circles: z.array(circleKey).min(1).max(100).optional(),
  query: z.string().trim().min(1).max(200),
  limit: z.int().min(1).max(50).optional(),
  include_row: z.boolean().optional(),
});
export const waitQuery = z.object({
  since_head: z.coerce.number().int().min(0).optional(),
  wait_seconds: z.coerce.number().int().min(0).max(25).default(0),
});
const expectedHead = z.union([
  z.int().min(0),
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(0)),
  z.uuid({ error: 'Must be an integer (head) or commit UUID' }),
], { error: 'Must be an integer (head) or commit UUID' }).nullable();
export type ExpectedHead = z.infer<typeof expectedHead>;
const count = z.int().nonnegative();
const expectRows = z.union([count, z.strictObject({ min: count.optional(), max: count.optional() })
  .refine(({ min, max }) => (min !== undefined || max !== undefined) && (min ?? 0) <= (max ?? Infinity),
    'Supply min or max, with min <= max')]);
export const commit = z.strictObject({
  ...circleSelector,
  message: z.string().trim().min(1).max(500).describe('Required commit message'),
  sql: sql.optional(),
  params: sqlParams.describe('One statement only'),
  idempotency_key: z.string().trim().min(1).max(128).optional(),
  statements: z.array(z.strictObject({ sql, params: sqlParams, expect_rows: expectRows.optional() })).min(1).max(250)
    .refine((list) => list.reduce((n, s) => n + s.sql.trim().length, 0) <= maxSql, 'SQL must be at most 250,000 characters in total')
    .optional(),
  expected_head: expectedHead.optional(),
  agent_label: z.string().max(200).optional(),
  dry_run: z.boolean().optional(),
  allow_protected: z.boolean().optional(),
  allow_irreversible: z.boolean().optional(),
});
export const history = z.strictObject({
  ...circleSelector,
  action: z.enum(['log', 'diff', 'blame', 'revert', 'trash', 'purge_trash', 'redact']),
  commit_id: id.optional(),
  redact_pk: z.boolean().optional(),
  table: z.string().min(1).max(63).optional(),
  pk: z.union([z.record(z.string(), z.unknown()), z.string(), z.number(), z.boolean()])
    .meta({ anyOf: undefined, type: ['object', 'string', 'number', 'boolean'] }).optional(),
  author: z.string().max(254).optional(),
  agent: z.string().optional(),
  token_id: z.string().describe('Author token UUID').optional(),
  offset: z.int().min(0).optional(),
  agent_label: z.string().max(200).optional(),
  limit: z.int().min(1).max(500).optional(),
}).refine(v => v.action === 'redact' || v.redact_pk === undefined, {
  path: ['redact_pk'], message: 'redact_pk is only used by redact',
}).refine(v => v.action !== 'redact' || (
  (v.commit_id !== undefined || v.table !== undefined) && (v.table === undefined) === (v.pk === undefined) &&
  [v.author, v.agent, v.token_id, v.limit, v.offset].every(value => value === undefined)
), { message: 'Supply commit_id or a table and pk pair. Combine them to redact one row within a commit. Other filters are unsupported.' })
.refine((v) => v.action === 'revert' || v.agent_label === undefined, {
  path: ['agent_label'], message: 'agent_label is only used by revert',
});
// One flat object (no top-level oneOf) because strict function-calling bridges reject unions; each action's
// required fields are enforced by the superRefine below.
const fileFields = {
  request_upload: ['filename', 'mime_type', 'size_bytes', 'file_id'],
  finalize_upload: ['file_id', 'version', 'sha256', 'register', 'expected_head', 'agent_label'],
  get_download_url: ['file_id', 'version'],
  versions: ['file_id', 'limit', 'offset'],
  delete: ['file_id', 'unregister'],
  list: ['status', 'limit', 'offset'],
} as const;
export const fileList = z.strictObject({
  status: z.enum(['ready', 'pending', 'all']).default('ready'),
  limit: z.int().min(1).max(200).default(50),
  offset: z.int().min(0).default(0),
});
const required = new Set(['filename', 'mime_type', 'size_bytes', 'file_id']);
const plain = (max: number) => z.string().transform((s) => {
  // Scan before truncation: a clipped credential no longer matches its format but is still mostly exposed.
  assertNoSecrets(s);
  return cleanText(s, max);
}).pipe(z.string().min(1));
// What finalize_upload writes into the circle's files table. {} registers with the filename as title.
const register = z.strictObject({
  title: plain(200).optional(),
  tags: z.array(plain(40)).max(20).optional(),
  owned_by: plain(120).optional(),
  notes: z.string().max(2000).optional(),
});
export type Register = z.infer<typeof register>;
export const fileAction = z
  .strictObject({
    action: z.enum(['request_upload', 'finalize_upload', 'get_download_url', 'versions', 'list', 'delete']),
    ...circleSelector,
    filename: upload.shape.filename.optional(),
    mime_type: upload.shape.mime_type.optional(),
    size_bytes: upload.shape.size_bytes.optional(),
    file_id: id.optional(),
    version: z.int().min(1).max(2147483647).optional(),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, 'sha256 must be 64 hex characters').optional(),
    register: register.optional(),
    unregister: z.boolean().optional(),
    expected_head: expectedHead.optional(),
    agent_label: z.string().max(200).optional(),
    status: fileList.shape.status.removeDefault().optional(),
    limit: fileList.shape.limit.removeDefault().optional(),
    offset: fileList.shape.offset.removeDefault().optional(),
  })
  .superRefine((v, ctx) => {
    const used: readonly string[] = fileFields[v.action];
    for (const f of used)
      if (required.has(f) && !(f === 'file_id' && v.action === 'request_upload') && v[f as keyof typeof v] === undefined)
        ctx.addIssue({ code: 'custom', path: [f], message: f + ' is required for ' + v.action });
    for (const f of Object.keys(v))
      if (f !== 'action' && f !== 'circle' && v[f as keyof typeof v] !== undefined && !used.includes(f))
        ctx.addIssue({ code: 'custom', path: [f], message: f + ' is not used by ' + v.action });
  })
  .transform((v): FileAction =>
    v.action === 'request_upload'
      ? { action: v.action, circle: v.circle, filename: v.filename!, mime_type: v.mime_type!, size_bytes: v.size_bytes!, file_id: v.file_id }
      : v.action === 'list'
        ? { action: v.action, circle: v.circle, ...fileList.parse({ status: v.status, limit: v.limit, offset: v.offset }) }
        : v.action === 'finalize_upload'
          ? { action: v.action, circle: v.circle, file_id: v.file_id!, version: v.version, sha256: v.sha256?.toLowerCase(), register: v.register, expected_head: v.expected_head, agent_label: v.agent_label }
          : v.action === 'delete'
            ? { action: v.action, circle: v.circle, file_id: v.file_id!, unregister: v.unregister }
            : v.action === 'versions'
              ? { action: v.action, circle: v.circle, file_id: v.file_id!, ...fileList.omit({ status: true }).parse({ limit: v.limit, offset: v.offset }) }
              : { action: v.action, circle: v.circle, file_id: v.file_id!, version: v.version },
  );
export type FileAction =
  | ({ action: 'request_upload'; circle?: string; file_id?: string } & Upload)
  | { action: 'get_download_url'; circle?: string; file_id: string; version?: number }
  | ({ action: 'versions'; circle?: string; file_id: string } & Omit<z.output<typeof fileList>, 'status'>)
  | { action: 'delete'; circle?: string; file_id: string; unregister?: boolean }
  | { action: 'finalize_upload'; circle?: string; file_id: string; version?: number; sha256?: string; register?: Register; expected_head?: ExpectedHead; agent_label?: string }
  | ({ action: 'list'; circle?: string } & z.output<typeof fileList>);
const viewName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/, 'view_name must be lowercase letters, digits or underscores starting with a letter')
  .refine((v) => v !== '_commits' && v !== '_changes', 'Reserved history view name');
const projectionDescription = z.string().trim().min(1).max(500).optional();
export const projectionInput = z.strictObject({
  source_circle: circleKey,
  target_circle: circleKey,
  view_name: viewName,
  select_sql: z.string().trim().min(1).max(50_000),
  description: projectionDescription,
});
const projectionFields = {
  list: ['circle', 'offset'],
  create: ['source_circle', 'target_circle', 'view_name', 'select_sql', 'description', 'agent_label'],
  revoke: ['projection_id', 'agent_label'],
} as const;
const projectionRequired = new Set(['source_circle', 'target_circle', 'view_name', 'select_sql', 'projection_id']);
export const projectionAction = z
  .strictObject({
    action: z.enum(['list', 'create', 'revoke']),
    ...circleSelector,
    source_circle: circleKey.optional(),
    target_circle: circleKey.optional(),
    view_name: viewName.optional(),
    select_sql: z.string().trim().min(1).max(50_000).optional(),
    description: projectionDescription,
    agent_label: z.string().max(200).optional(),
    projection_id: id.optional(),
    offset: z.int().min(0).optional(),
  })
  .superRefine((v, ctx) => {
    const used: readonly string[] = projectionFields[v.action];
    for (const f of used)
      if (projectionRequired.has(f) && v[f as keyof typeof v] === undefined)
        ctx.addIssue({ code: 'custom', path: [f], message: f + ' is required for ' + v.action });
    for (const f of Object.keys(v))
      if (f !== 'action' && v[f as keyof typeof v] !== undefined && !used.includes(f))
        ctx.addIssue({ code: 'custom', path: [f], message: f + ' is not used by ' + v.action });
  })
  .transform((v): ProjectionAction =>
    v.action === 'list'
      ? { action: 'list', circle: v.circle, offset: v.offset }
      : v.action === 'create'
        ? { action: 'create', source_circle: v.source_circle!, target_circle: v.target_circle!, view_name: v.view_name!, select_sql: v.select_sql!, description: v.description, agent_label: v.agent_label }
        : { action: 'revoke', projection_id: v.projection_id!, agent_label: v.agent_label },
  );
export type ProjectionAction =
  | { action: 'list'; circle?: string; offset?: number }
  | { action: 'create'; source_circle: string; target_circle: string; view_name: string; select_sql: string; description?: string; agent_label?: string }
  | { action: 'revoke'; projection_id: string; agent_label?: string };
// Pull feed of commits after a head (the circle's commit sequence number), oldest first.
const tableName = z.string().trim().min(1).max(63);
export const changesInput = z.strictObject({
  ...circleSelector,
  circles: z.array(circleKey).min(1).max(20).optional(),
  since_heads: z.record(circleKey, z.int().min(0)).optional(),
  since_head: z.int().min(0).optional(),
  limit: z.int().min(1).max(100).default(50),
  tables: z.array(tableName).max(50).optional(),
});
export const validChangesSelection = (input: z.infer<typeof changesInput>) =>
  input.circles ? input.circle === undefined && input.since_head === undefined : input.since_heads === undefined;
export function isWebhookTable(name: string) {
  return name.length <= 63 && /^[a-z_][a-z0-9_]*$/i.test(name);
}
const matchScalar = z.union([z.string().max(256), z.number(), z.boolean()]);
// Keep the MCP schema small by using JSON Schema type arrays for the same scalar union.
const scalarSchema = { type: ['string', 'number', 'boolean'], maxLength: 256 };
const rowMatch = z.preprocess((input, ctx) => {
  // Zod records silently discard __proto__. Never drop a predicate from a filter.
  if (input && typeof input === 'object' && Object.hasOwn(input, '__proto__'))
    ctx.addIssue({ code: 'custom', message: 'Unsupported column name __proto__' });
  return input;
}, z.record(z.string(), z.union([matchScalar, z.array(matchScalar).min(1).max(20)]))).superRefine((filter, ctx) => {
  assertNoSecrets(filter);
  const keys = Object.keys(filter);
  if (!keys.length || keys.length > 10)
    ctx.addIssue({ code: 'custom', message: 'Supply between 1 and 10 columns' });
  if (!keys.every(isWebhookTable))
    ctx.addIssue({ code: 'custom', message: 'Column names must be SQL identifiers up to 63 characters' });
  if (new TextEncoder().encode(JSON.stringify(filter)).length > 2048)
    ctx.addIssue({ code: 'custom', message: 'Serialized row_match must be at most 2 KiB' });
}).meta({
  propertyNames: undefined,
  additionalProperties: { type: [...scalarSchema.type, 'array'], maxLength: 256, items: scalarSchema, minItems: 1, maxItems: 20 },
});
const blockedWebhookHeaders = new Set([
  'host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer',
  'content-encoding', 'expect',
]);
export const webhookInput = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  tables_filter: z.array(z.string().superRefine((name, ctx) => {
    assertNoSecrets(name);
    if (!isWebhookTable(name))
      ctx.addIssue({ code: 'custom', message: 'Invalid SQL identifier ' + JSON.stringify(name.slice(0, 80)) });
  })).max(50).optional(),
  row_match: rowMatch.optional(),
  ignore_self: z.boolean().optional(),
  auth_header: z.strictObject({
    name: z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/, 'Use an HTTP header name up to 64 characters')
      .refine((name) => !blockedWebhookHeaders.has(name.toLowerCase()) && !/^(proxy-|x-shared-context-|sec-|cf-)/i.test(name),
        'This header is reserved'),
    value: z.string().regex(/^[\x20-\x7e\xa0-\xff]{1,2048}$/, 'Use 1 to 2048 Latin-1 characters without control characters')
      .refine((value) => value === value.trim(), 'Remove leading or trailing whitespace'),
  }).nullable().optional(),
});
export type WebhookInput = z.infer<typeof webhookInput>;
const webhookFields = {
  list: [],
  create: ['url', 'tables_filter', 'row_match', 'ignore_self', 'auth_header'],
  delete: ['webhook_id'],
} as const;
export const webhookAction = z
  .strictObject({
    action: z.enum(['list', 'create', 'delete']),
    ...circleSelector,
    ...webhookInput.partial().shape,
    webhook_id: id.optional(),
  })
  .superRefine((v, ctx) => {
    const used: readonly string[] = webhookFields[v.action];
    for (const f of ['url', 'webhook_id'])
      if (used.includes(f) && v[f as keyof typeof v] === undefined)
        ctx.addIssue({ code: 'custom', path: [f], message: f + ' is required for ' + v.action });
    for (const f of Object.keys(v))
      if (f !== 'action' && f !== 'circle' && v[f as keyof typeof v] !== undefined && !used.includes(f))
        ctx.addIssue({ code: 'custom', path: [f], message: f + ' is not used by ' + v.action });
  })
  .transform((v): WebhookAction =>
    v.action === 'create'
      ? { action: 'create', circle: v.circle, url: v.url!, tables_filter: v.tables_filter, row_match: v.row_match, ignore_self: v.ignore_self, auth_header: v.auth_header }
      : v.action === 'delete'
        ? { action: 'delete', circle: v.circle, webhook_id: v.webhook_id! }
        : { action: 'list', circle: v.circle },
  );
export type WebhookAction =
  | { action: 'list'; circle?: string }
  | ({ action: 'create'; circle?: string } & WebhookInput)
  | { action: 'delete'; circle?: string; webhook_id: string };
export const delegatedScopes = z
  .array(z.enum(['read', 'write']))
  .min(1)
  .max(2)
  .refine(
    (v) => v.includes('read') && new Set(v).size === v.length,
    'Include read and use unique scopes',
  );
export const scopes = z
  .array(z.enum(['read', 'write', 'admin']))
  .min(1)
  .max(3)
  .refine(
    (v) => v.includes('read') && (!v.includes('admin') || v.includes('write')) && new Set(v).size === v.length,
    'Include read (and write when granting admin) with unique scopes',
  );
const adminFields = {
  set_workspace_guidance: ['workspace', 'guidance'],
  rename_workspace: ['workspace', 'new_slug'],
  rename_circle: ['circle', 'name', 'new_slug'],
  mint_setup_code: ['label', 'scopes', 'workspace', 'circles', 'expires_at'],
  list_tokens: ['workspace'],
  revoke_token: ['token_id'],
  set_circle_ddl: ['circle', 'allow_agent_ddl'],
  archive_circle: ['circle'],
  unarchive_circle: ['circle'],
  decide_proposal: ['proposal_id', 'decision'],
} as const;
export const adminInput = z
  .strictObject({
    action: z.enum([
      'set_workspace_guidance',
      'rename_workspace',
      'rename_circle',
      'mint_setup_code',
      'list_tokens',
      'revoke_token',
      'set_circle_ddl',
      'archive_circle',
      'unarchive_circle',
      'decide_proposal',
    ]),
    label: tokenLabel.min(1).max(80).optional(),
    guidance: z.string().describe('Max 4096 characters').optional(),
    scopes: delegatedScopes.optional(),
    workspace: slug.optional(),
    new_slug: slug.optional(),
    name: label.optional(),
    circles: z.array(circleKey).min(1).max(100).optional(),
    expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
    token_id: id.optional(),
    ...circleSelector,
    allow_agent_ddl: z.boolean().optional(),
    proposal_id: id.optional(),
    decision: z.enum(['approve', 'decline']).optional(),
  })
  .superRefine((v, ctx) => {
    const allowed: readonly string[] = adminFields[v.action];
    for (const key of Object.keys(v) as (keyof typeof v)[]) {
      if (key !== 'action' && v[key] !== undefined && !allowed.includes(key))
        ctx.addIssue({ code: 'custom', path: [key], message: 'Field is unavailable for this action' });
    }
    if (v.action === 'set_workspace_guidance') {
      if (v.workspace === undefined) ctx.addIssue({ code: 'custom', path: ['workspace'], message: 'Required' });
      if (v.guidance === undefined) ctx.addIssue({ code: 'custom', path: ['guidance'], message: 'Required' });
    } else if (v.action === 'rename_workspace') {
      if (v.workspace === undefined) ctx.addIssue({ code: 'custom', path: ['workspace'], message: 'Required' });
      if (v.new_slug === undefined) ctx.addIssue({ code: 'custom', path: ['new_slug'], message: 'Required' });
    } else if (v.action === 'rename_circle') {
      if (v.circle === undefined) ctx.addIssue({ code: 'custom', path: ['circle'], message: 'Required' });
      if (v.name === undefined && v.new_slug === undefined)
        ctx.addIssue({ code: 'custom', path: ['new_slug'], message: 'Supply name or new_slug' });
    } else if (v.action === 'mint_setup_code') {
      if (v.label === undefined) ctx.addIssue({ code: 'custom', path: ['label'], message: 'Required' });
      const hasWs = v.workspace !== undefined;
      const hasCircles = v.circles !== undefined && v.circles.length > 0;
      if (hasWs === hasCircles)
        ctx.addIssue({ code: 'custom', path: ['workspace'], message: 'Supply either workspace or circles, not both' });
    } else if (v.action === 'revoke_token') {
      if (v.token_id === undefined) ctx.addIssue({ code: 'custom', path: ['token_id'], message: 'Required' });
    } else if (v.action === 'set_circle_ddl') {
      if (v.circle === undefined) ctx.addIssue({ code: 'custom', path: ['circle'], message: 'Required' });
      if (v.allow_agent_ddl === undefined) ctx.addIssue({ code: 'custom', path: ['allow_agent_ddl'], message: 'Required' });
    } else if (v.action === 'archive_circle' || v.action === 'unarchive_circle') {
      if (v.circle === undefined) ctx.addIssue({ code: 'custom', path: ['circle'], message: 'Required' });
    } else if (v.action === 'decide_proposal') {
      if (v.proposal_id === undefined) ctx.addIssue({ code: 'custom', path: ['proposal_id'], message: 'Required' });
      if (v.decision === undefined) ctx.addIssue({ code: 'custom', path: ['decision'], message: 'Required' });
    }
  });
export type AdminAction = z.output<typeof adminInput>;
export const validGrantReach = (grant: { workspace_id: string | null; allowed_circle_ids: string[] }) =>
  (grant.workspace_id === null) === (grant.allowed_circle_ids.length > 0);
export const grantReachError = 'Select circles or a whole workspace, not both';

// Grant either specific circles or a whole workspace. A workspace grant has no circle list: it reaches
// every circle the user belongs to in that workspace, including circles created after the token.
export const tokenInput = z
  .strictObject({
    label: tokenLabel.min(1).max(80),
    scopes,
    allowed_circle_ids: z.array(id).max(100).default([]),
    write_circle_ids: z.array(id.toLowerCase()).max(100).nullable().optional(),
    workspace_id: id.nullable().default(null),
    expires_at: z.iso.datetime({ offset: true }).nullable().default(null),
  })
  .refine(validGrantReach, { path: ['workspace_id'], message: grantReachError });
export type User = { id: string; email: string; display_name: string; avatar_url: string | null };
export type Circle = {
  workspace_id: string;
  workspace_slug: string;
  // Former workspace slugs. Used to resolve references, never returned.
  workspace_aliases?: string[];
  workspace_name: string;
  workspace_guidance?: string;
  id: string;
  slug: string;
  // Former slugs, oldest first. They keep resolving to this circle.
  aliases?: string[];
  name: string;
  description: string;
  role: z.infer<typeof role>;
  head: number | string;
  head_commit_id: string | null;
  head_created_at?: string | Date | null;
  members_count: number;
  schema_name: string;
  role_name: string;
  archived_at: Date | string | null;
  shared_executor: boolean;
  allow_agent_ddl: boolean;
};
export type TokenInput = z.infer<typeof tokenInput>;
export type Token = TokenInput & {
  id: string;
  user_id: string;
  token_prefix: string;
  revoked_at: string | null;
  last_used_at: string | null;
  last_host: string | null;
  last_client: string | null;
  created_at: string;
};
export type Principal = { user: User; agent?: Token };
// Whether a token may see a circle the token's user belongs to.
export const reaches = (t: Pick<Token, 'allowed_circle_ids' | 'workspace_id'>, c: Pick<Circle, 'id' | 'workspace_id'>) =>
  t.allowed_circle_ids.length > 0 ? t.allowed_circle_ids.includes(c.id) : c.workspace_id === t.workspace_id;
export const canWriteCircle = (t: Grant, c: Pick<Circle, 'id' | 'workspace_id'>) =>
  t.scopes.includes('write') && reaches(t, c) && (t.write_circle_ids == null || t.write_circle_ids.includes(c.id));

export type RefreshGrant = { client_id: string; hash: string; expires_at: string };
export type ClientInfo = { id: string; name: string; redirect_uris: string[] };
export type Code = {
  client_id: string;
  user_id: string;
  redirect_uri: string;
  resource: string;
  challenge: string;
  scopes: Token['scopes'];
  circle_id: string | null;
  workspace_id: string | null;
  expires_at: string;
};

export type FileRow = Upload & {
  id: string;
  circle_id: string;
  version: number;
  s3_key: string;
  status: 'pending' | 'ready';
  uploaded_by: string;
  sha256: string | null;
};
export type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[], count?: (rowCount: number) => void) => Promise<T[]>;
// Self-reported by an agent's machine and client. Display text only, never used for access.
export type Seen = { host?: string; client?: string };
type Grant = Pick<Token, 'scopes' | 'allowed_circle_ids' | 'workspace_id' | 'write_circle_ids'>;
export interface Store {
  readonly deadline: number;
  afterCommit(task: (database: Database) => Promise<void>): void;
  query: Query;
  // keepProfile leaves an existing user's name and picture alone, for sign-ins that only prove an email address.
  login(profile: Omit<User, 'id'>, keepProfile?: boolean): Promise<User & { session_epoch: number }>;
  user(id: string): Promise<(User & { session_epoch: number }) | undefined>;
  authenticate(hash: string, seen?: Seen, lockToken?: boolean): Promise<(Token & { user: User; seen_due?: boolean }) | undefined>;
  register(c: ClientInfo): Promise<void>;
  client(id: string): Promise<ClientInfo | undefined>;
  grant(hash: string, code: Code): Promise<void>;
  consume(hash: string): Promise<Code | undefined>;
  addToken(token: Token, hash: string, refresh?: RefreshGrant): Promise<void>;
  tokens(user: string): Promise<Token[]>;
  revoke(user: string, id: string): Promise<Token | undefined>;
  rename(user: string, id: string, label: string): Promise<Token | undefined>;
  regrant(user: string, id: string, grant: Grant): Promise<Token | undefined>;
  // Swap a live token's secret in place (new hash, optional new prefix). The old secret stops working at once.
  rekey(user: string, id: string, hash: string, prefix?: string): Promise<Token | undefined>;
  memberships(p: Principal, includeArchived?: boolean): Promise<Circle[]>;
}
export type TransactionOptions = boolean | { readOnly?: boolean; repeatableRead?: boolean; deadlineMs?: number };
export interface Database {
  transaction<T>(fn: (db: Store) => Promise<T>, options?: TransactionOptions): Promise<T>;
}

// Optional self-reported name for the bot behind a shared token. Plain text only, so it cannot forge
// the token's own label, break log lines or smuggle markup, and short enough to scan in _commits.
export function agentLabel(raw: unknown) {
  if (typeof raw !== 'string') return '';
  checkAgentLabel(raw, 'agent_label', true);
  return raw
    .normalize('NFKC')
    .replace(/[\p{C}\p{Z}\u2066-\u2069]+/gu, ' ')
    .replace(/[()<>"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .trim();
}

export const labelMax = 120;
// Plain single-line text from an untrusted client: no control, bidi or markup characters, bounded length.
export function cleanText(raw: unknown, max = labelMax) {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKC')
    .replace(/[\p{C}\p{Z}\u2066-\u2069]+/gu, ' ')
    .replace(/[<>"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}
// A name to show other people. Accounts without a Google name store their email as the display name,
// so everything from the first @ is dropped and a full address never reaches another person.
export function personName(user: Pick<User, 'display_name' | 'email'>) {
  return cleanText(user.display_name).split('@')[0].trim() || user.email.split('@')[0];
}
