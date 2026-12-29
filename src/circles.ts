import { circleChanged, membershipChanged } from './head-cache.ts';
import { write } from './engine.ts';
import { found, type Principal, type Store } from './model.ts';
import { freeSlug, makeSlug } from './workspaces.ts';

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
  await db.query(
    "INSERT INTO circle_members(circle_id,email,user_id,role,invited_by) VALUES($1,$2,$3,'owner',$3)",
    [id, p.user.email, p.user.id],
  );
  await db.query('SELECT public.sc_provision_circle($1,$2,$3)', [id, schema, role]);
  circleChanged(db.query, workspaceId);
  membershipChanged(db.query, p.user.id);
  const circle = found((await db.memberships(p)).find(c => c.id === id));
  for (const seed of seeds) {
    const result = await write(db.query, circle, p, { ...seed, expected_head: circle.head_commit_id });
    circle.head_commit_id = result.commit_id ?? circle.head_commit_id;
  }
  return circle;
}
