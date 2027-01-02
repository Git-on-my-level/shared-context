import type { Head } from './head-cache.ts';
import { dispatchEvents } from './mcp-event-webhook.ts';
import { clipText, jsonBytes, LIST_BYTES, takeWithin } from './bounds.ts';
// Agent-to-agent change notification: a pull feed (changes) and push webhooks on every commit.
// Deliveries carry commit metadata only, never row data: receivers pull details with their own
// token (changes, history diff, query). Push is a hint; the head-ordered changes feed is the
// source of truth, so a receiver that misses a delivery catches up from its last head.
import type { Ctx } from './auth.ts';
import { base64, bytes, hex, hmac, random, unbase64 } from './crypto.ts';
import { identifier } from './schema-refactor.ts';
import { timedProbe, lockActiveCircle, check, found, Problem, reaches, isWebhookTable, type Circle, type Database, type Query, type Token, type WebhookInput } from './model.ts';
import { assertNoSecrets, findSecret } from './secret-guard.ts';
import { hasSchemaStatements } from './sql-guard.ts';

export const WEBHOOK_CAP = 20;
// Consecutive failed deliveries before a webhook switches itself off (enabled: false).
const DISABLE_AFTER = 50;
const TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [500, 2_000];
// Share 25 s from the start of the batch across all webhooks and their serial events.
// Each attempt needs a full 10 s slot plus any retry delay. Reserve the rest of the
// Worker's 30 s waitUntil window for the outcome transaction.
const DELIVERY_BUDGET_MS = 25_000;
const DEADLINE_ERROR = 'Webhook delivery deadline reached';

// ---------------------------------------------------------------------------------------------
// URL and SSRF validation. The URL parser already canonicalizes IPv4 shorthand (2130706433,
// 0x7f.1, 0177.0.0.1) to dotted decimal and IPv6 to compressed hex, so checks run on that form.
// DNS names that resolve to private addresses cannot be checked here; Cloudflare Worker
// subrequests cannot reach private networks, and redirects are never followed.
const blockedNames = ['localhost', 'local', 'internal', 'localdomain', 'home.arpa', 'lan', 'intranet', 'corp', 'private', 'test', 'invalid', 'example'];
const v4Blocked: [number, number][] = [
  [0x00000000, 8], // "this" network
  [0x0a000000, 8], // private
  [0x64400000, 10], // carrier-grade NAT (also Alibaba metadata 100.100.100.200)
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local, including 169.254.169.254 cloud metadata
  [0xac100000, 12], // private
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // documentation
  [0xc0586300, 24], // 6to4 relay anycast
  [0xc0a80000, 16], // private
  [0xc6120000, 15], // benchmarking
  [0xc6336400, 24], // documentation
  [0xcb007100, 24], // documentation
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved and broadcast
];
function blockedV4(host: string) {
  const parts = host.split('.').map(Number);
  const n = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  return v4Blocked.some(([net, bits]) => (n >>> (32 - bits)) === (net >>> (32 - bits)));
}
function v6Groups(host: string): number[] | null {
  const [head, tail, ...rest] = host.split('::');
  if (rest.length) return null;
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  if (tail === undefined ? left.length !== 8 : fill < 1) return null;
  const groups = [...left, ...Array(fill).fill('0'), ...right].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null;
}
// Allow only global unicast (2000::/3), minus documentation, Teredo and 6to4, which embed or
// stand for addresses we cannot vet. This excludes ::, ::1, IPv4-mapped/compatible, NAT64,
// unique-local (fc00::/7, including fd00:ec2::254 metadata), link-local and multicast.
function blockedV6(host: string) {
  const g = v6Groups(host);
  if (!g) return true;
  if ((g[0] & 0xe000) !== 0x2000) return true;
  return (
    (g[0] === 0x2001 && (
      g[1] === 0 || g[1] === 0x0db8 || (g[1] === 0x0002 && g[2] === 0) ||
      (g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020
    )) ||
    g[0] === 0x2002 ||
    (g[0] === 0x3fff && (g[1] & 0xf000) === 0)
  );
}

/** Fail closed for malformed or non-public IP addresses. */
export function blockedWebhookIp(address: string) {
  if (address.includes(':')) return blockedV6(address.toLowerCase());
  const octets = address.split('.');
  return octets.length !== 4 ||
    octets.some((octet) => !/^(0|[1-9][0-9]{0,2})$/.test(octet) || Number(octet) > 255) ||
    blockedV4(address);
}

const blockedPorts = new Set(['6379', '5432', '3306', '27017', '11211', '2375', '2379', '9200']);

function normalizeWebhookUrl(u: URL) {
  u.hostname = u.hostname.replace(/\.+$/, '');
  u.hash = '';
  return u;
}

/** Validate an outbound webhook URL; returns the canonical form or throws a 400 Problem. */
export function webhookUrl(raw: string) {
  const bad = (why: string): never => {
    throw new Problem(400, 'Invalid webhook url: ' + why, { code: 'invalid_webhook_url' });
  };
  if (typeof raw !== 'string' || raw.length > 2048) bad('use an https:// URL up to 2048 characters');
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return bad('not a URL');
  }
  if (u.protocol !== 'https:') bad('only https:// is allowed');
  if (u.username || u.password) bad('credentials in the URL are not allowed; put a token in the path or query instead');
  if (u.port && u.port !== '443' && Number(u.port) < 1024) bad('use port 443 or a port of 1024 or higher');
  if (blockedPorts.has(u.port)) bad('internal service ports are not allowed');
  const host = normalizeWebhookUrl(u).hostname;
  if (host.startsWith('[')) {
    if (blockedWebhookIp(host.slice(1, -1))) bad('private, loopback, link-local and reserved IPv6 addresses are not allowed');
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    if (blockedWebhookIp(host)) bad('private, loopback, link-local, metadata and reserved IPv4 addresses are not allowed');
  } else {
    if (!host.includes('.') || host.length > 253 || host.split('.').some(label => !label || label.length > 63))
      bad('use a public, fully qualified host name');
    if (blockedNames.some((n) => host === n || host.endsWith('.' + n)))
      bad('local and internal host names are not allowed');
  }
  const url = u.toString();
  if (url.length > 2048) bad('use an https:// URL up to 2048 characters');
  return url;
}

