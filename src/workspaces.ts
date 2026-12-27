import { Problem, check, found, personName, slug, type Store, type User, type Workspace } from './model.ts';

export function makeSlug(name: string, fallback: string) {
  return slug.parse(
    name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      .replace(/^(?=[0-9])/, 'c-').slice(0, 63).replace(/-$/, '') || fallback,
  );
}

/**
 * Explicit slugs are the caller's choice, so a clash is a clear 409. A slug derived from a display name
 * gets -2, -3, ... so two people can both create "Family" without thinking about handles.
 */
export async function freeSlug(db: Store, table: 'circles' | 'workspaces', base: string, explicit: boolean, workspaceId?: string) {
  // Candidates past 63 chars trim base before adding -N, so match the trimmed prefix when base is long.
  const pattern = base.length > 55 ? base.slice(0, 55) + '%' : base + '-%';
  const rows = await db.query<{ slug: string }>(
    'SELECT slug FROM ' + table + ' WHERE (slug=$1 OR slug LIKE $2)' + (workspaceId ? ' AND workspace_id=$3' : ''),
    workspaceId ? [base, pattern, workspaceId] : [base, pattern]);
  const taken = new Set(rows.map((r) => r.slug));
  if (!taken.has(base)) return base;
  if (explicit)
    throw new Problem(409, 'The slug "' + base + '" is already taken. Choose a different slug.');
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
    `SELECT w.id,w.slug,w.name,w.plan,w.storage_limit_bytes::float8 AS storage_limit_bytes,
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
    WHERE m.user_id=$1 AND ($2::text IS NULL OR w.slug=$2)
    ${priority}`,
    [user.id, key ?? null],
  );
  return rows.map(({ owner_display, owner_email, ...w }) => ({
    ...w,
    owner_name: owner_display === null ? null : personName({ display_name: owner_display, email: owner_email }),
  }));
}

export async function workspace(db: Store, user: User, key: string, manage = true) {
  // Serialize role changes, including concurrent removals of different owners.
  if (manage) await db.query('SELECT id FROM workspaces WHERE slug=$1 FOR NO KEY UPDATE', [key]);
  const w = found((await workspaces(db, user, key))[0]);
  check(!manage || w.role !== 'member', 403, 'Workspace owner or admin required');
  return w;
}

export async function createWorkspace(db: Store, user: User, name: string, key?: string) {
  const id = crypto.randomUUID();
  const handle = await freeSlug(db, 'workspaces', key ?? makeSlug(name, 'workspace-' + id.slice(0, 8)), !!key);
  await db.query('INSERT INTO workspaces(id,slug,name,created_by) VALUES($1,$2,$3,$4)',
    [id, handle, name, user.id]);
  await db.query(
    "INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by) VALUES($1,$2,$3,'owner',$3)",
    [id, user.email, user.id],
  );
  return found((await workspaces(db, user, handle))[0]);
}

// 60 characters of name plus the suffix always fit the 80-character limit. Migration 018 uses the same rule.
const defaultName = (user: User) => personName(user).slice(0, 60).trim() + '’s workspace';

export async function primaryWorkspace(db: Store, user: User) {
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id]);
  return (await primaryMembership(db, user)) ??
    createWorkspace(db, user, defaultName(user), 'personal-' + crypto.randomUUID());
}
