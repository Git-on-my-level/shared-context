import { audit, auditLog, auditToken } from './audit.ts';
import { cachedPoll, databaseHead, primeAuth } from './poll.ts';
import { circleChanged, membershipChanged } from './head-cache.ts';
import type { Hono } from 'hono';
import { agentBearer, authorizeGrant, bearer, hasSessionCookie, human, issue, type Bindings, type Ctx } from './auth.ts';
import { clipText, jsonBytes, largestFit, LIST_BYTES } from './bounds.ts';
import { context, discoverCircles, historyDiff, listFiles, prepareUpload, visible, type Hub } from './context.ts';
import { firstKeyword, splitStatementTexts } from './sql-guard.ts';
import {
  changes, multiChanges, createWebhook, deleteWebhook, formatWebhook, getWebhook, listWebhooks, queueCommitWebhooks,
  scheduleWebhooks,
  WEBHOOK_CAP, type CommitEvent,
} from './webhooks.ts';
import { createInvite, listInvites, preview, redeem } from './invites.ts';
import { sendInviteEmail } from './email.ts';
import { lockMembership, offboard, offboardCircle, revokePendingInvites } from './offboard.ts';
import { createWorkspace, primaryWorkspace, updateWorkspace, workspace, workspaces } from './workspaces.ts';
import { isPaidPlan } from './plans.ts';
import { billingAccount, billingSession, isBillingEnabled } from './billing.ts';
import { scheduleUsage, usageDaily, usageReport, usageStubs, withUsageDrain } from './usage.ts';
import { identifier, withViewRepair } from './schema-refactor.ts';
import { CommitPreview, exportRows, read, redact, restoreTrashItem, RETURNING_ROWS } from './engine.ts';
import { browse } from './browse.ts';
import { gone } from './s3.ts';
import { deleteArchivedCircle, provisionCircle } from './circles.ts';
import { decideProposal, listProposals, proposalInput, propose } from './proposals.ts';
import { createProjection, boundProjections, formatProjection, projectionDetailSql, revokeProjection, type ProjectionDetailRow } from './projections.ts';
import { templateList, templateName, templateSeed, templates } from './templates.ts';
import { z } from 'zod';
import {
  commit, discover, history, changesInput, validChangesSelection, circleInput, circleKey, reaches, resolveCircle, lockActiveCircle, savepoint, check, cleanText, tokenLabel, email, found, id, inviteInput, membership, projectionInput, slug, tokenInput, webhookInput,
  fileAction, fileList, query, scopes, workspaceInput, workspacePatch, workspaceMember, type Store, type Principal, type Workspace,
} from './model.ts';

type Operation = (c: Ctx, db: Store, p: Principal, outbox: CommitEvent[]) => Promise<unknown>;
function route(fn: Operation, status: 200 | 201 = 200, readOnly = false, allowBearer = false) {
  return async (c: Ctx) => {
    const outbox: CommitEvent[] = [];
    const { result, p } = await withViewRepair(c.var.db, async (db) => {
      outbox.length = 0;
      const p = allowBearer && !hasSessionCookie(c) && agentBearer(c)
        ? await bearer(c, db)
        : await human(c, db);
      return { result: await fn(c, db, p, outbox), p };
    }, readOnly);
    scheduleUsage(c, p);
    scheduleWebhooks(c, outbox);
    return c.json(result, status);
  };
}

type WorkspaceOperation = (c: Ctx, db: Store, p: Principal, w: Workspace) => Promise<unknown>;
async function scopedWorkspace(c: Ctx, db: Store, p: Principal, manage: boolean) {
  const w = await workspace(db, p.user, slug.parse(c.req.param('slug')), manage);
  c.var.usage.workspace_id = w.id;
  return w;
}

function usageRoute(fn: WorkspaceOperation) {
  return async (c: Ctx) => {
    // Resolve only authorized drain targets, release the connection for RPCs, then
    // recheck the session and membership when reading the report.
    const stubs = c.env.HEAD_CACHE ? await c.var.db.transaction(async db => {
      const w = await scopedWorkspace(c, db, await human(c, db), false);
      const circles = await db.query<{ id: string }>('SELECT id FROM circles WHERE workspace_id=$1', [w.id]);
      return usageStubs(c, circles.map(circle => circle.id), w.id);
    }, true) : [];
    const { result, p } = await withUsageDrain(c, stubs, async db => {
      const p = await human(c, db);
      const w = await scopedWorkspace(c, db, p, false);
      return { result: await fn(c, db, p, w), p };
    });
    scheduleUsage(c, p);
    return c.json(result);
  };
}

function scoped(fn: WorkspaceOperation, manage = true, status: 200 | 201 = 200) {
  return route(async (c, db, p) => fn(c, db, p, await scopedWorkspace(c, db, p, manage)), status);
}

async function circle(c: Ctx, db: Store, p: Principal, manage = true, lifecycle = false) {
  let row = await circleAccess(c, db, p);
  if (manage) {
    check(row.role === 'owner' || row.admin, 403, 'Circle owner or workspace admin required');
    // Roster changes can prune tokens while agent commits advance the circle head.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_roster:' + row.id]);
    row = await circleAccess(c, db, p, row.id);
    check(row.role === 'owner' || row.admin, 403, 'Circle owner or workspace admin required');
    if (!lifecycle) await lockActiveCircle(db.query, row.id);
  }
  return row;
}

// Administrative visibility is deliberately separate from token and data authorization.
async function listCircles(db: Store, p: Principal, workspaceId?: string, includeArchived = false, fullDescription = false) {
  const direct = (await db.memberships(p, includeArchived)).filter(c => !workspaceId || c.workspace_id === workspaceId);
  const managed = await db.query<{id: string; slug: string; workspace_slug: string; name: string; archived_at: Date | null; allow_agent_ddl: boolean}>(
    `SELECT c.id,c.slug,c.name,c.allow_agent_ddl,c.archived_at,w.slug AS workspace_slug FROM circles c
      JOIN workspaces w ON w.id=c.workspace_id
      JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=$1 AND m.role IN ('owner','admin')
      WHERE ($2::uuid IS NULL OR w.id=$2) AND ($3 OR c.archived_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM circle_members WHERE circle_id=c.id AND user_id=$1)`,
    [p.user.id, workspaceId ?? null, includeArchived],
  );
  return [
    ...direct.map(c => visible(fullDescription ? c : { ...c, description: Array.from(c.description).slice(0, 200).join('') })),
    ...managed.map(c => ({ ...c, allow_agent_ddl: !!c.allow_agent_ddl, role: null, permissions: { read: false, write: false } })),
  ].sort((a, b) => a.slug.localeCompare(b.slug));
}

async function createCircle(c: Ctx, db: Store, p: Principal) {
  const input = circleInput
    .extend({
      workspace_slug: slug.optional(),
      template: templateName.default('starter'),
      allow_agent_ddl: z.boolean().optional(),
    })
    .parse(await c.req.json());
  const template = templates[input.template];
  const key = c.req.param('slug');
  check(!key || !input.workspace_slug || key === input.workspace_slug, 400, 'Workspace mismatch');
  let target = key ?? input.workspace_slug;
  if (!target) {
    const memberships = await workspaces(db, p.user);
    check(memberships.length <= 1, 400, 'Choose a workspace with workspace_slug or POST /api/workspaces/:slug/circles');
    target = memberships[0]?.slug ?? (await primaryWorkspace(db, p.user)).slug;
  }
  const w = await workspace(db, p.user, slug.parse(target));
  const seeds = [templateSeed(template)];
  const created = await provisionCircle(db, p, w.id, {
    ...input, description: input.description || template.description,
    allow_agent_ddl: input.allow_agent_ddl ?? template.allow_agent_ddl,
  }, seeds);
  c.var.usage.workspace_id = w.id;
  c.var.usage.circle_id = created.id;
  return { circle: visible(created), template: template.name };
}

async function uploadInput(c: Ctx) {
  return { action: 'request_upload', ...await c.req.json(), circle: c.req.param('slug') };
}

