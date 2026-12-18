import type { Hono } from 'hono';
import { z } from 'zod';
import { human, issue, type Bindings, type Ctx } from './auth.ts';
import { context, type Hub } from './context.ts';
import {
  circleInput,
  create,
  expected,
  finalize,
  id,
  patch,
  revert,
  search,
  slug,
  tokenInput,
  type Store,
  type Principal,
} from './model.ts';
import { upload } from './s3.ts';

type Operation = (c: Ctx, hub: Hub, db: Store, p: Principal) => Promise<unknown>;
function route(fn: Operation, status: 200 | 201 = 200) {
  return async (c: Ctx) => {
    const result = await c.var.db.transaction(async (db) => {
      const p = await human(c, db);
      return fn(c, await context(db, p, c.var.s3), db, p);
    });
    return c.json(result, status);
  };
}
const itemId = (c: Ctx) => id.parse(c.req.param('id'));
const circle = (c: Ctx) => ({ circle_slug: slug.parse(c.req.param('slug')) });
const bool = z.enum(['true', 'false']).transform((s) => s === 'true');
export function api(app: Hono<Bindings>) {
  app.get(
    '/api/me',
    route(async (_, h, db, p) => ({
      user: p.user,
      circles: h.circles,
      memberships: h.circles.map((c) => ({ circle_id: c.id, role: c.role })),
    })),
  );
  app.get(
    '/api/circles',
    route(async (_, h) => ({ circles: h.circles })),
  );
  app.post(
    '/api/circles',
    route(async (c, h, db, p) => {
      const circle = {
        ...circleInput.parse(await c.req.json()),
        id: crypto.randomUUID(),
        role: 'owner' as const,
      };
      await db.createCircle(p.user.id, circle);
      await h.audit(circle.id, 'create_circle', circle.id);
      return { circle };
    }, 201),
  );
  app.get(
    '/api/circles/:slug/items',
    route(async (c, h) => {
      const q = c.req.query();
      return h.search(
        search.parse({
          ...circle(c),
          query: q.query ?? q.q,
          kind: q.kind,
          tags: c.req.queries('tag') ?? q.tags?.split(','),
          since: q.since,
          pinned: bool.optional().parse(q.pinned),
          include_archived: bool.optional().parse(q.include_archived),
          json_filters: q.json_filters ? JSON.parse(q.json_filters) : undefined,
          limit: q.limit ? Number(q.limit) : undefined,
          cursor: q.cursor,
        }),
      );
    }),
  );
  app.post(
    '/api/circles/:slug/items',
    route(
      async (c, h) => ({
        item: await h.add(h.select(circle(c), true), create.parse(await c.req.json())),
      }),
      201,
    ),
  );
  app.get(
    '/api/items/:id',
    route(async (c, h) => ({ item: (await h.get([itemId(c)])).items[0] })),
  );
  app.patch(
    '/api/items/:id',
    route(async (c, h) => ({
      item: await h.change(itemId(c), patch.parse(await c.req.json()), 'patch'),
    })),
  );
  app.post(
    '/api/items/:id/archive',
    route(async (c, h) => ({
      item: await h.change(itemId(c), expected.parse(await c.req.json()), 'archive'),
    })),
  );
  app.get(
    '/api/items/:id/revisions',
    route(async (c, h) => ({ revisions: await h.revisions(itemId(c)) })),
  );
  app.post(
    '/api/items/:id/revert',
    route(async (c, h) => {
      const { expected_version, version } = revert.parse(await c.req.json());
      return { item: await h.change(itemId(c), { expected_version }, 'revert', version) };
    }),
  );
  app.post(
    '/api/circles/:slug/files/upload-url',
    route(
      async (c, h) =>
        h.files({ action: 'request_upload', ...circle(c), ...upload.parse(await c.req.json()) }),
      201,
    ),
  );
  app.post(
    '/api/files/:id/finalize',
    route(async (c, h) =>
      h.files({ action: 'finalize_upload', file_id: itemId(c), ...finalize.parse(await c.req.json()) }),
    ),
  );
  app.get(
    '/api/files/:id/url',
    route(async (c, h) => h.files({ action: 'get_download_url', file_id: itemId(c) })),
  );
  app.get(
    '/api/tokens',
    route(async (_, h, db, p) => ({ tokens: await db.tokens(p.user.id) })),
  );
  app.post(
    '/api/tokens',
    route(async (c, h, db, p) => issue(db, p, tokenInput.parse(await c.req.json())), 201),
  );
  app.delete(
    '/api/tokens/:id',
    route(async (c, h, db, p) => {
      await db.revoke(p.user.id, itemId(c));
      return { ok: true };
    }),
  );
  app.get(
    '/api/circles/:slug/activity',
    route(async (c, h, db) => ({ activity: await db.activity(h.select(circle(c)).id) })),
  );
}
