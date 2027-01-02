import type { Ctx } from '../auth.ts';
import { circleAliases, circleKey, workspaceAliases, resolveCircle, lockActiveCircle, check, found, type Store, type Principal } from '../model.ts';

type CircleAccess = { id: string; slug: string; aliases: string[]; workspace_slug: string; workspace_aliases: string[]; workspace_id: string; schema_name: string; role: string | null; admin: string | null };
// Circle by slug or ID for a signed-in human: a member (data access) or a workspace admin (oversight only).
export async function circleAccess(c: Ctx, db: Store, p: Principal, key = circleKey.parse(c.req.param('id') ?? c.req.param('slug'))) {
  const row = resolveCircle(await db.query<CircleAccess>(
    `SELECT c.id,c.slug,${circleAliases('c')},ws.slug AS workspace_slug,${workspaceAliases('ws')},c.workspace_id,c.schema_name,m.role,CASE WHEN w.role IN ('owner','admin') THEN w.role END AS admin
      FROM circles c JOIN workspaces ws ON ws.id=c.workspace_id
      JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=$2
      LEFT JOIN circle_members m ON m.circle_id=c.id AND m.user_id=$2
      WHERE (c.id::text=$1 OR EXISTS (
        SELECT 1 FROM (SELECT c.slug AS slug UNION ALL SELECT alias FROM circle_slug_aliases WHERE circle_id=c.id) s
        CROSS JOIN (SELECT ws.slug AS slug UNION ALL SELECT alias FROM workspace_slug_aliases WHERE workspace_id=ws.id) h
        WHERE s.slug=$1 OR h.slug || '/' || s.slug=$1)) AND (m.user_id IS NOT NULL OR w.role IN ('owner','admin'))`,
    [key, p.user.id],
  ), key);
  c.var.usage.workspace_id = row.workspace_id;
  c.var.usage.circle_id = row.id;
  return row;
}
export const reader = (row: CircleAccess) => {
  check(row.role, 403, 'Read access to this circle required');
  return row;
};
export async function memberCircle(c: Ctx, db: Store, p: Principal, key?: string) {
  const row = reader(await circleAccess(c, db, p, key));
  return found((await db.memberships(p, true)).find((m) => m.id === row.id));
}

export async function circle(c: Ctx, db: Store, p: Principal, manage = true, lifecycle = false) {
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

export async function readableCircle(c: Ctx, db: Store, p: Principal) {
  const row = resolveCircle(await db.memberships(p, true), circleKey.parse(c.req.param('slug')));
  c.var.usage.workspace_id = row.workspace_id;
  c.var.usage.circle_id = row.id;
  return row;
}
