import { audit } from './audit.ts';
import { live } from './head-cache.ts';
import { clipText, jsonBytes, LIST_BYTES, takeWithin } from './bounds.ts';
import { lockActiveCircle, canWriteCircle, check, Problem, reaches, type Circle, type Principal, type Query } from './model.ts';
import { assertNoSecrets } from './secret-guard.ts';
import { guardQuery, hasParameters, hasSelectWildcard, isAllowedRelationName } from './sql-guard.ts';
import { identifier as quote, lockSchema, protectProjectionSource, validateViewDependencies } from './schema-refactor.ts';
import { recordMetaCommit } from './engine.ts';

const shared = 'shared_context_sql_exec';
const viewIdent = /^[a-z][a-z0-9_]{0,62}$/;

type ProjectionRow = {
  id: string;
  source_circle_id: string;
  target_circle_id: string;
  view_name: string;
  select_sql: string;
  created_by_email: string;
  created_by_token_id: string | null;
  created_at: string | Date;
};

export type ProjectionDetailRow = ProjectionRow & {
  created_by_agent: string | null;
  source_slug: string;
  source_name: string;
  source_schema: string;
  source_workspace_id: string;
  target_slug: string;
  target_name: string;
  target_schema: string;
  target_workspace_id: string;
};

export const projectionDetailSql =
  `SELECT p.id,p.source_circle_id,p.target_circle_id,p.view_name,p.select_sql,
    p.created_by_email,p.created_by_token_id,p.created_at,
    (SELECT label FROM agent_tokens WHERE id=p.created_by_token_id) AS created_by_agent,
    s.slug AS source_slug,s.name AS source_name,s.schema_name AS source_schema,s.workspace_id AS source_workspace_id,
    t.slug AS target_slug,t.name AS target_name,t.schema_name AS target_schema,t.workspace_id AS target_workspace_id
   FROM circle_projections p
   JOIN circles s ON s.id=p.source_circle_id
   JOIN circles t ON t.id=p.target_circle_id`;

export function validateProjectionSql(sql: string) {
  // Guard with an empty alias map so NO cross-schema or catalog references can pass.
  const guarded = guardQuery(sql, new Map());
  // Views cannot take $1 parameters.
  check(!hasParameters(guarded), 400, 'Projection SQL cannot use $1 parameters; use literal values');
  return guarded;
}

async function lockProjectionCircles(q: Query, source: string, target: string, beforeArchive?: () => Promise<void>) {
  await q("SET LOCAL statement_timeout = '5000ms'");
  const ids = [source, target].sort();
  for (const id of ids) await lockSchema(q, id);
  if (beforeArchive) await beforeArchive();
  for (const id of ids) await lockActiveCircle(q, id);
  // Prevent deletion while allowing ordinary writes to advance their heads during view DDL.
  // FOR SHARE would conflict with a concurrent write's head move before we finish our DDL.
  const rows = await q('SELECT id FROM circles WHERE id IN ($1,$2) ORDER BY id FOR KEY SHARE', ids);
  check(rows.length === 2, 404, 'Circle not found');
  return ids;
}

async function projectionCommits(
  q: Query, p: Principal, ids: string[], view: string, source: string, target: string,
  action: 'published' | 'revoked', attribution?: string,
) {
  const commits = [];
  for (const circle_id of ids) {
    const { commit_id } = await recordMetaCommit(q, circle_id, p, {
      message: `Projection "${view}" ${action} from ${source} into ${target}`,
      tablesTouched: [view],
      // The audit description is visible in both circles. Keep the source query in projection metadata.
      sqlText: (action === 'published' ? 'CREATE VIEW ' : 'DROP VIEW ') + quote(view),
      attribution,
    });
    commits.push({ circle_id, commit_id, token_id: p.agent?.id ?? null, user_id: p.user.id });
  }
  return commits;
}

