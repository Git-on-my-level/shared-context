import { audit } from './audit.ts';
import { pruneCircleTokens } from './offboard.ts';
import { circleChanged, membershipChanged } from './head-cache.ts';
import { write } from './engine.ts';
import { identifier, lockSchema } from './schema-refactor.ts';
import { Problem, found, type Principal, type Store } from './model.ts';
import { freeSlug, makeSlug, slugTaken } from './workspaces.ts';

// A slug is free when no other circle in the workspace uses it now or used it before. Like workspace
// slugs, run this again after writing the slug to see a rival's alias that was committed first.
async function checkSlug(db: Store, key: string, workspaceId: string, circleId: string) {
  const taken = await db.query(
    `SELECT id FROM circles WHERE workspace_id=$1 AND slug=$2 AND id<>$3
     UNION ALL SELECT circle_id FROM circle_slug_aliases WHERE workspace_id=$1 AND alias=$2 AND circle_id<>$3`,
    [workspaceId, key, circleId]);
  if (taken.length) throw slugTaken(key);
}

// The caller holds the circle's roster lock and has rechecked owner or workspace admin access.
// The id and schema never change, and the old slug becomes an alias, so existing references keep working.
export async function renameCircle(db: Store, p: Principal, id: string, patch: { name?: string; slug?: string }) {
  const c = found((await db.query<{ name: string; slug: string; workspace_id: string }>(
    'SELECT name,slug,workspace_id FROM circles WHERE id=$1 FOR NO KEY UPDATE', [id]))[0]);
  const { name = c.name, slug = c.slug } = patch;
  if (name === c.name && slug === c.slug) return;
  if (slug !== c.slug) {
    await checkSlug(db, slug, c.workspace_id, id);
    await db.query('DELETE FROM circle_slug_aliases WHERE workspace_id=$1 AND alias=$2 AND circle_id=$3', [c.workspace_id, slug, id]);
  }
  await db.query('UPDATE circles SET name=$1,slug=$2 WHERE id=$3', [name, slug, id]);
  if (slug !== c.slug) {
    await db.query('INSERT INTO circle_slug_aliases(workspace_id,alias,circle_id) VALUES($1,$2,$3)', [c.workspace_id, c.slug, id]);
    await checkSlug(db, slug, c.workspace_id, id);
  }
  // Cached polls carry circle slugs.
  circleChanged(db.query, c.workspace_id, id);
  await audit(db.query, p, c.workspace_id, 'circle.renamed', {
    circle: id, details: { old_name: c.name, new_name: name, old_slug: c.slug, new_slug: slug },
  });
}

