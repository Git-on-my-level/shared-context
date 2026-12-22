import { check, Problem, type Circle, type Principal, type Query } from './model.ts';
import { guardQuery } from './sql-guard.ts';
import { lockSchema } from './engine.ts';

const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const shared = 'shared_context_sql_exec';
const viewIdent = /^[a-z][a-z0-9_]{0,62}$/;

export type ProjectionRow = {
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
  source_slug: string;
  source_name: string;
  source_schema: string;
  source_workspace_id: string;
  target_slug: string;
  target_name: string;
  target_schema: string;
  target_workspace_id: string;
};

export function validateProjectionSql(sql: string) {
  // Guard with an empty alias map so NO cross-schema or catalog references can pass.
  const guarded = guardQuery(sql, new Map());
  // Views cannot take $1 parameters; strip single-quoted literals before checking.
  const unquoted = guarded.replace(/'(?:''|[^'])*'/g, "''");
  check(!/\$\d+\b/.test(unquoted), 400, 'Projection SQL cannot use $1 parameters; use literal values');
  return guarded;
}

export async function createProjection(
  q: Query,
  source: Circle,
  target: Circle,
  p: Principal,
  viewName: string,
  selectSql: string,
) {
  check(source.id !== target.id, 400, 'Source and target circles must be different');
  check(viewIdent.test(viewName) && viewName !== '_commits', 400, 'Invalid view_name');
  const guarded = validateProjectionSql(selectSql);

  // Lock both circles in deterministic order to avoid deadlocks with concurrent DDL/membership ops.
  const ordered = [source.id, target.id].sort();
  // Also wait for in-flight schema commits in either circle, which rebuild the same read views.
  for (const id of ordered) await lockSchema(q, id);
  await q('SELECT id FROM circles WHERE id IN ($1,$2) ORDER BY id FOR SHARE', ordered);

  const [lockedTarget] = await q<{ allow_agent_ddl: boolean }>(
    'SELECT allow_agent_ddl FROM circles WHERE id=$1',
    [target.id],
  );
  if (p.agent && lockedTarget && !lockedTarget.allow_agent_ddl) {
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

  // Create the security_barrier view owned by the runtime login, resolving unqualified
  // table/view references strictly against source.schema_name.
  await q('SET LOCAL search_path = ' + quote(source.schema_name));
  await q(
    `CREATE VIEW ${quote(target.schema_name)}.${quote(viewName)} WITH (security_barrier=true) AS ${guarded}`,
  );
  await q('SET LOCAL search_path = public');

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
  return {
    id: row.id,
    view_name: row.view_name,
    select_sql: row.select_sql,
    source_circle: { id: source.id, slug: source.slug, name: source.name },
    target_circle: { id: target.id, slug: target.slug, name: target.name },
    created_by_email: row.created_by_email,
    created_at: new Date(row.created_at).toISOString(),
  };
}

export async function revokeProjection(
  q: Query,
  proj: { id: string; target_schema: string; view_name: string },
) {
  await q(`DROP VIEW IF EXISTS ${quote('r_' + proj.target_schema)}.${quote(proj.view_name)} CASCADE`);
  await q(`DROP VIEW IF EXISTS ${quote(proj.target_schema)}.${quote(proj.view_name)} CASCADE`);
  await q('DELETE FROM circle_projections WHERE id=$1', [proj.id]);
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
    created_at: new Date(row.created_at).toISOString(),
    can_revoke: opts.canRevoke,
  };
}
