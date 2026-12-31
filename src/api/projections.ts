import type { Hono } from 'hono';
import type { Bindings } from '../auth.ts';
import { queueCommitWebhooks } from '../webhooks.ts';
import {
  createProjection,
  boundProjections,
  formatProjection,
  projectionDetailSql,
  revokeProjection,
  type ProjectionDetailRow,
} from '../projections.ts';
import { resolveCircle, check, found, id, projectionInput, type Store, type Principal } from '../model.ts';
import { route, offsetQuery } from './routes.ts';
import { circle } from './access.ts';

export function projectionRoutes(app: Hono<Bindings>) {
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
}
