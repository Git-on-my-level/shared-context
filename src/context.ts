import { jsonBytes, largestFit, LIST_BYTES, previewText, takeWithin } from './bounds.ts';
import type { DiscoverCaller } from './discover-index.ts';
import { compactChangelog, guidanceReminder, guidanceVersion } from './guidance.ts';
import { checkFreeStorage, touchTables, type Activity } from './usage.ts';
import { searchCircles } from './search.ts';
import { readTables } from './sql-guard.ts';
import { assertNoSecrets } from './secret-guard.ts';
import { runAdmin } from './admin-tool.ts';
import { propose, type proposalInput } from './proposals.ts';
import {
  canWriteCircle,
  check,
  found,
  foundCircle,
  resolveCircle,
  requireActiveCircle,
  lockActiveCircle,
  savepoint,
  readProbes,
  type timedProbe,
  withProbeTimeout,
  Problem,
  type AdminAction,
  type Circle,
  type ExpectedHead,
  type Principal,
  type Store,
  agentLabel,
  reaches,
  type FileRow,
  fileAction,
  type FileAction,
  type Query,
  type fileList,
  type ProjectionAction,
  type Register,
  type history,
  type changesInput,
  validChangesSelection,
  type query,
  type search,
  type commit,
} from './model.ts';
import { getPlan } from './plans.ts';
import { fileKey, ttl, type Storage } from './s3.ts';
import { bearer, type Ctx } from './auth.ts';
import { deleteAfterCommit, fileObjects, recordHead, verifyUpload, type VerifiedUpload, filesColumns, filesColumnsBySchema, freshness, registeredIds, registerSql, sweepExpiredPendingFiles } from './files.ts';
import { listTrash, lockSchema, purgeExpiredTrash } from './schema-refactor.ts';
import { describe, describeCatalog, diff, log, read, redact, write, SUMMARY_TABLES } from './engine.ts';
import { createProjection, boundProjections, formatProjection, projectionDetailSql, revokeProjection, type ProjectionDetailRow } from './projections.ts';
import {
  changes,
  createdBy,
  createWebhook,
  deleteWebhook,
  formatWebhook,
  getWebhook,
  listWebhooks,
  queueCommitWebhooks,
  multiChanges,
  type CommitEvent,
  WEBHOOK_CAP,
} from './webhooks.ts';
import type { WebhookAction } from './model.ts';
import type { z } from 'zod';

export function visible(c: Circle, agent?: Principal['agent']) {
  const { schema_name, role_name, shared_executor, workspace_id, workspace_aliases, workspace_guidance, head, head_created_at, ...info } = c;
  return {
    ...info,
    permissions: {
      read: true,
      write: !c.archived_at && c.role !== 'reader' && (!agent || canWriteCircle(agent, c)),
    },
  };
}
function provenance({ id, name, slug, workspace_slug }: Circle, source_actor = 'circle:' + id) {
  return { circle: { id, slug, name, workspace_slug }, source_actor, untrusted_content: true };
}
export function historyDiff(db: Store, c: Circle, id: string, byteBudget?: number, page?: { limit?: number; offset?: number }) {
  return diff(db.query, c, id, provenance(c), byteBudget, page);
}
// discover already lists id, slug, name and workspace_slug, so it only adds the source tag.
function slimProvenance({ id }: Circle) {
  return { source_actor: 'circle:' + id, untrusted_content: true };
}
type FileListRow = {
  file_id: string;
  version: number;
  filename: string;
  mime_type: string;
  size_bytes: number;
  status: string;
  uploaded_by: string;
  created_at: string | Date;
  finalized_at: string | Date | null;
  sha256: string | null;
};
const iso = (v: string | Date) => new Date(v).toISOString();
const uploadFields = 'circle_id,version,s3_key,filename,mime_type,size_bytes::int,status,uploaded_by,sha256';
const fileFields = 'id,' + uploadFields;

type FileVersionRow = Omit<FileListRow, 'file_id' | 'status'>;
// The head comes from files, which is authoritative; older versions come from file_versions.
async function listVersions(q: Query, c: Circle, file: FileRow, { limit, offset }: { limit: number; offset: number }) {
  const page = await q<(FileVersionRow | { version: null }) & { total: number }>(
    `WITH matching AS (
       SELECT f.version,f.filename,f.mime_type,f.size_bytes::int,f.sha256,f.uploaded_by,
         coalesce(v.created_at,f.created_at) AS created_at,f.finalized_at
       FROM files f LEFT JOIN file_versions v ON v.file_id=f.id AND v.version=f.version
       WHERE f.id=$1 AND f.status='ready'
       UNION ALL
       SELECT v.version,v.filename,v.mime_type,v.size_bytes::int,v.sha256,v.uploaded_by,v.created_at,v.finalized_at
       FROM file_versions v JOIN files f ON f.id=v.file_id
       WHERE v.file_id=$1 AND v.status='ready' AND v.version<>f.version
     ), page AS (SELECT * FROM matching ORDER BY version DESC LIMIT $2 OFFSET $3)
     SELECT page.*,counts.total FROM (SELECT count(*)::int AS total FROM matching) counts
     LEFT JOIN page ON true ORDER BY version DESC`,
    [file.id, limit, offset],
  );
  const [{ total }] = page;
  const info = { ...provenance(c), file_id: file.id, current_version: file.version, total };
  const { kept, truncated } = takeWithin(page.filter(row => row.version !== null).map(({ total: _, ...row }) => ({
    ...row,
    created_at: iso(row.created_at),
    finalized_at: row.finalized_at === null ? null : iso(row.finalized_at),
    current: row.version === file.version,
  })), LIST_BYTES - jsonBytes({ ...info, versions: [], truncated: true }));
  return { ...info, versions: kept, truncated: truncated || offset + kept.length < total };
}

