import { rateAdmission } from './rate-limit.ts';
import { cacheTransactions } from './head-cache.ts';
import { cachedPrincipal, preparePoll } from './poll.ts';
import { Hono } from 'hono';
import { getMimeType } from 'hono/utils/mime';
import { bodyLimit } from 'hono/body-limit';
import * as z from 'zod';
import { billingWebhook, isBillingEnabled, webhookPath } from './billing.ts';
import { api } from './api.ts';
import { agentBearer, auth, bearer, hasSessionCookie, sessionCookie, type Bindings, type Env } from './auth.ts';
import { mcp } from './mcp.ts';
import { bootstrap, exchangePath } from './bootstrap.ts';
import { cliBuildHeader, cliManifest } from './cli-manifest.ts';
import { radarRoutes } from './radar.ts';
import { agentRestRoutes, discovery } from './discovery.ts';
import { containsNul, csp, isJsonContentType, nulInput } from './http.ts';
import { errorPage, isPageVisit } from './pages.ts';
import { Problem, check, validationIssues, type Database } from './model.ts';
import { storage, type Storage } from './s3.ts';
import { sqlError } from './sql-errors.ts';

const tokenRoutes = agentRestRoutes.map(([method, path]) => ({
  method,
  path: new RegExp('^' + path.replace(/:\w+/g, '[^/]+') + '$'),
}));
const tokenRouteMessage = 'Agent tokens can use MCP and these REST routes: ' +
  agentRestRoutes.map(([method, path]) => method + ' ' + path).join(', ') +
  '. Data writes use the commit route or MCP commit tool.';