// ---------------------------------------------------------------------------------------------
// Signing secrets and auth header values are sealed with AES-GCM under a key derived from
// SESSION_SECRET. The additional data binds each value to its webhook and purpose.
const authHeaderBinding = (webhookId: string) => webhookId + ':auth-header';
async function sealingKey(sessionSecret: string) {
  check(sessionSecret && sessionSecret.length >= 32, 502, 'Webhook signing is not configured');
  const raw = await crypto.subtle.digest('SHA-256', bytes('shared-context/webhook-secret/v1\0' + sessionSecret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function sealSecret(sessionSecret: string, webhookId: string, secret: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: bytes(webhookId) },
    await sealingKey(sessionSecret),
    bytes(secret),
  );
  return 'v1.' + base64(iv) + '.' + base64(new Uint8Array(sealed));
}
// Values sealed before a SESSION_SECRET rotation still open under the previous key.
export async function openSecret(sessionSecret: string, webhookId: string, sealed: string, previousSecret?: string): Promise<string | null> {
  try {
    const [version, iv, data, ...rest] = sealed.split('.');
    if (version !== 'v1' || rest.length) return null;
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unbase64(iv), additionalData: bytes(webhookId) },
      await sealingKey(sessionSecret),
      unbase64(data),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return previousSecret ? openSecret(previousSecret, webhookId, sealed) : null;
  }
}
/** sha256=<hex HMAC-SHA256 of the raw request body, keyed with the secret's UTF-8 bytes>. */
async function signature(secret: string, body: string) {
  return 'sha256=' + hex(await hmac(bytes(secret), body));
}

// ---------------------------------------------------------------------------------------------
// The changes feed: commits after a head, oldest first.
type CommitRow = {
  head: number | string;
  commit_id: string;
  circle_id: string;
  reverts_commit_id: string | null;
  author_agent_label: string | null;
  message: string;
  tables_touched: string[];
  created_at: string | Date;
};
type ChangeRow = CommitRow & {
  row_changes_count: number; sql_text: string; redacted_at: Date | string | null; redacted_by: string | null;
};
const commitFields =
  'seq AS head,id AS commit_id,circle_id,reverts_commit_id,author_agent_label,message,tables_touched,created_at';
function formatCommit(r: CommitRow) {
  return {
    head: Number(r.head),
    commit_id: r.commit_id,
    event: r.reverts_commit_id ? ('circle.revert' as const) : ('circle.commit' as const),
    agent: r.author_agent_label ?? null,
    summary: r.message,
    tables_touched: r.tables_touched ?? [],
    at: new Date(r.created_at).toISOString(),
  };
}
type ChangesInput = { waiting?: boolean; since_head?: number; limit: number; tables?: string[] };
type ChangesCircle = Pick<Circle, 'id' | 'slug'> & Partial<Pick<Circle, 'workspace_slug'>>;
export type HeadReader = (circle: ChangesCircle, input: ChangesInput) => Promise<Head>;
export async function readHead(q: Query, c: ChangesCircle): Promise<Head> {
  const [state] = await q<{ head: number | string; head_commit_id: string | null }>(
    'SELECT coalesce(h.seq,0) AS head,c.head_commit_id FROM circles c LEFT JOIN commits h ON h.id=c.head_commit_id WHERE c.id=$1',
    [c.id],
  );
  return { head: Number(found(state).head), head_commit_id: state.head_commit_id };
}