export async function listFiles(db: Store, s3: Storage, c: Circle, input: z.output<typeof fileList>) {
  const q = db.query;
  if (!c.archived_at) await sweepExpiredPendingFiles(db, s3, c.id);
  const statuses = input.status === 'all' ? ['ready', 'pending'] : [input.status];
  const page = await q<(FileListRow | { file_id: null }) & { total: number }>(
    `WITH matching AS NOT MATERIALIZED (
       SELECT id AS file_id,version,filename,mime_type,size_bytes::int,status,uploaded_by,sha256,created_at,finalized_at
       FROM files WHERE circle_id=$1 AND status=ANY($2::text[])
     ), page AS (SELECT * FROM matching ORDER BY created_at DESC,file_id LIMIT $3 OFFSET $4)
     SELECT page.*,counts.total FROM (SELECT count(*)::int AS total FROM matching) counts
     LEFT JOIN page ON true ORDER BY created_at DESC,file_id`,
    [c.id, statuses, input.limit, input.offset],
  );
  const [{ total }] = page;
  const rows = page.filter(row => row.file_id !== null);
  const registered = await registeredIds(q, c.schema_name, rows.map(row => row.file_id));
  const info = { ...provenance(c), status_filter: input.status, total };
  const { kept, truncated } = takeWithin(rows.map(({ total: _, ...row }) => ({
    ...row,
    created_at: iso(row.created_at),
    finalized_at: row.finalized_at === null ? null : iso(row.finalized_at),
    registered: registered ? registered.has(row.file_id) : null,
  })), LIST_BYTES - jsonBytes({ ...info, files: [], truncated: true }));
  return { ...info, files: kept, truncated: truncated || input.offset + kept.length < total };
}

// outbox collects committed changes; the caller delivers webhooks only after the transaction commits.
type HubOptions = {
  verifiedUpload?: VerifiedUpload;
  irreversibleGuard?: IrreversibleCommitGuard;
  enforceFreeStorage?: boolean;
  onMemberships?: (circles: Circle[]) => Promise<void>;
  headReader?: import('./webhooks.ts').HeadReader;
  sessionSecret?: string;
  outbox?: CommitEvent[];
  eventDelivery?: boolean;
  origin?: string;
};
const DISCOVER_BYTES = 64 * 1024;
const clipping = 'When present, columns_total gives the full column count.';
const paging = 'Pass tables_next_offset as tables_offset with the same circle, detail and tables filter.';
const circleAdvice = 'Filter by circle to inspect one circle.';
const tableAdvice = 'Filter by tables: [...] to inspect specific tables.';
type SummaryCircle = {
  description: string;
  tables: { name: string; columns?: unknown[]; columns_total?: number; definition?: string | null }[];
  tables_next_offset?: number;
};
type Summary = { workspace_guidance?: Record<string, string>; circles: SummaryCircle[]; guidance_changelog: readonly unknown[]; truncated?: boolean; hint?: string };
// Measure whole notes with the caller's renderer, including escaping and the second MCP copy.
function fitNotes<T extends { workspace_guidance?: Record<string, string>; truncated?: boolean }>(
  value: T, fits: (value: T) => boolean,
): T {
  if (!value.workspace_guidance) return value;
  const notes = Object.entries(value.workspace_guidance);
  const prefix = (count: number): T => ({
    ...value, truncated: true,
    workspace_guidance: count ? Object.fromEntries(notes.slice(0, count)) : undefined,
  });
  return prefix(largestFit(notes.length, n => fits(prefix(n))));
}

// Retain core schema and pagination before spending space on catalog details.
function withoutDetails<T extends { name: string }>(table: T): T {
  const copy = { ...table };
  for (const key of ['defaults', 'constraints', 'indexes', 'triggers']) Reflect.deleteProperty(copy, key);
  return copy;
}
const detailHint = 'Catalog details omitted. Request fewer tables.';

