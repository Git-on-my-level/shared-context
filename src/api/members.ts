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
}
