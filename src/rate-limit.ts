import type { Ctx } from './auth.ts';
import { hash } from './crypto.ts';
import type { HeadCacheNamespace } from './head-cache.ts';
import { circleAliases, matchesCircle, savepoint, workspaceAliases, workspaceSlugs, type Query, type Token } from './model.ts';
import { rateLimits, type PlanId, type RateLimit } from './plans.ts';

export type RateGrant = Pick<Token, 'workspace_id' | 'allowed_circle_ids'>;
export type RateRoute = {
  workspace_id: string; workspace_slug: string; workspace_aliases?: string[]; plan: PlanId;
  id?: string; slug?: string; aliases?: string[];
};

// Routing hints only. Never use these to authenticate or grant access.
export async function rateRoutes(q: Query, grant: RateGrant | string) {
  return savepoint(q, 'rate_routes', async () => {
    const fields = `w.id AS workspace_id,w.slug AS workspace_slug,${workspaceAliases('w')},
      CASE WHEN w.plan_source='comp' AND w.plan IN ('free','pro') THEN 'scale' ELSE w.plan END AS plan`;
    if (typeof grant === 'string')
      return q<RateRoute>(`SELECT ${fields},c.id,c.slug,${circleAliases('c')} FROM workspace_members m
        JOIN workspaces w ON w.id=m.workspace_id LEFT JOIN circles c ON c.workspace_id=w.id
        WHERE m.user_id=$1 ORDER BY m.created_at,w.id,c.slug`, [grant]);
    if (grant.workspace_id)
      return q<RateRoute>(`SELECT ${fields} FROM workspaces w WHERE w.id=$1`, [grant.workspace_id]);
    return q<RateRoute>(`SELECT ${fields},c.id,c.slug,${circleAliases('c')} FROM circles c JOIN workspaces w ON w.id=c.workspace_id
      WHERE c.id=ANY($1::uuid[]) ORDER BY c.slug,w.slug`, [grant.allowed_circle_ids]);
  }).catch(() => []);
}

function limit(plan: PlanId, overrides?: string): RateLimit {
  if (overrides) {
    try {
      const value = JSON.parse(overrides)?.[plan];
      if (Number.isSafeInteger(value?.rpm) && value.rpm > 0 && Number.isSafeInteger(value.burst) && value.burst > 0)
        return { rpm: value.rpm, burst: value.burst };
    } catch { /* Invalid configuration keeps the plan defaults. */ }
  }
  return rateLimits[plan];
}

async function target(c: Ctx, routes: RateRoute[]) {
  if (routes.length < 2) return routes[0];
  const match = /^\/api\/(circles|workspaces)\/([^/]+)/.exec(c.req.path);
  let key = match ? decodeURIComponent(match[2]) : c.req.query('circle');
  if (match?.[1] === 'workspaces') return routes.find(r => workspaceSlugs(r).includes(key!)) ?? routes[0];
  if (!match && c.req.method === 'POST') {
    const body = await c.req.json().catch(() => undefined);
    const args = c.req.path === '/mcp' ? body?.params?.arguments : body;
    key = args?.circle ?? args?.circle_id ?? args?.circles?.[0];
  }
  return (key && routes.find(r => matchesCircle(r, key!))) || routes[0];
}

export async function rateAdmission(c: Ctx, ns: HeadCacheNamespace, credential: string, session: boolean) {
  try {
    const stub = ns.getByName((session ? 'session:' : 'auth:') + await hash(credential));
    let routes: RateRoute[];
    if (session) routes = await stub.getRateRoutes();
    else {
      const cached = await stub.getAuthAndRateRoutes();
      routes = cached.routes;
      // preparePoll reuses this read instead of calling the same object again.
      c.set('cachedAuth', { stub, auth: cached.auth });
    }
    const charge = async (rows: RateRoute[]) => {
      const route = await target(c, rows);
      if (!route) return 0;
      return ns.getByName('workspace:' + route.workspace_id).takeRequest(limit(route.plan, c.env.RATE_LIMITS_JSON));
    };
    if (!routes.length) {
      // Existing opaque credentials can predate rollout. Admit the cold request,
      // then account for it and learn the route from live authentication. Never
      // turn a request that already ran SQL into a rate rejection.
      c.set('primeRate', async (q, grant) => {
        if (session !== (typeof grant === 'string')) return;
        c.set('primeRate', undefined);
        const rows = await rateRoutes(q, grant);
        if (!rows.length) return;
        try {
          await stub.setRateRoutes(rows);
          await charge(rows);
        } catch { console.warn('Rate limit routing unavailable'); }
      });
      return;
    }
    const seconds = await charge(routes);
    if (!seconds) return;
    c.header('Retry-After', String(seconds));
    const data = { code: 'rate_limited', retry_after_seconds: seconds };
    const message = 'Workspace rate limit reached. Retry after ' + seconds + ' seconds.';
    if (c.req.path !== '/mcp') return c.json({ error: message, ...data }, 429);
    const body = await c.req.json().catch(() => undefined);
    const id = typeof body?.id === 'number' || typeof body?.id === 'string' ? body.id : null;
    return c.json({ jsonrpc: '2.0', id, error: { code: -32029, message, data } }, 429);
  } catch {
    console.warn('Rate limit unavailable');
  }
}
