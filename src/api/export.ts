import type { Hono } from 'hono';
import { bearer, human, type Bindings, type Ctx } from '../auth.ts';
import { jsonBytes } from '../bounds.ts';
import { scheduleUsage } from '../usage.ts';
import { searchCircles, visibleTables } from '../search.ts';
import { withViewRepair } from '../schema-refactor.ts';
import { exportRows, read } from '../engine.ts';
import * as z from 'zod';
import { circleKey, reaches, resolveCircle, savepoint, check, type Store, type Principal } from '../model.ts';
import { route } from './routes.ts';
import { memberCircle } from './access.ts';

const exportBudgetMs = 30_000;
const searchQuery = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).default(25),
});
// A safe filename component for Content-Disposition, kept to characters browsers accept without quoting.
function sanitizeForFilename(value: string) {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'circle';
}
async function buildExport(db: Store, p: Principal, member: Parameters<typeof read>[2][0]) {
  const tables = await visibleTables(db, member.schema_name);
  const metadata = {
    format: 'shared-context-export/v1', exported_at: new Date().toISOString(),
    workspace: member.workspace_slug, circle: member.slug, head: Number(member.head),
    allow_agent_ddl: !!member.allow_agent_ddl,
  };
  // Include authentication and discovery. Reserve a final 2s statement plus session cleanup.
  const deadline = db.deadline - 3_000;
  let remaining = 16 * 1024 * 1024 - jsonBytes({ ...metadata, truncated: false, tables: {} });
  const parts: BlobPart[] = [];
  let truncated = false;
  for (const table of tables) {
    const columns = table.columns.map(col => col.name);
    const keys = table.columns.filter(col => col.pk != null).sort((a, b) => a.pk! - b.pk!).map(col => col.name);
    const prefix = (parts.length ? ',' : '') + JSON.stringify(table.name) + ':{"columns":' + JSON.stringify(columns) + ',"rows":[';
    const overhead = new TextEncoder().encode(prefix + '],"truncated":false}').length;
    if (remaining < overhead || Date.now() >= deadline) { truncated = true; break; }
    try {
      const result = await savepoint(db.query, 'sc_export_table', () =>
        exportRows(db.query, p, member, table.name, columns, keys, remaining - overhead, deadline));
      parts.push(prefix, ...result.pages, '],"truncated":' + result.truncated + '}');
      remaining -= overhead + result.bytes - Number(result.truncated);
      truncated ||= result.truncated;
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
      if (!/^(?:42|2B|22)/.test(code) && code !== '57014') throw error;
      truncated = true;
      const failed = prefix + '],"truncated":true,"error":"read_failed"}';
      remaining -= new TextEncoder().encode(failed).length;
      if (remaining < 0) break;
      parts.push(failed);
    }
  }
  const header = JSON.stringify({ ...metadata, truncated }).slice(0, -1);
  return new Blob([header + ',"tables":{', ...parts, '}}']).stream();
}
function exportHeaders(c: Ctx, info: { workspace_slug: string; slug: string; head: number | string }) {
  c.header('Content-Type', 'application/json; charset=utf-8');
  c.header('Content-Disposition',
    'attachment; filename="' + sanitizeForFilename(info.workspace_slug) + '-' +
    sanitizeForFilename(info.slug) + '-head-' + Number(info.head) + '.json"');
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
}

export function searchAndExportRoutes(app: Hono<Bindings>) {
  app.get('/api/circles/:slug/search', route(async (c, db, p) => {
    const member = await memberCircle(c, db, p);
    const { q, limit } = searchQuery.parse(c.req.query());
    return searchCircles(db, p, [member], q, limit);
  }, 200, true));

  // Bulk, read-only snapshot of visible user tables with a strict size budget and sanitized
  // filename. Available to any agent token or human with circle read access.
  app.get('/api/circles/:slug/export', async (c) => {
    const useToken = /^Bearer /i.test(c.req.header('authorization') ?? '');
    const { payload, member, principal } = await withViewRepair(c.var.db, async (db) => {
      const p = useToken ? await bearer(c, db) : await human(c, db);
      const slugKey = circleKey.parse(c.req.param('slug'));
      let member;
      if (useToken) {
        // Enforce the token's read scope BEFORE resolving a circle, so a write-only token can
        // never export any circle — not its own, not a sibling.
        check(p.agent!.scopes.includes('read'), 403, 'Read scope required');
        const memberships = await db.memberships(p, true);
        // Only the circles the token actually reaches are candidates. A cross-circle or
        // cross-workspace handle matched to a membership outside that set falls through
        // resolveCircle's scope diagnostic to a 403 token_not_scoped (same-workspace) or a 404
        // (cross-workspace), matching every other agent route.
        const reachable = memberships.filter((m) => reaches(p.agent!, m));
        member = resolveCircle(reachable, slugKey, { agent: p.agent!, memberships });
        c.var.usage.workspace_id = member.workspace_id;
        c.var.usage.circle_id = member.id;
      } else {
        member = await memberCircle(c, db, p, slugKey);
      }
      const payload = await buildExport(db, p, member);
      return { payload, member, principal: p };
    }, { readOnly: true, repeatableRead: true, deadlineMs: exportBudgetMs });
    scheduleUsage(c, principal);
    exportHeaders(c, member);
    return c.body(payload);
  });
}
