import {
  canWriteCircle,
  check,
  found,
  requireActiveCircle,
  Problem,
  type Circle,
  type ExpectedHead,
  type Principal,
  type Query,
} from '../model.ts';
import type { Statement } from './statements.ts';

export type Gate = {
  archived_at: Circle['archived_at'];
  head: number | string;
  head_commit_id: string | null;
  allow_agent_ddl: boolean;
  role: Circle['role'] | null;
  admin: boolean;
};

export function isCircleAdmin(p: Principal, gate: Gate) {
  return (gate.role === 'owner' || gate.admin) && (!p.agent || p.agent.scopes.includes('admin'));
}

function schemaLocked({ sql, index }: Statement) {
  return new Problem(
    403,
    'Schema changes are locked in this circle (allow_agent_ddl is off). Use the existing tables ' +
      'and views (run discover to see them) and row changes only. If a new table or column is truly ' +
      'needed, tell your human: this circle predates day-1 agent schema shaping and its owner can ' +
      'enable allow_agent_ddl through the API (PATCH /api/circles/:slug).',
    { allow_agent_ddl: false, blocked_statement: sql.slice(0, 120), ...(index === undefined ? {} : { statement: index }) },
  );
}

// Check once to fail fast, then under the circle row lock before deciding whether to advance the head.
// DDL and shared-executor writes also recheck after taking the schema lock.
export async function gate(q: Query, c: Circle, p: Principal, expected?: ExpectedHead, ddl?: Statement, reverting = false) {
  check(!p.agent || canWriteCircle(p.agent, c), 403, 'Write scope required');
  const state = found((await q<Gate>(gateSql, [c.id, p.user.id]))[0]);
  check(state.role === 'owner' || state.role === 'editor' || (reverting && state.admin && state.role), 403, 'Write access required');
  requireActiveCircle(state.archived_at);
  const head = Number(state.head);
  if (typeof expected === 'number' && expected > head)
    throw new Problem(409, `expected_head ${expected} is ahead of the circle's current head ${head}; did an earlier commit fail?`, {
      code: 'head_ahead',
      head,
      head_commit_id: state.head_commit_id,
      expected_head: expected,
    });
  const current = typeof expected === 'number' ? head : state.head_commit_id;
  const expectedValue = typeof expected === 'string' ? expected.toLowerCase() : expected;
  if (expectedValue !== undefined && expectedValue !== current) {
    const [prior] = typeof expected === 'string'
      ? await q<{ seq: number | string }>('SELECT seq FROM commits WHERE circle_id=$1 AND id=$2', [c.id, expectedValue])
      : [];
    const cursor = typeof expected === 'number' ? expected : Number(prior?.seq ?? 0);
    throw new Problem(409, 'Head changed. Review history and retry.', {
      code: 'head_conflict',
      head,
      head_commit_id: state.head_commit_id,
      expected_head: expected,
      commits_since: Math.max(0, head - cursor),
    });
  }
  if (p.agent && ddl && !state.allow_agent_ddl) throw schemaLocked(ddl);
  return { ...state, head };
}
export const gateSql = `SELECT c.head_commit_id,c.allow_agent_ddl,c.archived_at,coalesce(h.seq,0) AS head,
  (SELECT m.role FROM circle_members m JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=m.user_id
    WHERE m.circle_id=c.id AND m.user_id=$2) AS role
  ,EXISTS (SELECT 1 FROM workspace_members w WHERE w.workspace_id=c.workspace_id AND w.user_id=$2 AND w.role IN ('owner','admin')) AS admin
  FROM circles c LEFT JOIN commits h ON h.id=c.head_commit_id WHERE c.id=$1`;