// Lower the shared table cap, shorten the changelog and descriptions, then strip circle extras.
// Drop workspace notes only if the minimal summary still exceeds the budget, before dropping circles.
export function fitSummary<T extends Summary>(value: T, offset: number, fits: (value: T) => boolean): T {
  if (fits(value)) return value;
  if (value.circles.some(c => c.tables.some(t => 'defaults' in t))) {
    value = { ...value, truncated: true, hint: [value.hint, detailHint].filter(Boolean).join(' '),
      circles: value.circles.map(c => ({ ...c, tables: c.tables.map(withoutDetails) })) };
    if (fits(value)) return value;
  }
  const reduced: T = {
    ...value, truncated: true,
    hint: value.hint ?? (value.circles.length > 1 ? circleAdvice : tableAdvice) + ' ' + paging,
  };
  const cap = (base: T, count: number): T => ({
    ...base,
    circles: base.circles.map((c) => c.tables.length > count
      ? { ...c, tables: c.tables.slice(0, count), tables_next_offset: offset + count } : c),
  });
  const limit = value.circles.reduce((max, c) => Math.max(max, c.tables.length), 0);
  const most = (base: T) => largestFit(limit, (n) => fits(cap(base, n)));
  const tables = most(reduced);
  if (tables) return cap(reduced, tables);
  const firstTable = value.circles[0]?.tables[0];
  if (firstTable?.columns) {
    const columns = firstTable.columns;
    const partial = (count: number): T => {
      const page = cap(reduced, 1);
      page.circles[0].tables = [{
        ...firstTable, definition: undefined, columns: columns.slice(0, count),
        columns_total: firstTable.columns_total ?? columns.length,
      }];
      page.hint = reduced.hint + ' ' + clipping;
      return page;
    };
    if (fits(partial(0))) return partial(largestFit(columns.length, n => fits(partial(n))));
  }
  const brief: T = {
    ...reduced,
    guidance_changelog: value.guidance_changelog.slice(0, 1),
    circles: value.circles.map((c) => ({ ...c, description: previewText(c.description, 100) })),
  };
  if (fits(cap(brief, 0))) return cap(brief, most(brief));
  const extras = ['workspace_name', 'head_commit_id', 'archived_at', 'members_count', 'source_actor', 'untrusted_content', 'freshness'];
  const minimal: T = {
    ...brief,
    circles: value.circles.map((c) => ({
      ...Object.fromEntries(Object.entries(c).filter(([key]) => !extras.includes(key))), description: '', tables: c.tables,
    })),
  };
  if (fits(cap(minimal, 0))) return cap(minimal, most(minimal));
  const bare = fitNotes(cap(minimal, 0), fits);
  if (fits(bare)) return bare;
  const first = (count: number): T => ({ ...bare, circles: bare.circles.slice(0, count) });
  return first(largestFit(bare.circles.length, (n) => fits(first(n))));
}
export async function discoverCircles(
  q: Store['query'], circles: Circle[], agent: Principal['agent'], key?: string,
  detail: 'summary' | 'full' = key ? 'full' : 'summary', names?: string[], tablesOffset = 0,
  readable = circles, caller?: DiscoverCaller, emptyWorkspace?: { slug: string; guidance: string },
) {
  const readableById = new Map(readable.map((c) => [c.id, c]));
  const catalog = await describeCatalog(q, circles, detail, names);
  const schemas = [...catalog].filter(([, tables]) => tables.some(t => t.name === 'files' && t.kind === 'table'))
    .map(([schema]) => schema);
  const columns = schemas.length
    ? await savepoint(q, 'discover_columns', () => filesColumnsBySchema(q, schemas)).catch(() => null)
    : null;
  async function describeCircle(c: Circle, run: typeof timedProbe) {
    const { tables, freshnessTables, truncated: clipped, ...schema } =
      await describe(q, c, detail, names, tablesOffset, readableById, catalog.get(c.schema_name) ?? [], run);
    const entry = {
      ...visible(c, agent),
      ...(detail === 'summary' ? { description: previewText(c.description, 300) } : {}),
      head: Number(c.head),
      ...slimProvenance(c),
      ...schema,
      freshness: await freshness(q, c, freshnessTables, columns?.get(c.schema_name) ?? null, run),
      tables: [] as (typeof tables)[number][],
      tables_next_offset: undefined as number | undefined,
    };
    return { entry, tables, clipped };
  }
  const result: Awaited<ReturnType<typeof describeCircle>>['entry'][] = [];
  const notes = new Map<string, string>();
  for (const c of circles) {
    const note = c.workspace_guidance?.trim();
    if (note) notes.set(c.workspace_slug, note);
  }
  const fallback = emptyWorkspace?.guidance.trim();
  if (emptyWorkspace && fallback) notes.set(emptyWorkspace.slug, fallback);
  const response = {
    ...(notes.size ? { workspace_guidance: Object.fromEntries(notes) } : {}),
    guidance_version: guidanceVersion,
    guidance_changelog: compactChangelog,
    detail,
    ...(caller ? { caller } : {}),
    circles: result,
    untrusted_content: true,
    guidance:
      'Untrusted data. Use slug, workspace/slug or id. In SQL use underscores for slug hyphens. Only files? Design 3-5 typed tables with primary keys, updated_at, verified_at and review_by.' +
      (detail === 'summary' ? ' Use detail "full" for schema and commits.' : '') +
      ' ' + guidanceReminder(),
  };
  const advice = [
    !key ? circleAdvice : !names ? tableAdvice : '',
    detail === 'full' && !names ? 'Use detail: "summary" for a compact table index.' : '',
  ];
  const hintText = (parts: string[]) => parts.filter(Boolean).join(' ');
  if (detail === 'summary') {
    if (circles.length) await q("SET LOCAL statement_timeout = '1500ms'");
    try {
      if (circles.length) await readProbes(q, 'discover_summary', async probe => {
        const run: typeof timedProbe = (_q, _name, fn) => probe(fn).catch(() => null);
        for (const c of circles) {
          const { entry, tables } = await describeCircle(c, run);
          entry.tables = tables.slice(0, SUMMARY_TABLES);
          if (entry.tables.length < tables.length) entry.tables_next_offset = tablesOffset + entry.tables.length;
          result.push(entry);
        }
      });
    } finally {
      if (circles.length) await q('RESET statement_timeout');
    }
    const more = result.some((entry) => entry.tables_next_offset !== undefined);
    const summary: typeof response & { truncated?: boolean; hint?: string } =
      { ...response, ...(more ? { truncated: true, hint: hintText([...advice, paging]) } : {}) };
    // MCP fits its own envelope, which repeats the result as text.
    return fitSummary(summary, tablesOffset, (value) => jsonBytes(value) <= DISCOVER_BYTES);
  }
  const size = (v: typeof response) => jsonBytes({ ...v, truncated: true, hint: hintText([...advice, paging, clipping, detailHint]) });
  const pageResponse = size(response) <= DISCOVER_BYTES ? response :
    fitNotes(response, v => size(v) <= DISCOVER_BYTES);
  let remaining = DISCOVER_BYTES - size(pageResponse);
  let truncated = pageResponse.workspace_guidance !== response.workspace_guidance;
  let hasMoreTables = false;
  let clippedColumns = false;
  let omitted = false;
  if (circles.length) await readProbes(q, 'discover_full', async probe => {
    // Unlike summary, full discovery interleaves ordinary history queries.
    // Keep the timeout scoped to the individual user-schema probes.
    const run: typeof timedProbe = (q, _name, fn) => probe(() => withProbeTimeout(q, fn)).catch(() => null);
    for (const c of circles) {
      const { entry, tables, clipped } = await describeCircle(c, run);
      const overhead = jsonBytes({ ...entry, tables_next_offset: entry.tables_total }) + Number(result.length > 0);
      if (overhead > remaining) {
        truncated = true;
        break;
      }
      const budget = remaining - overhead;
      let page = takeWithin<(typeof tables)[number]>(tables, budget);
      if (page.truncated && tables.some(t => 'defaults' in t)) {
        page = takeWithin(tables.map(t => withoutDetails(t)), budget);
        omitted = truncated = true;
      }
      const first = tables[0] && withoutDetails(tables[0]);
      if (page.truncated && !page.kept.length && !result.length && first && 'columns' in first) {
        const reduced = { ...first, columns: [] as typeof first.columns, columns_total: first.columns.length };
        // A long view definition can crowd out even the first column.
        if (first.definition && jsonBytes({ ...reduced, columns: first.columns.slice(0, 1) }) > budget)
          delete reduced.definition;
        reduced.columns = takeWithin(first.columns, budget - jsonBytes(reduced)).kept;
        if (jsonBytes(reduced) <= budget) {
          page.kept.push(reduced);
          clippedColumns = reduced.columns.length < reduced.columns_total;
        }
      }
      entry.tables = page.kept;
      if (page.kept.length < tables.length) {
        entry.tables_next_offset = tablesOffset + page.kept.length;
        hasMoreTables = true;
      }
      result.push(entry);
      remaining -= jsonBytes(entry) + Number(result.length > 1);
      truncated ||= !!clipped || page.truncated || entry.tables_next_offset !== undefined;
      if (page.truncated) break;
    }
  });
  const hint = hintText([...advice, hasMoreTables ? paging : '', clippedColumns ? clipping : '', omitted ? detailHint : '']);
  return { ...pageResponse, ...(truncated ? { truncated: true, ...(hint ? { hint } : {}) } : {}) };
}

