import { cachedPoll, databaseHead, waitForHead } from '../poll.ts';
import type { Hono } from 'hono';
import type { Bindings, Ctx } from '../auth.ts';
import { historyDiff } from '../context.ts';
import {
  changes,
  multiChanges,
  createWebhook,
  deleteWebhook,
  formatWebhook,
  getWebhook,
  queueCommitWebhooks,
  listWebhooks,
  WEBHOOK_CAP,
} from '../webhooks.ts';
import { lockMembership } from '../offboard.ts';
import { touchTables } from '../usage.ts';
import { redact, write } from '../engine.ts';
import * as z from 'zod';
import {
  history,
  changesInput,
  validChangesSelection,
  circleKey,
  lockActiveCircle,
  check,
  found,
  id,
  Problem,
  webhookInput,
  type Store,
} from '../model.ts';
import { route, viaToken, either, offsetQuery } from './routes.ts';
import { circleAccess, reader, memberCircle, circle } from './access.ts';

const changesQuery = z.object({
  since_head: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  tables: z.array(z.string().trim().min(1).max(63)).max(50).optional(),
});
function changesArgs(c: Ctx) {
  const tables = (c.req.queries('tables') ?? []).flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean);
  const args = changesQuery.parse({
    since_head: c.req.query('since_head') || undefined,
    limit: c.req.query('limit') || undefined,
    tables: tables.length ? tables : undefined,
  });
  return { ...args, waiting: !!c.req.query('since_head') && Number(c.req.query('wait_seconds')) > 0 };
}

export function activityRoutes(app: Hono<Bindings>) {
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
  // People only: agents revert with the history tool, which carries their token's attribution.
  app.post('/api/circles/:id/history/:commitId/revert', route(async (c, db, p, outbox) => {
    const member = await memberCircle(c, db, p);
    const done = await write(db.query, member, p, id.parse(c.req.param('commitId'))).catch((error: unknown) => {
      // Undoing a row that other rows now reference, or that no longer satisfies a constraint.
      if (/^23/.test(String((error as { code?: unknown })?.code)))
        throw new Problem(409, 'Later changes depend on this commit. Revert those first.', { code: 'revert_conflict' });
      throw error;
    });
    await queueCommitWebhooks(db.query, outbox, [
      { circle_id: member.id, commit_id: found(done.commit_id), token_id: null, user_id: p.user.id },
    ], !!c.var.eventTransport);
    c.var.usage.commits = 1;
    if (done.commit_id !== null) touchTables(c.var.usage, member.id, done.tables_touched, 'writes');
    return { ok: true, ...done };
  }));
  const pollRoute = (parse: (c: Ctx) => Promise<z.infer<typeof changesInput>>) => async (c: Ctx) => {
    if (c.var.poll?.auth?.hit && (c.req.method === 'POST' || c.req.query('since_head'))) {
      const input = await parse(c);
      const hit = await cachedPoll(c, input);
      if (hit) return c.json(hit);
    }
    return viaToken(async (hub, c) => hub.changes(await parse(c)))(c);
  };
  app.get('/api/circles/:id/head', async c => {
    const selector = circleKey.parse(key(c));
    const since = await waitForHead(c, selector);
    const current = async (db: Store, row: { id: string; slug: string }) => {
      const head = await databaseHead(c, db.query)(row, { limit: 1 });
      return { circle: row.slug, circle_id: row.id, ...head,
        ...(since === undefined ? {} : { changed: head.head > since }) };
    };
    return either(async c => {
      const hit = c.var.poll?.auth.hit && await cachedPoll(c, { key: selector, since });
      if (hit) return c.json(hit);
      return viaToken((hub, c, db) => current(db, hub.head(selector)), { readOnly: true })(c);
    }, route(async (c, db, p) => current(db, reader(await circleAccess(c, db, p))), 200, true))(c);
  });
  app.get('/api/circles/:id/changes', async c => {
    // Reject malformed page limits and table filters before allocating a waiter.
    const circle = circleKey.parse(key(c));
    const args = changesArgs(c);
    await waitForHead(c, circle, true);
    return either(
      pollRoute(async () => ({ circle, ...args })),
      route(async (c, db, p) => {
        const row = reader(await circleAccess(c, db, p, circle));
        return changes(db.query, row, args, databaseHead(c, db.query));
      }),
    )(c);
  });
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
