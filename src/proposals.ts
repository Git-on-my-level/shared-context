import { z } from 'zod';
import { LIST_BYTES, takeWithin } from './bounds.ts';
import { provisionCircle } from './circles.ts';
import { check, circleInput, circleKey, found, lockActiveCircle, reaches, resolveCircle, slug, type Circle, type Principal, type Store } from './model.ts';
import { assertNoSecrets } from './secret-guard.ts';
import { guardCommit, hasParameters } from './sql-guard.ts';
import { seedSql, templates } from './templates.ts';
import type { Activity } from './usage.ts';
import { makeSlug, workspace, workspaces } from './workspaces.ts';

const status = z.enum(['pending', 'approved', 'declined']);
const fields = {
  propose_circle: ['workspace', 'name', 'description', 'seed_sql'],
  propose_description: ['circle', 'description'],
  list: ['workspace', 'status', 'limit', 'offset'],
};
export const proposalInput = z.strictObject({
  action: z.enum(['propose_circle', 'propose_description', 'list']),
  workspace: slug.optional(),
  circle: circleKey.optional(),
  name: circleInput.shape.name.optional(),
  description: z.string().max(4000).optional(),
  seed_sql: z.string().trim().min(1).max(250_000).optional(),
  status: status.optional(),
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).optional(),
}).superRefine((v, ctx) => {
  for (const key of Object.keys(v) as (keyof typeof v)[]) {
    if (key !== 'action' && v[key] !== undefined && !fields[v.action].includes(key))
      ctx.addIssue({ code: 'custom', path: [key], message: 'Field is unavailable for this action' });
  }
  const required = v.action === 'propose_circle' ? ['name', 'description'] as const
    : v.action === 'propose_description' ? ['circle', 'description'] as const : [];
  for (const key of required)
    if (v[key] === undefined) ctx.addIssue({ code: 'custom', path: [key], message: 'Required' });
});

const seedPreviewChars = 1024;
export async function listProposals(
  db: Store, userId: string, workspaceIds: string[], adminIds: string[], circleIds: string[],
  filter: z.infer<typeof status> = 'pending', limit = 50, offset = 0,
) {
  if (!workspaceIds.length) return { proposals: [], untrusted_content: true };
  const rows = await db.query(
    `SELECT p.id,p.workspace_id,w.slug AS workspace_slug,p.kind,p.circle_id,
      c.name AS circle_name,c.slug AS circle_slug,p.name,p.slug,p.description,
      p.seed_sql IS NOT NULL AS has_seed_sql,
      CASE WHEN p.workspace_id=ANY($5::uuid[]) THEN substr(p.seed_sql,1,${seedPreviewChars}) END AS seed_sql,
      CASE WHEN p.workspace_id=ANY($5::uuid[]) THEN length(p.seed_sql)>${seedPreviewChars} END AS seed_sql_truncated,
      p.status,p.proposed_by_user_id,p.proposed_by_token_id,
      p.proposed_by_label,p.decided_by_user_id,p.decided_at,p.created_circle_id,p.created_at
     FROM circle_proposals p JOIN workspaces w ON w.id=p.workspace_id
     LEFT JOIN circles c ON c.id=p.circle_id
     WHERE p.workspace_id=ANY($1::uuid[]) AND p.status=$2 AND (
       p.workspace_id=ANY($5::uuid[]) OR
       (p.kind='edit_description' AND p.circle_id=ANY($6::uuid[])) OR
       (p.kind='create_circle' AND p.proposed_by_user_id=$7)
     )
     ORDER BY p.created_at,p.id LIMIT $3 OFFSET $4`,
    [workspaceIds, filter, limit + 1, offset, adminIds, circleIds, userId],
  );
  const { kept, truncated } = takeWithin(rows.slice(0, limit), LIST_BYTES - 512);
  return {
    proposals: kept, untrusted_content: true,
    ...(truncated || rows.length > limit ? { next_offset: offset + kept.length } : {}),
  };
}

