import { audit, auditLog } from '../audit.ts';
import { membershipChanged } from '../head-cache.ts';
import type { Hono } from 'hono';
import { agentBearer, human, type Bindings, type Ctx } from '../auth.ts';
import { createInvite, listInvites, preview, redeem } from '../invites.ts';
import { sendInviteEmail } from '../email.ts';
import { lockMembership, offboard, revokePendingInvites } from '../offboard.ts';
import { createWorkspace, updateWorkspace, workspace, workspaces } from '../workspaces.ts';
import { isPaidPlan, rateLimits } from '../plans.ts';
import { billingAccount, billingSession, isBillingEnabled } from '../billing.ts';
import { scheduleUsage, usageDaily, usageReport, usageStubs, withUsageDrain } from '../usage.ts';
import { decideProposal, listProposals, proposalInput, propose } from '../proposals.ts';
import * as z from 'zod';
import { reaches, check, email, found, id, inviteInput, slug, workspaceInput, workspacePatch, workspaceMember } from '../model.ts';
import { route, type WorkspaceOperation, scopedWorkspace, scoped, memberFields, base, scope, offsetQuery } from './routes.ts';

const members = scope + '/members';
const invites = scope + '/invites';

const adminPage = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(200),
  offset: offsetQuery.default(0),
});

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

export function workspaceRoutes(app: Hono<Bindings>, send: typeof fetch) {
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
  app.get(scope + '/usage', usageRoute(async (c, db, p, w) => {
    const report = await usageReport(db, w, p.user, isBillingEnabled(c.env));
    const plans = report.billing.plans.map(plan => ({ ...plan, requests_per_minute: rateLimits[plan.id].rpm }));
    return { ...report, billing: { ...report.billing, plans } };
  }));
  app.get(scope + '/usage/daily', usageRoute((_, db, _p, w) => usageDaily(db, w)));
  // The Agents page for one workspace: the caller's tokens that reach it, either a workspace-wide
  // grant for this workspace or a circle grant that includes at least one of its circles.
  app.get(scope + '/tokens', scoped(async (_, db, p, w) => {
    const ids = new Set((await db.query<{ id: string }>('SELECT id FROM circles WHERE workspace_id=$1', [w.id])).map(r => r.id));
    const tokens = (await db.tokens(p.user.id)).filter(t =>
      t.allowed_circle_ids.length ? t.allowed_circle_ids.some(id => ids.has(id)) : t.workspace_id === w.id);
    return { tokens };
  }, false));
}
