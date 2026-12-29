import { membershipChanged } from './head-cache.ts';
import type { Store } from './model.ts';

// Share the email lock with sign-in and direct adds, including addresses that have no user ID yet.
export async function lockMembership(db: Store, email: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [email]);
}

async function pruneCircleTokens(db: Store, circleIds: Set<string>, userId: string) {
  for (const token of await db.tokens(userId)) {
    if (token.workspace_id !== null) continue;
    const remaining = token.allowed_circle_ids.filter(id => !circleIds.has(id));
    if (remaining.length === token.allowed_circle_ids.length) continue;
    await db.query(
      `UPDATE agent_tokens SET allowed_circle_ids=$2,
       revoked_at=CASE WHEN $3 THEN coalesce(revoked_at,now()) ELSE revoked_at END WHERE id=$1`,
      [token.id, remaining, remaining.length === 0],
    );
  }
}

export async function offboardCircle(db: Store, circleId: string, userId: string) {
  membershipChanged(db.query, userId);
  await pruneCircleTokens(db, new Set([circleId]), userId);
  await db.query('DELETE FROM circle_webhooks WHERE circle_id=$1 AND created_by_user_id=$2', [circleId, userId]);
}

export async function revokePendingInvites(db: Store, workspaceId: string, userId: string, ownersOnly = false) {
  await db.query(
    `UPDATE invites SET revoked_at=now() WHERE workspace_id=$1 AND created_by=$2 AND revoked_at IS NULL
     AND (NOT $3 OR workspace_role='owner')
     AND (max_uses IS NULL OR uses_count<max_uses) AND (expires_at IS NULL OR expires_at>now())`,
    [workspaceId, userId, ownersOnly],
  );
}

export async function offboard(db: Store, workspaceId: string, userId: string) {
  membershipChanged(db.query, userId);
  const circles = await db.query<{ id: string }>('SELECT id FROM circles WHERE workspace_id=$1', [workspaceId]);
  await db.query(
    'DELETE FROM circle_members WHERE user_id=$2 AND circle_id IN (SELECT id FROM circles WHERE workspace_id=$1)',
    [workspaceId, userId],
  );
  await db.query(
    'UPDATE agent_tokens SET revoked_at=now() WHERE workspace_id=$1 AND user_id=$2 AND revoked_at IS NULL',
    [workspaceId, userId],
  );
  await pruneCircleTokens(db, new Set(circles.map(c => c.id)), userId);
  await db.query(
    `DELETE FROM circle_webhooks WHERE created_by_user_id=$2
     AND circle_id IN (SELECT id FROM circles WHERE workspace_id=$1)`,
    [workspaceId, userId],
  );
  await revokePendingInvites(db, workspaceId, userId);
}