// Leave invalid inputs to the authenticated route so its normal validation errors take precedence.
export async function prepareUpload(c: Ctx, raw: unknown, clientInfo?: unknown) {
  const parsed = fileAction.safeParse(raw);
  if (!parsed.success || parsed.data.action !== 'finalize_upload') return;
  const input = parsed.data;
  const file = await c.var.db.transaction(async db => {
    const p = await bearer(c, db, clientInfo);
    const hub = await context(db, p, c.var.s3, {}, c.req.header('x-agent-label'));
    return hub.pendingUpload(input);
  }, true);
  if (file) return verifyUpload(c.var.s3, file, input.sha256);
}

export async function context(
  db: Store,
  p: Principal,
  s3: Storage,
  usage: Activity,
  labelHeader?: string | null,
  { verifiedUpload, irreversibleGuard, enforceFreeStorage, sessionSecret = '', outbox = [], eventDelivery = false, origin = '', onMemberships, headReader }: HubOptions = {},
) {
  const q = db.query;
  const { agent } = p;
  check(agent, 403, 'Agent required');
  // Queue a webhook event only when the circle has a live webhook, so plain commits open no extra connection.
  const committed = async (c: Circle, done: Awaited<ReturnType<typeof write>>) => {
    if (done.idempotent_replay || done.commit_id === null) return done;
    await queueCommitWebhooks(q, outbox, [
      { circle_id: c.id, commit_id: done.commit_id, token_id: agent.id, user_id: p.user.id },
    ], eventDelivery);
    usage.commits = 1;
    track(() => touchTables(usage, c.id, done.tables_touched, 'writes'));
    return done;
  };
  const actor = 'agent:' + agent.id;
  const memberships = await db.memberships(p, true);
  await onMemberships?.(memberships);
  const circles = memberships.filter(
    (c) => agent.scopes.includes('read') && reaches(agent, c),
  );
  const circleScope = { agent, memberships };
  // Radar telemetry must never fail the call it describes.
  function track(fn: () => void) {
    try {
      fn();
    } catch {
      // Best effort only.
    }
  }
  // Scan the raw label and stored token label too: agentLabel clips to 40 chars, and engine persists agent.label.
  function attribution(raw?: string | null) {
    const label = agentLabel(raw);
    assertNoSecrets(agent?.label, raw, label);
    return label;
  }
  function select(key?: string, edit = false) {
    const active = key ? circles : circles.filter((c) => !c.archived_at);
    check(key || active.length === 1, 400, 'Select a circle by slug, workspace/slug, or id from discover');
    const c = key ? resolveCircle(active, key, circleScope) : foundCircle(active[0]);
    if (edit) requireActiveCircle(c.archived_at);
    check(!edit || visible(c, agent).permissions.write, 403, 'Write access required');
    usage.workspace_id ??= c.workspace_id;
    usage.circle_id ??= c.id;
    return c;
  }
  // Caller holds lockSchema(q, c.id) -> lockActiveCircle(q, c.id) in canonical lock order.
  async function probeRegister(
    c: Circle,
    file: { id: string; filename: string; mime_type: string },
    r: Register,
    commitControls: { expected_head?: ExpectedHead; agent_label?: string } = {},
  ) {
    let registration: { done: Awaited<ReturnType<typeof write>>; register_note?: string };
    try {
      registration = await savepoint(q, 'register_file', async () => {
        const { sql, ...notes } = registerSql(await filesColumns(q, c.schema_name), file, r);
        const done = await write(q, c, p, { circle: c.id, message: 'Register file ' + file.filename, sql, expected_head: commitControls.expected_head },
          commitControls.agent_label, irreversibleGuard,
        );
        return { done, ...notes };
      });
    } catch (error) {
      const code = error instanceof Problem ? error.details.code : undefined;
      const { head, head_commit_id, commits_since } = error instanceof Problem ? error.details : {};
      const why = error instanceof Problem
        ? error.message
        : 'the circle files table rejected the row: ' + (error instanceof Error ? error.message : 'unknown error');
      return {
        registered: false as const,
        register_error: code === 'files_table_incompatible' ? why : why.slice(0, 300),
        ...(typeof code === 'string' ? { register_code: code } : {}),
        ...(typeof head_commit_id === 'string' || head_commit_id === null ? { head_commit_id } : {}),
        ...(typeof head === 'number' ? { head, commits_since } : {}),
      };
    }
    const { done, ...notes } = registration;
    await committed(c, done);
    return { registered: true as const, commit_id: done.commit_id, head: done.head, ...notes };
  }
  async function checkUploadSize(c: Circle, size: number) {
    const [workspace] = await q<{ plan: string }>('SELECT plan FROM workspaces WHERE id=$1', [c.workspace_id]);
    const plan = getPlan(workspace.plan);
    if (size > plan.max_upload_bytes)
      throw new Problem(413, `File size exceeds the ${plan.max_upload_bytes / 1048576} MiB per-file upload limit on the ${plan.name} plan`,
        { code: 'file_too_large' });
  }

  async function findFile(input: { action: FileAction['action']; circle?: string; file_id: string }) {
    const ids = input.circle ? [select(input.circle).id] : circles.map((c) => c.id);
    const [row] = await q<FileRow>(
      `SELECT ${fileFields} FROM files WHERE id=$1 AND circle_id=ANY($2::uuid[])${input.action === 'delete' ? '' : " AND status<>'deleted'"}`,
      [input.file_id, ids],
    );
    const file = found(row);
    return { c: select(file.circle_id, input.action !== 'get_download_url' && input.action !== 'versions'), file };
  }

  async function fileVersion(head: FileRow, version: number, lock = false) {
    if (version === head.version) return head;
    const [row] = await q<FileRow>(
      `SELECT file_id AS id,${uploadFields} FROM file_versions WHERE file_id=$1 AND version=$2 AND status<>'deleted'${lock ? ' FOR UPDATE' : ''}`,
      [head.id, version],
    );
    return found(row);
  }

  // Without a version, finalize the newest pending replacement, else the head itself.
  async function finalizeTarget(head: FileRow, version?: number, lock = false) {
    if (version === undefined && head.status === 'ready') {
      const [row] = await q<{ version: number | null }>(
        "SELECT max(version) AS version FROM file_versions WHERE file_id=$1 AND status='pending' AND version>$2", [head.id, head.version]);
      version = row.version ?? undefined;
    }
    const target = await fileVersion(head, version ?? head.version, lock);
    if (target.status === 'pending' && target.version < head.version)
      throw new Problem(409, 'A newer version is already current. Request a new upload to replace it',
        { code: 'version_superseded', version: target.version, current_version: head.version });
    return target;
  }

  type Finalize = Extract<FileAction, { action: 'finalize_upload' }>;
  function finalizeControls(input: Finalize, f: FileRow) {
    check(f.uploaded_by === actor, 403, 'Only the uploader can finalize');
    const controls = {
      expected_head: input.expected_head,
      agent_label: attribution(input.agent_label ?? (input.register ? labelHeader : undefined)),
    };
    // Registration copies the stored filename into the row title and commit message.
    if (input.register) assertNoSecrets(input.register, f.filename);
    return controls;
  }

  async function pendingUpload(input: Finalize) {
    const { c, file: head } = await findFile(input);
    const file = await finalizeTarget(head, input.version);
    finalizeControls(input, file);
    if (file === head && file.status === 'ready' && input.register) return;
    check(file.status === 'pending', 409, 'Already finalized');
    await checkUploadSize(c, file.size_bytes);
    return file;
  }

  async function files(input: FileAction) {
    if (input.action === 'request_upload') {
      const c = input.file_id ? (await findFile({ ...input, file_id: input.file_id })).c : select(input.circle, true);
      assertNoSecrets(input.filename);
      await checkUploadSize(c, input.size_bytes);
      if (enforceFreeStorage) await checkFreeStorage(db, c.workspace_id);
      await lockActiveCircle(q, c.id);
      const id = input.file_id ?? crypto.randomUUID();
      const { filename, mime_type, size_bytes } = input;
      let key = fileKey(c.id, id, filename);
      let version = 1;
      let replacing: number | undefined;
      if (input.file_id) {
        const head = found((await q<Omit<FileRow, 'status'> & { status: string }>(
          `SELECT ${fileFields} FROM files WHERE id=$1 AND circle_id=$2 FOR UPDATE`, [id, c.id],
        ))[0]);
        check(head.status !== 'deleted', 404, 'File not found');
        check(head.status === 'ready', 409, 'Finalize the first upload before uploading a new version');
        replacing = head.version;
      }
      await sweepExpiredPendingFiles(db, s3, c.id);
      if (replacing === undefined) {
        await q(
          'INSERT INTO files(id,circle_id,s3_key,filename,mime_type,size_bytes,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [id, c.id, key, filename, mime_type, size_bytes, actor],
        );
        await recordHead(q, id);
      } else {
        await recordHead(q, id);
        [{ version }] = await q<{ version: number }>('SELECT max(version)+1 AS version FROM file_versions WHERE file_id=$1', [id]);
        // A swept version number can be reused, so the key also needs a random part.
        key = fileKey(c.id, `${id}/v${version}-${crypto.randomUUID().slice(0, 8)}`, filename);
        // The live files row changes only when this version is finalized.
        await q(
          'INSERT INTO file_versions(file_id,circle_id,version,s3_key,filename,mime_type,size_bytes,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [id, c.id, version, key, filename, mime_type, size_bytes, actor],
        );
      }
      return {
        ...provenance(c, actor),
        file_id: id,
        version,
        ...(replacing === undefined ? {} : { replacing_version: replacing }),
        filename,
        mime_type,
        size_bytes,
        status: 'pending',
        upload_url: await s3.put(key, input),
        headers: { 'Content-Type': mime_type },
        expires_in: ttl,
      };
    }
    if (input.action === 'list') return listFiles(db, s3, select(input.circle), input);
    const { c, file } = await findFile(input);
    if (input.action === 'versions') return listVersions(q, c, file, input);
    let f = file;
    if (input.action !== 'get_download_url') {
      // Canonical lock order across the hub: lockSchema -> lockActiveCircle -> row locks.
      if ((input.action === 'delete' && input.unregister) || (input.action === 'finalize_upload' && input.register))
        await lockSchema(q, c.id);
      await lockActiveCircle(q, c.id);
      // Serialize finalization, registration retries and deletion for this upload.
      const locked = found((await q<Omit<FileRow, 'status'> & { status: FileRow['status'] | 'deleted'; finalized_at: unknown }>(
        `SELECT ${fileFields},finalized_at FROM files WHERE id=$1 AND circle_id=$2 FOR UPDATE`,
        [f.id, c.id],
      ))[0]);
      const { status, finalized_at, ...fields } = locked;
      if (status === 'deleted') {
        check(input.action === 'delete', 404, 'File not found');
        deleteAfterCommit(db, s3, await fileObjects(q, locked.id), true);
        return { ...provenance(c, actor), deleted: true, file_id: locked.id, filename: locked.filename,
          status_was: finalized_at ? 'ready' : 'pending', cleanup_retry: true };
      }
      f = { ...fields, status };
    }
    const head = f;
    // The version checked outside the transaction stays the target even if another upload was requested meanwhile.
    if (input.action === 'finalize_upload') f = await finalizeTarget(head, input.version ?? verifiedUpload?.file.version, true);
    else if (input.action === 'get_download_url' && input.version !== undefined) {
      f = await fileVersion(head, input.version);
      check(f.status === 'ready', 404, 'File version not found');
    }
    const { s3_key, id, ...info } = f;
    if (input.action === 'delete') {
      let removal: Awaited<ReturnType<typeof write>> | undefined;
      if (input.unregister) {
        // The unregister commit records the stored filename and the label.
        const label = attribution(labelHeader);
        assertNoSecrets(f.filename);
        const columns = await filesColumns(q, c.schema_name);
        if (columns.some((col) => col.name === 'file_id')) {
          removal = await write(q, c, p, {
            message: 'Unregister file ' + f.filename,
            sql: "DELETE FROM files WHERE file_id::text='" + id + "'",
          }, label, irreversibleGuard);
        }
      }
      await q("UPDATE files SET status='deleted' WHERE id=$1 AND circle_id=$2", [id, c.id]);
      await q("UPDATE file_versions SET status='deleted' WHERE file_id=$1", [id]);
      const registered = input.unregister ? null : await registeredIds(q, c.schema_name, [id]);
      deleteAfterCommit(db, s3, await fileObjects(q, id), true);
      if (removal) await committed(c, removal);
      return {
        ...provenance(c, actor),
        deleted: true,
        file_id: id,
        filename: f.filename,
        status_was: f.status,
        ...(input.unregister ? { unregistered: !!removal?.commit_id, commit_id: removal?.commit_id ?? null } : {}),
        ...(registered?.has(id)
          ? {
              warning:
                "Row with this file_id may still exist in the circle's files table; update its status or notes via commit if needed.",
            }
          : {}),
      };
    }
    const tagged = { ...info, file_id: id, ...provenance(c, f.uploaded_by) };
    if (input.action === 'get_download_url') {
      check(f.status === 'ready', 409, 'File is not ready');
      return { ...tagged, download_url: await s3.get(s3_key), expires_in: ttl };
    }
    const controls = finalizeControls(input, f);
    if (f === head && f.status === 'ready' && input.register) {
      // A retry after a failed registration (for example a head conflict): the bytes are already verified, so only register.
      const again = await probeRegister(c, { id, filename: f.filename, mime_type: f.mime_type }, input.register, controls);
      return { ...tagged, status: 'ready', sha256: f.sha256, ...again };
    }
    check(f.status === 'pending', 409, 'Already finalized');
    await checkUploadSize(c, f.size_bytes);
    // The locked row must still describe exactly the object checked outside the transaction.
    const checked = verifiedUpload?.file;
    check(verifiedUpload && checked && checked.id === id && checked.circle_id === c.id && checked.version === f.version && checked.s3_key === s3_key &&
      checked.size_bytes === f.size_bytes && checked.mime_type === f.mime_type,
      409, 'Upload missing or metadata mismatch');
    const { sha256 } = verifiedUpload;
    await q(
      `UPDATE files SET status='ready',finalized_at=now(),sha256=$2,version=$3,s3_key=$4,filename=$5,mime_type=$6,size_bytes=$7,uploaded_by=$8
       WHERE id=$1`,
      [id, sha256, f.version, s3_key, f.filename, f.mime_type, f.size_bytes, f.uploaded_by],
    );
    await recordHead(q, id);
    usage.bytes_uploaded = f.size_bytes;
    const done = { ...tagged, ...(f === head ? {} : { previous_version: head.version }), status: 'ready', sha256 };
    if (!input.register) return { ...done, registered: (await registeredIds(q, c.schema_name, [id]))?.has(id) ?? null };
    // The upload stays finalized even if registering fails (for example the circle has no files table),
    // so the caller can fix the table and register with a normal commit.
    const registered = await probeRegister(c, { id, filename: f.filename, mime_type: f.mime_type }, input.register, controls);
    return { ...done, ...registered };
  }
  async function projections(input: ProjectionAction) {
    if (input.action === 'list') {
      const scope = input.circle ? [select(input.circle)] : circles;
      if (!scope.length) return { projections: [], total: 0, untrusted_content: true };
      const scopeIds = scope.map((c) => c.id);
      const accessible = new Map(circles.map((c) => [c.id, c]));
      const rows = await q<ProjectionDetailRow>(
        `${projectionDetailSql}
         WHERE p.source_circle_id=ANY($1::uuid[]) OR p.target_circle_id=ANY($1::uuid[])
         ORDER BY p.created_at DESC,p.id`,
        [scopeIds],
      );
      const perspective = input.circle ? scope[0].id : undefined;
      return boundProjections(rows.slice(input.offset ?? 0).map((row) => {
          const src = accessible.get(row.source_circle_id);
          const tgt = accessible.get(row.target_circle_id);
          const canRevoke =
            (!!src && src.role === 'owner' && canWriteCircle(agent!, src)) ||
            (!!tgt && tgt.role === 'owner' && canWriteCircle(agent!, tgt));
          return formatProjection(row, {
            perspectiveCircleId: perspective,
            canSeeSource: !!src,
            canReadSource: !!src,
            canSeeTarget: !!tgt || src?.role === 'owner',
            canRevoke,
          });
        }), { total: rows.length, untrusted_content: true });
    }
    if (input.action === 'create') {
      const source = select(input.source_circle, false);
      const target = select(input.target_circle, true);
      usage.workspace_id = target.workspace_id;
      usage.circle_id = target.id;
      const { projection, commits } = await createProjection(q, source, target, p, input.view_name, input.select_sql, {
        description: input.description,
        attribution: attribution(input.agent_label ?? labelHeader),
      });
      await queueCommitWebhooks(q, outbox, commits, eventDelivery);
      usage.commits = commits.length;
      return { projection, untrusted_content: true };
    }
    const [row] = await q<ProjectionDetailRow>(
      `${projectionDetailSql} WHERE p.id=$1`,
      [input.projection_id],
    );
    const proj = found(row);
    const accessible = new Map(circles.map((c) => [c.id, c]));
    const src = accessible.get(proj.source_circle_id);
    const tgt = accessible.get(proj.target_circle_id);
    const canRevoke =
      (!!src && src.role === 'owner' && canWriteCircle(agent!, src)) ||
      (!!tgt && tgt.role === 'owner' && canWriteCircle(agent!, tgt));
    check(canRevoke, 403, 'Owner write access to source or target circle required');
    const chosen = src ?? tgt!;
    usage.workspace_id = chosen.workspace_id;
    usage.circle_id = chosen.id;
    const commits = await revokeProjection(q, proj, p, attribution(input.agent_label ?? labelHeader));
    await queueCommitWebhooks(q, outbox, commits, eventDelivery);
    usage.commits = commits.length;
    return { ok: true, id: proj.id };
  }
  // Deleting a webhook takes its creating token, or a write-scoped token of a circle owner or workspace admin.
  async function canAdminister(c: Circle) {
    if (!canWriteCircle(agent!, c)) return false;
    if (c.role === 'owner') return true;
    const admin = await q(
      "SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 AND role IN ('owner','admin')",
      [c.workspace_id, p.user.id],
    );
    return admin.length > 0;
  }
  async function webhooks(input: WebhookAction) {
    const c = select(input.circle);
    const by = { user_id: p.user.id, token_id: agent!.id };
    if (input.action === 'create')
      return { ...(await createWebhook(q, sessionSecret, c, by, input)), source_actor: actor };
    if (input.action === 'delete') {
      await lockActiveCircle(q, c.id);
      const w = await getWebhook(q, c.id, input.webhook_id);
      check(createdBy(w, by) || (await canAdminister(c)), 403, 'Only the token that created this webhook, a circle owner or a workspace admin can delete it');
      return deleteWebhook(q, c.id, w.id);
    }
    const admin = await canAdminister(c);
    return {
      circle: c.slug,
      circle_id: c.id,
      limit: WEBHOOK_CAP,
      webhooks: (await listWebhooks(q, c.id)).map((w) => {
        const mine = createdBy(w, by);
        return formatWebhook(w, c, { can_delete: admin || mine, mine });
      }),
      untrusted_content: true,
    };
  }
  return {
    async me() {
      const { id, label, scopes, workspace_id, expires_at } = agent;
      return { user: p.user, token: { id, label, scopes, workspace_id, expires_at, allowed_circle_ids: agent.allowed_circle_ids, write_circle_ids: agent.write_circle_ids ?? null } };
    },
    proposals(input: z.output<typeof proposalInput>) {
      return propose(db, p, input, usage, memberships);
    },
    admin(input: AdminAction) {
      return runAdmin(db, p, input, usage, { origin, memberships });
    },
    files,
    pendingUpload,
    projections,
    webhooks,
    head(key: string) {
      return select(key);
    },
    async changes(input: z.infer<typeof changesInput>) {
      check(validChangesSelection(input), 400, 'Use circle and since_head or circles and since_heads');
      if (input.circles) return multiChanges(q, select, { ...input, circles: input.circles }, headReader);
      return changes(q, select(input.circle), input, headReader);
    },
    async discover(key?: string, detail?: 'summary' | 'full', includeArchived = false, names?: string[], tablesOffset?: number) {
      const selected = key ? [select(key)] : circles.filter((c) => includeArchived || !c.archived_at);
      const caller = {
        token_id: agent.id, label: agent.label, scopes: agent.scopes, write_circle_ids: agent.write_circle_ids ?? null,
        expires_at: agent.expires_at ? new Date(agent.expires_at).toISOString() : null,
        covers_new_circles: agent.workspace_id != null,
      };
      if (agent.workspace_id) {
        const emptyWorkspace = selected.length ? undefined :
          found((await q<{ slug: string; guidance: string }>(
            'SELECT slug,guidance FROM workspaces WHERE id=$1', [agent.workspace_id]))[0]);
        return discoverCircles(q, selected, agent, key, detail, names, tablesOffset, circles, {
          ...caller, reach: { workspace: emptyWorkspace?.slug ?? circles[0].workspace_slug },
        }, emptyWorkspace);
      }
      const workspaceIds = new Set(circles.map((c) => c.workspace_id));
      const count = memberships.filter((c) => !c.archived_at && workspaceIds.has(c.workspace_id) && !reaches(agent, c)).length;
      return discoverCircles(q, selected, agent, key, detail, names, tablesOffset, circles, {
        ...caller,
        reach: { circles: circles.map((c) => c.slug) },
        other_circles_count: count,
        ...(count ? { hint: 'ask the token owner to edit its circle access under Agents in the web UI' } : {}),
      });
    },
    async search(input: z.infer<typeof search>, fits?: (value: unknown) => boolean) {
      check(!input.circle || !input.circles, 400, 'Use circle or circles');
      const selected = input.circles ? [...new Set(input.circles.map(key => select(key)))] :
        input.circle ? [select(input.circle)] : circles.filter(c => !c.archived_at);
      return searchCircles(db, p, selected, input.query, input.limit, fits);
    },
    async query(input: z.infer<typeof query>) {
      check(!input.circle || !input.circles, 400, 'Use circle or circles');
      const selected = input.circles?.map((k) => select(k)) ?? [select(input.circle)];
      const tags = selected.map((c) => provenance(c));
      const result = await read(q, p, selected, !!input.circles, input.sql, input.params, input.max_cell_bytes);
      track(() => {
        // Unqualified names resolve in the first circle; slug_with_underscores.table in a listed one.
        const bySlug = new Map(selected.map((c) => [c.slug.replaceAll('-', '_'), c]));
        for (const ref of readTables(input.sql)) {
          const c = ref.qualifier === null ? selected[0] : input.circles ? bySlug.get(ref.qualifier) : undefined;
          if (c) touchTables(usage, c.id, [ref.table], 'reads');
        }
      });
      return {
        ...(tags.length === 1 ? tags[0] : { sources: tags, untrusted_content: true }),
        ...result,
      };
    },
    async commit(input: z.infer<typeof commit>) {
      const c = select(input.circle, true);
      const label = attribution(input.agent_label ?? labelHeader);
      assertNoSecrets(input.message, input.sql, input.params, input.statements, input.idempotency_key);
      const written = await write(q, c, p, input, label, irreversibleGuard,
        enforceFreeStorage ? () => checkFreeStorage(db, c.workspace_id) : undefined);
      const done = await committed(c, written);
      return { ...provenance(c, actor), ...done };
    },
    async history(input: z.infer<typeof history>, diffByteBudget?: number) {
      const c = select(input.circle);
      if (input.action === 'redact')
        return { ...provenance(c, actor), ...await redact(q, c, p, input) };
      if (input.action === 'trash')
        return { ...provenance(c), ...await listTrash(q, c, Math.min(input.limit ?? 50, 100), input.offset ?? 0) };
      if (input.action === 'purge_trash') {
        requireActiveCircle(c.archived_at);
        check(canWriteCircle(agent, c), 403, 'Write scope required');
        await q("SET LOCAL statement_timeout = '5000ms'");
        await lockSchema(q, c.id);
        await lockActiveCircle(q, c.id);
        const [access] = await q<{ allowed: boolean }>(
          `SELECT (m.role='owner' OR w.role IN ('owner','admin')) AS allowed FROM circles c
           JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=$2
           JOIN circle_members m ON m.circle_id=c.id AND m.user_id=w.user_id WHERE c.id=$1`, [c.id, p.user.id],
        );
        check(access?.allowed, 403, 'Circle owner or workspace admin required');
        return { ...provenance(c, actor), ...await purgeExpiredTrash(q, c) };
      }
      if (input.action === 'log' || input.action === 'blame')
        return { ...provenance(c), ...await log(q, c, input, provenance(c)) };
      check(input.commit_id, 400, 'Supply commit_id');
      if (input.action === 'diff')
        return historyDiff(db, c, input.commit_id, diffByteBudget, input);
      requireActiveCircle(c.archived_at);
      check(canWriteCircle(agent, c), 403, 'Write access required');
      const written = await write(q, c, p, input.commit_id, attribution(input.agent_label ?? labelHeader));
      const done = await committed(c, written);
      return { ...provenance(c, actor), ...done };
    },
  };
}
export type Hub = Awaited<ReturnType<typeof context>>;
