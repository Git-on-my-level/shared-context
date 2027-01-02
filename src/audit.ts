import * as z from 'zod';
import { id, type Query, type Token, type User } from './model.ts';

type Actor = { user: Pick<User, 'id' | 'email'>; agent?: Pick<Token, 'id'> };

type Action =
  | `${'workspace' | 'circle'}.${'member_added' | 'member_updated' | 'member_removed' | 'updated'}`
  | 'workspace.slug_changed' | 'circle.created' | 'circle.renamed' | 'circle.ddl_changed' | 'circle.archived' | 'circle.unarchived' | 'circle.deleted'
  | 'projection.created' | 'projection.revoked' | 'proposal.decided'
  | 'token.created' | 'token.rotated' | 'token.regranted' | 'token.revoked' | 'bootstrap.created';

// Pass the mutation's own query handle. Never copy a request, token or SQL into details.
export async function audit(q: Query, p: Actor, workspaceId: string, action: Action,
  { circle, target, details = {} }: {
    circle?: string | null;
    target?: string;
    details?: Record<string, unknown>;
  } = {},
) {
  await q(
    `INSERT INTO workspace_audit_log(workspace_id,circle_id,action,actor_user_id,actor_email,actor_token_id,target,details)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [workspaceId, circle ?? null, action, p.user.id, p.user.email, p.agent?.id ?? null, target ?? null, JSON.stringify(details)],
  );
}

type Reach = Pick<Token, 'workspace_id' | 'allowed_circle_ids'>;

// A circle grant can span workspaces. Record it once in each, including workspaces
// losing access on a regrant, without disclosing any other workspace's circle IDs.
export async function auditToken(q: Query, p: Actor, action: Extract<Action, `token.${string}` | 'bootstrap.created'>,
  token: Reach & { id: string }, previous?: Reach,
) {
  const workspaces = new Set<string>();
  const circles = new Set<string>();
  for (const grant of [token, previous]) {
    if (grant?.workspace_id && !grant.allowed_circle_ids.length) workspaces.add(grant.workspace_id);
    for (const cid of grant?.allowed_circle_ids ?? []) circles.add(cid);
  }
  if (circles.size) {
    const rows = await q<{ workspace_id: string }>(
      'SELECT DISTINCT workspace_id FROM circles WHERE id=ANY($1::uuid[])', [[...circles]]);
    for (const row of rows) workspaces.add(row.workspace_id);
  }
  for (const workspace of workspaces)
    await audit(q, p, workspace, action, { target: token.id });
}

const page = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  action: z.string().min(1).max(80).optional(),
  circle_id: id.optional(),
});

export async function auditLog(q: Query, workspaceId: string, params: unknown) {
  const { limit, offset, action, circle_id } = page.parse(params);
  const events = await q(
    `SELECT id,workspace_id,circle_id,action,actor_user_id,actor_email,actor_token_id,target,details,created_at
     FROM workspace_audit_log WHERE workspace_id=$1
       AND ($2::text IS NULL OR action=$2) AND ($3::uuid IS NULL OR circle_id=$3)
     ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`,
    [workspaceId, action ?? null, circle_id ?? null, limit, offset],
  );
  return { events, limit, offset };
}