export async function changes(q: Query | undefined, c: ChangesCircle, input: ChangesInput, reader?: HeadReader) {
  const page = await changePage(q, c, input, LIST_BYTES, true, reader);
  return { ...page, head: page.current_head, changes: page.commits };
}

async function changePage(q: Query | undefined, c: ChangesCircle, input: ChangesInput, byteBudget: number, single = false, reader?: HeadReader) {
  const sinceHead = input.since_head ?? 0;
  // Pin the page to the head read first, so a commit landing mid-request is never skipped.
  const { head: current } = reader ? await reader(c, input) : await readHead(q!, c);
  if (sinceHead > current)
    throw new Problem(400, `since_head exceeds the current head for circle "${c.workspace_slug ? c.workspace_slug + "/" : ""}${c.slug}" (current_head: ${current})`, { current_head: current, since_head: sinceHead });
  const params: unknown[] = [c.id, sinceHead, current, input.limit + 1];
  const tables = input.tables?.length ? input.tables : undefined;
  if (tables) params.push(tables);
  const rows = !q ? [] : await q<ChangeRow & { author_token_id: string | null }>(
    `SELECT ${commitFields},author_token_id,row_changes_count,sql_text,redacted_at,redacted_by FROM commits WHERE circle_id=$1 AND seq>$2 AND seq<=$3` +
      (tables ? ' AND tables_touched && $5::text[]' : '') +
      ' ORDER BY seq LIMIT $4',
    params,
  );
  const base = {
    circle: c.slug,
    circle_id: c.id,
    current_head: current,
    ...(input.waiting ? { changed: current > sinceHead } : {}),
    since_head: sinceHead,
    untrusted_content: true,
  };
  let clipped = false;
  const candidates = rows.slice(0, input.limit).map((row) => {
    const summary = clipText(row.message, 2048);
    clipped ||= summary !== row.message;
    return {
      ...formatCommit(row),
      ...(row.redacted_at && { redacted: true, redacted_at: row.redacted_at, redacted_by: row.redacted_by, revertable: false }),
      summary,
      author_token_id: row.author_token_id,
      row_changes_count: row.row_changes_count,
      schema: !row.reverts_commit_id && hasSchemaStatements(row.sql_text),
    };
  });
  const overhead = jsonBytes({ ...base, has_more: false, next_since_head: current, commits: [], truncated: true,
    ...(single ? { head: current, changes: [] } : {}),
  });
  // A single-circle page serializes the same entries under both the legacy and multi-circle keys.
  const budget = Math.floor((byteBudget - overhead) / (single ? 2 : 1));
  if (candidates.length && jsonBytes(candidates[0]) > budget) {
    const first = candidates[0];
    first.tables_touched = [];
    first.agent = first.agent === null ? null : clipText(first.agent, 64);
    const summary = first.summary;
    first.summary = '';
    // JSON escaping can expand a byte of text into six bytes.
    const available = Math.max(0, budget - jsonBytes(first));
    first.summary = clipText(summary, Math.floor(available / 6));
    clipped = true;
  }
  const { kept: commits, truncated } = takeWithin(candidates, budget);
  const has_more = rows.length > commits.length;
  return {
    ...base,
    has_more,
    // A filtered feed can advance past non-matching commits once the page is exhausted.
    next_since_head: has_more ? (commits.at(-1)?.head ?? sinceHead) : current,
    commits,
    ...(clipped || truncated ? { truncated: true } : {}),
  };
}