function staticAsset(served: Response, contentType: string, cache: string) {
  const response = new Response(served.body, served);
  if (!response.headers.has('Content-Type')) response.headers.set('Content-Type', contentType);
  response.headers.set('Cache-Control', cache);
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

const frozen = (env: Env) => env.MAINTENANCE_FREEZE === '1' || env.MAINTENANCE_FREEZE === 'true';

function versionInfo({ CF_VERSION_METADATA: meta }: Env) {
  return {
    version: meta?.id ?? null,
    ...(meta?.tag ? { version_tag: meta.tag } : {}),
    ...(meta?.timestamp ? { version_timestamp: meta.timestamp } : {}),
  };
}

export function createApp(
  connect: (env: Env, tags: import('./postgres.ts').SqlTags) => Database,
  objects: (env: Env) => Storage = storage,
  send = fetch,
  deliver: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  eventTransport?: import('./mcp-event-webhook.ts').VerifiedEventTransport,
) {
  const app = new Hono<Bindings>();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    await next();
  });
  // People who land on a failed sign-in or OAuth page get a page. Everyone else keeps the JSON below.
  app.use('*', async (c, next) => {
    await next();
    if (c.res.status < 400 || !isPageVisit(c)) return;
    const page = await errorPage(c, c.res);
    // Clear first: Hono otherwise copies the old headers over the page's own.
    c.res = undefined;
    c.res = page;
  });
  app.get('/api/live', c => c.json({ ok: true, ...versionInfo(c.env) }));
  app.get('/api/health', async c => {
    c.header('X-Shared-Context-Cli-Build', cliBuildHeader);
    const info = {
      ...versionInfo(c.env),
      db_provider: c.env.DB_PROVIDER ?? null,
      frozen: frozen(c.env),
    };
    try {
      const [row] = await connect(c.env, { route: 'health' }).transaction(
        db => db.query<{ db: string }>('SELECT current_database() AS db'), true);
      return c.json({ ok: true, db: 'ok', db_name: row.db, ...info });
    } catch {
      return c.json({ ok: false, db: 'error', db_name: null, ...info }, 503);
    }
  });
  // Fence reads too: even polling can update usage, token state or caches.
  app.use('*', async (c, next) => {
    if (!/^\/(api|auth|oauth|mcp)(\/|$)/.test(c.req.path)) return next();
    if (frozen(c.env)) {
      c.header('Retry-After', '30');
      return c.json({ error: 'Service temporarily paused for maintenance', code: 'maintenance_freeze' }, 503);
    }
    // Even a warm cached poll must fail closed on a missing binding.
    if (c.env.DB_PROVIDER === 'planetscale' && !c.env.HYPERDRIVE?.connectionString)
      return c.json({ error: 'DB_PROVIDER=planetscale requires the HYPERDRIVE binding' }, 503);
    await next();
  });
  app.use(
    '*',
    bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
  );
  app.use('*', async (c, next) => {
    const path = c.req.path;
    const billing = c.req.method === 'POST' &&
      (path === webhookPath || /^\/api\/workspaces\/[^/]+\/billing\/(checkout|portal)$/.test(path));
    if (billing && !isBillingEnabled(c.env)) return c.json({ error: 'Billing is not enabled' }, 404);
    const origin = c.req.header('origin');
    // The bootstrap exchange is called by curl and authenticated only by its scb_ code.
    const form = (path === '/oauth/authorize' || path === '/auth/logout' || path.startsWith('/auth/magic/') || path.startsWith('/api/')) &&
      path !== exchangePath;
    const rateEnabled = c.env.ENFORCE_RATE_LIMITS === '1';
    if (rateEnabled && c.env.HEAD_CACHE && (path === '/mcp' ||
        tokenRoutes.some(route => route.method === c.req.method && route.path.test(path)) ||
        /^\/api\/circles\/[^/]+\/(relations|search|ddl)\b/.test(path))) {
      const agent = agentBearer(c);
      const credential = agent ?? (path !== '/mcp' && sessionCookie(c));
      if (credential) {
        const rejection = await rateAdmission(c, c.env.HEAD_CACHE, credential, !agent);
        if (rejection) return rejection;
      }
    }
    c.set('sqlTags', { route: path === '/mcp' ? 'mcp' : path.startsWith('/api/') ? 'api' : 'auth' });
    const db = cacheTransactions(connect(c.env, c.var.sqlTags), c.env.HEAD_CACHE, rateEnabled);
    c.set('db', db);
    if (path === webhookPath && c.req.method === 'POST') return next();
    const agentRequest = path.startsWith('/api/') && path !== exchangePath && !hasSessionCookie(c);
    const token = agentRequest && agentBearer(c);
    const method = c.req.method;
    if (path !== '/mcp') await preparePoll(c);
    const originAllowed = origin === c.env.APP_ORIGIN || (!origin && (!form || method === 'GET'));
    const tokenRoute = token && tokenRoutes.some(route => route.method === method && route.path.test(path));
    const verifyOrigin = async () => {
      if (!(path === '/mcp' || form) || originAllowed) return;
      // A token-shaped string alone never exempts a request from the browser origin check.
      const attemptBearer = token || (agentRequest && !origin &&
        /^Bearer(?:\s|$)/i.test(c.req.header('authorization') ?? ''));
      const principal = attemptBearer ? cachedPrincipal(c) ?? await db.transaction((store) => bearer(c, store), true).catch((error) => {
        if (origin && error instanceof Problem && error.status === 401) return undefined;
        throw error;
      }) : undefined;
      check(principal, 403, 'Invalid origin');
    };
    // Every allowlisted token route authenticates before accessing data, with the
    // appropriate lock for that operation. Keep preflight for early rejections.
    if (!tokenRoute) await verifyOrigin();
    if (token && !tokenRoute)
      throw new Problem(403, tokenRouteMessage, { code: 'use_mcp_or_token_route' });
    // A bare curl -X POST to the exchange or archive lifecycle sends no body; any body it does send must be JSON.
    const emptyPost = method === 'POST' && (
      (/^\/api\/workspaces\/[^/]+\/billing\/checkout$/.test(path) && !c.req.header('content-type')) ||
      (path === exchangePath && !c.req.header('content-type')) ||
      (/^\/api\/circles\/[^/]+\/(archive|unarchive)$/.test(path) && !isJsonContentType(c.req.header('content-type')))
    ) && !(await c.req.text());
    if (path.startsWith('/api/') && ['POST', 'PATCH'].includes(method) && !emptyPost &&
        !isJsonContentType(c.req.header('content-type'))) {
      if (tokenRoute) await verifyOrigin();
      throw new Problem(415, 'JSON required');
    }
    const url = new URL(c.req.url);
    const rejectNul = async () => {
      if (tokenRoute) await verifyOrigin();
      return c.json({ error: nulInput }, 400);
    };
    if (url.pathname.includes('%00') || [...url.searchParams].some(containsNul)) return rejectNul();
    // Some existing DELETE routes accept JSON without a Content-Type.
    if (path !== '/mcp' && (isJsonContentType(c.req.header('content-type')) ||
        (path.startsWith('/api/') && c.req.method === 'DELETE'))) {
      const text = await c.req.text();
      const parsed: unknown = await c.req.json().catch(() => undefined);
      if (text.includes('\0') || containsNul(parsed)) return rejectNul();
    }
    c.set('usage', {});
    c.set('s3', objects(c.env));
    c.set('deliver', deliver);
    c.set('eventTransport', eventTransport);
    await next();
    if (path === '/mcp' || path === '/api/me') {
      c.res = new Response(c.res.body, c.res);
      c.res.headers.set('X-Shared-Context-Cli-Build', cliBuildHeader);
    }
    // Routes that set their own CSP (the OAuth consent page) keep it.
    if (c.res.headers.get('content-type')?.startsWith('text/html') && !c.res.headers.has('content-security-policy')) {
      c.res = new Response(c.res.body, c.res);
      c.res.headers.set('Content-Security-Policy', csp);
    }
  });
  app.onError((error, c) => {
    const callerSql = /^\/api\/(projections|circles\/[^/]+\/(?:query|commit))(\/|$)/.test(c.req.path);
    const sql = sqlError(error, callerSql);
    const status =
      error instanceof Problem
        ? error.status
        : error instanceof z.ZodError || error instanceof SyntaxError
          ? 400
          : sql?.status ?? 500;
    if (status === 401 && c.req.path === '/mcp')
      c.header(
        'WWW-Authenticate',
        'Bearer resource_metadata="' + c.env.APP_ORIGIN + '/.well-known/oauth-protected-resource/mcp"',
      );
    if (c.req.path.startsWith('/oauth/'))
      return c.json(
        {
          error:
            error.message === 'invalid_grant'
              ? 'invalid_grant'
              : status === 500
                ? 'server_error'
                : 'invalid_request',
          ...(error instanceof z.ZodError ? { error_description: validationIssues(error).map((i) => i.message).join('; ') } : {}),
        },
        status,
      );
    if (error instanceof z.ZodError) {
      const issues = validationIssues(error);
      return c.json({ error: issues.map((i) => i.message).join('; '), fields: issues.map((i) => i.field) }, 400);
    }
    if (sql) {
      const { status, ...body } = sql;
      // Only routes that execute caller-supplied SQL show Postgres' message; others keep constraint and function names private.
      if (!callerSql && sql.code !== 'dependent_objects')
        return c.json({ ...body, error: status === 409 ? 'Already exists' : 'Invalid request' }, status);
      return c.json(body, status);
    }
    return c.json(
      {
        error:
          error instanceof Problem
            ? error.message
            : status === 400
              ? 'Malformed JSON'
              : 'Internal error',
        ...(error instanceof Problem && error.details.code ? { code: error.details.code } : {}),
      },
      status,
    );
  });
  // The ctx CLI and the stdio bridge are plain static files; serve them as JavaScript so one curl installs each.
  app.on('GET', ['/sc-mcp.mjs', '/ctx.mjs', '/ctx'], async (c) => {
    const served = await c.env.ASSETS.fetch(c.req.path === '/ctx' ? new Request(new URL('/ctx.mjs', c.req.url), c.req.raw) : c.req.raw);
    if (!served.ok && served.status !== 304) {
      void served.body?.cancel().catch(() => {});
      return c.json({ error: 'Not found' }, 404);
    }
    const response = staticAsset(served, 'text/javascript; charset=utf-8', 'public, no-cache');
    response.headers.set('Content-Type', 'text/javascript; charset=utf-8');
    response.headers.set('X-Shared-Context-Cli-Build', cliBuildHeader);
    response.headers.set(
      'X-Shared-Context-Cli-Sha256',
      c.req.path === '/sc-mcp.mjs' ? cliManifest.scMcp.sha256 : cliManifest.ctx.sha256,
    );
    return response;
  });
  discovery(app);
  // Signed-out visitors and crawlers get the landing page; anyone holding a session cookie gets the app.
  app.get('/', async (c) => {
    const page = (path: string) => c.env.ASSETS.fetch(new Request(new URL(path, c.req.url)));
    let served = await page(hasSessionCookie(c) ? '/' : '/landing.html');
    if (served.status === 404) {
      void served.body?.cancel().catch(() => {});
      served = await page('/');
    }
    const response = staticAsset(served, 'text/html; charset=utf-8', 'private, no-cache');
    response.headers.set('Content-Type', 'text/html; charset=utf-8');
    response.headers.set('Vary', 'Cookie');
    return response;
  });
  app.get('/signin', async (c) => {
    const shell = await c.env.ASSETS.fetch(new Request(new URL('/', c.req.url)));
    return staticAsset(shell, 'text/html; charset=utf-8', 'no-store');
  });
  app.get('/invite/:token', async (c) => {
    // Always serve the SPA index without forwarding the invite URL or session to ASSETS.
    const shell = await c.env.ASSETS.fetch(new Request(new URL('/', c.req.url)));
    return staticAsset(shell, 'text/html; charset=utf-8', 'no-store');
  });
  auth(app, send);
  app.post(webhookPath, c => billingWebhook(c, send));
  api(app, send);
  bootstrap(app);
  radarRoutes(app);
  mcp(app);
  app.notFound(async (c) => {
    if (/^\/(api|invite|oauth|auth|mcp|\.well-known)(\/|$)/.test(c.req.path) || c.req.method !== 'GET')
      return c.json({ error: 'Not found' }, 404);
    // no-cache means "revalidate every time": a normal reload picks up a fresh deploy via the ETag
    // (cheap 304 when unchanged), so nobody needs a hard refresh to see new UI.
    const path = c.req.path;
    const isPage = !/\.[^/]+$/.test(path) || c.req.header('sec-fetch-mode') === 'navigate';
    const served = await c.env.ASSETS.fetch(c.req.raw);
    if (served.status === 404 && isPage && path !== '/') {
      void served.body?.cancel().catch(() => {});
      const shell = await c.env.ASSETS.fetch(new Request(new URL('/', c.req.url), c.req.raw));
      return staticAsset(shell, 'text/html; charset=utf-8', 'no-cache');
    }
    const mime = getMimeType(path) ?? (isPage && served.status < 400 ? 'text/html; charset=utf-8' : 'application/octet-stream');
    return staticAsset(served, mime, 'no-cache');
  });
  return app;
}
