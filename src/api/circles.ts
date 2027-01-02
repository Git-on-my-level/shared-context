import { audit } from '../audit.ts';
import { circleChanged } from '../head-cache.ts';
import type { Hono } from 'hono';
import { agentBearer, hasSessionCookie, human, type Bindings, type Ctx } from '../auth.ts';
import { discoverCircles, visible } from '../context.ts';
import { primaryWorkspace, workspace, workspaces } from '../workspaces.ts';
import { scheduleUsage } from '../usage.ts';
import { gone } from '../s3.ts';
import { deleteArchivedCircle, provisionCircle } from '../circles.ts';
import { templateList, templateName, templateSeed, templates } from '../templates.ts';
import * as z from 'zod';
import { discover, circleInput, resolveCircle, check, found, slug, type Store, type Principal } from '../model.ts';
import { route, scoped, viaToken, either, scope } from './routes.ts';
import { circle } from './access.ts';

// Administrative visibility is deliberately separate from token and data authorization.
async function listCircles(db: Store, p: Principal, workspaceId?: string, includeArchived = false, fullDescription = false) {
  const direct = (await db.memberships(p, includeArchived)).filter(c => !workspaceId || c.workspace_id === workspaceId);
  const managed = await db.query<{id: string; slug: string; workspace_slug: string; name: string; archived_at: Date | null; allow_agent_ddl: boolean}>(
    `SELECT c.id,c.slug,c.name,c.allow_agent_ddl,c.archived_at,w.slug AS workspace_slug FROM circles c
      JOIN workspaces w ON w.id=c.workspace_id
      JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=$1 AND m.role IN ('owner','admin')
      WHERE ($2::uuid IS NULL OR w.id=$2) AND ($3 OR c.archived_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM circle_members WHERE circle_id=c.id AND user_id=$1)`,
    [p.user.id, workspaceId ?? null, includeArchived],
  );
  return [
    ...direct.map(c => visible(fullDescription ? c : { ...c, description: Array.from(c.description).slice(0, 200).join('') })),
    ...managed.map(c => ({ ...c, allow_agent_ddl: !!c.allow_agent_ddl, role: null, permissions: { read: false, write: false } })),
  ].sort((a, b) => a.slug.localeCompare(b.slug));
}

async function createCircle(c: Ctx, db: Store, p: Principal) {
  const input = circleInput
    .extend({
      workspace_slug: slug.optional(),
      template: templateName.default('starter'),
      allow_agent_ddl: z.boolean().optional(),
    })
    .parse(await c.req.json());
  const template = templates[input.template];
  const key = c.req.param('slug');
  let target = key ?? input.workspace_slug;
  if (!target) {
    const memberships = await workspaces(db, p.user);
    check(memberships.length <= 1, 400, 'Choose a workspace with workspace_slug or POST /api/workspaces/:slug/circles');
    target = memberships[0]?.slug ?? (await primaryWorkspace(db, p.user)).slug;
  }
  const w = await workspace(db, p.user, slug.parse(target));
  check(!key || !input.workspace_slug || (await workspaces(db, p.user, input.workspace_slug))[0]?.id === w.id,
    400, 'Workspace mismatch');
  const seeds = [templateSeed(template)];
  const created = await provisionCircle(db, p, w.id, {
    ...input, description: input.description || template.description,
    allow_agent_ddl: input.allow_agent_ddl ?? template.allow_agent_ddl,
  }, seeds);
  c.var.usage.workspace_id = w.id;
  c.var.usage.circle_id = created.id;
  return { circle: visible(created), template: template.name };
}