export async function multiChanges(
  q: Query | undefined,
  resolve: (key: string) => Pick<Circle, 'id' | 'slug' | 'workspace_slug'> | Promise<Pick<Circle, 'id' | 'slug' | 'workspace_slug'>>,
  input: ChangesInput & { circles: string[]; since_heads?: Record<string, number> },
  reader?: HeadReader,
) {
  const requested = new Map<string, { key: string; circle: Pick<Circle, 'id' | 'slug' | 'workspace_slug'> }>();
  for (const key of new Set(input.circles)) {
    const circle = await resolve(key);
    if (!requested.has(circle.id)) requested.set(circle.id, { key, circle });
  }
  const cursors = new Map<string, number>();
  for (const [key, head] of Object.entries(input.since_heads ?? {})) {
    const safeKey = safeMetadata(key);
    const circle = await Promise.resolve().then(() => resolve(key)).catch((error: unknown) => {
      if (error instanceof Problem && [403, 404].includes(error.status))
        throw new Problem(400, `since_heads key "${safeKey}" does not resolve to a readable circle`);
      throw error;
    });
    check(requested.has(circle.id), 400, `since_heads key "${safeKey}" does not match a requested circle`);
    check(!cursors.has(circle.id) || cursors.get(circle.id) === head, 400,
      `Conflicting since_heads cursors for circle "${safeKey}"`);
    cursors.set(circle.id, head);
  }
  // Reserve space for the outer envelope and the alias and cursor overhead on each page.
  const budget = Math.floor((LIST_BYTES - 64) / requested.size);
  const circles = [];
  for (const { key, circle } of requested.values()) {
    const since_head = cursors.get(circle.id) ?? 0;
    const pageBudget = budget - 64 - 2 * jsonBytes(key);
    const { commits, ...page } = await changePage(q, circle, { ...input, since_head }, pageBudget, false, reader);
    circles.push({ ...page, circle: key, head: page.current_head, changes: commits });
  }
  return {
    circles,
    next_since_heads: Object.fromEntries(circles.map((page) => [page.circle, page.next_since_head])),
    ...(circles.some((page) => page.truncated) ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Webhook records.
type WebhookRow = {
  id: string;
  circle_id: string;
  url: string;
  tables_filter: string[];
  row_match: NonNullable<WebhookInput['row_match']> | null;
  ignore_self: boolean;
  enabled: boolean;
  created_by_token_id: string | null;
  created_by_user_id: string;
  created_by_email?: string | null;
  creator_expires_at?: string | Date | null;
  creator_revoked_at?: string | Date | null;
  last_delivered_at: string | Date | null;
  last_status: number | null;
  last_error: string | null;
  failure_count: number;
  created_at: string | Date;
  auth_header_name: string | null;
  has_auth_header: boolean;
};
const fields =
  'w.id,w.circle_id,w.url,w.tables_filter,w.row_match,w.ignore_self,w.enabled,w.created_by_token_id,w.created_by_user_id,' +
  'w.last_delivered_at,w.last_status,w.last_error,w.failure_count,w.created_at,u.email AS created_by_email,' +
  'w.auth_header_name,(w.auth_header_name IS NOT NULL OR w.auth_header_sealed IS NOT NULL) AS has_auth_header';
const iso = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());
type Creator = { user_id: string; token_id: string | null };
/** Who may delete: the creating token (or, for a human, the creating user), or an admin. */
export const createdBy = (w: Pick<WebhookRow, 'created_by_token_id' | 'created_by_user_id'>, by: Creator) =>
  by.token_id ? w.created_by_token_id === by.token_id : w.created_by_user_id === by.user_id;
function redactedOrigin(raw: string) {
  try { return new URL(raw).origin + '/…'; }
  catch { return '[redacted]'; }
}
const safeMetadata = (value: string) => (findSecret(value) ? '[redacted]' : value);
export function formatWebhookWarnings(tables: string[], present: ReadonlySet<string>) {
  return tables
    .filter((name) => !present.has(name))
    .map((name) => `Table "${safeMetadata(name)}" does not exist in this circle yet`);
}
// Only the creator sees the full URL (it may carry a receiver token); others see its origin.
export function formatWebhook(w: WebhookRow, c: Pick<Circle, 'id' | 'slug'> & Partial<Pick<Circle, 'workspace_slug'>>, access: { can_delete: boolean; mine: boolean }) {
  return {
    id: w.id,
    circle: c.slug,
    circle_id: c.id,
    url: access.mine ? w.url : redactedOrigin(w.url),
    url_redacted: !access.mine,
    tables_filter: (w.tables_filter ?? []).map(safeMetadata),
    row_match: w.row_match,
    ignore_self: !!w.ignore_self,
    enabled: !!w.enabled,
    has_auth_header: !!w.has_auth_header,
    auth_header_name: w.auth_header_name,
    ...(!w.creator_revoked_at && w.creator_expires_at && new Date(w.creator_expires_at).getTime() <= Date.now()
      ? { paused: 'creator token expired' }
      : {}),
    created_by_email: w.created_by_email ?? null,
    created_by_token_id: w.created_by_token_id,
    last_delivered_at: iso(w.last_delivered_at),
    last_status: w.last_status ?? null,
    last_error: w.last_error ?? null,
    failure_count: Number(w.failure_count ?? 0),
    created_at: iso(w.created_at),
    can_delete: access.can_delete,
    mine: access.mine,
  };
}
export function listWebhooks(q: Query, circleId: string) {
  return q<WebhookRow>(
    `SELECT ${fields},coalesce(t.refresh_expires_at,t.expires_at) AS creator_expires_at,t.revoked_at AS creator_revoked_at
     FROM circle_webhooks w LEFT JOIN users u ON u.id=w.created_by_user_id
     LEFT JOIN agent_tokens t ON t.id=w.created_by_token_id
     WHERE w.circle_id=$1 ORDER BY w.created_at,w.id`,
    [circleId],
  );
}
export async function getWebhook(q: Query, circleId: string, webhookId: string) {
  return found(
    (
      await q<WebhookRow>(
        `SELECT ${fields} FROM circle_webhooks w LEFT JOIN users u ON u.id=w.created_by_user_id
         WHERE w.circle_id=$1 AND w.id=$2 FOR UPDATE OF w`,
        [circleId, webhookId],
      )
    )[0],
  );
}
// Caller holds lockActiveCircle(q, circleId) before locking the webhook row via getWebhook().
export async function deleteWebhook(q: Query, circleId: string, webhookId: string) {
  await q('DELETE FROM circle_webhooks WHERE circle_id=$1 AND id=$2', [circleId, webhookId]);
  return { ok: true, deleted: true, id: webhookId };
}
export async function createWebhook(
  q: Query,
  sessionSecret: string,
  c: Pick<Circle, 'id' | 'slug' | 'workspace_id' | 'schema_name'>,
  by: Creator,
  input: WebhookInput,
) {
  await lockActiveCircle(q, c.id);
  const url = webhookUrl(input.url);
  assertNoSecrets(input.row_match);
  const rowMatch = input.row_match === undefined ? null : JSON.stringify(input.row_match);
  const filter = input.tables_filter ?? [];
  for (const [index, name] of filter.entries()) {
    assertNoSecrets(name);
    check(isWebhookTable(name), 400, `tables_filter.${index}: Invalid SQL identifier ${JSON.stringify(name.slice(0, 80))}`);
  }
  const tables = [...new Set(filter)];
  const present = new Set((tables.length ? await q<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) AND c.relkind IN ('r','p')`,
    [c.schema_name, tables],
  ) : []).map((row) => row.relname));
  const warnings = formatWebhookWarnings(tables, present);

  // Serialize registrations for both the upsert and cap. Lock existing rows against concurrent deletion.
  await q('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_webhooks:' + c.id]);
  const rows = await q<Pick<WebhookRow, 'id' | 'url' | 'created_by_user_id'>>(
    'SELECT id,url,created_by_user_id FROM circle_webhooks WHERE circle_id=$1 ORDER BY created_at,id FOR UPDATE', [c.id],
  );
  const existing = rows.find((w) => {
    if (w.created_by_user_id !== by.user_id) return false;
    try { return normalizeWebhookUrl(new URL(w.url)).href === url; }
    catch { return false; }
  });
  if (!existing && rows.length >= WEBHOOK_CAP)
    throw new Problem(409, 'This circle already has ' + WEBHOOK_CAP + ' webhooks; delete one first', {
      code: 'webhook_limit',
      limit: WEBHOOK_CAP,
    });
  const id = existing?.id ?? crypto.randomUUID();
  const secret = 'whsec_' + random();
  const sealed = await sealSecret(sessionSecret, id, secret);
  const authHeaderName = input.auth_header?.name ?? null;
  const authHeaderSealed = input.auth_header
    ? await sealSecret(sessionSecret, authHeaderBinding(id), input.auth_header.value)
    : null;
  const ignoreSelf = input.ignore_self ?? true;
  if (existing) await q(
    `UPDATE circle_webhooks SET url=$2,signing_secret=$3,tables_filter=$4,ignore_self=$5,created_by_token_id=$6,
       auth_header_name=CASE WHEN $7 THEN $8 ELSE auth_header_name END,
       auth_header_sealed=CASE WHEN $7 THEN $9 ELSE auth_header_sealed END,
       row_match=$10,enabled=true,failure_count=0 WHERE id=$1`,
    [id, url, sealed, tables, ignoreSelf, by.token_id, input.auth_header !== undefined, authHeaderName, authHeaderSealed, rowMatch],
  );
  else await q(
    `INSERT INTO circle_webhooks(id,circle_id,workspace_id,url,signing_secret,tables_filter,ignore_self,created_by_token_id,created_by_user_id,
       auth_header_name,auth_header_sealed,row_match) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, c.id, c.workspace_id, url, sealed, tables, ignoreSelf, by.token_id, by.user_id, authHeaderName, authHeaderSealed, rowMatch],
  );
  return {
    webhook: formatWebhook(await getWebhook(q, c.id, id), c, { can_delete: true, mine: true }),
    secret,
    warnings,
    secret_note:
      'Shown once. Store it in a secret store. Verify each delivery: X-Shared-Context-Signature equals ' +
      '"sha256=" + hex(HMAC-SHA256(key = this secret as UTF-8, message = raw request body)); compare in constant time.',
    untrusted_content: true,
  };
}

// ---------------------------------------------------------------------------------------------
// Delivery. Commits record an event in a per-request outbox; it is delivered only after the
// request's transaction commits, off the response path (waitUntil), in its own transactions.
export type CommitEvent = { circle_id: string; commit_id: string; token_id: string | null; user_id: string };
export async function queueCommitWebhooks(q: Query, outbox: CommitEvent[], events: CommitEvent[], eventDelivery = false) {
  if (!events.length) return;
  const hooks = await q<{ circle_id: string }>(
    'SELECT DISTINCT circle_id FROM circle_webhooks WHERE circle_id=ANY($1::uuid[]) AND enabled' + (eventDelivery ? ' UNION SELECT circle_id FROM mcp_event_subscriptions WHERE circle_id=ANY($1::uuid[]) AND expires_at>now()' : ''),
    [events.map((event) => event.circle_id)],
  );
  const enabled = new Set(hooks.map((hook) => hook.circle_id));
  outbox.push(...events.filter((event) => enabled.has(event.circle_id)));
}

export type Deliver = (input: string, init: RequestInit) => Promise<Response>;

type Target = WebhookRow & { schema_name: string; slug: string; workspace_id: string; signing_secret: string; auth_header_sealed: string | null };
type Attempt = { id: string; signing_secret: string; ok: boolean; status: number | null; error: string | null };

function failedAttempt(w: Target, error: string): Attempt {
  return { id: w.id, signing_secret: w.signing_secret, ok: false, status: null, error };
}

export function scheduleWebhooks(c: Ctx, events: CommitEvent[]) {
  if (!events.length) return;
  const native = c.var.eventTransport ? dispatchEvents(c.var.db,c.var.eventTransport,c.env.SESSION_SECRET,[...new Set(events.map(e=>e.circle_id))],c.env.PREVIOUS_SESSION_SECRET) : Promise.resolve();
  const task = Promise.allSettled([deliverWebhooks(c.var.db, c.env.SESSION_SECRET, c.var.deliver, events, undefined, c.env.PREVIOUS_SESSION_SECRET), native]).then((settled) => {
    if (settled.some((r) => r.status === 'rejected')) console.warn('Webhook delivery failed');
  });
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // No Worker execution context (local runners): the task still runs, detached.
  }
}

