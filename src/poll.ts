import type { z } from 'zod';
import { agentBearer, bearer, human, hasSessionCookie, seenBy, type Ctx } from './auth.ts';
import { hash } from './crypto.ts';
import { authCache, circleCache, live, unchanged, type AuthData, type AuthResult, type HeadCacheStub, type Readable } from './head-cache.ts';
import { check, changesInput, waitQuery, reaches, resolveCircle, validChangesSelection, type Circle, type Principal, type Query } from './model.ts';
import { changes, multiChanges, readHead, type HeadReader } from './webhooks.ts';
import { cachedUsage } from './usage.ts';

export type Poll = { stub: HeadCacheStub; auth: AuthResult };
const header = 'X-Head-Cache';

export async function preparePoll(c: Ctx) {
  const { path, method } = c.req;
  if (!(method === 'POST' && (path === '/api/changes' || path === '/mcp')) &&
      !(method === 'GET' && /^\/api\/circles\/[^/]+\/(head|changes)$/.test(path))) return;
  const ns = c.env.HEAD_CACHE;
  const token = agentBearer(c);
  if (!ns || !token || hasSessionCookie(c)) {
    c.header(header, 'bypass');
    return;
  }
  c.header(header, 'miss');
  try {
    let poll = c.var.cachedAuth;
    if (!poll) {
      const stub = authCache(ns, await hash(token));
      poll = { stub, auth: await stub.getAuth() };
    }
    // No rate route was ever stored for this credential. Authenticate once against the
    // database to learn it, and prime both cache entries from that request.
    if (c.var.primeRate) poll = { stub: poll.stub, auth: { hit: false, generation: poll.auth.generation } };
    c.set('poll', poll);
  } catch {
    console.warn('Auth cache read failed');
  }
}

export function cachedPrincipal(c: Ctx) {
  const auth = c.var.poll?.auth;
  if (auth?.hit && live(auth.data.principal.agent)) return auth.data.principal;
}

export async function primeAuth(c: Ctx, memberships: Circle[], principal: Principal) {
  const poll = c.var.poll;
  const agent = principal.agent;
  if (!poll?.auth || (poll.auth.hit && poll.auth.data.circles.length) || !agent?.scopes.includes('read')) return;
  const circles = memberships.filter(circle => reaches(agent, circle)).map(
    ({ id, slug, aliases, workspace_id, workspace_slug, workspace_aliases, archived_at, role }) =>
      ({ id, slug, aliases, workspace_id, workspace_slug, workspace_aliases, archived_at, role }));
  await poll.stub.primeAuth({
    expectedGeneration: poll.auth.generation,
    data: { principal: { user: principal.user, agent }, circles, cached_at_ms: Date.now() },
  }).catch(() => console.warn('Auth cache prime failed'));
}

export async function primeStateless(c: Ctx, principal: AuthData['principal']) {
  const poll = c.var.poll;
  if (!poll) return;
  // Do not extend the lifetime of previously cached memberships without re-reading them.
  await poll.stub.primeAuth({
    expectedGeneration: poll.auth.generation,
    data: { principal, circles: [], usage_workspace_id: c.var.usage.workspace_id, cached_at_ms: Date.now() },
  }).catch(() => console.warn('Auth cache prime failed'));
}

export async function cachedStateless(c: Ctx, clientInfo: unknown) {
  const auth = c.var.poll?.auth;
  if (!auth?.hit) return false;
  const { principal, usage_workspace_id, circles } = auth.data;
  const { agent } = principal;
  const { host, client } = seenBy(c, clientInfo);
  if (!live(agent) || (host && host !== agent.last_host) || (client && client !== agent.last_client)) return false;
  // Match record(): circle tokens use their first accessible membership by slug,
  // and only a single-circle grant charges that circle directly.
  const ids = agent.allowed_circle_ids;
  const workspace_id = ids.length ? usage_workspace_id ?? circles[0]?.workspace_id : agent.workspace_id;
  if (workspace_id) await cachedUsage(c, principal, { workspace_id, id: ids.length === 1 ? ids[0] : '' });
  c.header(header, 'hit');
  return true;
}

