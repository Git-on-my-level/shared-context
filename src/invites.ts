import { audit } from './audit.ts';
import { membershipChanged } from './head-cache.ts';
import { hash, random } from './crypto.ts';
import { lockActiveCircle, lockCircleArchive, check, found, inviteInput, personName, type Store, type User, type Workspace } from './model.ts';
import type { z } from 'zod';
import { lockMembership } from './offboard.ts';

type Input = z.infer<typeof inviteInput>;
type Invite = Omit<Input, 'expires_in_days' | 'max_uses'> & {
  max_uses: number | null;
  id: string;
  workspace_id: string;
  created_by: string;
  uses_count: number;
  revoked_at: string | null;
  expires_at: string | null;
};
const fields = `id,workspace_id,email,workspace_role,circle_ids,circle_role,max_uses,
  uses_count,expires_at,revoked_at,created_by,created_at`;

function state(i: Invite) {
  if (i.revoked_at) return 'revoked';
  if (i.expires_at && Date.parse(i.expires_at) <= Date.now()) return 'expired';
  if (i.max_uses !== null && i.uses_count >= i.max_uses) return 'used_up';
  return 'active';
}

async function circles(db: Store, workspace: string, ids: string[]) {
  if (!ids.length) return [];
  return db.query<{id: string; name: string}>(
    'SELECT id,name FROM circles WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY name,id',
    [workspace, ids],
  );
}

export async function createInvite(db: Store, w: Workspace, user: User, input: Input, origin: string) {
  check(w.role === 'owner' || input.workspace_role !== 'owner', 403, 'Only owners can grant ownership');
  check((await circles(db, w.id, input.circle_ids)).length === input.circle_ids.length,
    400, 'Select circles in this workspace');
  for (const id of [...input.circle_ids].sort()) await lockActiveCircle(db.query, id);
  const raw = random();
  const expires = input.expires_in_days ? new Date(Date.now() + input.expires_in_days * 86400000) : null;
  const singleUse = input.email || input.circle_role === 'owner' ||
    input.workspace_role === 'owner' || input.workspace_role === 'admin';
  const maxUses = input.max_uses === undefined ? (singleUse ? 1 : null) : input.max_uses;
  const [invite] = await db.query<Invite>(
    `INSERT INTO invites(token_hash,workspace_id,email,workspace_role,circle_ids,circle_role,
      max_uses,expires_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${fields}`,
    [await hash(raw), w.id, input.email, input.workspace_role, JSON.stringify(input.circle_ids),
      input.circle_role, maxUses, expires?.toISOString() ?? null, user.id],
  );
  return { invite, url: origin + '/invite/' + raw };
}

export async function listInvites(db: Store, w: Workspace, { limit, offset }: { limit: number; offset: number }) {
  const rows = await db.query<Invite>(
    `SELECT ${fields} FROM invites WHERE workspace_id=$1 ORDER BY created_at DESC,id LIMIT $2 OFFSET $3`,
    [w.id, limit, offset],
  );
  const [{ total }] = await db.query<{ total: number }>(
    'SELECT count(*)::int AS total FROM invites WHERE workspace_id=$1', [w.id],
  );
  return { invites: rows.map(i => ({ ...i, state: state(i) })), total };
}

async function lookup(db: Store, token: string, lock = false) {
  check(/^[\w-]{43}$/.test(token), 404, 'Invite not found');
  return found((await db.query<Invite>(
    `SELECT ${fields} FROM invites WHERE token_hash=$1` + (lock ? ' FOR UPDATE' : ''),
    [await hash(token)],
  ))[0]);
}

export async function preview(db: Store, token: string) {
  const i = await lookup(db, token);
  const [w] = await db.query<{ name: string; slug: string } & Pick<User, 'display_name' | 'email'>>(
    `SELECT w.name,w.slug,u.display_name,u.email FROM workspaces w JOIN users u ON u.id=$2 WHERE w.id=$1`,
    [i.workspace_id, i.created_by]);
  return {
    workspace_id: i.workspace_id,
    workspace_name: found(w).name,
    // Lets a client open exactly this workspace after joining instead of matching by name.
    workspace_slug: w.slug,
    workspace_role: i.workspace_role,
    // Public, so this is a display name and never the inviter's full address.
    invited_by: personName(w),
    circle_names: (await circles(db, i.workspace_id, i.circle_ids)).map(c => c.name),
    state: state(i),
    email_bound: i.email !== null,
  };
}