export async function createProjection(
  q: Query,
  source: Circle,
  target: Circle,
  p: Principal,
  viewName: string,
  selectSql: string,
  { description, attribution }: { description?: string; attribution?: string } = {},
) {
  assertNoSecrets(viewName, selectSql, description, p.agent?.label, attribution);
  check(source.id !== target.id, 400, 'Source and target circles must be different');
  check(source.workspace_id === target.workspace_id, 400, 'Projections stay inside one workspace');
  check(viewIdent.test(viewName) && isAllowedRelationName(viewName), 400, 'Invalid or reserved view_name');
  if (p.agent) {
    check(p.agent.scopes.includes('read') && reaches(p.agent, source), 403, 'Read access to source circle required');
    check(canWriteCircle(p.agent, target), 403, 'Write access to target circle required');
  }
  const guarded = validateProjectionSql(selectSql);

  const ordered = await lockProjectionCircles(q, source.id, target.id);

  const [lockedTarget] = await q<{ allow_agent_ddl: boolean; target_role: string | null; source_role: string | null }>(
    `SELECT c.allow_agent_ddl,
       (SELECT m.role FROM circle_members m JOIN workspace_members wm
          ON wm.workspace_id=c.workspace_id AND wm.user_id=m.user_id
        WHERE m.circle_id=c.id AND m.user_id=$2 FOR SHARE OF m,wm) AS target_role,
       (SELECT m.role FROM circle_members m JOIN workspace_members wm
          ON wm.workspace_id=c.workspace_id AND wm.user_id=m.user_id
        WHERE m.circle_id=$3 AND m.user_id=$2 FOR SHARE OF m,wm) AS source_role
     FROM circles c WHERE c.id=$1`,
    [target.id, p.user.id, source.id],
  );
  // Authentication holds a shared token lock, but expiry can pass during DDL lock waits.
  check(!p.agent || live(p.agent), 401, 'A live token is required to publish a projection');
  check(lockedTarget?.source_role, 404, 'Circle not found');
  check(lockedTarget.source_role === 'owner' || lockedTarget.source_role === 'editor', 403,
    'Owner or editor access on the source circle is required to publish a projection');
  check(lockedTarget.target_role === 'owner' || lockedTarget.target_role === 'editor', 403, 'Write access to target circle required');
  if (p.agent && !lockedTarget.allow_agent_ddl) {
    throw new Problem(
      403,
      'Schema changes are locked in the target circle (allow_agent_ddl is off). ' +
        'Its owner can enable allow_agent_ddl through the API (PATCH /api/circles/:slug) or create the projection directly.',
      { allow_agent_ddl: false },
    );
  }

  const dupProj = await q(
    'SELECT 1 FROM circle_projections WHERE target_circle_id=$1 AND view_name=$2',
    [target.id, viewName],
  );
  check(!dupProj.length, 409, `A projection named "${viewName}" already exists in ${target.slug}`);

  const [{ count }] = await q<{ count: number }>(
    'SELECT count(*)::int AS count FROM circle_projections WHERE target_circle_id=$1',
    [target.id],
  );
  check(count < 50, 400, 'Target circle already has the maximum of 50 active projections');

  const dupRel = await q(
    `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND c.relname=$2`,
    [target.schema_name, viewName],
  );
  check(!dupRel.length, 409, `A table or view named "${viewName}" already exists in ${target.slug}`);

  // CRITICAL SECURITY CHECK: prove under the unprivileged shared_context_sql_exec role,
  // scoped strictly to r_<source_schema> and app.read_ids = source.id, that select_sql only
  // touches objects readable by source_circle (never public.* or another circle).
  await q("SET LOCAL statement_timeout = '2000ms'");
  await q("SELECT set_config('app.read_ids',$1,true)", [source.id]);
  await q('SET LOCAL ROLE ' + quote(shared));
  await q('SET LOCAL search_path = ' + quote('r_' + source.schema_name));
  await q('EXPLAIN (COSTS OFF) ' + guarded);
  await q('RESET ROLE');
  await q("SELECT set_config('app.read_ids',$1,true)", ['']);
  // Keep a bounded write timeout armed through view creation and FOR NO KEY UPDATE commit finalization.
  await q("SET LOCAL statement_timeout = '5000ms'");

  // Create the security_barrier view owned by the runtime login, resolving unqualified
  // table/view references strictly against source.schema_name.
  await q('SET LOCAL search_path = ' + quote(source.schema_name));
  await q(
    `CREATE VIEW ${quote(target.schema_name)}.${quote(viewName)} WITH (security_barrier=true) AS ${guarded}`,
  );
  await q('SET LOCAL search_path = public');
  await validateViewDependencies(q, target.schema_name, viewName);
  if (description !== undefined)
    await q(`COMMENT ON VIEW ${quote(target.schema_name)}.${quote(viewName)} IS '${description.replaceAll("'", "''")}'`);

  // Grant SELECT to target's role (dedicated-role circles) and register the r_c_... barrier
  // view so multi-circle and shared-executor queries see it identically.
  if (!target.shared_executor) {
    await q(
      `GRANT SELECT ON ${quote(target.schema_name)}.${quote(viewName)} TO ${quote(target.role_name)}`,
    );
  }
  await q('SELECT public.sc_read_view($1,$2,$3)', [target.schema_name, viewName, target.id]);

  const [row] = await q<ProjectionRow>(
    `INSERT INTO circle_projections(source_circle_id,target_circle_id,view_name,select_sql,created_by_email,created_by_token_id)
     VALUES($1,$2,$3,$4,$5,$6)
     RETURNING id,source_circle_id,target_circle_id,view_name,select_sql,created_by_email,created_by_token_id,created_at`,
    [source.id, target.id, viewName, guarded, p.user.email, p.agent?.id ?? null],
  );
  const columns = await q<{ name: string; type: string }>(
    `SELECT a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type
     FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
     JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND c.relname=$2 AND a.attnum>0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [target.schema_name, viewName],
  );
  const warnings = hasSelectWildcard(guarded)
    ? ['Projection columns are frozen at creation time. New source columns will not appear in this view.']
    : [];
  await audit(q, p, source.workspace_id, 'projection.created', {
    circle: source.id, target: row.id, details: { target_circle_id: target.id },
  });
  const commits = await projectionCommits(q, p, ordered, viewName, source.slug, target.slug, 'published', attribution);
  return {
    commits,
    projection: {
      id: row.id,
      view_name: row.view_name,
      select_sql: row.select_sql,
      source_circle: { id: source.id, slug: source.slug, name: source.name },
      target_circle: { id: target.id, slug: target.slug, name: target.name },
      created_by_email: row.created_by_email,
      created_by_agent: p.agent?.label ?? null,
      created_at: new Date(row.created_at).toISOString(),
      columns,
      warnings,
      ...(description !== undefined ? { description } : {}),
    },
  };
}

export async function revokeProjection(q: Query, proj: ProjectionDetailRow, p: Principal, attribution?: string) {
  assertNoSecrets(p.agent?.label, attribution);
  const ordered = await lockProjectionCircles(q, proj.source_circle_id, proj.target_circle_id, async () => {
    const [existing] = await q('SELECT id FROM circle_projections WHERE id=$1', [proj.id]);
    check(existing, 404, 'Projection not found');
  });
  const [auth] = await q<{ source_role: string | null; target_role: string | null; source_admin: boolean; target_admin: boolean }>(
    `SELECT
       (SELECT m.role FROM circle_members m JOIN workspace_members wm
          ON wm.workspace_id=s.workspace_id AND wm.user_id=m.user_id
        WHERE m.circle_id=s.id AND m.user_id=$3) AS source_role,
       (SELECT m.role FROM circle_members m JOIN workspace_members wm
          ON wm.workspace_id=t.workspace_id AND wm.user_id=m.user_id
        WHERE m.circle_id=t.id AND m.user_id=$3) AS target_role,
       EXISTS (SELECT 1 FROM workspace_members wm
         WHERE wm.workspace_id=s.workspace_id AND wm.user_id=$3 AND wm.role IN ('owner','admin')) AS source_admin,
       EXISTS (SELECT 1 FROM workspace_members wm
         WHERE wm.workspace_id=t.workspace_id AND wm.user_id=$3 AND wm.role IN ('owner','admin')) AS target_admin
     FROM circles s, circles t WHERE s.id=$1 AND t.id=$2`,
    [proj.source_circle_id, proj.target_circle_id, p.user.id],
  );
  if (p.agent) {
    const canRevoke = (
      (auth?.source_role === 'owner' && canWriteCircle(p.agent, { id: proj.source_circle_id, workspace_id: proj.source_workspace_id })) ||
      (auth?.target_role === 'owner' && canWriteCircle(p.agent, { id: proj.target_circle_id, workspace_id: proj.target_workspace_id }))
    );
    check(canRevoke, 403, 'Owner write access to source or target circle required');
  } else {
    check(
      auth?.source_role === 'owner' || auth?.source_admin || auth?.target_role === 'owner' || auth?.target_admin,
      403,
      'Circle owner or workspace admin required',
    );
  }
  await protectProjectionSource(q, proj.target_schema, proj.view_name);
  await q(`DROP VIEW IF EXISTS ${quote('r_' + proj.target_schema)}.${quote(proj.view_name)} CASCADE`);
  await q(`DROP VIEW IF EXISTS ${quote(proj.target_schema)}.${quote(proj.view_name)} CASCADE`);
  await q('DELETE FROM circle_projections WHERE id=$1', [proj.id]);
  await audit(q, p, proj.source_workspace_id, 'projection.revoked', {
    circle: proj.source_circle_id, target: proj.id, details: { target_circle_id: proj.target_circle_id },
  });
  return projectionCommits(q, p, ordered, proj.view_name, proj.source_slug, proj.target_slug, 'revoked', attribution);
}

export function formatProjection(
  row: ProjectionDetailRow,
  opts: {
    perspectiveCircleId?: string;
    canSeeSource: boolean;
    canReadSource: boolean;
    canSeeTarget: boolean;
    canRevoke: boolean;
  },
) {
  const direction = opts.perspectiveCircleId
    ? row.source_circle_id === opts.perspectiveCircleId
      ? ('outgoing' as const)
      : ('incoming' as const)
    : undefined;
  return {
    id: row.id,
    view_name: row.view_name,
    ...(direction ? { direction } : {}),
    source_circle: opts.canSeeSource
      ? { id: row.source_circle_id, slug: row.source_slug, name: row.source_name }
      : { id: null, slug: null, name: 'Another circle' },
    target_circle: opts.canSeeTarget
      ? { id: row.target_circle_id, slug: row.target_slug, name: row.target_name }
      : { id: null, slug: null, name: 'Another circle' },
    select_sql: opts.canReadSource ? row.select_sql : null,
    created_by_email: row.created_by_email,
    created_by_agent: row.created_by_agent,
    created_at: new Date(row.created_at).toISOString(),
    can_revoke: opts.canRevoke,
  };
}


export function boundProjections<T extends ReturnType<typeof formatProjection>>(
  rows: T[], metadata: Record<string, unknown> = {},
) {
  let clipped = false;
  const budget = LIST_BYTES - jsonBytes({ ...metadata, projections: [], truncated: true });
  const { kept, truncated } = takeWithin(rows.map((row) => {
    const sql = row.select_sql === null ? null : clipText(row.select_sql, 4096);
    clipped ||= sql !== row.select_sql;
    return { ...row, select_sql: sql };
  }), budget);
  if (rows.length && !kept.length) {
    // Historical metadata can contain large names. Preserve the projection identity.
    const { id, view_name } = rows[0];
    return { ...metadata, projections: [{ id, view_name }], truncated: true };
  }
  return { ...metadata, projections: kept, ...(truncated || clipped ? { truncated: true } : {}) };
}