export async function propose(db: Store, p: Principal, input: z.output<typeof proposalInput>, usage: Activity, memberships?: Circle[]) {
  const { agent } = p;
  if (input.action === 'propose_circle' && agent) check(agent.scopes.includes('write'), 403, 'Write scope required');
  const humanCircles = memberships ?? (input.action !== 'propose_circle' || agent ? await db.memberships(p, true) : []);
  const circles = agent ? humanCircles.filter(c => reaches(agent, c)) : humanCircles;
  const circle = input.circle === undefined ? null : resolveCircle(circles, input.circle,
    agent ? { agent, memberships: humanCircles } : undefined);
  if (circle && agent) check(agent.scopes.includes('write'), 403, 'Write scope required');
  const reachable = (await workspaces(db, p.user)).filter(w => !agent || (agent.workspace_id
    ? w.id === agent.workspace_id : circles.some(c => c.workspace_id === w.id)));
  const chosen = input.workspace === undefined ? reachable : reachable.filter(w => w.slug === input.workspace);
  check(input.workspace === undefined || chosen.length, 403, 'Workspace access required');
  if (input.action === 'list') {
    const admins = (!agent || (agent.scopes.includes('admin') && agent.workspace_id !== null))
      ? chosen.filter(w => w.role !== 'member').map(w => w.id) : [];
    if (chosen.length === 1) usage.workspace_id = chosen[0].id;
    return listProposals(db, p.user.id, chosen.map(w => w.id), admins, circles.map(c => c.id),
      input.status, input.limit, input.offset);
  }

  assertNoSecrets(input.name, input.description, input.seed_sql, agent?.label);
  if (circle) await lockActiveCircle(db.query, circle.id);
  const target = circle ? reachable.find(w => w.id === circle.workspace_id) : chosen[0];
  check(circle || chosen.length <= 1, 400, 'Choose a workspace for the proposal');
  check(target, 403, 'Workspace access required');
  usage.workspace_id = target.id;
  usage.circle_id = circle?.id;
  const id = crypto.randomUUID();
  const handle = input.name ? makeSlug(input.name, 'circle-' + id.slice(0, 8)) : null;
  if (input.seed_sql) {
    for (const step of guardCommit(input.seed_sql))
      check(!hasParameters(step.sql), 400, 'Proposal seed_sql cannot use $1 parameters; use literal values');
  }
  const [proposal] = await db.query(
    `INSERT INTO circle_proposals(id,workspace_id,kind,circle_id,name,slug,description,seed_sql,
      proposed_by_user_id,proposed_by_token_id,proposed_by_label)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING id,workspace_id,kind,circle_id,name,slug,description,status,created_at`,
    [id, target.id, circle ? 'edit_description' : 'create_circle', circle?.id ?? null,
      input.name ?? null, handle, input.description, input.seed_sql ?? null,
      p.user.id, agent?.id ?? null, agent?.label ?? p.user.display_name],
  );
  return { proposal, untrusted_content: true };
}

export async function decideProposal(db: Store, p: Principal, id: string, action: 'approve' | 'decline', usage: Activity) {
  const [target] = await db.query<{ workspace_slug: string }>(
    `SELECT w.slug AS workspace_slug FROM circle_proposals p JOIN workspaces w ON w.id=p.workspace_id
     JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=$2 WHERE p.id=$1`, [id, p.user.id],
  );
  const w = await workspace(db, p.user, found(target).workspace_slug);
  const proposal = found((await db.query<{
    status: string; kind: string; circle_id: string; name: string; slug: string; description: string; seed_sql: string | null;
  }>(
    `SELECT status,kind,circle_id,name,slug,description,seed_sql FROM circle_proposals
     WHERE id=$1 AND workspace_id=$2 FOR NO KEY UPDATE`, [id, w.id],
  ))[0]);
  check(proposal.status === 'pending', 409, 'Proposal has already been decided');
  if (action === 'approve') assertNoSecrets(proposal.name, proposal.description, proposal.seed_sql);
  let created: string | null = null;
  if (action === 'approve' && proposal.kind === 'create_circle') {
    const seeds = [{ sql: seedSql(templates.starter), message: 'Add the built-in files table' }];
    if (proposal.seed_sql) seeds.push({ sql: proposal.seed_sql, message: 'Seed from approved circle proposal' });
    // Provisioning a newly approved circle runs as the approving human's authority so initial
    // table seeding succeeds even when an admin-scoped agent approves a proposal.
    const circle = await provisionCircle(db, { user: p.user }, w.id, { ...proposal, explicitSlug: false, allow_agent_ddl: false }, seeds);
    created = circle.id;
  } else if (action === 'approve') {
    await lockActiveCircle(db.query, proposal.circle_id);
    const result = await db.query(
      'UPDATE circles SET description=$1 WHERE id=$2 AND workspace_id=$3 RETURNING id',
      [proposal.description, proposal.circle_id, w.id],
    );
    found(result[0]);
  }
  const [decided] = await db.query(
    `UPDATE circle_proposals SET status=$2,decided_by_user_id=$3,decided_at=now(),created_circle_id=$4
     WHERE id=$1 RETURNING id,status,decided_by_user_id,decided_at,created_circle_id`,
    [id, action === 'approve' ? 'approved' : 'declined', p.user.id, created],
  );
  usage.workspace_id = w.id;
  usage.circle_id = created ?? proposal.circle_id ?? undefined;
  return { proposal: decided };
}