// Circle routes that agents may also call with their bearer token (curl pollers, webhook setup).
// Token requests run through the same hub, and therefore the same checks, as the MCP tools.
function viaToken(run: (hub: Hub, c: Ctx, db: Store) => Promise<unknown>, { createPipe = false, upload = false } = {}) {
  return async (c: Ctx) => {
    const outbox: CommitEvent[] = [];
    let principal: Principal | undefined;
    try {
      const verifiedUpload = upload ? await prepareUpload(c, await uploadInput(c).catch(() => undefined)) : undefined;
      const result = await withViewRepair(c.var.db, async (db) => {
        outbox.length = 0;
        const p = await bearer(c, db, undefined, createPipe);
        principal = p;
        const hub = await context(db, p, c.var.s3, c.var.usage, c.req.header('x-agent-label'), {
          onMemberships: c.var.poll && (rows => primeAuth(c, rows, p)),
          headReader: c.var.poll ? databaseHead(c, db.query) : undefined,
          irreversibleGuard: c.env.IRREVERSIBLE_COMMIT_GUARD,
          sessionSecret: c.env.SESSION_SECRET,
          verifiedUpload, outbox, eventDelivery: !!c.var.eventTransport,
        });
        return run(hub, c, db);
      });
      scheduleUsage(c, principal);
      scheduleWebhooks(c, outbox);
      return c.json(result, createPipe ? 201 : 200);
    } catch (error) {
      if (error instanceof CommitPreview) return c.json(error.result);
      throw error;
    }
  };
}
const either = (token: (c: Ctx) => Promise<Response>, session: ReturnType<typeof route>) => (c: Ctx) =>
  /^Bearer /i.test(c.req.header('authorization') ?? '') ? token(c) : session(c);

type CircleAccess = { id: string; slug: string; workspace_slug: string; workspace_id: string; schema_name: string; role: string | null; admin: string | null };
// Circle by slug or ID for a signed-in human: a member (data access) or a workspace admin (oversight only).
async function circleAccess(c: Ctx, db: Store, p: Principal, key = circleKey.parse(c.req.param('id') ?? c.req.param('slug'))) {
  const row = resolveCircle(await db.query<CircleAccess>(
    `SELECT c.id,c.slug,ws.slug AS workspace_slug,c.workspace_id,c.schema_name,m.role,CASE WHEN w.role IN ('owner','admin') THEN w.role END AS admin
      FROM circles c JOIN workspaces ws ON ws.id=c.workspace_id
      JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=$2
      LEFT JOIN circle_members m ON m.circle_id=c.id AND m.user_id=$2
      WHERE (c.slug=$1 OR c.id::text=$1 OR ws.slug || '/' || c.slug=$1) AND (m.user_id IS NOT NULL OR w.role IN ('owner','admin'))`,
    [key, p.user.id],
  ), key);
  c.var.usage.workspace_id = row.workspace_id;
  c.var.usage.circle_id = row.id;
  return row;
}
const reader = (row: CircleAccess) => {
  check(row.role, 403, 'Read access to this circle required');
  return row;
};
async function memberCircle(c: Ctx, db: Store, p: Principal, key?: string) {
  const row = reader(await circleAccess(c, db, p, key));
  return found((await db.memberships(p, true)).find((m) => m.id === row.id));
}
const changesQuery = z.object({
  since_head: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  tables: z.array(z.string().trim().min(1).max(63)).max(50).optional(),
});
function changesArgs(c: Ctx) {
  const tables = (c.req.queries('tables') ?? []).flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean);
  return changesQuery.parse({
    since_head: c.req.query('since_head') || undefined,
    limit: c.req.query('limit') || undefined,
    tables: tables.length ? tables : undefined,
  });
}

function circleWebhookRoutes(app: Hono<Bindings>) {
  const hooks = '/api/circles/:id/webhooks';
  const key = (c: Ctx) => c.req.param('id') ?? '';
  const diffPage = (c: Ctx) => z.object({
    limit: z.coerce.number().int().min(1).max(500).optional(), offset: offsetQuery.optional(),
  }).parse(c.req.query());
  const redactInput = async (c: Ctx) => history.parse({
    action: 'redact', ...z.strictObject({
      action: z.literal('redact').optional(), commit_id: history.shape.commit_id, table: history.shape.table,
      pk: history.shape.pk, redact_pk: history.shape.redact_pk,
    }).parse(await c.req.json()), circle: key(c),
  });
  app.post('/api/circles/:id/history/redact', either(
    viaToken(async (hub, c) => hub.history(await redactInput(c))),
    route(async (c, db, p) => redact(db.query, await circle(c, db, p, true, true), p, await redactInput(c))),
  ));
  app.get('/api/circles/:id/history/:commitId', either(
    viaToken((hub, c) => hub.history({ circle: key(c), action: 'diff', commit_id: id.parse(c.req.param('commitId')), ...diffPage(c) })),
    route(async (c, db, p) =>
      historyDiff(db, await memberCircle(c, db, p), id.parse(c.req.param('commitId')), undefined, diffPage(c)),
    ),
  ));
  const pollRoute = (parse: (c: Ctx) => Promise<z.infer<typeof changesInput>>) => async (c: Ctx) => {
    if (c.var.poll?.auth?.hit && (c.req.method === 'POST' || c.req.query('since_head'))) {
      const input = await parse(c);
      const hit = await cachedPoll(c, input);
      if (hit) return c.json(hit);
    }
    return viaToken(async (hub, c) => hub.changes(await parse(c)))(c);
  };
  app.get('/api/circles/:id/head', either(
    async c => {
      const hit = c.var.poll?.auth.hit && await cachedPoll(c, { key: circleKey.parse(key(c)) });
      if (hit) return c.json(hit);
      return viaToken(async (hub, c, db) => {
        const row = hub.head(circleKey.parse(key(c)));
        return { circle: row.slug, circle_id: row.id, ...await databaseHead(c, db.query)(row, { limit: 1 }) };
      })(c);
    },
    route(async (c, db, p) => {
      const row = reader(await circleAccess(c, db, p));
      return { circle: row.slug, circle_id: row.id, ...await databaseHead(c, db.query)(row, { limit: 1 }) };
    }, 200, true),
  ));
  app.get('/api/circles/:id/changes', either(
    pollRoute(async c => ({ circle: key(c), ...changesArgs(c) })),
    route(async (c, db, p) => {
      const row = reader(await circleAccess(c, db, p));
      return changes(db.query, row, changesArgs(c), databaseHead(c, db.query));
    }),
  ));
  // A JSON body carries the per-circle cursor map. The single-circle GET stays unchanged.
  app.post('/api/changes', either(
    pollRoute(async c => {
      const input = changesInput.parse(await c.req.json());
      check(input.circles, 400, 'Supply circles');
      return input;
    }),
    route(async (c, db, p) => {
      const input = changesInput.parse(await c.req.json());
      check(input.circles && validChangesSelection(input), 400, 'Use circles and since_heads');
      return multiChanges(db.query, async (key) => reader(await circleAccess(c, db, p, key)),
        { ...input, circles: input.circles }, databaseHead(c, db.query));
    }),
  ));
  app.get(hooks, either(
    viaToken((hub, c) => hub.webhooks({ action: 'list', circle: key(c) })),
    route(async (c, db, p) => {
      const row = await circleAccess(c, db, p);
      const admin = row.role === 'owner' || !!row.admin;
      return {
        circle: row.slug,
        circle_id: row.id,
        limit: WEBHOOK_CAP,
        webhooks: (await listWebhooks(db.query, row.id)).map((w) => {
          const mine = w.created_by_user_id === p.user.id;
          return formatWebhook(w, row, { can_delete: admin || mine, mine });
        }),
      };
    }),
  ));
  app.post(hooks, either(
    viaToken(async (hub, c) => hub.webhooks({ action: 'create', circle: key(c), ...webhookInput.parse(await c.req.json()) }), { createPipe: true }),
    route(async (c, db, p) => {
      await lockMembership(db, p.user.email);
      const row = reader(await circleAccess(c, db, p));
      const input = webhookInput.parse(await c.req.json());
      return createWebhook(db.query, c.env.SESSION_SECRET, row, { user_id: p.user.id, token_id: null }, input);
    }, 201),
  ));
  app.delete(hooks + '/:webhookId', either(
    viaToken((hub, c) => hub.webhooks({ action: 'delete', circle: key(c), webhook_id: id.parse(c.req.param('webhookId')) })),
    route(async (c, db, p) => {
      const row = await circleAccess(c, db, p);
      const webhookId = id.parse(c.req.param('webhookId'));
      await lockActiveCircle(db.query, row.id);
      const w = await getWebhook(db.query, row.id, webhookId);
      // A human may remove webhooks they or their own agents created, or any as circle owner or workspace admin.
      check(w.created_by_user_id === p.user.id || row.role === 'owner' || row.admin, 403,
        'Circle owner or workspace admin required');
      return deleteWebhook(db.query, row.id, w.id);
    }),
  ));
}

