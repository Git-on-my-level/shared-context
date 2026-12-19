import type { Hono } from 'hono';
import { human, issue, type Bindings, type Ctx } from './auth.ts';
import { visible } from './context.ts';
import {
  circleInput,
  check,
  email,
  found,
  id,
  membership,
  slug,
  tokenInput,
  type Store,
  type Principal,
} from './model.ts';

type Operation = (c: Ctx, db: Store, p: Principal) => Promise<unknown>;
function route(fn: Operation, status: 200 | 201 = 200) {
  return async (c: Ctx) => {
    const result = await c.var.db.transaction(async (db) => fn(c, db, await human(c, db)));
    return c.json(result, status);
  };
}
async function circle(c: Ctx, db: Store, p: Principal, manage = true) {
  const key = slug.parse(c.req.param('slug'));
  if (manage) await db.query('SELECT id FROM circles WHERE slug=$1 FOR UPDATE', [key]);
  const row = found((await db.memberships(p)).find((x) => x.slug === key));
  check(!manage || row.role === 'owner', 403, 'Only owners can manage this circle');
  return row;
}
const details = (db: Store, p: Principal, target: string) =>
  db.memberships(p).then((rows) => visible(found(rows.find((c) => c.id === target))));
const memberFields = 'email,user_id,role,created_at';
export function api(app: Hono<Bindings>) {
  app.get(
    '/api/me',
    route(async (_, db, p) => ({
      user: p.user,
      circles: (await db.memberships(p)).map((c) => visible(c)),
    })),
  );
  app.get(
    '/api/circles',
    route(async (_, db, p) => ({ circles: (await db.memberships(p)).map((c) => visible(c)) })),
  );
  app.post(
    '/api/circles',
    route(async (c, db, p) => {
      const input = circleInput.parse(await c.req.json());
      const cid = crypto.randomUUID();
      const key =
        input.slug ??
        slug.parse(
          input.name
            .normalize('NFKD')
            .replace(/\p{M}/gu, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .replace(/^(?=[0-9])/, 'c-')
            .slice(0, 63)
            .replace(/-$/, '') || 'circle-' + cid.slice(0, 8),
        );
      const schema = 'c_' + cid.replaceAll('-', '').slice(0, 12);
      const role = 'role_' + schema;
      await db.query(
        `INSERT INTO circles(id,slug,name,description,schema_name,role_name,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [cid, key, input.name, input.description ?? '', schema, role, p.user.id],
      );
      await db.query(
        "INSERT INTO circle_members(circle_id,email,user_id,role,invited_by) VALUES($1,$2,$3,'owner',$3)",
        [cid, p.user.email, p.user.id],
      );
      await db.query('SELECT public.sc_provision_circle($1,$2,$3)', [cid, schema, role]);
      return { circle: await details(db, p, cid) };
    }, 201),
  );
  const patch = circleInput.omit({ slug: true }).partial();
  app.patch(
    '/api/circles/:slug',
    route(async (c, db, p) => {
      const { id } = await circle(c, db, p);
      const input = patch.parse(await c.req.json());
      check(input.name || input.description !== undefined, 400, 'Supply a name or description');
      await db.query(
        'UPDATE circles SET name=coalesce($1,name),description=coalesce($2,description) WHERE id=$3',
        [input.name ?? null, input.description ?? null, id],
      );
      return { circle: await details(db, p, id) };
    }),
  );
  const path = '/api/circles/:slug/members';
  app.get(
    path,
    route(async (c, db, p) => {
      const { id } = await circle(c, db, p, false);
      return {
        members: await db.query(
          `SELECT ${memberFields} FROM circle_members WHERE circle_id=$1 ORDER BY email`,
          [id],
        ),
      };
    }),
  );
  app.post(
    path,
    route(async (c, db, p) => {
      const { id } = await circle(c, db, p);
      const input = membership.parse(await c.req.json());
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.email]);
      const [member] = await db.query(
        `INSERT INTO circle_members(circle_id,email,user_id,role,invited_by)
      VALUES($1,$2,(SELECT id FROM users WHERE email=$2),$3,$4) RETURNING ${memberFields}`,
        [id, input.email, input.role, p.user.id],
      );
      return { member };
    }, 201),
  );
  app.on(
    ['PATCH', 'DELETE'],
    path + '/:email',
    route(async (c, db, p) => {
      const { id } = await circle(c, db, p);
      const who = email.parse(c.req.param('email'));
      const remove = c.req.method === 'DELETE';
      const [member] = remove
        ? await db.query(
            `DELETE FROM circle_members WHERE circle_id=$1 AND email=$2 RETURNING ${memberFields}`,
            [id, who],
          )
        : await db.query(
            `UPDATE circle_members SET role=$3 WHERE circle_id=$1 AND email=$2 RETURNING ${memberFields}`,
            [id, who, membership.pick({ role: true }).parse(await c.req.json()).role],
          );
      found(member);
      check(
        (
          await db.query(
            "SELECT 1 FROM circle_members WHERE circle_id=$1 AND role='owner' AND user_id IS NOT NULL",
            [id],
          )
        ).length,
        409,
        'Keep at least one signed-in owner',
      );
      return remove ? { ok: true } : { member };
    }),
  );
  app.get(
    '/api/tokens',
    route(async (_, db, p) => ({ tokens: await db.tokens(p.user.id) })),
  );
  app.post(
    '/api/tokens',
    route(async (c, db, p) => issue(db, p, tokenInput.parse(await c.req.json())), 201),
  );
  app.delete(
    '/api/tokens/:id',
    route(async (c, db, p) => {
      await db.revoke(p.user.id, id.parse(c.req.param('id')));
      return { ok: true };
    }),
  );
}