export async function activeInvite(db: Store, token: string, lock = false) {
  const i = await lookup(db, token, lock);
  check(state(i) === 'active', 410, 'Invite is no longer active');
  const [creator] = await db.query(
    `SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2
     AND (role='owner' OR (role='admin' AND $3 <> 'owner'))`,
    [i.workspace_id, i.created_by, i.workspace_role],
  );
  check(creator, 410, 'Invite is no longer active');
  return i;
}

export async function redeem(db: Store, token: string, user: User) {
  await lockMembership(db, user.email);
  const i = await activeInvite(db, token, true);
  membershipChanged(db.query, user.id);
  check(!i.email || i.email === user.email, 403, 'Invite is for a different account');
  const [prior] = await db.query<{ role: string }>(
    'SELECT role FROM workspace_members WHERE workspace_id=$1 AND email=$2', [i.workspace_id, user.email]);
  // A weaker invitation must never demote an existing member or the last owner.
  const [member] = await db.query<{ role: string }>(
    `INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,email) DO UPDATE SET
      user_id=excluded.user_id,role=CASE WHEN workspace_members.role='owner' OR excluded.role='member'
      THEN workspace_members.role ELSE excluded.role END RETURNING role`,
    [i.workspace_id, user.email, user.id, i.workspace_role, i.created_by],
  );
  if (prior?.role !== member.role)
    await audit(db.query, { user }, i.workspace_id, prior ? 'workspace.member_updated' : 'workspace.member_added',
      { target: user.email, details: { role: member.role, invite_id: i.id } });
  let skipped_archived_circles: { circle_id: string; slug: string }[] = [];
  if (i.circle_ids.length) {
    for (const id of [...i.circle_ids].sort()) await lockCircleArchive(db.query, id);
    skipped_archived_circles = await db.query<{ circle_id: string; slug: string }>(
      'SELECT id AS circle_id,slug FROM circles WHERE workspace_id=$1 AND id=ANY($2::uuid[]) AND archived_at IS NOT NULL ORDER BY id',
      [i.workspace_id, i.circle_ids],
    );
    const existing = await db.query<{ circle_id: string; role: string }>(
      'SELECT circle_id,role FROM circle_members WHERE email=$1 AND circle_id=ANY($2::uuid[])', [user.email, i.circle_ids]);
    const granted = await db.query<{ circle_id: string; role: string }>(
      `INSERT INTO circle_members(circle_id,email,user_id,role,invited_by)
        SELECT id,$3,$4,$5,$6 FROM circles WHERE workspace_id=$1 AND id=ANY($2::uuid[]) AND archived_at IS NULL
        ORDER BY id
        ON CONFLICT(circle_id,email) DO UPDATE SET
        user_id=excluded.user_id,role=CASE WHEN circle_members.role='owner' OR excluded.role='reader'
        THEN circle_members.role ELSE excluded.role END RETURNING circle_id,role`,
      [i.workspace_id, i.circle_ids, user.email, user.id, i.circle_role, i.created_by],
    );
    for (const grant of granted) {
      const before = existing.find(r => r.circle_id === grant.circle_id);
      if (before?.role !== grant.role)
        await audit(db.query, { user }, i.workspace_id, before ? 'circle.member_updated' : 'circle.member_added',
          { circle: grant.circle_id, target: user.email, details: { role: grant.role, invite_id: i.id } });
    }
    check(granted.length + skipped_archived_circles.length === i.circle_ids.length, 410, 'Invited circle unavailable');
  }
  const used = await db.query(
    `UPDATE invites SET uses_count=uses_count+1 WHERE id=$1 AND revoked_at IS NULL
      AND (max_uses IS NULL OR uses_count<max_uses)
      AND (expires_at IS NULL OR expires_at>clock_timestamp()) RETURNING id`, [i.id]);
  check(used.length, 410, 'Invite is no longer active');
  return {
    workspace_id: i.workspace_id,
    ...(skipped_archived_circles.length ? { skipped_archived_circles } : {}),
  };
}