const memberFields = 'email,user_id,role,created_at';
const base = '/api/workspaces';
const scope = base + '/:slug';
const members = scope + '/members';
const invites = scope + '/invites';
const offsetQuery = z.coerce.number().int().min(0);
const adminPage = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(200),
  offset: offsetQuery.default(0),
});
const fileListQuery = fileList.extend({
  limit: z.preprocess((raw) => raw === undefined ? raw : Number(raw), fileList.shape.limit),
  offset: z.preprocess((raw) => raw === undefined ? raw : Number(raw), fileList.shape.offset),
});
const circleQuery = query.omit({ circle: true, circles: true });
const circleCommit = commit.omit({ circle: true });

async function readableCircle(c: Ctx, db: Store, p: Principal) {
  const row = resolveCircle(await db.memberships(p, true), circleKey.parse(c.req.param('slug')));
  c.var.usage.workspace_id = row.workspace_id;
  c.var.usage.circle_id = row.id;
  return row;
}

const searchQuery = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).default(25),
});
// User-controlled strings land in a LIKE expression, so escape the pattern wildcards before binding.
function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (char) => '\\' + char);
}
// A safe filename component for Content-Disposition, kept to characters browsers accept without quoting.
function sanitizeForFilename(value: string) {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'circle';
}
async function visibleTables(db: Store, schema: string) {
  return db.query<{ name: string; columns: { name: string; type: string; pk: number | null }[] }>(
    `SELECT t.relname AS name,
       json_agg(json_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
         'pk',array_position(p.conkey,a.attnum)) ORDER BY a.attnum) AS columns
     FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
     JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
       AND left(lower(a.attname),11)<>'__sc_trash_'
     LEFT JOIN pg_constraint p ON p.conrelid=t.oid AND p.contype='p'
     WHERE n.nspname=$1 AND t.relkind IN ('r','v')
       AND left(lower(t.relname),11)<>'__sc_trash_' AND t.relname NOT IN ('_commits','_changes')
     GROUP BY t.oid,t.relname ORDER BY t.relname`,
    [schema],
  );
}

async function buildExport(db: Store, p: Principal, member: Parameters<typeof read>[2][0]) {
  const tables = await visibleTables(db, member.schema_name);
  const metadata = {
    format: 'shared-context-export/v1', exported_at: new Date().toISOString(),
    workspace: member.workspace_slug, circle: member.slug, head: Number(member.head),
    allow_agent_ddl: !!member.allow_agent_ddl,
  };
  const deadline = Date.now() + 30_000;
  let remaining = 16 * 1024 * 1024 - jsonBytes({ ...metadata, truncated: false, tables: {} });
  const parts: BlobPart[] = [];
  let truncated = false;
  for (const table of tables) {
    const columns = table.columns.map(col => col.name);
    const keys = table.columns.filter(col => col.pk != null).sort((a, b) => a.pk! - b.pk!).map(col => col.name);
    const prefix = (parts.length ? ',' : '') + JSON.stringify(table.name) + ':{"columns":' + JSON.stringify(columns) + ',"rows":[';
    const overhead = new TextEncoder().encode(prefix + '],"truncated":false}').length;
    if (remaining < overhead || Date.now() >= deadline) { truncated = true; break; }
    try {
      const result = await savepoint(db.query, 'sc_export_table', () =>
        exportRows(db.query, p, member, table.name, columns, keys, remaining - overhead, deadline));
      parts.push(prefix, ...result.pages, '],"truncated":' + result.truncated + '}');
      remaining -= overhead + result.bytes - Number(result.truncated);
      truncated ||= result.truncated;
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
      if (!/^(?:42|2B|22)/.test(code) && code !== '57014') throw error;
      truncated = true;
      const failed = prefix + '],"truncated":true,"error":"read_failed"}';
      remaining -= new TextEncoder().encode(failed).length;
      if (remaining < 0) break;
      parts.push(failed);
    }
  }
  const header = JSON.stringify({ ...metadata, truncated }).slice(0, -1);
  return new Blob([header + ',"tables":{', ...parts, '}}']).stream();
}
function exportHeaders(c: Ctx, info: { workspace_slug: string; slug: string; head: number | string }) {
  c.header('Content-Type', 'application/json; charset=utf-8');
  c.header('Content-Disposition',
    'attachment; filename="' + sanitizeForFilename(info.workspace_slug) + '-' +
    sanitizeForFilename(info.slug) + '-head-' + Number(info.head) + '.json"');
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
}

const DDL_STATEMENT_LIMIT = 400;
const DDL_STATEMENTS_PER_COMMIT = 20;
const DDL_KEYWORDS = new Set(['create', 'alter', 'drop', 'comment']);

type DdlFeedCommit = {
  id: string; head: number | string; message: string; author: string;
  created_at: string | Date; sql_text: string;
};
type DdlFeedTrashRow = {
  id: string; kind: string; original_table: string; current_table: string;
  original_column: string | null; commit_id: string; created_at: string | Date; expires_at: string | Date;
};
type DdlFeedInfo = { slug: string; workspace_slug: string; allow_agent_ddl: boolean };

// Pick the DDL-looking statements from one commit's sql_text, preserving each statement's source
// text (one-lined and clipped). A trash restore marker (`-- restore trash <uuid>`) is treated as
// one virtual statement so the feed shows it alongside real DDL, but ONLY when the sql_text
// contains no other real statements: a leading `-- restore trash x` comment must NEVER let a DML
// batch like `-- restore trash x\nINSERT INTO ...` publish unsplit DML as DDL.
function ddlStatementsOf(sqlText: string): string[] {
  if (!sqlText) return [];
  const pieces = splitStatementTexts(sqlText);
  const out: string[] = [];
  let hasRealStatement = false;
  for (const piece of pieces) {
    const keyword = firstKeyword(piece);
    // Comment-only or whitespace-only pieces don't count as real statements.
    if (!keyword) continue;
    hasRealStatement = true;
    if (!DDL_KEYWORDS.has(keyword)) continue;
    const flattened = piece.replace(/[\s\r\n]+/g, ' ').trim();
    if (flattened) out.push(flattened);
  }
  // The restore-trash marker is a synthetic DDL label ONLY when the sql_text has no other real
  // statement — the commit carries just the `-- restore trash <uuid>` comment, and the actual
  // restore work is executed through the engine's structured restore path, not as sql_text.
  if (out.length === 0 && !hasRealStatement && /^\s*-- restore trash /i.test(sqlText)) {
    const line = sqlText.replace(/[\s\r\n]+/g, ' ').trim();
    if (line) out.push(line);
  }
  return out;
}

