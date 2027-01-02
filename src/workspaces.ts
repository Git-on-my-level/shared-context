import { audit } from './audit.ts';
import { membershipChanged } from './head-cache.ts';
import { getPlan } from './plans.ts';
import { Problem, check, found, personName, slug, workspaceGuidance, type Principal, type Store, type User, type Workspace } from './model.ts';
import { assertNoSecrets } from './secret-guard.ts';

export function makeSlug(name: string, fallback: string) {
  return slug.parse(
    name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      .replace(/^(?=[0-9])/, 'c-').slice(0, 63).replace(/-$/, '') || fallback,
  );
}

export const slugTaken = (key: string) =>
  new Problem(409, 'The slug "' + key + '" is already taken. Choose a different slug.');

// Slugs and aliases are unique in separate tables. Run this again after writing the slug: its unique
// index entry then blocks rivals, and any alias they committed first is visible.
async function checkSlug(db: Store, key: string, workspaceId: string) {
  const taken = await db.query(
    `SELECT id FROM workspaces WHERE slug=$1 AND id<>$2
     UNION ALL SELECT workspace_id FROM workspace_slug_aliases WHERE alias=$1 AND workspace_id<>$2`, [key, workspaceId]);
  if (taken.length) throw slugTaken(key);
}

// The workspace whose current or former slug is the given parameter.
const bySlug = (param: string) => `(SELECT id FROM workspaces WHERE slug=${param}
  UNION ALL SELECT workspace_id FROM workspace_slug_aliases WHERE alias=${param} LIMIT 1)`;

/**
 * Explicit slugs are the caller's choice, so a clash is a clear 409. A slug derived from a display name
 * gets -2, -3, ... so two people can both create "Family" without thinking about handles.
 */