export function databaseHead(c: Ctx, q: Query): HeadReader {
  return async circle => {
    const ns = c.env.HEAD_CACHE;
    if (!ns) return readHead(q, circle);
    (c.var.usage.circleIds ??= new Set()).add(circle.id);
    let stub: HeadCacheStub;
    let state;
    try {
      stub = circleCache(ns, circle.id);
      state = await stub.getCircleHead();
    } catch {
      return readHead(q, circle);
    }
    const head = await readHead(q, circle);
    if (state.known && (state.head !== head.head || state.head_commit_id !== head.head_commit_id))
      await stub.invalidateCircleHead().catch(() => console.warn('Head invalidation failed'));
    if (!state.known && Number.isSafeInteger(head.head))
      await stub.primeCircleHead({ ...head, expectedGeneration: state.generation })
        .catch(() => console.warn('Head cache prime failed'));
    return head;
  };
}

// Authenticate before admission, release any cold-start DB connection, then
// refresh auth after the wait so a revoked grant cannot receive a new head.
export async function waitForHead(c: Ctx, key: string, feed = false) {
  const { since_head, wait_seconds } = waitQuery.parse(c.req.query());
  if (!wait_seconds || (feed && since_head === undefined)) return since_head;
  const ns = c.env.HEAD_CACHE;
  const poll = c.var.poll;
  const auth = poll?.auth;
  let start: { id: string; head: number } | undefined;
  if (ns && auth?.hit && auth.data.circles.length && live(auth.data.principal.agent)) {
    const { agent } = auth.data.principal;
    if (agent.scopes.includes('read')) {
      const circle = resolveCircle(auth.data.circles.filter(row => row.role && reaches(agent, row)), key);
      const cached = await circleCache(ns, circle.id).getCircleHead().catch(() => null);
      if (cached?.known && cached.head !== null) start = { id: circle.id, head: cached.head };
    }
  }
  start ??= await c.var.db.transaction(async db => {
    const p = agentBearer(c) ? await bearer(c, db) : await human(c, db);
    const memberships = await db.memberships(p, true);
    const { agent } = p;
    check(!agent || agent.scopes.includes('read'), 403, 'Read access required');
    const row = resolveCircle(memberships.filter(r => r.role && (!agent || reaches(agent, r))), key,
      agent && { agent, memberships });
    await primeAuth(c, memberships, p);
    const { head } = await databaseHead(c, db.query)(row, { limit: 1 });
    return { id: row.id, head };
  }, true);
  const since = since_head ?? start.head;
  if (start.head <= since && !(feed && since > start.head)) {
    if (ns) await circleCache(ns, start.id).waitForHead(since, wait_seconds).catch(() => {
      console.warn('Head wait failed');
    });
    else await new Promise(resolve => setTimeout(resolve, wait_seconds * 1000));
  }
  if (poll) {
    try { poll.auth = await poll.stub.getAuth(); }
    catch { c.set('poll', undefined); }
  }
  return since;
}

export async function cachedPoll(c: Ctx, input: z.infer<typeof changesInput> | { key: string; since?: number }) {
  const auth = c.var.poll?.auth;
  if (!auth?.hit) return;
  const { principal, circles } = auth.data;
  const { agent } = principal;
  if (!circles.length || !agent.scopes.includes('read') || !live(agent)) return;
  const readable = circles.filter(row => row.role && reaches(agent, row));
  let first: Readable | undefined;
  const select = (key?: string) => {
    const active = key ? readable : readable.filter(row => !row.archived_at);
    if (!key && active.length !== 1) throw Error();
    const circle = key ? resolveCircle(active, key) : active[0];
    first ??= circle;
    return circle;
  };
  const reader: HeadReader = async (circle, args) => {
    const state = await circleCache(c.env.HEAD_CACHE!, circle.id).getCircleHead();
    if (!state.known || state.head === null || !Number.isSafeInteger(state.head) ||
        (!('key' in input) && !unchanged(state, args.since_head!, args.tables))) throw Error();
    return { head: state.head, head_commit_id: state.head_commit_id };
  };
  let result;
  try {
    if ('key' in input) {
      const circle = select(input.key);
      const head = await reader(circle, { limit: 1 });
      result = { circle: circle.slug, circle_id: circle.id, ...head,
        ...(input.since === undefined ? {} : { changed: head.head > input.since }) };
    } else {
      if (!validChangesSelection(input)) return;
      if (input.circles) {
        if (!input.since_heads) return;
        result = await multiChanges(undefined, select, { ...input, circles: input.circles }, reader);
      } else {
        if (input.since_head === undefined) return;
        result = await changes(undefined, select(input.circle), input, reader);
      }
    }
  } catch {
    // Missing, ambiguous or inaccessible references and changed heads use the normal diagnostics.
    return;
  }
  if (!first || !live(agent)) return;
  await cachedUsage(c, principal, first);
  c.header(header, 'hit');
  return result;
}
