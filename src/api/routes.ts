import { databaseHead, primeAuth } from '../poll.ts';
import { agentBearer, bearer, hasSessionCookie, human, type Ctx } from '../auth.ts';
import { context, prepareUpload, type Hub } from '../context.ts';
import { scheduleWebhooks, type CommitEvent } from '../webhooks.ts';
import { workspace } from '../workspaces.ts';
import { scheduleUsage } from '../usage.ts';
import { withViewRepair } from '../schema-refactor.ts';
import { CommitPreview } from '../engine.ts';
import * as z from 'zod';
import { slug, type Store, type Principal, type TransactionOptions, type Workspace } from '../model.ts';

type Operation = (c: Ctx, db: Store, p: Principal, outbox: CommitEvent[]) => Promise<unknown>;
export function route(fn: Operation, status: 200 | 201 = 200, readOnly = false, allowBearer = false) {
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

export type WorkspaceOperation = (c: Ctx, db: Store, p: Principal, w: Workspace) => Promise<unknown>;
export async function scopedWorkspace(c: Ctx, db: Store, p: Principal, manage: boolean) {
  const w = await workspace(db, p.user, slug.parse(c.req.param('slug')), manage);
  c.var.usage.workspace_id = w.id;
  return w;
}

export function scoped(fn: WorkspaceOperation, manage = true, status: 200 | 201 = 200) {
  return route(async (c, db, p) => fn(c, db, p, await scopedWorkspace(c, db, p, manage)), status);
}

export async function uploadInput(c: Ctx) {
  return { action: 'request_upload', ...await c.req.json(), circle: c.req.param('slug') };
}

// Circle routes that agents may also call with their bearer token (curl pollers, webhook setup).
// Token requests run through the same hub, and therefore the same checks, as the MCP tools.
export function viaToken(run: (hub: Hub, c: Ctx, db: Store) => Promise<unknown>, { createPipe = false, upload = false, readOnly = false }: {
  createPipe?: boolean; upload?: boolean; readOnly?: TransactionOptions;
} = {}) {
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
          enforceFreeStorage: c.env.ENFORCE_FREE_STORAGE_LIMIT === '1',
          sessionSecret: c.env.SESSION_SECRET,
          verifiedUpload, outbox, eventDelivery: !!c.var.eventTransport,
        });
        return run(hub, c, db);
      }, readOnly);
      scheduleUsage(c, principal);
      scheduleWebhooks(c, outbox);
      return c.json(result, createPipe ? 201 : 200);
    } catch (error) {
      if (error instanceof CommitPreview) return c.json(error.result);
      throw error;
    }
  };
}
export const either = (token: (c: Ctx) => Promise<Response>, session: ReturnType<typeof route>) => (c: Ctx) =>
  /^Bearer /i.test(c.req.header('authorization') ?? '') ? token(c) : session(c);

export const memberFields = 'email,user_id,role,created_at';
export const base = '/api/workspaces';
export const scope = base + '/:slug';

export const offsetQuery = z.coerce.number().int().min(0);
