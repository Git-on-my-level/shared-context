import { auditToken } from './audit.ts';
import { tokenChanging, tokenIssued } from './head-cache.ts';
import type { Activity } from './usage.ts';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Context, Hono } from 'hono';
import { activeInvite } from './invites.ts';
import { lockMembership } from './offboard.ts';
import { primaryWorkspace, workspaces } from './workspaces.ts';
import * as z from 'zod';
import { base64, bytes, digest, hash, hex, hmac, hmacKey, random, unbase64 } from './crypto.ts';
import { isJsonContentType } from './http.ts';
import { consentPage, continuePage, signInPage } from './pages.ts';
import { openSecret, sealSecret } from './webhooks.ts';
import {
  check,
  cleanText,
  email as emailAddress,
  found,
  id,
  Problem,
  scopes,
  grantReachError,
  validGrantReach,
  type Principal,
  type Database,
  type Seen,
  type Store,
  type Token,
  type TokenInput,
  type RefreshGrant,
  reaches,
  tokenLabel,
} from './model.ts';
import type { Storage, StorageConfig } from './s3.ts';
import { emailConfigured, sendSignInEmail, SIGN_IN_MINUTES, type EmailEnv } from './email.ts';

export interface Env extends StorageConfig, EmailEnv {
  BILLING_ENABLED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PORTAL_CONFIGURATION_ID?: string;
  HEAD_CACHE?: import('./head-cache.ts').HeadCacheNamespace;
  APP_ORIGIN: string;
  SESSION_SECRET: string;
  /** The SESSION_SECRET before the last rotation. Only opens webhook secrets sealed under it. */
  PREVIOUS_SESSION_SECRET?: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  ASSETS: { fetch: (r: Request) => Promise<Response> };
  HYPERDRIVE?: { connectionString: string };
  DB_PROVIDER?: string;
  MAINTENANCE_FREEZE?: string;
  ENFORCE_RATE_LIMITS?: string;
  RATE_LIMITS_JSON?: string;
  ENFORCE_FREE_STORAGE_LIMIT?: string;
  AUTO_COMPACT_HISTORY?: string;
  IRREVERSIBLE_COMMIT_GUARD?: IrreversibleCommitGuard;
  CACHE_EPOCH?: string;
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
}
// deliver is the fetch used for outbound webhooks, injectable so tests never reach the internet.
export type Bindings = {
  Bindings: Env;
  Variables: {
    primeRate?: (q: Store['query'], grant: import('./rate-limit.ts').RateGrant | string) => Promise<void>;
    poll?: import('./poll.ts').Poll;
    cachedAuth?: import('./poll.ts').Poll;
    db: Database;
    sqlTags: import('./postgres.ts').SqlTags;
    s3: Storage;
    usage: Activity;
    deliver: (url: string, init: RequestInit) => Promise<Response>;
    eventTransport?: import('./mcp-event-webhook.ts').VerifiedEventTransport;
  };
};
export type Ctx = Context<Bindings>;
const cookie = '__Host-sc';
const inviteCookie = '__Host-sc-invite';
const stateCookie = '__Host-sc-login';
const options = { secure: true, httpOnly: true, sameSite: 'Lax' as const, path: '/' };
const future = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
// Presence only: picks the landing page or the app shell. human() is what verifies a session.
export const sessionCookie = (c: Ctx) => getCookie(c, cookie);
export const hasSessionCookie = (c: Ctx) => !!sessionCookie(c);
export const agentBearer = (c: Ctx) => c.req.header('authorization')?.match(/^Bearer (sc_[\w-]{43})$/i)?.[1];
function secret(env: Env) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32)
    throw Error('Invalid session configuration');
  return bytes(env.SESSION_SECRET);
}
async function seal(env: Env, purpose: string, value: string, lifetime: number, epoch?: number) {
  const payload = base64(bytes(JSON.stringify({ value, exp: Date.now() + 1000 * lifetime, epoch })));
  return payload + '.' + base64(await hmac(secret(env), purpose + '.' + payload));
}
async function openPayload(env: Env, purpose: string, signed?: string): Promise<{ value: string; epoch?: number } | undefined> {
  if (!signed) return;
  const key = await hmacKey(secret(env));
  try {
    const [payload, sig, ...rest] = signed.split('.');
    if (
      rest.length ||
      !(await crypto.subtle.verify('HMAC', key, unbase64(sig), bytes(purpose + '.' + payload)))
    )
      return;
    const { value, exp, epoch } = JSON.parse(new TextDecoder().decode(unbase64(payload)));
    if (exp > Date.now() && typeof value === 'string') return { value, epoch };
  } catch {
    return;
  }
}
async function open(env: Env, purpose: string, signed?: string) {
  return (await openPayload(env, purpose, signed))?.value;
}
export async function human(c: Ctx, db: Store): Promise<Principal> {
  const session = await openPayload(c.env, cookie, getCookie(c, cookie));
  // Sessions issued before open signups carry a bootstrap: prefix; keep accepting them.
  const account = session && await db.user(session.value.replace(/^bootstrap:/, ''));
  check(account && account.session_epoch === (session?.epoch ?? 1), 401, 'Login required');
  const { session_epoch, ...user } = account;
  if (c.var.primeRate) await c.var.primeRate(db.query, user.id);
  return { user };
}
// What an agent says about itself, shown beside its token so a human can tell which machine holds it.
// The host comes from the X-Agent-Host header; the client from an MCP initialize clientInfo.
export function seenBy(c: Ctx, clientInfo?: unknown): Seen {
  const host = cleanText(c.req.header('x-agent-host'), 60);
  const info = clientInfo && typeof clientInfo === 'object' ? (clientInfo as Record<string, unknown>) : {};
  const name = cleanText(info.name, 40);
  const version = cleanText(info.version, 20);
  return { host: host || undefined, client: name ? (version ? name + ' ' + version : name) : undefined };
}
export async function bearer(c: Ctx, db: Store, clientInfo?: unknown, lockToken = false): Promise<Principal> {
  const value = agentBearer(c);
  const invalid = 'Invalid or expired bearer token';
  check(value, 401, invalid);
  const digest = await hash(value);
  // Take the membership lock before the token lock for subscriptions and grant changes.
  if (lockToken) {
    const [creator] = await db.query<{ email: string }>(
      'SELECT u.email FROM agent_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1',
      [digest],
    );
    if (creator) await lockMembership(db, creator.email);
  }
  const seen = seenBy(c, clientInfo);
  const agent = await db.authenticate(digest, seen, lockToken);
  if (!agent || agent.revoked_at || (agent.expires_at && !(Date.parse(agent.expires_at) > Date.now()))) {
    const origin = c.req.header('origin');
    if (origin && origin !== c.env.APP_ORIGIN && c.req.path.startsWith('/api/'))
      throw new Problem(403, 'Invalid origin');
    const [dead] = agent ? [{ code: agent.revoked_at ? 'token_revoked' : 'token_expired' }] : await db.query<{ code: string | null }>(
      `SELECT CASE WHEN revoked_at IS NOT NULL THEN 'token_revoked'
        WHEN expires_at <= now() THEN 'token_expired' END AS code FROM agent_tokens WHERE token_hash=$1`,
      [digest],
    );
    const code = dead?.code;
    throw code ? new Problem(401, invalid + '. Ask your human to rotate or reconnect this token.', { code })
      : new Problem(401, invalid);
  }
  // Origin preflight authenticates before the request's usage object exists.
  const { user, seen_due, ...token } = agent;
  if (c.var.primeRate) await c.var.primeRate(db.query, token);
  if (c.var.usage) c.var.usage.seen = seen_due ? { hash: digest, ...seen } : undefined;
  return { user, agent: token };
}
// Shared by bearer tokens and bootstrap codes: a human may only delegate live circle access.
export async function authorizeGrant(db: Store, p: Principal, input: TokenInput) {
  check(!p.agent, 403, 'Human required');
  check(validGrantReach(input), 400, grantReachError);
  check(
    !input.expires_at || Date.parse(input.expires_at) > Date.now(),
    400,
    'Expiration must be in the future',
  );
  await lockMembership(db, p.user.email);
  const circles = await db.memberships(p);
  if (input.write_circle_ids != null) {
    check(input.scopes.includes('write'), 400, 'write_circle_ids requires write scope');
    check(input.write_circle_ids.every(id => circles.some(c => c.id === id && reaches(input, c))),
      400, 'write_circle_ids must be a subset of accessible circles in the grant');
  }
  const wantsAdmin = input.scopes.includes('admin');
  if (input.workspace_id) {
    const member = await db.query<{ role: string }>(
      'SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2',
      [input.workspace_id, p.user.id],
    );
    check(member.length, 403, 'Workspace access required');
    if (wantsAdmin) {
      check(
        member[0].role === 'owner' || member[0].role === 'admin',
        403,
        'Workspace owner or admin required to grant admin scope',
      );
    }
    return circles.filter((c) => reaches(input, c));
  }
  check(
    input.allowed_circle_ids.every((id) => circles.some((c) => c.id === id)),
    403,
    'Circle access required',
  );
  const granted = circles.filter((c) => input.allowed_circle_ids.includes(c.id));
  if (wantsAdmin) {
    const adminWs = new Set(
      (
        await db.query<{ workspace_id: string }>(
          "SELECT workspace_id FROM workspace_members WHERE user_id=$1 AND role IN ('owner','admin')",
          [p.user.id],
        )
      ).map((w) => w.workspace_id),
    );
    check(
      granted.every((c) => c.role === 'owner' || adminWs.has(c.workspace_id)),
      403,
      'Circle owner or workspace admin required to grant admin scope',
    );
  }
  return granted;
}
export async function issue(db: Store, p: Principal, input: TokenInput, refresh?: RefreshGrant) {
  await authorizeGrant(db, p, input);
  const token = 'sc_' + random();
  const record: Token = {
    ...input,
    write_circle_ids: input.write_circle_ids ?? null,
    id: crypto.randomUUID(),
    token_prefix: token.slice(0, 11),
    user_id: p.user.id,
    last_used_at: null,
    last_host: null,
    last_client: null,
    revoked_at: null,
    created_at: future(0),
  };
  await db.addToken(record, await hash(token), refresh);
  await auditToken(db.query, p, 'token.created', record);
  return { ...record, token };
}