async function post(
  send: Deliver, w: Target, secret: string, authHeader: string | null,
  event: ReturnType<typeof formatCommit>, hasTime: (delay?: number) => boolean,
): Promise<Attempt> {
  // Use an explicit allowlist even if the pull feed grows new fields. Legacy
  // rows can predate the credential checks at commit and registration time.
  const body = JSON.stringify({
    event: event.event, circle: safeMetadata(w.slug), circle_id: w.circle_id,
    head: event.head, commit_id: event.commit_id, agent: event.agent === null ? null : safeMetadata(event.agent),
    summary: safeMetadata(event.summary), tables_touched: event.tables_touched.map(safeMetadata), at: event.at,
  });
  let url: string;
  try {
    url = webhookUrl(w.url);
  } catch {
    return failedAttempt(w, 'Invalid webhook URL');
  }
  const headers = new Headers({
    'Content-Type': 'application/json',
    'User-Agent': 'SharedContext-Webhooks/1',
    'X-Shared-Context-Event': event.event,
    'X-Shared-Context-Delivery': crypto.randomUUID(),
    'X-Shared-Context-Webhook': w.id,
    'X-Shared-Context-Signature': await signature(secret, body),
  });
  if (w.auth_header_name && authHeader !== null) {
    try {
      headers.set(w.auth_header_name, authHeader);
    } catch {
      return failedAttempt(w, 'Invalid webhook auth header. Re-register with a valid auth_header or null');
    }
  }

  let status: number | null = null;
  let error: string | null = DEADLINE_ERROR;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt) {
      const delay = RETRY_DELAYS_MS[attempt - 1] * (0.8 + Math.random() * 0.4);
      if (!hasTime(delay)) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    // Signing the request or waiting for the retry timer can use up the remaining time.
    if (!hasTime()) break;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Bound the wait even if a transport is still resolving DNS or misses the abort signal.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(controller.signal.reason);
      }, TIMEOUT_MS);
    });
    try {
      const response = await Promise.race([timeout, send(url, { method: 'POST', redirect: 'manual', signal: controller.signal, headers, body })]);
      void response.body?.cancel().catch(() => {});
      status = response.status;
      error = response.ok ? null : 'HTTP ' + status;
      if (![408, 425, 429].includes(status) && !(status >= 500 && status < 600)) break;
    } catch (e) {
      // Transport errors can contain request headers. Record only fixed messages.
      status = null;
      if (e instanceof Problem) {
        error = 'Delivery blocked';
        break;
      }
      error = controller.signal.aborted || (e instanceof Error && e.name === 'TimeoutError')
        ? 'Timed out after ' + TIMEOUT_MS / 1000 + 's' : 'Network error';
    } finally {
      clearTimeout(timer);
    }
  }
  return { id: w.id, signing_secret: w.signing_secret, ok: error === null, status, error };
}