function buildDdlFeed(info: DdlFeedInfo, commits: DdlFeedCommit[], trash: DdlFeedTrashRow[], trashOverflow = false) {
  // Keep every statement string clipped to a bounded size so one 1 MiB DDL blob cannot flood the
  // response. Final envelope is bounded below with largestFit.
  const allCommits = commits
    .map((row) => {
      const statements = ddlStatementsOf(row.sql_text)
        .slice(0, DDL_STATEMENTS_PER_COMMIT)
        .map((s) => {
          const clipped = clipText(s, DDL_STATEMENT_LIMIT);
          return clipped !== s ? clipped + '…' : clipped;
        });
      if (!statements.length) return null;
      return {
        id: row.id,
        head: Number(row.head),
        message: row.message,
        author: row.author,
        created_at: new Date(row.created_at).toISOString(),
        statements,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);
  const allTrash = trash.map((row) => ({
    id: row.id,
    kind: row.kind,
    original_table: row.original_table,
    current_table: row.current_table,
    original_column: row.original_column,
    commit_id: row.commit_id,
    created_at: new Date(row.created_at).toISOString(),
    expires_at: new Date(row.expires_at).toISOString(),
  }));
  const envelope = {
    circle: info.slug,
    workspace_slug: info.workspace_slug,
    allow_agent_ddl: !!info.allow_agent_ddl,
  };
  // Keep the whole DDL feed response under LIST_BYTES (32 KiB). Trim commits first (newest kept),
  // then trash. truncated is true whenever either list was clipped, OR the SQL caller already
  // trimmed its trash fetch (trashOverflow) because there were more than 100 rows under the window.
  const fits = (nCommits: number, nTrash: number) =>
    jsonBytes({
      ...envelope,
      ddl_commits: allCommits.slice(0, nCommits),
      trash: allTrash.slice(0, nTrash),
      truncated: nCommits < allCommits.length || nTrash < allTrash.length || trashOverflow,
    }) <= LIST_BYTES;
  const nCommits = largestFit(allCommits.length, (n) => fits(n, allTrash.length));
  const nTrash = largestFit(allTrash.length, (n) => fits(nCommits, n));
  const truncated = nCommits < allCommits.length || nTrash < allTrash.length || trashOverflow;
  return {
    ...envelope,
    ddl_commits: allCommits.slice(0, nCommits),
    trash: allTrash.slice(0, nTrash),
    truncated,
  };
}

function circleTeamRoutes(app: Hono<Bindings>) {
  // Human-only view of recent schema-change commits and all restorable trash items in one call,
  // so the web UI can show a single "schema activity" feed that pairs each drop with its restore button.
  app.get('/api/circles/:slug/ddl', route(async (c, db, p) => {
    const row = reader(await circleAccess(c, db, p));
    const info = found((await db.query<DdlFeedInfo>(
      `SELECT c.slug,c.allow_agent_ddl,w.slug AS workspace_slug FROM circles c
        JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=$1`, [row.id],
    ))[0]);
    // Fetch the raw sql_text and classify each statement in TypeScript, not with a `;\n` regexp
    // that would misclassify a semicolon inside a quoted literal. A commit lands on the feed when
    // any of its statements is DDL (CREATE/ALTER/DROP/COMMENT), or it is a trash restore marker.
    const commits = await db.query<DdlFeedCommit>(
      // Pre-select a superset of commits that MIGHT contain DDL. The TypeScript splitter below
      // classifies each statement in the batch independently; commits without a real DDL
      // statement are dropped by ddlStatementsOf().
      `SELECT id,seq AS head,message,
         coalesce(author_agent_label,author_email) AS author,
         created_at,sql_text
       FROM commits
       WHERE circle_id=$1 AND (
         (schema_changes IS NOT NULL AND (jsonb_array_length(coalesce(schema_changes->'operations','[]'::jsonb))>0
           OR (schema_changes->>'other_ddl')::boolean))
         OR sql_text ~* '(^|;|[\\r\\n]|\\*/)[[:space:]]*(create|alter|drop|comment)([[:space:]]|/\\*)'
         OR sql_text LIKE '-- restore trash %'
       )
       ORDER BY seq DESC LIMIT 50`,
      [row.id],
    );
    // Bound the trash fetch at 101 so Postgres never materializes a very large trash list: the
    // circle can accumulate thousands of trash rows over the 30-day retention window, and the
    // list is clipped again below to fit LIST_BYTES anyway. 101 is one more than the window, so we
    // can detect the overflow and set truncated = true.
    const trashRaw = await db.query<DdlFeedTrashRow>(
      `SELECT id,kind,original_table,current_table,original_column,commit_id,
         dropped_at AS created_at,expires_at
       FROM circle_trash WHERE circle_id=$1
         AND restored_at IS NULL AND purged_at IS NULL AND expires_at>now()
       ORDER BY dropped_at DESC,id LIMIT 101`, [row.id],
    );
    const trashOverflow = trashRaw.length > 100;
    const trash = trashOverflow ? trashRaw.slice(0, 100) : trashRaw;
    return buildDdlFeed(info, commits, trash, trashOverflow);
  }, 200, true));

  app.post('/api/circles/:slug/trash/:trashId/restore', route(async (c, db, p, outbox) => {
    const row = await circleAccess(c, db, p);
    check(row.role === 'owner' || row.role === 'editor', 403, 'Write access to this circle required');
    const trashId = id.parse(c.req.param('trashId'));
    const member = found((await db.memberships(p, true)).find((m) => m.id === row.id));
    // restoreTrashItem takes lockSchema -> lockActiveCircle in canonical lock order.
    const { commit, restored } = await restoreTrashItem(db.query, member, p, trashId);
    await queueCommitWebhooks(db.query, outbox, [
      { circle_id: row.id, commit_id: commit.commit_id, token_id: null, user_id: p.user.id },
    ], !!c.var.eventTransport);
    c.var.usage.commits = 1;
    return { ok: true, restored, commit_id: commit.commit_id, head: commit.head };
  }));

  // Bounded cross-table ILIKE search. Only the first visible match per row is returned; wildcard
  // characters in q are escaped before binding, and each table runs its own bounded read under the
  // caller's read-only role, so the 32 KiB response envelope is enforced the same way as query.
  app.get('/api/circles/:slug/search', route(async (c, db, p) => {
    const member = await memberCircle(c, db, p);
    const { q, limit } = searchQuery.parse({ q: c.req.query('q'), limit: c.req.query('limit') });
    const tables = await visibleTables(db, member.schema_name);
    const pattern = '%' + escapeLike(q) + '%';
    type Match = { table: string; matched_column: string; snippet: string; row: Record<string, unknown> };
    const matches: Match[] = [];
    const previewBudget = 300;
    const envelope = (truncatedFlag: boolean) => ({
      circle: member.slug,
      query: q,
      matches,
      truncated: truncatedFlag,
    });
    // One shared wall-clock budget across all tables and one shared byte budget for the final
    // response. Per-table reads re-use whatever is left of either budget; neither resets per table.
    const totalBudgetMs = 2500;
    const deadline = Date.now() + totalBudgetMs;
    // `truncated` flags the response as incomplete (recoverable per-table error, over-budget cell,
    // envelope-cap hit, limit reached, wall-clock expired). `stopScanning` separately decides
    // whether to stop scanning subsequent tables: a recoverable per-table error (missing column,
    // broken view, over-budget cell) should set truncated=true but keep scanning the rest, while
    // the byte-budget cap, the limit, and the wall clock stop the scan outright.
    let truncated = false;
    let stopScanning = false;
    // Wrap each per-table read in a SAVEPOINT. A broken view or missing column raises the
    // transaction to an aborted state in real Postgres; the ROLLBACK TO SAVEPOINT lets the next
    // table run without restarting the whole request.
    for (const table of tables) {
      if (matches.length >= limit) { truncated = true; stopScanning = true; break; }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) { truncated = true; stopScanning = true; break; }
      const textColumns = table.columns.filter((col) =>
        /^(text$|text\b|character|varchar|character varying|citext|uuid$|name$|json|jsonb)/i.test(col.type));
      if (!textColumns.length) continue;
      const remaining = Math.min(limit - matches.length, 50);
      const quotedTable = identifier(table.name);
      const matchExpr = textColumns
        .map((col) => identifier(col.name) + "::text ILIKE $1 ESCAPE '\\'")
        .join(' OR ');
      try {
        const result = await savepoint(db.query, 'sc_search_table', () =>
          read(db.query, p, [member], false,
            `SELECT * FROM ${quotedTable} WHERE ${matchExpr} LIMIT ${remaining + 1}`,
            [pattern], undefined, { deadlineMs: deadline },
          ));
        for (const r of result.rows.slice(0, remaining)) {
          if (matches.length >= limit) { truncated = true; stopScanning = true; break; }
          const rowData = r as Record<string, unknown>;
          const hitColumn = textColumns.find((col) => {
            if (!Object.hasOwn(rowData, col.name)) return false;
            const value = rowData[col.name];
            if (value === null || value === undefined) return false;
            const text = typeof value === 'string' ? value : JSON.stringify(value);
            return text.toLowerCase().includes(q.toLowerCase());
          }) ?? textColumns[0];
          const rawValue = Object.hasOwn(rowData, hitColumn.name) ? rowData[hitColumn.name] : undefined;
          const rawText = typeof rawValue === 'string' ? rawValue :
            rawValue === null || rawValue === undefined ? '' : JSON.stringify(rawValue);
          const needle = rawText.toLowerCase().indexOf(q.toLowerCase());
          const start = Math.max(0, needle - 40);
          const snippetRaw = rawText.slice(start, start + previewBudget);
          const snippet = (start > 0 ? '…' : '') + snippetRaw + (start + previewBudget < rawText.length ? '…' : '');
          const candidate: Match = { table: table.name, matched_column: hitColumn.name, snippet, row: rowData };
          // Enforce the shared 32 KiB envelope across the whole response (snippets, row data,
          // metadata, everything). Measure against both envelope(false) and envelope(true) because
          // `"false"` serializes to one byte more than `"true"`; the response must fit regardless of
          // which boolean the final truncated flag carries.
          matches.push(candidate);
          const envelopeBytes = Math.max(jsonBytes(envelope(false)), jsonBytes(envelope(true)));
          if (envelopeBytes > LIST_BYTES) {
            matches.pop();
            truncated = true;
            stopScanning = true;
            break;
          }
        }
        if (result.rows.length > remaining || result.truncated) truncated = true;
      } catch (error) {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
        // 42 = undefined/syntax; 2B = dependency; 22 = data exception (bad cast). These are recoverable
        // per-table failures; mark the response as truncated and keep scanning subsequent tables.
        if (/^(?:42|2B|22)/.test(code)) { truncated = true; continue; }
        // 57014 = query_canceled (statement_timeout). The wall-clock is shared across all tables;
        // if one table ran out the shared budget, the rest cannot do better. Stop scanning.
        if (code === '57014') { truncated = true; stopScanning = true; break; }
        throw error;
      }
      if (stopScanning) break;
      if (Date.now() >= deadline) { truncated = true; stopScanning = true; break; }
    }
    return envelope(truncated);
  }, 200, true));

  // Bulk, read-only snapshot of visible user tables with a strict size budget and sanitized
  // filename. Available to any agent token or human with circle read access.
  app.get('/api/circles/:slug/export', async (c) => {
    const useToken = /^Bearer /i.test(c.req.header('authorization') ?? '');
    const { payload, member, principal } = await withViewRepair(c.var.db, async (db) => {
      const p = useToken ? await bearer(c, db) : await human(c, db);
      const slugKey = circleKey.parse(c.req.param('slug'));
      let member;
      if (useToken) {
        // Enforce the token's read scope BEFORE resolving a circle, so a write-only token can
        // never export any circle — not its own, not a sibling.
        check(p.agent!.scopes.includes('read'), 403, 'Read scope required');
        const memberships = await db.memberships(p, true);
        // Only the circles the token actually reaches are candidates. A cross-circle or
        // cross-workspace handle matched to a membership outside that set falls through
        // resolveCircle's scope diagnostic to a 403 token_not_scoped (same-workspace) or a 404
        // (cross-workspace), matching every other agent route.
        const reachable = memberships.filter((m) => reaches(p.agent!, m));
        member = resolveCircle(reachable, slugKey, { agent: p.agent!, memberships });
        c.var.usage.workspace_id = member.workspace_id;
        c.var.usage.circle_id = member.id;
      } else {
        member = await memberCircle(c, db, p, slugKey);
      }
      const payload = await buildExport(db, p, member);
      return { payload, member, principal: p };
    }, { readOnly: true, repeatableRead: true });
    scheduleUsage(c, principal);
    exportHeaders(c, member);
    return c.body(payload);
  });
}

export function api(app: Hono<Bindings>, send: typeof fetch) {
  circleWebhookRoutes(app);
  app.get('/api/circles/:slug/files', either(
    viaToken((hub, c) => hub.files({
      action: 'list', circle: circleKey.parse(c.req.param('slug')), ...fileListQuery.parse(c.req.query()),
    })),
    route(async (c, db, p) => {
      const input = fileListQuery.parse(c.req.query());
      return listFiles(db.query, c.var.s3, await readableCircle(c, db, p), input);
    }),
  ));
  app.post('/api/circles/:slug/files', viaToken(async (hub, c) => {
    const input = fileAction.parse(await uploadInput(c));
    check(input.action === 'request_upload' || input.action === 'finalize_upload', 400, 'Expected an upload action');
    return hub.files(input);
  }, { upload: true }));
  app.post('/api/circles/:slug/query', either(
    viaToken(async (hub, c) => hub.query({
      ...circleQuery.parse(await c.req.json()), circle: circleKey.parse(c.req.param('slug')),
    })),
    route(async (c, db, p) => {
      const { sql, params, max_cell_bytes } = circleQuery.parse(await c.req.json());
      // The whole serialized response must fit inside LIST_BYTES (32 KiB). Allow for the keys the
      // route adds on top of read()'s own rows/truncated/truncated_by/returned/matched_at_least so two
      // large cells totaling just under 32 KiB cannot push the final JSON over the envelope.
      const maxCount = RETURNING_ROWS + 1;
      const envelopeOverhead = jsonBytes({ untrusted_content: true,
        rows: [], truncated: true, truncated_by: 'bytes', returned: RETURNING_ROWS, matched_at_least: maxCount });
      const byteBudget = Math.max(2, LIST_BYTES - envelopeOverhead);
      return { ...await read(db.query, p, [await readableCircle(c, db, p)], false, sql, params, max_cell_bytes,
        { byteBudget }), untrusted_content: true };
    }, 200, true),
  ));
  // Rows are for circle members only. Workspace admins outside the circle get 403, as on the other data routes.
  app.get('/api/circles/:slug/relations/:relation', route(async (c, db, p) =>
    browse(db, p, await memberCircle(c, db, p), c.req.param('relation'), c.req.query()),
  200, true));
  app.post('/api/circles/:slug/commit', viaToken(async (hub, c) => hub.commit({
    ...circleCommit.parse(await c.req.json()), circle: circleKey.parse(c.req.param('slug')),
  })));
  circleTeamRoutes(app);
  app.post('/api/proposals', route(async (c, db, p) => propose(db, p, proposalInput.parse(await c.req.json()), c.var.usage)));
  app.get(scope + '/proposals', scoped(async (c, db, p, w) => {
    const { limit, offset } = adminPage.parse({ limit: c.req.query('limit') ?? 50, offset: c.req.query('offset') });
    return listProposals(db, p.user.id, [w.id], [w.id], [], 'pending', Math.min(limit, 100), offset);
  }));
  for (const action of ['approve', 'decline'] as const) {
    app.post('/api/proposals/:id/' + action, route(async (c, db, p) => {
      check(!agentBearer(c), 403, 'Workspace owner or admin session required');
      return decideProposal(db, p, id.parse(c.req.param('id')), action, c.var.usage);
    }));
  }
  app.get(base, route(async (_, db, p) => {
    const all = await workspaces(db, p.user);
    const { agent } = p;
    if (!agent) return { workspaces: all };
    check(agent.scopes.includes('read'), 403, 'Read scope required');
    if (agent.workspace_id) return { workspaces: all.filter(w => w.id === agent.workspace_id) };
    const circles = (await db.memberships(p, true)).filter(c => reaches(agent, c));
    return { workspaces: all.filter(w => circles.some(c => c.workspace_id === w.id)) };
  }, 200, false, true));
  app.post(base, route(async (c, db, p) => {
    const { name, slug } = workspaceInput.parse(await c.req.json());
    const w = await createWorkspace(db, p.user, name, slug);
    c.var.usage.workspace_id = w.id;
    return { workspace: w };
  }, 201));
  app.patch(scope, route(async (c, db, p) => {
    const patch = workspacePatch.parse(await c.req.json());
    const w = await updateWorkspace(db, p, slug.parse(c.req.param('slug')), patch);
    c.var.usage.workspace_id = w.id;
    return { workspace: w };
  }, 200, false, true));
  app.get(scope + '/audit-log', route(async (c, db, p) => {
    const w = await scopedWorkspace(c, db, p, false);
    check(w.role === 'owner' || w.role === 'admin', 403, 'Workspace owner or admin required');
    check(!p.agent || (p.agent.workspace_id === w.id && p.agent.scopes.includes('admin')),
      403, 'Workspace-scoped admin token required');
    return auditLog(db.query, w.id, c.req.query());
  }, 200, true, true));
  app.get(members, scoped(async (c, db, _, w) => {
    const { limit, offset } = adminPage.parse(c.req.query());
    const members = await db.query(
      `SELECT ${memberFields} FROM workspace_members WHERE workspace_id=$1 ORDER BY email LIMIT $2 OFFSET $3`,
      [w.id, limit, offset],
    );
    const [{ total }] = await db.query<{ total: number }>(
      'SELECT count(*)::int AS total FROM workspace_members WHERE workspace_id=$1', [w.id],
    );
    return { members, total };
  }));
  app.post(members, scoped(async (c, db, p, w) => {
    const input = workspaceMember.extend({
      role: workspaceMember.shape.role.default('member'),
    }).parse(await c.req.json());
    check(w.role === 'owner' || input.role !== 'owner', 403, 'Only owners can grant ownership');
    await lockMembership(db, input.email);
    const [member] = await db.query<{ user_id: string | null }>(
      `INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by)
        VALUES($1,$2,(SELECT id FROM users WHERE email=$2),$3,$4) RETURNING ${memberFields}`,
      [w.id, input.email, input.role, p.user.id]);
    membershipChanged(db.query, member.user_id);
    await audit(db.query, p, w.id, 'workspace.member_added', { target: input.email, details: { role: input.role } });
    return { member };
  }, true, 201));
  app.on(['PATCH', 'DELETE'], [members, members + '/:email'], scoped(async (c, db, p, w) => {
    const remove = c.req.method === 'DELETE';
    const param = c.req.param('email');
    const body = remove && param ? {} : await c.req.json();
    const input = param ? { ...body, email: param } : body;
    const who = email.parse(input?.email);
    const role = remove ? undefined : workspaceMember.parse(input).role;
    await lockMembership(db, who);
    const current = found((await db.query<{ role: string; user_id: string | null }>(
      'SELECT role,user_id FROM workspace_members WHERE workspace_id=$1 AND email=$2 FOR UPDATE',
      [w.id, who]))[0]);
    check(w.role === 'owner' || (current.role !== 'owner' && role !== 'owner'),
      403, 'Only owners can manage ownership');
    const [member] = remove
      ? await db.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND email=$2 RETURNING email',
          [w.id, who])
      : await db.query(`UPDATE workspace_members SET role=$3 WHERE workspace_id=$1 AND email=$2
          RETURNING ${memberFields}`, [w.id, who, role]);
    check((await db.query(
      "SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND role='owner' AND user_id IS NOT NULL",
      [w.id])).length, 409, 'Keep at least one signed-in owner');
    membershipChanged(db.query, current.user_id);
    await audit(db.query, p, w.id, remove ? 'workspace.member_removed' : 'workspace.member_updated',
      { target: who, details: { previous_role: current.role, role } });
    if (remove) {
      const lost = await db.query<{ circle_id: string }>(
        `DELETE FROM circle_members WHERE (user_id=$3 OR (user_id IS NULL AND email=$2))
         AND circle_id IN (SELECT id FROM circles WHERE workspace_id=$1) RETURNING circle_id`,
        [w.id, who, current.user_id],
      );
      for (const row of lost)
        await audit(db.query, p, w.id, 'circle.member_removed', { circle: row.circle_id, target: who });
      if (current.user_id) await offboard(db, p, w.id, current.user_id);
    } else if (current.user_id && (role === 'member' || (current.role === 'owner' && role === 'admin'))) {
      await revokePendingInvites(db, w.id, current.user_id, role === 'admin');
    }
    return remove ? { ok: true } : { member };
  }));
  app.get(invites, scoped((c, db, _, w) => listInvites(db, w, adminPage.parse(c.req.query()))));
  app.post(invites, async (c) => {
    const { created, workspaceName, circleNames, inviter, p } = await c.var.db.transaction(async (db) => {
      const p = await human(c, db);
      const w = await workspace(db, p.user, slug.parse(c.req.param('slug')));
      const created = await createInvite(db, w, p.user, inviteInput.parse(await c.req.json()), c.env.APP_ORIGIN);
      const circleNames = created.invite.circle_ids.length
        ? (await db.query<{ name: string }>(
            'SELECT name FROM circles WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY name,id',
            [w.id, created.invite.circle_ids],
          )).map((r) => r.name)
        : [];
      c.var.usage.workspace_id = w.id;
      return { created, workspaceName: w.name, circleNames, inviter: p.user, p };
    });
    scheduleUsage(c, p);
    if (!created.invite.email) return c.json(created, 201);
    const delivery = await sendInviteEmail(c.env, {
      to: created.invite.email,
      inviterName: inviter.display_name,
      inviterEmail: inviter.email,
      workspaceName,
      workspaceRole: created.invite.workspace_role,
      circleNames,
      circleRole: created.invite.circle_role,
      url: created.url,
      expiresAt: created.invite.expires_at,
    });
    return c.json({
      ...created,
      email_sent: delivery.sent,
      ...(!delivery.sent ? { email_status: delivery.reason } : {}),
    }, 201);
  });
  app.delete(invites + '/:id', scoped(async (c, db, _, w) => {
    found((await db.query(
      'UPDATE invites SET revoked_at=coalesce(revoked_at,now()) WHERE workspace_id=$1 AND id=$2 RETURNING id',
      [w.id, id.parse(c.req.param('id'))]))[0]);
    return { ok: true };
  }));
  app.get('/api/invites/:token', async c => {
    const { workspace_id, ...info } = await c.var.db.transaction(db => preview(db, c.req.param('token')), true);
    c.var.usage.workspace_id = workspace_id;
    scheduleUsage(c);
    return c.json(info);
  });
  app.post('/api/invites/:token/accept', route(async (c, db, p) => {
    const { workspace_id, ...details } = await redeem(db, c.req.param('token')!, p.user);
    c.var.usage.workspace_id = workspace_id;
    const w = found((await db.query<{ slug: string }>('SELECT slug FROM workspaces WHERE id=$1', [workspace_id]))[0]);
    return { ok: true, workspace_slug: w.slug, ...details };
  }));
  for (const action of ['checkout', 'portal']) {
    app.post(scope + '/billing/' + action, async c => {
      const checkout = action === 'checkout';
      // Release the workspace lock before making any Stripe requests.
      const { p, w, customer } = await c.var.db.transaction(async db => {
        const p = await human(c, db);
        const w = await scopedWorkspace(c, db, p, true);
        return { p, w, customer: await billingAccount(db, w, checkout) };
      });
      const body = checkout ? await c.req.text() : '';
      const input = z.strictObject({ plan: z.string().default('pro') }).parse(body ? JSON.parse(body) : {});
      check(isPaidPlan(input.plan), 400, 'Choose pro, scale or swarm');
      const session = await billingSession(c, send, w, p.user, customer, checkout, input.plan);
      scheduleUsage(c, p);
      return c.json(session);
    });
  }
  app.get(scope + '/usage', usageRoute((c, db, p, w) => usageReport(db, w, p.user, isBillingEnabled(c.env))));
  app.get(scope + '/usage/daily', usageRoute((_, db, _p, w) => usageDaily(db, w)));
  // The Agents page for one workspace: the caller's tokens that reach it, either a workspace-wide
  // grant for this workspace or a circle grant that includes at least one of its circles.
  app.get(scope + '/tokens', scoped(async (_, db, p, w) => {
    const ids = new Set((await db.query<{ id: string }>('SELECT id FROM circles WHERE workspace_id=$1', [w.id])).map(r => r.id));
    const tokens = (await db.tokens(p.user.id)).filter(t =>
      t.allowed_circle_ids.length ? t.allowed_circle_ids.some(id => ids.has(id)) : t.workspace_id === w.id);
    return { tokens };
  }, false));
  app.get(scope + '/circles', scoped(async (c, db, p, w) =>
    ({ circles: await listCircles(db, p, w.id, c.req.query('include_archived') === 'true') }), false));
  app.post(scope + '/circles', route(createCircle, 201));
  function discoverRequest(c: Ctx) {
    const offset = c.req.query('tables_offset');
    return discover.parse({
      circle: c.req.query('circle'),
      detail: c.req.query('detail'),
      include_archived: c.req.query('include_archived') === 'true',
      tables: c.req.queries('tables')?.flatMap(value => value.split(',')),
      tables_offset: offset === undefined ? undefined : Number(offset),
    });
  }
  app.get('/api/discover', either(viaToken((hub, c) => {
    const { circle, detail, include_archived, tables, tables_offset } = discoverRequest(c);
    return hub.discover(circle, detail, include_archived, tables, tables_offset);
  }), route(async (c, db, p) => {
    const { circle, detail, include_archived, tables, tables_offset } = discoverRequest(c);
    const accessible = await db.memberships(p, !!circle || include_archived);
    const selected = circle ? [resolveCircle(accessible, circle)] : accessible;
    return discoverCircles(db.query, selected, undefined, circle, detail, tables, tables_offset, accessible);
  })));

  const me = route(async (c, db, p) => ({ user: p.user, circles: await listCircles(db, p, undefined, c.req.query('include_archived') === 'true') }));
  app.get('/api/me', (c) => {
    if (hasSessionCookie(c) || !agentBearer(c)) return me(c);
    return viaToken((hub) => hub.me())(c);
  });
  app.get('/api/circles', route(async (c, db, p) => ({ circles: await listCircles(db, p, undefined, c.req.query('include_archived') === 'true') })));
  app.get('/api/circles/:slug', route(async (c, db, p) => {
    const { id } = await circle(c, db, p, false);
    return { circle: found((await listCircles(db, p, undefined, true, true)).find(entry => entry.id === id)) };
  }));
  app.post('/api/circles', route(createCircle, 201));
  const circleTemplates = async () => ({ templates: templateList() });
  app.get('/api/circle-templates', either(viaToken(circleTemplates), route(circleTemplates)));
  app.delete('/api/circles/:slug', async c => {
    const { p, files, id } = await c.var.db.transaction(async db => {
      const p = await human(c, db);
      const target = await circle(c, db, p, true, true);
      return { p, files: await deleteArchivedCircle(db, p, target), id: target.id };
    });
    scheduleUsage(c, p);
    // No Hyperdrive connection or database locks during object-store I/O.
    let failed = 0;
    for (let i = 0; i < files.length; i += 6) {
      await Promise.all(files.slice(i, i + 6).map(async ({ s3_key }) => {
        if (!s3_key.startsWith('circles/' + id + '/') || !await c.var.s3.delete(s3_key).then(gone, () => false)) failed++;
      }));
    }
    return c.json({ deleted: true, circle_id: id, object_deletes_failed: failed });
  });
  for (const action of ['archive', 'unarchive']) {
    app.post('/api/circles/:slug/' + action, route(async (c, db, p) => {
      const { id, workspace_id } = await circle(c, db, p, true, true);
      circleChanged(db.query, workspace_id, id);
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_archive:' + id]);
      await db.query(
        'UPDATE circles SET archived_at=CASE WHEN $2 THEN coalesce(archived_at,now()) ELSE NULL END WHERE id=$1',
        [id, action === 'archive'],
      );
      await audit(db.query, p, workspace_id, action === 'archive' ? 'circle.archived' : 'circle.unarchived', { circle: id });
      return { circle: found((await listCircles(db, p, undefined, true, true)).find((entry) => entry.id === id)) };
    }));
  }
  const patch = circleInput.omit({ slug: true }).partial().extend({ allow_agent_ddl: z.boolean().optional() });
  app.patch(
    '/api/circles/:slug',
    route(async (c, db, p) => {
      const { id, workspace_id } = await circle(c, db, p);
      const input = patch.parse(await c.req.json());
      check(input.name || input.description !== undefined || input.allow_agent_ddl !== undefined,
        400, 'Supply a name, description or allow_agent_ddl');
      await db.query(
        `UPDATE circles SET name=coalesce($1,name),description=coalesce($2,description),
          allow_agent_ddl=coalesce($4,allow_agent_ddl) WHERE id=$3`,
        [input.name ?? null, input.description ?? null, id, input.allow_agent_ddl ?? null],
      );
      const fields = Object.keys(input).filter(key => key !== 'allow_agent_ddl');
      if (fields.length) await audit(db.query, p, workspace_id, 'circle.updated', { circle: id, details: { fields } });
      if (input.allow_agent_ddl !== undefined)
        await audit(db.query, p, workspace_id, 'circle.ddl_changed', { circle: id, details: { allow_agent_ddl: input.allow_agent_ddl } });
      return { circle: found((await listCircles(db, p, undefined, false, true)).find(x => x.id === id)) };
    }),
  );
  const projectionAccess = async (db: Store, p: Principal) => ({
    mine: new Map((await db.memberships(p, true)).map((m) => [m.id, m])),
    adminWs: new Set(
      (
        await db.query<{ workspace_id: string }>(
          "SELECT workspace_id FROM workspace_members WHERE user_id=$1 AND role IN ('owner','admin')",
          [p.user.id],
        )
      ).map((w) => w.workspace_id),
    ),
  });
  app.get(
    '/api/circles/:slug/projections',
    route(async (c, db, p) => {
      const offset = offsetQuery.default(0).parse(c.req.query('offset'));
      const target = await circle(c, db, p, false);
      const rows = await db.query<ProjectionDetailRow>(
        `${projectionDetailSql}
         WHERE p.source_circle_id=$1 OR p.target_circle_id=$1
         ORDER BY p.created_at DESC,p.id`,
        [target.id],
      );
      const { mine, adminWs } = await projectionAccess(db, p);
      return boundProjections(rows.slice(offset).map((row) => {
          const src = mine.get(row.source_circle_id);
          const tgt = mine.get(row.target_circle_id);
          const srcAdmin = adminWs.has(row.source_workspace_id);
          const tgtAdmin = adminWs.has(row.target_workspace_id);
          return formatProjection(row, {
            perspectiveCircleId: target.id,
            canSeeSource: !!src || srcAdmin,
            canReadSource: !!src,
            canSeeTarget: !!tgt || tgtAdmin || src?.role === 'owner',
            canRevoke: src?.role === 'owner' || srcAdmin || tgt?.role === 'owner' || tgtAdmin,
          });
        }), { total: rows.length });
    }),
  );
  app.post(
    '/api/projections',
    route(async (c, db, p, outbox) => {
      const input = projectionInput.parse(await c.req.json());
      const mine = await db.memberships(p, true);
      const source = resolveCircle(mine, input.source_circle);
      const target = resolveCircle(mine, input.target_circle);
      check(target.role === 'owner' || target.role === 'editor', 403, 'Write access to target circle required');
      c.var.usage.workspace_id = target.workspace_id;
      c.var.usage.circle_id = target.id;
      const { projection, commits } = await createProjection(db.query, source, target, p, input.view_name, input.select_sql,
        { description: input.description },
      );
      await queueCommitWebhooks(db.query, outbox, commits, !!c.var.eventTransport);
      c.var.usage.commits = commits.length;
      return { projection };
    }, 201),
  );
  app.delete(
    '/api/projections/:id',
    route(async (c, db, p, outbox) => {
      const projId = id.parse(c.req.param('id'));
      const proj = found(
        (await db.query<ProjectionDetailRow>(`${projectionDetailSql} WHERE p.id=$1`, [projId]))[0],
      );
      const { mine, adminWs } = await projectionAccess(db, p);
      const canRevoke =
        mine.get(proj.source_circle_id)?.role === 'owner' ||
        adminWs.has(proj.source_workspace_id) ||
        mine.get(proj.target_circle_id)?.role === 'owner' ||
        adminWs.has(proj.target_workspace_id);
      check(canRevoke, 403, 'Circle owner or workspace admin required');
      c.var.usage.workspace_id = proj.source_workspace_id;
      c.var.usage.circle_id = proj.source_circle_id;
      const commits = await revokeProjection(db.query, proj, p);
      await queueCommitWebhooks(db.query, outbox, commits, !!c.var.eventTransport);
      c.var.usage.commits = commits.length;
      return { ok: true };
    }),
  );
  const path = '/api/circles/:slug/members';
  app.get(
    path,
    route(async (c, db, p) => {
      const { id } = await circle(c, db, p, false);
      return {
        members: await db.query(
          `SELECT ${memberFields} FROM circle_members WHERE circle_id=$1 ORDER BY email`,
          [id],
        ),
      };
    }),
  );
  app.post(
    path,
    route(async (c, db, p) => {
      const input = membership.parse(await c.req.json());
      await lockMembership(db, input.email);
      const { id, workspace_id } = await circle(c, db, p);
      const [member] = await db.query<{ user_id: string | null }>(
        `INSERT INTO circle_members(circle_id,email,user_id,role,invited_by)
      VALUES($1,$2,(SELECT id FROM users WHERE email=$2),$3,$4) RETURNING ${memberFields}`,
        [id, input.email, input.role, p.user.id],
      );
      const added = await db.query(
        `INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by)
         VALUES($1,$2,$3,'member',$4) ON CONFLICT(workspace_id,email) DO NOTHING RETURNING email`,
        [workspace_id, input.email, member.user_id, p.user.id],
      );
      membershipChanged(db.query, member.user_id);
      if (added.length) await audit(db.query, p, workspace_id, 'workspace.member_added', { target: input.email, details: { role: 'member' } });
      await audit(db.query, p, workspace_id, 'circle.member_added', { circle: id, target: input.email, details: { role: input.role } });
      return { member };
    }, 201),
  );
  app.on(
    ['PATCH', 'DELETE'],
    path + '/:email',
    route(async (c, db, p) => {
      const who = email.parse(c.req.param('email'));
      await lockMembership(db, who);
      const { id, workspace_id } = await circle(c, db, p);
      const remove = c.req.method === 'DELETE';
      const [member] = remove
        ? await db.query<{ user_id: string | null; role: string }>(
            `DELETE FROM circle_members WHERE circle_id=$1 AND email=$2 RETURNING ${memberFields}`,
            [id, who],
          )
        : await db.query<{ user_id: string | null; role: string }>(
            `UPDATE circle_members SET role=$3 WHERE circle_id=$1 AND email=$2 RETURNING ${memberFields}`,
            [id, who, membership.pick({ role: true }).parse(await c.req.json()).role],
          );
      found(member);
      membershipChanged(db.query, member.user_id);
      check(
        (
          await db.query(
            "SELECT 1 FROM circle_members WHERE circle_id=$1 AND role='owner' AND user_id IS NOT NULL",
            [id],
          )
        ).length,
        409,
        'Keep at least one signed-in owner',
      );
      await audit(db.query, p, workspace_id, remove ? 'circle.member_removed' : 'circle.member_updated',
        { circle: id, target: who, details: { role: member.role } });
      if (remove && member.user_id) await offboardCircle(db, p, workspace_id, id, member.user_id);
      return remove ? { ok: true } : { member };
    }),
  );
  app.get(
    '/api/tokens',
    route(async (_, db, p) => ({ tokens: await db.tokens(p.user.id) })),
  );
  app.post(
    '/api/tokens',
    route(async (c, db, p) => {
      const token = await issue(db, p, tokenInput.parse(await c.req.json()));
      c.var.usage.tokenCircles = token.allowed_circle_ids;
      c.var.usage.workspace_id = token.workspace_id ?? undefined;
      return token;
    }, 201),
  );
  // Humans may rename a token or change its access in place (read vs write, whole workspace vs chosen
  // circles) without minting a new secret. The secret and its expiry never change. To change reach, send
  // workspace_id (whole workspace) or allowed_circle_ids (specific circles); the other side is cleared.
  app.patch(
    '/api/tokens/:id',
    route(async (c, db, p) => {
      const input = z
        .strictObject({
          label: tokenLabel.optional(),
          scopes: scopes.optional(),
          workspace_id: id.nullable().optional(),
          allowed_circle_ids: z.array(id).max(100).optional(),
          write_circle_ids: tokenInput.shape.write_circle_ids,
        })
        .refine((v) => Object.keys(v).length > 0, 'Nothing to change')
        .parse(await c.req.json());
      const tokenId = id.parse(c.req.param('id'));
      await lockMembership(db, p.user.email);
      // Resolve scopes-only edits against the grant after any concurrent edit completes.
      await db.query('SELECT id FROM agent_tokens WHERE id=$1 AND user_id=$2 FOR UPDATE', [tokenId, p.user.id]);
      let token = (await db.tokens(p.user.id)).find((t) => t.id === tokenId && !t.revoked_at);
      check(token, 404, 'Token not found');
      if (input.label !== undefined) {
        const label = cleanText(input.label);
        check(label, 400, 'label: Required');
        token = await db.rename(p.user.id, tokenId, label);
        check(token, 404, 'Token not found');
      }
      const reach = input.workspace_id !== undefined || input.allowed_circle_ids !== undefined;
      if (input.scopes || reach || input.write_circle_ids !== undefined) {
        const previous = token;
        const grant = {
          scopes: input.scopes ?? token.scopes,
          write_circle_ids: input.write_circle_ids,
          workspace_id: reach ? (input.workspace_id ?? null) : token.allowed_circle_ids.length ? null : token.workspace_id,
          allowed_circle_ids: reach ? (input.allowed_circle_ids ?? []) : token.allowed_circle_ids,
        };
        const circles = await authorizeGrant(db, p, { ...grant, label: token.label, expires_at: null });
        // Older clients edit reach without sending the write list. Intersect the
        // previous restriction with the new reach, including an empty intersection.
        if (grant.write_circle_ids === undefined && grant.scopes.includes('write') && token.write_circle_ids)
          grant.write_circle_ids = token.write_circle_ids.filter(id => circles.some(c => c.id === id));
        token = await db.regrant(p.user.id, tokenId, grant);
        check(token, 404, 'Token not found');
        await auditToken(db.query, p, 'token.regranted', token, previous);
        if (reach) await db.query(
          'DELETE FROM circle_webhooks WHERE created_by_token_id=$1 AND NOT (circle_id=ANY($2::uuid[]))',
          [tokenId, circles.map(c => c.id)],
        );
      }
      c.var.usage.tokenCircles = token.allowed_circle_ids;
      c.var.usage.workspace_id = token.workspace_id ?? undefined;
      return { token };
    }),
  );
  app.delete(
    '/api/tokens/:id',
    route(async (c, db, p) => {
      const tokenId = id.parse(c.req.param('id'));
      const revoked = found(await db.revoke(p.user.id, tokenId));
      await auditToken(db.query, p, 'token.revoked', revoked);
      c.var.usage.tokenCircles = revoked.allowed_circle_ids;
      await db.query(
        'DELETE FROM circle_webhooks WHERE created_by_token_id=$1 AND created_by_user_id=$2',
        [tokenId, p.user.id],
      );
      return { ok: true };
    }),
  );
}
