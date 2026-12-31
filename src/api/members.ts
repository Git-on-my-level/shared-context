import { audit } from '../audit.ts';
import { membershipChanged } from '../head-cache.ts';
import type { Hono } from 'hono';
import type { Bindings } from '../auth.ts';
import { lockMembership, offboardCircle } from '../offboard.ts';
import { check, email, found, membership } from '../model.ts';
import { route, memberFields } from './routes.ts';
import { circle } from './access.ts';

export function circleMemberRoutes(app: Hono<Bindings>) {
  const path = '/api/circles/:slug/members';
  app.get(
    path,
    route(async (c, db, p) => {
      const { id } = await circle(c, db, p, false);
      return {
        members: await db.query(
          `SELECT ${memberFields},circle_only FROM circle_members WHERE circle_id=$1 ORDER BY email`,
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
      check(!input.circle_only || input.role !== 'owner', 400, 'Circle-only guests cannot be owners');
      const [member] = await db.query<{ user_id: string | null }>(
        `INSERT INTO circle_members(circle_id,email,user_id,role,invited_by,circle_only)
      VALUES($1,$2,(SELECT id FROM users WHERE email=$2),$3,$4,$5) RETURNING ${memberFields},circle_only`,
        [id, input.email, input.role, p.user.id, input.circle_only ?? false],
      );
      const added = input.circle_only ? [] : await db.query(
        `INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by)
         VALUES($1,$2,$3,'member',$4) ON CONFLICT(workspace_id,email) DO NOTHING RETURNING email`,
        [workspace_id, input.email, member.user_id, p.user.id],
      );
      membershipChanged(db.query, member.user_id);
      if (added.length) await audit(db.query, p, workspace_id, 'workspace.member_added', { target: input.email, details: { role: 'member' } });
      await audit(db.query, p, workspace_id, 'circle.member_added', {
        circle: id, target: input.email, details: { role: input.role, ...(input.circle_only && { circle_only: true }) },
      });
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
        : await db.query<{ user_id: string | null; role: string; circle_only: boolean }>(
            `UPDATE circle_members SET role=$3 WHERE circle_id=$1 AND email=$2 RETURNING ${memberFields},circle_only`,
            [id, who, membership.pick({ role: true }).parse(await c.req.json()).role],
          );
      found(member);
      check(!('circle_only' in member && member.circle_only && member.role === 'owner'), 400, 'Circle-only guests cannot be owners');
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
}
