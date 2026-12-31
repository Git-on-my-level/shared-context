import type { Circle, Principal, Query } from '../model.ts';
import { identifier as quote } from '../schema-refactor.ts';

export const shared = 'shared_context_sql_exec';

export const readTimeout = "SET LOCAL statement_timeout = '2000ms'";

export async function enter(q: Query, role: string, schema: string, visibleColumns = false) {
  await q('SET LOCAL ROLE ' + quote(role));
  await q('SET LOCAL search_path = ' + (visibleColumns ? quote('w_' + schema) + ',' : '') + quote(schema));
}
// Gateway-enforced actor identity, transaction-local. SQL reads it with
// current_setting('app.agent_name', true) (also app.token_id, app.actor_type); the guard blocks
// set_config and every other setting, so a statement can never forge or widen it. Agents are named
// by their token's server-side label, never the self-reported agent_label.
export async function identify(q: Query, p: Principal, scope?: { readIds: string } | { circleId: string; commitId: string }) {
  const settings = !scope ? '' : 'readIds' in scope ? ",set_config('app.read_ids',$5,true)" :
    ",set_config('app.circle_id',$5,true),set_config('app.commit_id',$6,true),set_config('app.commit_change_count','0',true)";
  const values = !scope ? [] : 'readIds' in scope ? [scope.readIds] : [scope.circleId, scope.commitId];
  await q(
    "SELECT set_config('app.agent_name',$1,true),set_config('app.token_id',$2,true),set_config('app.actor_type',$3,true),set_config('ctx.actor',$4,true),set_config('ctx.actor_label',$1,true)" + settings,
    [p.agent ? p.agent.label : p.user.email, p.agent?.id ?? '', p.agent ? 'agent' : 'human', p.agent ? 'agent:' + p.agent.id : 'user:' + p.user.id, ...values],
  );
}
async function leave(q: Query) {
  await q('RESET ROLE');
  await q('SET LOCAL search_path = public');
}
// Return the role, search_path and statement_timeout the transaction started with. The read()
// helper is called multiple times per transaction (cross-table search, bulk export), so a leaked
// restricted role and schema-only search_path from the previous call would break the next query
// on real PostgreSQL. Resetting timeout too keeps every call free to pick its own bound.
export async function resetSession(q: Query, clearReadIds = false) {
  await q('RESET ROLE');
  await q('SET LOCAL search_path = public');
  await q('RESET statement_timeout');
  if (clearReadIds) await q("SELECT set_config('app.read_ids',$1,true)", ['']);
}

export async function beginExecution(q: Query, c: Circle, p: Principal, commitId: string) {
  // Both write and restoreTrashItem already armed the transaction-local timeout.
  await identify(q, p, { circleId: c.id, commitId });
  const schema = quote(c.schema_name);
  // Uncommitted GRANTs are invisible to concurrent sessions. On failure the
  // whole transaction (including the GRANT) is rolled back.
  if (c.shared_executor) await q(`GRANT USAGE,CREATE ON SCHEMA ${schema} TO ${shared}`);
  let active: 'raw' | 'visible' | undefined;
  const executeAs = async (mode: typeof active) => {
    if (mode === active) return;
    if (active) await leave(q);
    if (mode) await enter(q, c.shared_executor ? shared : c.role_name, c.schema_name, mode === 'visible');
    active = mode;
  };
  return { schema, executeAs };
}