export async function freeSlug(db: Store, table: 'circles' | 'workspaces', base: string, explicit: boolean, workspaceId?: string) {
  // Candidates past 63 chars trim base before adding -N, so match the trimmed prefix when base is long.
  const pattern = base.length > 55 ? base.slice(0, 55) + '%' : base + '-%';
  const rows = await db.query<{ slug: string }>(
    'SELECT slug FROM ' + table + ' WHERE (slug=$1 OR slug LIKE $2)' + (workspaceId ? ' AND workspace_id=$3' : '') +
      (table === 'workspaces' ? ' UNION ALL SELECT alias FROM workspace_slug_aliases WHERE alias=$1 OR alias LIKE $2'
        : ' UNION ALL SELECT alias FROM circle_slug_aliases WHERE (alias=$1 OR alias LIKE $2) AND workspace_id=$3'),
    workspaceId ? [base, pattern, workspaceId] : [base, pattern]);
  const taken = new Set(rows.map((r) => r.slug));
  if (!taken.has(base)) return base;
  if (explicit) throw slugTaken(base);
  for (let n = 2; ; n++) {
    const suffix = '-' + n;
    const candidate = base.slice(0, 63 - suffix.length).replace(/-$/, '') + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

const priority = `ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
  m.created_at,m.workspace_id`;

export async function primaryMembership(db: Store, user: User) {
  const [row] = await db.query<{ id: string; slug: string }>(
    `SELECT w.id,w.slug FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
     WHERE m.user_id=$1 ${priority} LIMIT 1`, [user.id]);
  return row;
}

export async function workspaces(db: Store, user: User, key?: string): Promise<Workspace[]> {
  // The owner shown to others is the creator while they still own it, else the longest-standing signed-in owner.
  const rows = await db.query<Omit<Workspace, 'owner_name'> & { owner_display: string | null; owner_email: string }>(
    `SELECT w.id,w.slug,
      ARRAY(SELECT alias FROM workspace_slug_aliases WHERE workspace_id=w.id ORDER BY created_at,alias) AS aliases,
      w.name,w.guidance,w.plan,w.plan_source,w.stripe_subscription_status,
      w.stripe_current_period_end,w.stripe_cancel_at_period_end,
      w.stripe_customer_id IS NOT NULL AS has_stripe_customer,
      w.stripe_subscription_id IS NOT NULL AS has_stripe_subscription,
      w.storage_limit_bytes::float8 AS storage_limit_bytes,
      w.monthly_ops_limit::float8 AS monthly_ops_limit,m.role,
      (SELECT count(*)::int FROM circles c WHERE c.workspace_id=w.id AND c.archived_at IS NULL
        AND (m.role IN ('owner','admin') OR EXISTS (
          SELECT 1 FROM circle_members cm WHERE cm.circle_id=c.id AND cm.user_id=m.user_id
        ))) circles_count,
      o.display_name AS owner_display,o.email AS owner_email
    FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
    LEFT JOIN users o ON o.id<>m.user_id AND o.id=(
      SELECT s.user_id FROM workspace_members s JOIN workspaces sw ON sw.id=s.workspace_id
      WHERE s.workspace_id=w.id AND s.role='owner' AND s.user_id IS NOT NULL
      ORDER BY CASE WHEN s.user_id=sw.created_by THEN 0 ELSE 1 END,s.created_at,s.email LIMIT 1)
    WHERE m.user_id=$1 AND ($2::text IS NULL OR w.id=${bySlug('$2')})
    ${priority}`,
    [user.id, key ?? null],
  );
  return rows.map(({ owner_display, owner_email, ...w }) => ({
    ...w,
    owner_name: owner_display === null ? null : personName({ display_name: owner_display, email: owner_email }),
  }));
}

export async function workspace(db: Store, user: User, key: string, manage = true, agent?: Principal['agent']) {
  if (agent)
    check(agent.workspace_id && agent.scopes.includes('admin'), 403, 'Workspace-scoped admin token required');
  // Serialize role changes, including concurrent removals of different owners.
  if (manage) {
    const [target] = await db.query(`SELECT id FROM workspaces WHERE id=${bySlug('$1')} FOR NO KEY UPDATE`, [key]);
    if (agent) check(target?.id === agent.workspace_id, 403, 'Workspace outside token scope');
  }
  const [member] = await workspaces(db, user, key);
  if (agent) check(member, 403, 'Workspace owner or admin required');
  const w = found(member);
  check(!manage || w.role !== 'member', 403, 'Workspace owner or admin required');
  return w;
}

export async function updateWorkspace(db: Store, p: Principal, key: string, patch: { name?: string; guidance?: string; slug?: string }) {
  const w = await workspace(db, p.user, key, true, p.agent);
  const name = patch.name ?? w.name;
  let guidance = w.guidance;
  if (patch.guidance !== undefined) {
    const parsed = workspaceGuidance.safeParse(patch.guidance);
    check(parsed.success, 400, 'Workspace guidance exceeds 4096 characters');
    guidance = parsed.data;
    assertNoSecrets(guidance);
  }
  const fields = Object.keys(patch).filter(key => key !== 'slug');
  if (fields.length) {
    await db.query('UPDATE workspaces SET name=$1,guidance=$2 WHERE id=$3', [name, guidance, w.id]);
    await audit(db.query, p, w.id, 'workspace.updated', { details: { fields } });
  }
  const updated = { ...w, name, guidance };
  if (patch.slug === undefined || patch.slug === w.slug) return updated;
  await renameWorkspace(db, p, w, patch.slug);
  return { ...updated, slug: patch.slug, aliases: [...w.aliases.filter(alias => alias !== patch.slug), w.slug] };
}

// The old slug becomes an alias, so existing links, prompts and workspace/slug references keep working.
async function renameWorkspace(db: Store, p: Principal, w: Workspace, key: string) {
  check(w.role === 'owner', 403, 'Only owners can change the workspace slug');
  await checkSlug(db, key, w.id);
  await db.query('DELETE FROM workspace_slug_aliases WHERE alias=$1 AND workspace_id=$2', [key, w.id]);
  await db.query('UPDATE workspaces SET slug=$1 WHERE id=$2', [key, w.id]);
  await db.query('INSERT INTO workspace_slug_aliases(alias,workspace_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [w.slug, w.id]);
  await checkSlug(db, key, w.id);
  // Cached poll memberships carry workspace slugs.
  for (const { user_id } of await db.query<{ user_id: string | null }>(
    'SELECT user_id FROM workspace_members WHERE workspace_id=$1', [w.id])) membershipChanged(db.query, user_id);
  await audit(db.query, p, w.id, 'workspace.slug_changed', { details: { old_slug: w.slug, new_slug: key } });
}

export async function createWorkspace(db: Store, user: User, name: string, key?: string) {
  membershipChanged(db.query, user.id);
  const id = crypto.randomUUID();
  const handle = await freeSlug(db, 'workspaces', key ?? makeSlug(name, 'workspace-' + id.slice(0, 8)), !!key);
  const free = getPlan('free');
  await db.query(`INSERT INTO workspaces(id,slug,name,created_by,monthly_ops_limit,storage_limit_bytes)
    VALUES($1,$2,$3,$4,$5,$6)`, [id, handle, name, user.id, free.monthly_ops_limit, free.storage_limit_bytes]);
  await checkSlug(db, handle, id);
  await db.query(
    "INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by) VALUES($1,$2,$3,'owner',$3)",
    [id, user.email, user.id],
  );
  await audit(db.query, { user }, id, 'workspace.member_added', { target: user.email, details: { role: 'owner' } });
  return found((await workspaces(db, user, handle))[0]);
}

// 60 characters of name plus the suffix always fit the 80-character limit. Migration 018 uses the same rule.
const defaultName = (user: User) => personName(user).slice(0, 60).trim() + '’s workspace';

export async function primaryWorkspace(db: Store, user: User) {
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id]);
  return (await primaryMembership(db, user)) ??
    createWorkspace(db, user, defaultName(user), 'personal-' + crypto.randomUUID());
}