const redirect = z
  .string()
  .max(2048)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s))
  .pipe(z.url())
  .refine((s) => {
    try {
      const u = new URL(s);
      return (
        !u.username &&
        !u.password &&
        !s.includes('#') &&
        (u.protocol === 'https:' ||
          (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
      );
    } catch {
      return false;
    }
  });
const authorize = z.object({
  response_type: z.literal('code'),
  client_id: id,
  redirect_uri: redirect,
  code_challenge_method: z.literal('S256'),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  state: z.string().max(2048).optional(),
  resource: z.string().optional(),
  scope: z.string().default('read'),
});
const exchange = z.object({
  grant_type: z.literal('authorization_code'),
  client_id: id,
  redirect_uri: redirect,
  code: z.string().regex(/^[\w-]{43}$/),
  resource: z.string().optional(),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});

const refreshRequest = z.object({
  client_id: id,
  refresh_token: z.string().regex(/^scr_[\w-]{43}$/),
  resource: z.string().optional(),
});

async function newRefresh(client_id: string) {
  const secret = 'scr_' + random();
  return { secret, grant: { client_id, hash: await hash(secret), expires_at: future(30 * 86400) } };
}

async function refreshAccess(db: Store, req: z.infer<typeof refreshRequest>) {
  const digest = await hash(req.refresh_token);
  // Match offboarding's lock order. Recheck the single-use secret after waiting.
  const [owner] = await db.query<{ email: string }>(
    'SELECT u.email FROM agent_tokens t JOIN users u ON u.id=t.user_id WHERE t.refresh_token_hash=$1', [digest]);
  check(owner, 400, 'invalid_grant');
  await lockMembership(db, owner.email);
  const [token] = await db.query<Pick<Token, 'id' | 'user_id' | 'workspace_id' | 'allowed_circle_ids' | 'scopes'>>(
    `SELECT id,user_id,workspace_id,allowed_circle_ids,scopes FROM agent_tokens
     WHERE refresh_token_hash=$1 AND oauth_client_id=$2 AND revoked_at IS NULL
       AND refresh_expires_at>clock_timestamp() FOR UPDATE`, [digest, req.client_id]);
  check(token, 400, 'invalid_grant');
  const user = await db.user(token.user_id);
  check(user, 400, 'invalid_grant');
  if (token.workspace_id && !token.allowed_circle_ids.length) {
    const member = await db.query('SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2',
      [token.workspace_id, user.id]);
    check(member.length, 400, 'invalid_grant');
  } else {
    const circles = await db.memberships({ user }, true);
    check(circles.some(c => reaches(token, c)), 400, 'invalid_grant');
  }
  await tokenChanging(db.query, user.id, token.id);
  const access = 'sc_' + random();
  const accessHash = await hash(access);
  const refresh = await newRefresh(req.client_id);
  // Locks serialize refreshes, but time can advance while checking membership.
  // Consume the same live grant at the instant we write its replacement.
  const [rotated] = await db.query(
    `UPDATE agent_tokens SET token_hash=$2,token_prefix=$3,expires_at=$4,
       refresh_token_hash=$5,refresh_expires_at=$6
     WHERE id=$1 AND refresh_token_hash=$7 AND oauth_client_id=$8 AND revoked_at IS NULL
       AND refresh_expires_at>clock_timestamp() RETURNING id`,
    [token.id, accessHash, access.slice(0, 11), future(3600), refresh.grant.hash, refresh.grant.expires_at,
      digest, req.client_id]);
  check(rotated, 400, 'invalid_grant');
  tokenIssued(db.query, accessHash, token);
  await auditToken(db.query, { user, agent: { id: token.id } }, 'token.rotated', token);
  return { access_token: access, refresh_token: refresh.secret, token_type: 'Bearer', expires_in: 3600, scope: token.scopes.join(' ') };
}

// The only places a sign-in may return to. Anything else could send a signed-in visitor off site.
const returnPath = (path: string) => path === '/' || /^\/invite\/[\w-]{43}$/.test(path) ||
  (path.startsWith('/oauth/authorize?') && path.length <= 4600 && !/[\x00-\x1f\x7f]/.test(path));
const MAGIC_LIMIT = 5;
const MAGIC_IP_LIMIT = 20;
// Cloudflare sets this header and callers cannot override it. One IPv6 customer holds at least a /64,
// so count that as one network. Without Cloudflare in front there is no address to trust or limit.
export function clientNetwork(ip: string | undefined) {
  if (!ip?.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : [];
    while (groups.length + rest.length < 8) groups.push('0');
    groups.push(...rest);
  }
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}
const magicToken = z.string().regex(/^[\w-]{43}$/);
const deadLink = 'This sign-in link has expired or was already used';

async function startSession(c: Ctx, user: { id: string; session_epoch: number }) {
  const maxAge = 7 * 86400;
  setCookie(c, cookie, await seal(c.env, cookie, user.id, maxAge, user.session_epoch), { ...options, maxAge });
}

function magicLinks(app: Hono<Bindings>) {
  app.post('/auth/magic/start', async c => {
    check(isJsonContentType(c.req.header('content-type')), 415, 'JSON required');
    const { email, return_to } = z.strictObject({ email: z.string().trim().pipe(emailAddress), return_to: z.string().max(4600).default('/') })
      .parse(await c.req.json());
    check(returnPath(return_to), 400, 'Invalid return path');
    if (!emailConfigured(c.env))
      return c.json({ error: 'Email sign-in is not configured on this server', code: 'email_not_configured' }, 503);
    const token = random();
    const tokenHash = await hash(token);
    // An invite path carries a credential, and invites are otherwise stored only as a hash.
    const redirect = return_to === '/' ? null : await sealSecret(c.env.SESSION_SECRET, tokenHash, return_to);
    const network = clientNetwork(c.req.header('cf-connecting-ip'));
    const ipHash = network ? hex(await hmac(bytes(c.env.SESSION_SECRET), 'magic-ip:' + network)) : null;
    const window = future(-SIGN_IN_MINUTES * 60);
    const issued = await c.var.db.transaction(async ({ query }) => {
      // Always the network first, then the address, so concurrent starts cannot deadlock.
      if (ipHash) {
        await query('SELECT pg_advisory_xact_lock(hashtext($1))', ['magic-ip:' + ipHash]);
        const [{ sent }] = await query<{ sent: number }>(
          'SELECT count(*)::int AS sent FROM magic_links WHERE ip_hash=$1 AND created_at>$2', [ipHash, window]);
        if (sent >= MAGIC_IP_LIMIT) return 'ip_limited';
      }
      await query('SELECT pg_advisory_xact_lock(hashtext($1))', ['magic:' + email]);
      // An array keeps this a lookup of 50 rows. With IN, Postgres joins against a scan of the whole table.
      await query(`DELETE FROM magic_links WHERE ctid = ANY(ARRAY(
        SELECT ctid FROM magic_links WHERE expires_at<$1 ORDER BY expires_at LIMIT 50 FOR UPDATE SKIP LOCKED))`, [future(-86400)]);
      const [{ recent }] = await query<{ recent: number }>(
        'SELECT count(*)::int AS recent FROM magic_links WHERE email=$1 AND created_at>$2', [email, window]);
      if (recent >= MAGIC_LIMIT) return false;
      await query('INSERT INTO magic_links(token_hash,email,redirect_to,expires_at,ip_hash) VALUES($1,$2,$3,$4,$5)',
        [tokenHash, email, redirect, future(SIGN_IN_MINUTES * 60), ipHash]);
      return true;
    });
    if (issued === 'ip_limited') {
      c.header('Retry-After', String(SIGN_IN_MINUTES * 60));
      return c.json({ error: 'Too many sign-in links requested. Try again in 15 minutes.', code: 'rate_limited', retry_after_seconds: SIGN_IN_MINUTES * 60 }, 429);
    }
    if (issued) await sendSignInEmail(c.env, { to: email, url: c.env.APP_ORIGIN + '/auth/magic/verify?token=' + token });
    // The same answer whether or not the address has an account, hit its limit or bounced.
    return c.json({ ok: true, message: 'Check your email for a sign-in link.' });
  });
  // Mail scanners and link previews follow every link, so opening one must never use it up.
  app.get('/auth/magic/verify', async c => {
    const token = magicToken.safeParse(c.req.query('token'));
    check(token.success, 400, 'Invalid sign-in link');
    const tokenHash = await hash(token.data);
    const [link] = await c.var.db.transaction(({ query }) => query<{ email: string }>(
      'SELECT email FROM magic_links WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()', [tokenHash]), true);
    check(link, 410, deadLink);
    // Preserve Origin on the same-site POST. The link itself never leaves this origin.
    c.header('Referrer-Policy', 'same-origin');
    return signInPage(c, link.email, token.data);
  });
  app.post('/auth/magic/verify', async c => {
    const token = magicToken.safeParse((await c.req.parseBody()).token);
    check(token.success, 400, 'Invalid sign-in link');
    const tokenHash = await hash(token.data);
    const { user, next } = await c.var.db.transaction(async db => {
      const [link] = await db.query<{ email: string; redirect_to: string | null }>(
        `UPDATE magic_links SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()
         RETURNING email,redirect_to`, [tokenHash]);
      check(link, 410, deadLink);
      const { email } = link;
      const opened = link.redirect_to && await openSecret(c.env.SESSION_SECRET, tokenHash, link.redirect_to, c.env.PREVIOUS_SESSION_SECRET);
      const next = opened && returnPath(opened) ? opened : '/';
      const user = await db.login({ email, display_name: email, avatar_url: null }, true);
      // Someone about to accept an invite joins that workspace instead of getting a default one.
      const invite = /^\/invite\/(.+)$/.exec(next)?.[1];
      const invitation = invite && await activeInvite(db, invite).catch((error: unknown) => {
        if (!(error instanceof Problem)) throw error;
      });
      if (!invitation || (invitation.email && invitation.email !== email)) await primaryWorkspace(db, user);
      return { user, next };
    });
    await startSession(c, user);
    return c.redirect(next, 303);
  });
}

export function auth(app: Hono<Bindings>, send: typeof fetch) {
  magicLinks(app);
  async function startGoogle(c: Ctx, invite?: string) {
    const state = random();
    const next = invite ? '/invite/' + encodeURIComponent(invite) : c.req.query('next') ?? '/';
    check(
      invite || returnPath(next),
      400,
      'Invalid return path',
    );
    const verifier = random();
    if (invite)
      setCookie(c, inviteCookie, await seal(c.env, inviteCookie, invite, 600), { ...options, maxAge: 600 });
    setCookie(
      c,
      stateCookie,
      await seal(c.env, stateCookie, JSON.stringify({ state, next, verifier, inviteHash: invite && await hash(invite) }), 600),
      { ...options, maxAge: 600 },
    );
    const params = new URLSearchParams({
      client_id: c.env.GOOGLE_CLIENT_ID,
      redirect_uri: c.env.APP_ORIGIN + '/auth/google/callback',
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge_method: 'S256',
      code_challenge: base64(await digest(verifier)),
    });
    return c.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params);
  }
  app.get('/auth/google', async (c) => {
    const invite = c.req.query('invite');
    if (invite !== undefined) await c.var.db.transaction(db => activeInvite(db, invite), true);
    return startGoogle(c, invite);
  });
  app.get('/invite/:token/join', (c) => c.redirect('/invite/' + encodeURIComponent(c.req.param('token'))));
  app.get('/auth/google/callback', async (c) => {
    const login = await open(c.env, stateCookie, getCookie(c, stateCookie));
    const code = c.req.query('code');
    check(login && code, 400, 'Missing login state');
    const { state, next, verifier, inviteHash } = JSON.parse(login);
    check(state === c.req.query('state'), 400, 'Invalid state');
    deleteCookie(c, stateCookie, options);
    let invite: string | undefined;
    if (inviteHash) {
      invite = await open(c.env, inviteCookie, getCookie(c, inviteCookie));
      deleteCookie(c, inviteCookie, options);
      check(invite && await hash(invite) === inviteHash, 410, 'Invalid or expired invite cookie');
    }
    const token = await send('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: c.env.GOOGLE_CLIENT_ID,
        client_secret: c.env.GOOGLE_CLIENT_SECRET,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: c.env.APP_ORIGIN + '/auth/google/callback',
      }),
    });
    if (!token.ok) await token.body?.cancel().catch(() => {});
    check(token.ok, 401, 'Google login failed');
    const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await token.json());
    const profile = await send('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + access_token },
    });
    if (!profile.ok) await profile.body?.cancel().catch(() => {});
    check(profile.ok, 401, 'Google identity unavailable');
    const u = z
      .object({
        email: z.email(),
        email_verified: z.boolean(),
        name: z.string().optional(),
        picture: z.string().optional(),
      })
      .parse(await profile.json());
    check(u.email_verified, 403, 'Verified email required');
    const email = u.email.toLowerCase();
    const user = await c.var.db.transaction(async db => {
      if (invite) {
        const invitation = await activeInvite(db, invite);
        check(!invitation.email || invitation.email === email, 403, 'Invite is for a different account');
      }
      const account = await db.login(
        { email, display_name: u.name || email, avatar_url: u.picture ?? null });
      // Pending memberships are linked by login, so only someone with no workspace gets a default one.
      if (!invite) await primaryWorkspace(db, account);
      return account;
    });
    await startSession(c, user);
    return c.redirect(next);
  });
  app.post('/auth/logout', async (c) => {
    if (getCookie(c, cookie)) {
      await c.var.db.transaction(async db => {
        const principal = await human(c, db).catch(error => {
          if (error instanceof Problem && error.status === 401) return;
          throw error;
        });
        if (principal)
          await db.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id=$1', [principal.user.id]);
      });
    }
    deleteCookie(c, cookie, options);
    return c.json({ ok: true });
  });

  const supported = ['read', 'write'];
  const resource = (c: Ctx) =>
    c.json({
      resource: c.env.APP_ORIGIN + '/mcp',
      authorization_servers: [c.env.APP_ORIGIN],
      bearer_methods_supported: ['header'],
      scopes_supported: supported,
    });
  app.get('/.well-known/oauth-protected-resource', resource);
  app.get('/.well-known/oauth-protected-resource/mcp', resource);
  app.get('/.well-known/oauth-authorization-server', (c) => {
    const issuer = c.env.APP_ORIGIN;
    return c.json({
      issuer,
      authorization_endpoint: issuer + '/oauth/authorize',
      token_endpoint: issuer + '/oauth/token',
      registration_endpoint: issuer + '/oauth/register',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: supported,
    });
  });
  app.post('/oauth/register', async (c) => {
    check(isJsonContentType(c.req.header('content-type')), 415, 'JSON required');
    const input = z
      .object({
        client_name: tokenLabel.min(1).max(80).default('MCP client'),
        redirect_uris: z.array(redirect).min(1).max(10),
        token_endpoint_auth_method: z.literal('none').optional(),
      })
      .parse(await c.req.json());
    const client = {
      id: crypto.randomUUID(),
      name: input.client_name,
      redirect_uris: input.redirect_uris,
    };
    await c.var.db.transaction((db) => db.register(client));
    return c.json(
      {
        ...input,
        client_id: client.id,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      201,
    );
  });
  app.on(['GET', 'POST'], '/oauth/authorize', async (c) => {
    const req = authorize.parse(c.req.query());
    const grantScopes = scopes.parse(req.scope.split(' '));
    check(!grantScopes.includes('admin'), 400, 'Admin scope cannot be granted via OAuth');
    const resource = c.env.APP_ORIGIN + '/mcp';
    check(!req.resource || req.resource === resource, 400, 'Invalid resource');
    const get = c.req.method === 'GET';
    const signed = get ? getCookie(c, cookie) : undefined;
    const signIn = () => {
      if (signed !== undefined) deleteCookie(c, cookie, options);
      const u = new URL(c.req.url);
      return c.redirect('/signin?next=' + encodeURIComponent(u.pathname + u.search));
    };
    if (get && !signed) return signIn();
    return c.var.db.transaction(async (db) => {
      const p = await human(c, db).catch((error: unknown) => {
        if (get && error instanceof Problem && (error.status === 401 || error.status === 403)) return;
        throw error;
      });
      if (!p) return signIn();
      const client = await db.client(req.client_id);
      check(client && client.redirect_uris.includes(req.redirect_uri), 400, 'Unregistered redirect');
      if (get) {
        const spaces = await workspaces(db, p.user);
        const circles = await db.memberships(p);
        // Preserve Origin on the same-site consent POST.
        c.header('Referrer-Policy', 'same-origin');
        return consentPage(c, {
          client: client.name, email: p.user.email, redirectUri: req.redirect_uri, scopes: grantScopes, spaces, circles,
        });
      }
      const form = await c.req.parseBody({ all: true });
      check(form.approve === 'yes', 403, 'Consent required');
      // Older pages submit circle_id directly. Reject mixed or repeated targets.
      check([form.grant, form.circle_id, form.workspace_id].filter(v => v !== undefined).length === 1,
        400, 'Choose exactly one workspace or circle');
      const choice = form.grant ?? (form.circle_id !== undefined
        ? 'circle:' + id.parse(form.circle_id) : 'workspace:' + id.parse(form.workspace_id));
      const [kind, target] = z.string().regex(/^(workspace|circle):[^:]+$/).parse(choice).split(':');
      const circle_id = kind === 'circle' ? id.parse(target) : null;
      const workspace_id = kind === 'workspace' ? id.parse(target) : null;
      await authorizeGrant(db, p, {
        label: client.name, scopes: grantScopes, expires_at: null,
        workspace_id, allowed_circle_ids: circle_id ? [circle_id] : [],
      });
      const code = random();
      await db.grant(await hash(code), {
        user_id: p.user.id,
        client_id: client.id,
        redirect_uri: req.redirect_uri,
        resource,
        challenge: req.code_challenge,
        scopes: grantScopes,
        circle_id,
        workspace_id,
        expires_at: future(300),
      });
      const to = new URL(req.redirect_uri);
      to.searchParams.set('code', code);
      if (req.state !== undefined) to.searchParams.set('state', req.state);
      // A fresh document ends the form submission before navigating. Chrome
      // otherwise checks form-action on every hop of the client's redirects.
      if (form.continuation === 'html') {
        c.header('Referrer-Policy', 'no-referrer');
        return continuePage(c, client.name, to);
      }
      return c.redirect(to.toString(), 303);
    }, get);
  });
  app.post('/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store');
    const body = await c.req.parseBody();
    if (body.grant_type === 'refresh_token') {
      const parsed = refreshRequest.safeParse(body);
      check(parsed.success && (!parsed.data.resource || parsed.data.resource === c.env.APP_ORIGIN + '/mcp'), 400, 'invalid_grant');
      return c.json(await c.var.db.transaction(db => refreshAccess(db, parsed.data)));
    }
    const req = exchange.parse(body);
    return c.var.db.transaction(async (db) => {
      const grant = await db.consume(await hash(req.code));
      check(
        grant &&
          grant.client_id === req.client_id &&
          grant.redirect_uri === req.redirect_uri &&
          Date.parse(grant.expires_at) > Date.now() &&
          grant.resource === c.env.APP_ORIGIN + '/mcp' &&
          (req.resource ?? grant.resource) === grant.resource &&
          grant.challenge === base64(await digest(req.code_verifier)),
        400,
        'invalid_grant',
      );
      const user = found(await db.user(grant.user_id));
      const client = found(await db.client(req.client_id));
      const refresh = await newRefresh(client.id);
      const access = await issue(
        db,
        { user },
        {
          label: client.name,
          scopes: grant.scopes,
          allowed_circle_ids: grant.circle_id ? [grant.circle_id] : [],
          workspace_id: grant.workspace_id,
          expires_at: future(3600),
        },
        refresh.grant,
      );
      return c.json({
        access_token: access.token,
        refresh_token: refresh.secret,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: grant.scopes.join(' '),
      });
    });
  });
}