// Compare in Postgres to preserve numeric precision and keep row images out of Worker memory.
// One pass identifies exact matches and only those UPDATEs that need unchanged columns.
async function matchRows(q: Query, row: CommitRow, hooks: Target[]) {
  const filters = hooks.map(({ id, tables_filter, row_match }) => ({ id, tables_filter, row_match }));
  const params = [row.circle_id, row.commit_id, JSON.stringify(filters)];
  const predicate = `CASE WHEN jsonb_typeof(f.value)='array'
    THEN f.value @> jsonb_build_array(c.candidate->f.key)
    ELSE f.value = c.candidate->f.key END`;
  const checks = await q<{ id: string; table_name: string; missing: boolean; keys: string[] }>(
    `WITH changes AS MATERIALIZED (
       SELECT table_name,op,pk,pk || CASE WHEN op='DELETE' THEN before_diff ELSE after_diff END AS candidate
       FROM commit_changes WHERE circle_id=$1 AND commit_id=$2
     )
     SELECT DISTINCT h.id,c.table_name,ARRAY(SELECT jsonb_object_keys(c.pk) ORDER BY 1) AS keys,
       c.op='UPDATE' AND NOT (c.candidate ?& ARRAY(SELECT jsonb_object_keys(h.row_match))) AS missing
     FROM jsonb_to_recordset($3::jsonb) AS h(id uuid, tables_filter text[], row_match jsonb)
     JOIN changes c ON cardinality(h.tables_filter)=0 OR c.table_name=ANY(h.tables_filter)
     WHERE NOT EXISTS (
       SELECT FROM jsonb_each(h.row_match) f
       WHERE (c.op<>'UPDATE' OR c.candidate ? f.key) AND (${predicate}) IS NOT TRUE
     )`, params);
  const matched = new Set(checks.filter(r => !r.missing).map(r => r.id));
  // Batch by table (at most 500 captured changes). An unavailable live image is
  // inconclusive, so keep the metadata notification and let the consumer pull.
  const pending = new Map<string, { keys: string[]; ids: string[] }>();
  for (const { table_name, keys, id, missing } of checks) {
    if (!missing || matched.has(id)) continue;
    if (!pending.has(table_name)) pending.set(table_name, { keys, ids: [] });
    pending.get(table_name)!.ids.push(id);
  }
  for (const [name, { keys, ids }] of pending) {
    const table = identifier(hooks[0].schema_name) + '.' + identifier(name);
    const join = keys.map(k => 'r.' + identifier(k) + '=k.' + identifier(k)).join(' AND ');
    const found = join && await timedProbe(q, 'webhook_live', () => q<{ id: string }>(
      `WITH candidates AS MATERIALIZED (
         SELECT d.pk || d.after_diff AS audit, live.image IS NOT NULL AS present,
           coalesce(live.image,'{}'::jsonb) || d.pk || d.after_diff AS candidate
         FROM commit_changes d
         CROSS JOIN LATERAL jsonb_populate_record(NULL::${table},d.pk) k
         LEFT JOIN LATERAL (SELECT to_jsonb(r) AS image FROM ${table} r WHERE ${join} LIMIT 1) live ON true
         WHERE d.circle_id=$1 AND d.commit_id=$2 AND d.op='UPDATE' AND d.table_name=$4
       )
       SELECT h.id FROM jsonb_to_recordset($3::jsonb) AS h(id uuid, row_match jsonb)
       WHERE h.id=ANY($5::uuid[]) AND EXISTS (
         SELECT FROM candidates c
         WHERE NOT (c.audit ?& ARRAY(SELECT jsonb_object_keys(h.row_match)))
           AND NOT EXISTS (SELECT FROM jsonb_each(h.row_match) f
             WHERE (c.present OR c.audit ? f.key) AND (${predicate}) IS NOT TRUE)
       )`, [...params, name, ids]));
    for (const id of found ? found.map(r => r.id) : ids) matched.add(id);
  }
  return matched;
}