export async function provisionCircle(
  db: Store,
  p: Principal,
  workspaceId: string,
  input: { name: string; slug?: string; explicitSlug?: boolean; description: string; allow_agent_ddl: boolean },
  seeds: { sql: string; message: string }[],
) {
  const id = crypto.randomUUID();
  const slug = await freeSlug(db, 'circles', input.slug ?? makeSlug(input.name, 'circle-' + id.slice(0, 8)),
    input.explicitSlug ?? !!input.slug, workspaceId);
  const schema = 'c_' + id.replaceAll('-', '').slice(0, 12);
  const role = 'role_' + schema;
  await db.query(
    `INSERT INTO circles(id,slug,name,description,schema_name,role_name,created_by,workspace_id,allow_agent_ddl)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, slug, input.name, input.description, schema, role, p.user.id, workspaceId, input.allow_agent_ddl],
  );
  await checkSlug(db, slug, workspaceId, id);
  await db.query(
    "INSERT INTO circle_members(circle_id,email,user_id,role,invited_by) VALUES($1,$2,$3,'owner',$3)",
    [id, p.user.email, p.user.id],
  );
  await audit(db.query, p, workspaceId, 'circle.created', { circle: id, details: { allow_agent_ddl: input.allow_agent_ddl } });
  await audit(db.query, p, workspaceId, 'circle.member_added', { circle: id, target: p.user.email, details: { role: 'owner' } });
  await db.query('SELECT public.sc_provision_circle($1,$2,$3)', [id, schema, role]);
  circleChanged(db.query, workspaceId);
  membershipChanged(db.query, p.user.id);
  const circle = found((await db.memberships(p)).find(c => c.id === id));
  for (const seed of seeds) {
    const result = await write(db.query, circle, { user: p.user }, { ...seed, expected_head: circle.head_commit_id });
    circle.head_commit_id = result.commit_id ?? circle.head_commit_id;
  }
  return circle;
}

// The caller holds the roster lock and has rechecked owner/admin access.
export async function deleteArchivedCircle(db: Store, p: Principal, c: { id: string; workspace_id: string; schema_name: string }) {
  const q = db.query;
  await lockSchema(q, c.id);
  await q('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_archive:' + c.id]);
  const row = found((await q<{ archived_at: Date | null }>(
    'SELECT archived_at FROM circles WHERE id=$1 FOR UPDATE', [c.id],
  ))[0]);
  if (!row.archived_at) throw new Problem(409, 'Archive this circle before deleting it', { code: 'circle_active' });

  const files = await q<{ s3_key: string }>(
    'SELECT s3_key FROM files WHERE circle_id=$1 UNION SELECT s3_key FROM file_versions WHERE circle_id=$1', [c.id]);
  await pruneCircleTokens(db, p, c.workspace_id, [c.id]);
  await q('DELETE FROM bootstrap_tokens WHERE $1=ANY(allowed_circle_ids)', [c.id]);
  await q('DELETE FROM oauth_codes WHERE circle_id=$1', [c.id]);
  await q(`UPDATE invites SET circle_ids=circle_ids-$1::text,revoked_at=coalesce(revoked_at,now())
           WHERE circle_ids ? $1::text`, [c.id]);
  // 006 cleans up direct projections, including constant views. PostgreSQL
  // cascades through chained views too, but their registrations have neither
  // endpoint in the deleted circle. Remove just those downstream records.
  const removed = await q<{ id: string; source_circle_id: string; target_circle_id: string }>(
    `WITH RECURSIVE dependent(oid) AS (
       SELECT to_regclass(format('%I.%I',t.schema_name,p.view_name))::oid
       FROM circle_projections p JOIN circles t ON t.id=p.target_circle_id
       WHERE p.source_circle_id=$1 OR p.target_circle_id=$1
       UNION
       SELECT r.ev_class FROM dependent v
       JOIN pg_depend d ON d.refobjid=v.oid AND d.refclassid='pg_class'::regclass
       JOIN pg_rewrite r ON r.oid=d.objid AND d.classid='pg_rewrite'::regclass
     )
     DELETE FROM circle_projections p USING circles t, dependent v
     WHERE p.target_circle_id=t.id AND p.source_circle_id<>$1 AND p.target_circle_id<>$1
       AND to_regclass(format('%I.%I',t.schema_name,p.view_name))=v.oid
     RETURNING p.id,p.source_circle_id,p.target_circle_id`, [c.id],
  );
  removed.push(...await q<typeof removed[number]>(
    'SELECT id,source_circle_id,target_circle_id FROM circle_projections WHERE source_circle_id=$1 OR target_circle_id=$1', [c.id]));
  for (const projection of removed)
    await audit(q, p, c.workspace_id, 'projection.revoked', {
      circle: projection.source_circle_id, target: projection.id, details: { target_circle_id: projection.target_circle_id },
    });
  await audit(q, p, c.workspace_id, 'circle.deleted', { circle: c.id });
  for (const prefix of ['r_', 'w_', ''])
    await q('DROP SCHEMA IF EXISTS ' + identifier(prefix + c.schema_name) + ' CASCADE');
  await q('SELECT public.sc_drop_circle_role($1)', [c.id]);
  await q('DELETE FROM circles WHERE id=$1', [c.id]);
  circleChanged(q, c.workspace_id, c.id);
  return files;
}
