import type { z } from 'zod';
import { runAdmin } from '../admin-tool.ts';
import { bearer, type Ctx } from '../auth.ts';
import { jsonBytes, LIST_BYTES } from '../bounds.ts';
import { cursorOf, diff, fitResults, log, read, readBatch, redact, write } from '../engine.ts';
import { verifyUpload, type VerifiedUpload } from '../files.ts';
import {
  agentLabel, canWriteCircle, check, fileAction, found, foundCircle, lockActiveCircle, reaches, requireActiveCircle, resolveCircle,
  validChangesSelection,
  type AdminAction, type changesInput, type Circle, type commit, type history, type Principal, type ProjectionAction, type query,
  type search, type Store, type WebhookAction,
} from '../model.ts';
import { boundProjections, createProjection, formatProjection, projectionDetailSql, revokeProjection, type ProjectionDetailRow } from '../projections.ts';
import { propose, type proposalInput } from '../proposals.ts';
import type { Storage } from '../s3.ts';
import { listTrash, lockSchema, purgeExpiredTrash } from '../schema-refactor.ts';
import { searchCircles } from '../search.ts';
import { assertNoSecrets } from '../secret-guard.ts';
import { readTables } from '../sql-guard.ts';
import { checkFreeStorage, touchTables, type Activity } from '../usage.ts';
import {
  changes, createdBy, createWebhook, deleteWebhook, formatWebhook, getWebhook, listWebhooks, multiChanges, queueCommitWebhooks,
  WEBHOOK_CAP, type CommitEvent,
} from '../webhooks.ts';
import { discoverCircles, provenance, visible } from './discover.ts';
import { fileActions } from './files.ts';

export function historyDiff(db: Store, c: Circle, id: string, byteBudget?: number, page?: { limit?: number; offset?: number }) {
  return diff(db.query, c, id, provenance(c), byteBudget, page);
}

// outbox collects committed changes; the caller delivers webhooks only after the transaction commits.
type HubOptions = {
  verifiedUpload?: VerifiedUpload;
  irreversibleGuard?: IrreversibleCommitGuard;
  enforceFreeStorage?: boolean;
  onMemberships?: (circles: Circle[]) => Promise<void>;
  headReader?: import('../webhooks.ts').HeadReader;
  sessionSecret?: string;
  outbox?: CommitEvent[];
  eventDelivery?: boolean;
  origin?: string;
};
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
  // Scan the raw label and stored token label too: agentLabel clips to 80 chars, and engine persists agent.label.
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
  const { files, pendingUpload } = fileActions({
    db, p, s3, usage, actor, circles, select, attribution, committed, labelHeader, verifiedUpload, irreversibleGuard, enforceFreeStorage,
  });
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
      return searchCircles(db, p, selected, input.query, input.limit, fits, input.include_row);
    },
    async query(input: z.infer<typeof query>) {
      check(!input.circle || !input.circles, 400, 'Use circle or circles');
      const selected = input.circles?.map((k) => select(k)) ?? [select(input.circle)];
      const tags = selected.map((c) => provenance(c));
      const source = tags.length === 1 ? tags[0] : { sources: tags, untrusted_content: true };
      const trackReads = (sql: string) => track(() => {
        // Unqualified names resolve in the first circle; slug_with_underscores.table in a listed one.
        const bySlug = new Map(selected.map((c) => [c.slug.replaceAll('-', '_'), c]));
        for (const ref of readTables(sql)) {
          const c = ref.qualifier === null ? selected[0] : input.circles ? bySlug.get(ref.qualifier) : undefined;
          if (c) touchTables(usage, c.id, [ref.table], 'reads');
        }
      });
      if (input.queries) {
        const results = await readBatch(q, p, selected, !!input.circles, input.queries, input.max_cell_bytes);
        for (const { sql } of input.queries) trackReads(sql);
        const envelope = { ...source, ...cursorOf(selected, !!input.circles) };
        return { ...envelope, results: fitResults(results, kept => jsonBytes({ ...envelope, results: kept }) <= LIST_BYTES) };
      }
      const sql = input.sql!;
      const result = await read(q, p, selected, !!input.circles, sql, input.params, input.max_cell_bytes);
      trackReads(sql);
      return { ...source, ...result };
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