export async function deliverWebhooks(db: Database, sessionSecret: string, send: Deliver, events: CommitEvent[], now = Date.now, previousSecret?: string) {
  if (!events.length) return [];
  const deadline = now() + DELIVERY_BUDGET_MS;
  const hasTime = (delay = 0) => now() + delay + TIMEOUT_MS <= deadline;
  const circleIds = [...new Set(events.map(e => e.circle_id))];
  const loaded = await db.transaction(async (s) => {
    // Only webhooks whose creator is still a circle member; token reach is checked below.
    const hooks = await s.query<Target>(
      `SELECT ${fields},w.signing_secret,w.auth_header_sealed,c.slug,c.workspace_id,c.schema_name FROM circle_webhooks w
       JOIN circles c ON c.id=w.circle_id
       JOIN circle_members m ON m.circle_id=w.circle_id AND m.user_id=w.created_by_user_id
       JOIN workspace_members wm ON wm.workspace_id=c.workspace_id AND wm.user_id=m.user_id
       LEFT JOIN users u ON u.id=w.created_by_user_id
       WHERE w.circle_id=ANY($1::uuid[]) AND w.enabled AND c.archived_at IS NULL ORDER BY w.created_at,w.id`,
      [circleIds],
    );
    if (!hooks.length) return null;
    const tokenIds = [...new Set(hooks.map((h) => h.created_by_token_id).filter((t): t is string => !!t))];
    const tokens = tokenIds.length
      ? await s.query<Pick<Token, 'id' | 'allowed_circle_ids' | 'workspace_id' | 'scopes' | 'revoked_at' | 'expires_at'>>(
          // OAuth hooks belong to the live grant even between access-token renewals.
          'SELECT id,allowed_circle_ids,workspace_id,scopes,revoked_at,coalesce(refresh_expires_at,expires_at) AS expires_at FROM agent_tokens WHERE id=ANY($1::uuid[])',
          [tokenIds],
        )
      : [];
    const byToken = new Map(tokens.map(t => [t.id, t]));
    const live = hooks.filter(w => {
      if (!w.created_by_token_id) return true;
      const t = byToken.get(w.created_by_token_id);
      return t && !t.revoked_at && (!t.expires_at || new Date(t.expires_at).getTime() > now()) &&
        t.scopes.includes('read') && reaches(t, { id: w.circle_id, workspace_id: w.workspace_id });
    });
    const commits = await s.query<CommitRow & { truncated: boolean }>(
      `SELECT ${commitFields},truncated FROM commits WHERE id=ANY($1::uuid[])`, [events.map(e => e.commit_id)],
    );
    const byId = new Map(commits.map(c => [c.commit_id, c]));
    const pending = new Map<Target, CommitRow[]>(live.map(w => [w, []]));
    for (const event of events) {
      const row = byId.get(event.commit_id);
      if (!row || row.circle_id !== event.circle_id) continue;
      const candidates = live.filter(w => {
        if (w.circle_id !== row.circle_id) return false;
        const self = w.created_by_token_id
          ? w.created_by_token_id === event.token_id
          : !event.token_id && w.created_by_user_id === event.user_id;
        if (w.ignore_self && self) return false;
        return !w.tables_filter.length || row.tables_touched.some(t => w.tables_filter.includes(t));
      });
      // Uncaptured rows may match any filter. Keep the self and table checks above.
      const filtered = row.truncated ? [] : candidates.filter(w => w.row_match != null);
      const matches = filtered.length ? await matchRows(s.query, row, filtered) : null;
      for (const w of candidates)
        if (!matches || !w.row_match || matches.has(w.id)) pending.get(w)!.push(row);
    }
    return pending;
  }, true);
  if (!loaded) return [];
  const attempts = await Promise.all(
    [...loaded].map(async ([w, rows]) => {
      const done: Attempt[] = [];
      let secret: string | null | undefined;
      let authHeader: string | null = null;
      let error: string | null = null;
      try {
        for (const row of rows) {
          if (!hasTime()) {
            done.push(failedAttempt(w, DEADLINE_ERROR));
            break;
          }
          if (secret === undefined) {
            secret = await openSecret(sessionSecret, w.id, w.signing_secret, previousSecret);
            if (!secret) {
              error = 'Signing secret unreadable (server key changed). Re-register this webhook';
              if (w.has_auth_header) error += ' with a new auth_header or null';
            } else if (w.has_auth_header) {
              if (w.auth_header_name && w.auth_header_sealed)
                authHeader = await openSecret(sessionSecret, authHeaderBinding(w.id), w.auth_header_sealed, previousSecret);
              if (authHeader === null) error = 'Auth header unreadable. Re-register this webhook with a new auth_header or null';
            }
          }
          const outcome = secret && !error
            ? await post(send, w, secret, authHeader, formatCommit(row), hasTime)
            : failedAttempt(w, error ?? 'Webhook delivery failed');
          done.push(outcome);
          // Record the first skipped event and stop processing this webhook's backlog.
          if (outcome.error === DEADLINE_ERROR) break;
        }
      } catch {
        done.push(failedAttempt(w, 'Webhook delivery failed'));
      }
      return done;
    }),
  );
  const results = attempts.flat();
  if (!results.length) return results;
  // Record outcomes in deterministic webhook ID order to avoid cross-circle lock inversions.
  // Stable sort preserves per-webhook delivery sequence when multiple events ran for one hook.
  // A failure here never affects the commit, which is already durable.
  // A delivery started before re-registration must not change the new registration's state.
  const ordered = [...results].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  await db.transaction(async (s) => {
    for (const a of ordered)
      await s.query(
        `UPDATE circle_webhooks SET last_delivered_at=now(),last_status=$2,last_error=$3,
           failure_count=CASE WHEN $4 THEN 0 ELSE failure_count+1 END,
           enabled=CASE WHEN $4 OR failure_count+1<$5 THEN enabled ELSE false END
         WHERE id=$1 AND signing_secret=$6`,
        [a.id, a.status, a.error, a.ok, DISABLE_AFTER, a.signing_secret],
      );
  });
  return results;
}