export function circleRoutes(app: Hono<Bindings>) {
  app.get(scope + '/circles', scoped(async (c, db, p, w) =>
    ({ circles: await listCircles(db, p, w.id, c.req.query('include_archived') === 'true') }), false));
  app.post(scope + '/circles', route(createCircle, 201));
  function discoverRequest(c: Ctx) {
    const offset = c.req.query('tables_offset');
    return discover.parse({
      circle: c.req.query('circle'),
      detail: c.req.query('detail'),
      include_archived: c.req.query('include_archived') === 'true',
      tables: c.req.queries('tables')?.flatMap(value => value.split(',')),
      tables_offset: offset === undefined ? undefined : Number(offset),
    });
  }
  app.get('/api/discover', either(viaToken((hub, c) => {
    const { circle, detail, include_archived, tables, tables_offset } = discoverRequest(c);
    return hub.discover(circle, detail, include_archived, tables, tables_offset);
  }), route(async (c, db, p) => {
    const { circle, detail, include_archived, tables, tables_offset } = discoverRequest(c);
    const accessible = await db.memberships(p, !!circle || include_archived);
    const selected = circle ? [resolveCircle(accessible, circle)] : accessible;
    return discoverCircles(db.query, selected, undefined, circle, detail, tables, tables_offset, accessible);
  })));

  const me = route(async (c, db, p) => ({ user: p.user, circles: await listCircles(db, p, undefined, c.req.query('include_archived') === 'true') }));
  app.get('/api/me', (c) => {
    if (hasSessionCookie(c) || !agentBearer(c)) return me(c);
    return viaToken((hub) => hub.me())(c);
  });
  app.get('/api/circles', route(async (c, db, p) => ({ circles: await listCircles(db, p, undefined, c.req.query('include_archived') === 'true') })));
  app.get('/api/circles/:slug', route(async (c, db, p) => {
    const { id } = await circle(c, db, p, false);
    return { circle: found((await listCircles(db, p, undefined, true, true)).find(entry => entry.id === id)) };
  }));
  app.post('/api/circles', route(createCircle, 201));
  const circleTemplates = async () => ({ templates: templateList() });
  app.get('/api/circle-templates', either(viaToken(circleTemplates), route(circleTemplates)));
  app.delete('/api/circles/:slug', async c => {
    const { p, files, id } = await c.var.db.transaction(async db => {
      const p = await human(c, db);
      const target = await circle(c, db, p, true, true);
      return { p, files: await deleteArchivedCircle(db, p, target), id: target.id };
    });
    scheduleUsage(c, p);
    // No Hyperdrive connection or database locks during object-store I/O.
    let failed = 0;
    for (let i = 0; i < files.length; i += 6) {
      await Promise.all(files.slice(i, i + 6).map(async ({ s3_key }) => {
        if (!s3_key.startsWith('circles/' + id + '/') || !await c.var.s3.delete(s3_key).then(gone, () => false)) failed++;
      }));
    }
    return c.json({ deleted: true, circle_id: id, object_deletes_failed: failed });
  });
  for (const action of ['archive', 'unarchive']) {
    app.post('/api/circles/:slug/' + action, route(async (c, db, p) => {
      const { id, workspace_id } = await circle(c, db, p, true, true);
      circleChanged(db.query, workspace_id, id);
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_archive:' + id]);
      await db.query(
        'UPDATE circles SET archived_at=CASE WHEN $2 THEN coalesce(archived_at,now()) ELSE NULL END WHERE id=$1',
        [id, action === 'archive'],
      );
      await audit(db.query, p, workspace_id, action === 'archive' ? 'circle.archived' : 'circle.unarchived', { circle: id });
      return { circle: found((await listCircles(db, p, undefined, true, true)).find((entry) => entry.id === id)) };
    }));
  }
  const patch = circleInput.omit({ slug: true }).partial().extend({ allow_agent_ddl: z.boolean().optional() });
  app.patch(
    '/api/circles/:slug',
    route(async (c, db, p) => {
      const { id, workspace_id } = await circle(c, db, p);
      const input = patch.parse(await c.req.json());
      check(input.name || input.description !== undefined || input.allow_agent_ddl !== undefined,
        400, 'Supply a name, description or allow_agent_ddl');
      await db.query(
        `UPDATE circles SET name=coalesce($1,name),description=coalesce($2,description),
          allow_agent_ddl=coalesce($4,allow_agent_ddl) WHERE id=$3`,
        [input.name ?? null, input.description ?? null, id, input.allow_agent_ddl ?? null],
      );
      const fields = Object.keys(input).filter(key => key !== 'allow_agent_ddl');
      if (fields.length) await audit(db.query, p, workspace_id, 'circle.updated', { circle: id, details: { fields } });
      if (input.allow_agent_ddl !== undefined)
        await audit(db.query, p, workspace_id, 'circle.ddl_changed', { circle: id, details: { allow_agent_ddl: input.allow_agent_ddl } });
      return { circle: found((await listCircles(db, p, undefined, false, true)).find(x => x.id === id)) };
    }),
  );
}
