// Shared event source and protocol wire fixtures. No network transport is enabled by this module.
// Consumers receive opaque references only and must re-read through the authorized CTX tools.
import { z } from 'zod';
import { hash } from './crypto.ts';
import { Problem, check, reaches, type Principal, type Store } from './model.ts';

export const EVENT_EXTENSION = 'io.modelcontextprotocol/events';
export type EventProfile = 'dot-draft' | 'sep-3415';
const names = ['circle.commit', 'circle.revert'] as const;
export type EventName = typeof names[number];
const eventArguments = z.strictObject({
  circle_id: z.uuid(),
  ignore_self: z.boolean().default(true),
});
const pollParams = z.strictObject({
  name: z.enum(names),
  arguments: eventArguments,
  cursor: z.string().max(100).nullable().default(null),
  maxEvents: z.int().positive().max(100).default(50),
  maxAgeMs: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
export const eventCatalog = (profile: EventProfile, verifiedWebhookTransport = false) => names.map(name => ({
  name,
  description: name === 'circle.commit' ? 'A new commit in a readable circle.' : 'A revert commit in a readable circle.',
  delivery: profile === 'dot-draft' ? (verifiedWebhookTransport ? ['webhook'] : []) :
    (verifiedWebhookTransport ? ['poll', 'webhook'] : ['poll']),
  inputSchema: z.toJSONSchema(eventArguments, { io: 'input', target: 'draft-7' }),
  payloadSchema: {
    type: 'object', additionalProperties: false,
    properties: { circle_id: { type: 'string' }, commit_id: { type: 'string' }, head: { type: 'integer' } },
    required: ['circle_id', 'commit_id', 'head'],
  },
})).filter(event => event.delivery.length);

export function eventCapabilities(profile: EventProfile, verifiedWebhookTransport = false) {
  if (profile === 'dot-draft') return verifiedWebhookTransport ? { events: {} } : {};
  return { extensions: { [EVENT_EXTENSION]: {} } };
}

type EventRow = { id: string; circle_id: string; head: string | number; created_at: string | Date; reverts_commit_id: string | null };
export function eventOccurrence(row: EventRow) {
  return {
    eventId: 'evt_' + row.id,
    name: row.reverts_commit_id ? 'circle.revert' as const : 'circle.commit' as const,
    timestamp: new Date(row.created_at).toISOString(),
    data: { circle_id: row.circle_id, commit_id: row.id, head: Number(row.head) },
  };
}

// Use a cursor scoped to the authenticated durable token, circle, event type and filters.
// It is a position, not an authorization grant: live membership and token reach are checked first.
async function cursorScope(agentId: string, name: EventName, args: z.output<typeof eventArguments>) {
  return (await hash(JSON.stringify([agentId, name, args.circle_id, args.ignore_self]))).slice(0, 32);
}
function cursor(scope: string, head: number) { return 'v1.' + scope + '.' + head; }
function readCursor(value: string, scope: string) {
  const parts = value.split('.');
  const head = Number(parts[2]);
  check(parts.length === 3 && parts[0] === 'v1' && parts[1] === scope &&
    /^\d+$/.test(parts[2]) && Number.isSafeInteger(head), 400, 'Invalid event cursor');
  return head;
}

export async function pollEvents(db: Store, p: Principal, input: unknown) {
  const args = pollParams.parse(input);
  const agent = p.agent;
  check(agent && agent.scopes.includes('read'), 403, 'Read access required');
  const circle = (await db.memberships(p, true)).find(c => c.id === args.arguments.circle_id && !c.archived_at && reaches(agent, c));
  check(circle, 403, 'Event circle is not accessible');
  const scope = await cursorScope(agent.id, args.name, args.arguments);
  const [state] = await db.query<{ head: number | string }>(
    'SELECT coalesce(h.seq,0) AS head FROM circles c LEFT JOIN commits h ON h.id=c.head_commit_id WHERE c.id=$1', [circle.id]);
  check(state, 403, 'Event circle is not accessible');
  const head = Number(state.head);
  check(Number.isSafeInteger(head), 502, 'Event history head unavailable');
  const start = args.cursor === null ? head : readCursor(args.cursor, scope);
  check(start <= head, 400, 'Event cursor is ahead of history');
  const base = { resultType: 'complete' as const, nextPollMs: 30000 };
  if (start === head) return { ...base, events: [], cursor: cursor(scope, head), truncated: false, hasMore: false };
  // The SQL query is for a pinned history range, not a row-data query. A capped batch
  // advances only to its final returned position if there are more matching events.
  const eventType = args.name === 'circle.revert' ? 'reverts_commit_id IS NOT NULL' : 'reverts_commit_id IS NULL';
  const binds: unknown[] = [circle.id, start, head, args.maxEvents + 1, agent.id, args.arguments.ignore_self];
  const baseFilter = `circle_id=$1 AND seq>$2 AND seq<=$3 AND ${eventType} AND (NOT $6 OR author_token_id IS DISTINCT FROM $5::uuid)`;
  let truncated = false;
  let ageFilter = '';
  if (args.maxAgeMs !== undefined) {
    const cutoff = new Date(Math.max(0, Date.now() - args.maxAgeMs)).toISOString();
    binds.push(cutoff);
    const [skipped] = await db.query<{ skipped: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM commits WHERE ${baseFilter} AND created_at<$7::timestamptz) AS skipped WHERE $4::int>0`, binds);
    truncated = !!skipped?.skipped;
    ageFilter = ' AND created_at >= $7::timestamptz';
  }
  const rows = await db.query<EventRow>(
    `SELECT id,circle_id,seq AS head,created_at,reverts_commit_id FROM commits WHERE ${baseFilter}${ageFilter} ORDER BY seq LIMIT $4`, binds);
  const hasMore = rows.length > args.maxEvents;
  const events = rows.slice(0, args.maxEvents).map(eventOccurrence);
  return { ...base, events, cursor: cursor(scope, hasMore ? events.at(-1)!.data.head : head), truncated, hasMore };
}

// The two wire profiles intentionally differ. These pure codecs are tested without external I/O.
// A receiver's successful response means accepted, not that an agent executed an action.
export async function encodeEvent(profile: EventProfile, subscriptionId: string, event: ReturnType<typeof eventOccurrence>, watermark: string | null) {
  const body = JSON.stringify({ ...event, cursor: watermark });
  const messageId = profile === 'dot-draft' ? event.eventId :
    'msg_' + (await hash(JSON.stringify([subscriptionId, event.eventId]))).slice(0, 32);
  return { body, messageId };
}
export const callbackErrorCode = (profile: EventProfile) => profile === 'dot-draft' ? -32015 : -32027;
export function eventRpcError(e: unknown) {
  if (e instanceof z.ZodError) return { code: -32602, message: 'Invalid event arguments' };
  if (e instanceof Problem) return { code: e.status === 403 || e.status === 404 ? -32024 : e.status === 400 ? -32602 : -32603,
    message: e.status === 403 || e.status === 404 ? 'Event not accessible' : e.status === 400 && e.message.startsWith('Live secret rotation') ? e.message : e.status === 400 ? 'Invalid event arguments or cursor' : 'Event history unavailable' };
  return { code: -32603, message: 'Event history unavailable' };
}
