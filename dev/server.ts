// `npm run dev:local`: the real Worker app (src/app.ts), UI, /mcp, Postgres (PGlite) and an
// S3 stand-in in one Node process, with a local account picker instead of Google.
// This file and everything in dev/ is local-only. src/index.ts never imports it, so the
// deployed Worker bundle contains none of it (checked by test/dev-local.test.ts).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import type { Env } from '../src/auth.ts';
import { openFreshPglite } from './pglite.ts';
import { nodeWebhookDeliver, nodeEventWebhookDeliver } from './webhooks.ts';
import { devStorage } from './storage.ts';
import { fakeGoogleFetch, handleGoogle, rewriteGoogleRedirect } from './google.ts';
import { accounts, seed } from './seed.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

type DevOptions = {
  port?: number;
  host?: string;
  pgDir?: string;
  s3Dir?: string;
  seed?: boolean;
  quiet?: boolean;
  /** Outbound webhook fetch; defaults to the real network so you can test your own receiver. */
  deliver?: (url: string, init: RequestInit) => Promise<Response>;
  /** Explicit opt-in; defaults off. Native callbacks use the pinned HTTPS Node adapter. */
  mcpEvents?: boolean;
};

async function assets(request: Request) {
  const u = new URL(request.url);
  const publicDir = resolve(root, 'public');
  let file = resolve(publicDir, '.' + decodeURIComponent(u.pathname));
  if (!file.startsWith(publicDir + '/') || u.pathname.endsWith('/')) file = resolve(publicDir, 'index.html');
  if (u.pathname === '/__dev/dev.css') file = resolve(root, 'dev/dev.css');
  const body = await readFile(file).catch(() => readFile((file = resolve(publicDir, 'index.html'))));
  return new Response(body, { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } });
}

function toRequest(req: IncomingMessage, origin: string) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers))
    if (v !== undefined) for (const value of Array.isArray(v) ? v : [v]) headers.append(k, value);
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : (Readable.toWeb(req) as ReadableStream);
  return new Request(origin + req.url, { method: req.method, headers, body, duplex: 'half' } as RequestInit);
}

async function send(res: ServerResponse, response: Response, head: boolean) {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    if (key !== 'set-cookie') headers[key] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  if (head || !response.body) return void res.end();
  res.end(Buffer.from(await response.arrayBuffer()));
}

export async function startDevServer(options: DevOptions = {}) {
  if (process.env.NODE_ENV === 'production') throw Error('dev:local refuses to run with NODE_ENV=production');
  const host = options.host ?? '127.0.0.1';
  if (!loopback.has(host)) throw Error('dev:local only binds to loopback, not ' + host);
  const started = Date.now();
  const { pg, database, applied } = await openFreshPglite(options.pgDir);
  const pending = new Set<Promise<unknown>>();
  const server = createServer();
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(options.port ?? 8787, host, () => ok());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port ?? 8787;
  const origin = 'http://localhost:' + port;
  const secret = randomBytes(32).toString('hex');
  const objects = devStorage(origin, secret, options.s3Dir);
  const seeded = options.seed === false ? undefined : await seed(database, origin);
  const notes = seeded ? ['Seeded invite for invitee@dev.local: ' + seeded.invite_url] : [];
  // Invite and sign-in emails go to the terminal instead of an inbox.
  const emails: { to: string[]; text: string }[] = [];
  const env: Env = {
    APP_ORIGIN: origin,
    SESSION_SECRET: secret,
    GOOGLE_CLIENT_ID: 'dev-local',
    GOOGLE_CLIENT_SECRET: 'dev-local',
    S3_ENDPOINT: '',
    S3_REGION: 'local',
    S3_BUCKET: 'local',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
    ASSETS: { fetch: assets },
    EMAIL_FROM: 'dev@dev.local',
    EMAIL: {
      async send({ to, subject, text }) {
        emails.push({ to: [to].flat(), text });
        if (!options.quiet) console.log(`Email to ${[to].flat().join(', ')}: ${subject}\n${text}\n`);
      },
    },
  };
  const app = createApp(() => database, () => objects.storage, fakeGoogleFetch(), options.deliver ?? nodeWebhookDeliver(), options.mcpEvents ? nodeEventWebhookDeliver() : undefined);
  const ctx = {
    waitUntil(task: Promise<unknown>) {
      const tracked = task.catch(() => {}).finally(() => pending.delete(tracked));
      pending.add(tracked);
    },
    passThroughOnException() {},
    props: {},
  };
  async function handle(request: Request): Promise<Response> {
    const hostname = new URL(request.url).hostname;
    // Reject DNS-rebinding style requests that reach the socket under another Host.
    const claimed = (request.headers.get('host') ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!loopback.has(claimed) || !loopback.has(hostname)) return new Response('Forbidden host', { status: 403 });
    const path = new URL(request.url).pathname;
    if (path === '/__dev/dev.css') return assets(request);
    const object = await objects.handle(request);
    if (object) return object;
    const google = handleGoogle(request, origin, accounts, notes);
    if (google) return google;
    if (path.startsWith('/__dev/')) return new Response('Not found', { status: 404 });
    // The Worker itself adds the strict CSP to HTML, exactly as in production.
    return rewriteGoogleRedirect(await app.fetch(request, env, ctx));
  }
  server.on('request', async (req, res) => {
    try {
      await send(res, await handle(toRequest(req, origin)), req.method === 'HEAD');
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Internal error');
    }
  });
  const info = { origin, applied, seeded, bootMs: Date.now() - started };
  if (!options.quiet) {
    console.log(`Shared Context dev:local ready at ${origin} in ${info.bootMs} ms`);
    console.log(`  Postgres: PGlite ${options.pgDir ? 'at ' + options.pgDir : 'in memory'}; migrations applied: ${applied.join(', ') || 'none (existing database)'}`);
    console.log(`  Files:    ${options.s3Dir ? 'local S3 shim at ' + options.s3Dir : 'in-memory S3 shim'}`);
    console.log(`  Sign in:  ${origin}/auth/google (local account picker: ${accounts.map((a) => a.email).join(', ')})`);
    console.log(`  MCP:      ${origin}/mcp`);
    if (seeded) console.log(`  Invite:   ${seeded.invite_url}`);
  }
  return {
    ...info,
    emails,
    pg,
    database,
    fetch: handle,
    /** Waits for best-effort usage writes scheduled after responses. */
    async idle() {
      while (pending.size) await Promise.all([...pending]);
    },
    async close() {
      await new Promise<void>((ok) => server.close(() => ok()));
      server.closeAllConnections();
      await this.idle();
      await pg.close();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // In memory by default. DEV_PG_DIR=.dev-pg persists Postgres (and files in DEV_S3_DIR, default .dev-s3).
  const pgDir = process.env.DEV_PG_DIR && process.env.DEV_PG_DIR !== ':memory:' ? resolve(process.env.DEV_PG_DIR) : undefined;
  const s3Dir = process.env.DEV_S3_DIR ?? (pgDir ? '.dev-s3' : undefined);
  startDevServer({
    port: Number(process.env.DEV_PORT ?? 8787),
    pgDir,
    s3Dir: s3Dir ? resolve(s3Dir) : undefined,
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
