import { audit } from './audit.ts';
import { membershipChanged, tokenMetadataChanged } from './head-cache.ts';
import type { Principal, Store, Token } from './model.ts';

// Share the email lock with sign-in and direct adds, including addresses that have no user ID yet.
export async function lockMembership(db: Store, email: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [email]);
}

// Hold the affected rows through pruning, including workspace grants whose
// read reach is implicit. Filtering an explicit write set must preserve [].
export async function pruneCircleTokens(db: Store, p: Principal, workspaceId: string, ids: string[], userId?: string) {
  if (!ids.length) return;
  const removed = new Set(ids);
  const keep = (id: string) => !removed.has(id);
  const tokens = await db.query<Pick<Token, 'id' | 'allowed_circle_ids' | 'write_circle_ids' | 'revoked_at'> & { token_hash: string }>(
    `SELECT id,allowed_circle_ids,write_circle_ids,revoked_at,token_hash FROM agent_tokens
     WHERE ($1::uuid IS NULL OR user_id=$1) AND (allowed_circle_ids && $2::uuid[] OR write_circle_ids && $2::uuid[])
     ORDER BY id FOR UPDATE`, [userId ?? null, ids]);
  for (const token of tokens) {
    const remaining = token.allowed_circle_ids.filter(keep);
    // Legacy dual grants use their explicit read list even with a workspace_id.
    const revoke = token.allowed_circle_ids.length > 0 && !remaining.length;
    await db.query(
      `UPDATE agent_tokens SET allowed_circle_ids=$2,write_circle_ids=$3,
       revoked_at=CASE WHEN $4 THEN coalesce(revoked_at,now()) ELSE revoked_at END,
       refresh_token_hash=CASE WHEN $4 THEN NULL ELSE refresh_token_hash END,
       refresh_expires_at=CASE WHEN $4 THEN NULL ELSE refresh_expires_at END WHERE id=$1`,
      [token.id, remaining, token.write_circle_ids?.filter(keep) ?? null, revoke],
    );
    tokenMetadataChanged(db.query, token.token_hash);
    if (!token.revoked_at)
      await audit(db.query, p, workspaceId, revoke ? 'token.revoked' : 'token.regranted', { target: token.id });
  }
  const codes = await db.query<{ id: string; write_circle_ids: string[] }>(
    `SELECT id,write_circle_ids FROM bootstrap_tokens WHERE ($1::uuid IS NULL OR user_id=$1)
     AND write_circle_ids && $2::uuid[] ORDER BY id FOR UPDATE`, [userId ?? null, ids]);
  for (const code of codes)
    await db.query('UPDATE bootstrap_tokens SET write_circle_ids=$2 WHERE id=$1', [code.id, code.write_circle_ids.filter(keep)]);
}

export async function offboardCircle(db: Store, p: Principal, workspaceId: string, circleId: string, userId: string) {
  membershipChanged(db.query, userId);
  await pruneCircleTokens(db, p, workspaceId, [circleId], userId);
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

export async function offboard(db: Store, p: Principal, workspaceId: string, userId: string) {
  membershipChanged(db.query, userId);
  const circles = await db.query<{ id: string }>('SELECT id FROM circles WHERE workspace_id=$1', [workspaceId]);
  const revoked = await db.query<{ id: string }>(
    'UPDATE agent_tokens SET revoked_at=now(),refresh_token_hash=NULL,refresh_expires_at=NULL WHERE workspace_id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING id',
    [workspaceId, userId],
  );
  for (const token of revoked) await audit(db.query, p, workspaceId, 'token.revoked', { target: token.id });
  await pruneCircleTokens(db, p, workspaceId, circles.map(c => c.id), userId);
  await db.query(
    `DELETE FROM circle_webhooks WHERE created_by_user_id=$2
     AND circle_id IN (SELECT id FROM circles WHERE workspace_id=$1)`,
    [workspaceId, userId],
  );
  await revokePendingInvites(db, workspaceId, userId);
}
