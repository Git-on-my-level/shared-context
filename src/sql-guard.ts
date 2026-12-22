import { check, Problem } from './model.ts';

// Parse a deliberately small lexical subset. Emit the token stream we checked,
// never splice replacements into raw SQL (comments, escapes and dollar quotes).
const token =
  /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'\0])*'|"[a-zA-Z_][a-zA-Z_0-9]*"|[a-zA-Z_][a-zA-Z_0-9]*|\$[1-9]\d*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|::|->>|->|#>>|#>|<>|!=|<=|>=|\|\||@>|<@|[.,;()\[\]*%=<>+\-/?:]/y;
const ident = /^[a-z_][a-z0-9_]*$/;
const blocked =
  /^(pg_|r_c_[a-f0-9]{12}$|c_[a-f0-9]{12}$|sc_|reg(class|proc|procedure|type|namespace|role|oper|operator|config|dictionary|collation)$)/;
const forbidden = new Set(
  `public information_schema drop truncate grant revoke copy role reset search_path
  function procedure security definer execute prepare deallocate call begin rollback commit
  savepoint release listen notify unlisten vacuum analyze refresh reindex cluster discard explain
  temporary temp unlogged inherits partition tablespace owner enable disable trigger rule rename attach
  detach generated identity concurrently extension policy schema session_authorization operator
  recursive lock lateral system current_user session_user current_role set_config`.split(
    /\s+/,
  ),
);
const callable = new Set(
  `abs avg ceil ceiling count floor max min mod power random round sum trunc
  lower upper initcap length char_length octet_length trim btrim ltrim rtrim left right concat concat_ws
  replace substring substr split_part strpos string_agg repeat reverse format to_char
  now date_part date_trunc extract age make_date to_date to_timestamp gen_random_uuid uuidv4 uuidv7
  coalesce nullif greatest least cast array_agg array_length cardinality unnest generate_series
  json_agg jsonb_agg json_build_object jsonb_build_object jsonb_build_array jsonb_array_elements
  jsonb_array_length jsonb_typeof jsonb_set to_jsonb bool_and bool_or row_number rank dense_rank lag lead
  numeric decimal varchar character char timestamp timestamptz time
  in not and or where as values select from join on using exists having over filter by
  key unique check conflict constraint default when then else distinct union all btree gin gist hash`.split(
    /\s+/,
  ),
);

// The only settings SQL may read: the gateway-set actor identity (see identify in engine.ts).
// Each must be an exact literal, so app.read_ids, server settings or a dynamic name never pass.
const identity = new Set(["'app.agent_name'", "'app.token_id'", "'app.actor_type'"]);

function split(sql: string) {
  const statements: string[][] = [];
  let words: string[] = [];
  for (let i = 0; i < sql.length;) {
    token.lastIndex = i;
    const value = token.exec(sql)?.[0];
    check(
      value && (!value.startsWith('/*') || !value.slice(2).includes('/*')),
      400,
      'Unsupported SQL syntax',
    );
    i = token.lastIndex;
    if (/^\s|^--|^\/\*/.test(value)) continue;
    if (value === ';') {
      if (words.length) statements.push(words);
      words = [];
    } else words.push(value);
  }
  if (words.length) statements.push(words);
  check(statements.length && statements.length <= 50, 400, 'Supply 1–50 SQL statements');
  return statements;
}

const isDdl = (head: string) => ['create', 'alter', 'comment'].includes(head);

function guard(parts: string[], read: boolean, aliases: Map<string, string>) {
  const w = parts.map((x) => x.replaceAll('"', '').toLowerCase());
  const head = w[0];
  let target = -1,
    indexName = -1;
  let instrument = false,
    returning = false;
  if (read) {
    check(['select', 'with'].includes(head), 400, 'Only a read-only SELECT is allowed');
  } else if (head === 'create') {
    const k = w[1] === 'unique' ? 2 : 1;
    const pos = k + 1 + (w.slice(k + 1, k + 4).join(' ') === 'if not exists' ? 3 : 0);
    if (w[k] === 'table' && w[pos + 1] === '(') {
      target = pos;
      instrument = true;
    } else if (w[k] === 'index' && w[pos + 1] === 'on') {
      indexName = pos;
      target = pos + 2;
    } else if (w[k] === 'view' && w[pos + 1] === 'as' && w[pos + 2] === 'select') {
      target = pos;
      instrument = true;
    }
  } else if (head === 'alter' && w[1] === 'table' && w[3] === 'add' && w[4] === 'column') {
    target = 2;
    instrument = true;
  } else if (head === 'comment' && w[1] === 'on' && ['table', 'view', 'column'].includes(w[2])) {
    target = 3;
  } else if (head === 'insert' && w[1] === 'into') target = 2;
  else if (head === 'update') target = 1;
  else if (head === 'delete' && w[1] === 'from') target = 2;
  check(
    read ||
      (target >= 0 &&
        ident.test(w[target] ?? '') &&
        w[target] !== '_commits' &&
        w[target] !== 'only'),
    400,
    'Use CREATE TABLE/INDEX/VIEW, ALTER TABLE ADD COLUMN, COMMENT ON or INSERT/UPDATE/DELETE',
  );

  let depth = 0;
  const from = new Set<number>();
  const qualifiers = new Set<string>();
  // A dot outside a relation position is only a table/alias-qualified column.
  if (target >= 0) qualifiers.add(w[target]);
  if (head === 'insert') qualifiers.add('excluded');
  for (let i = 0; i < w.length; i++) {
    if (w[i] === 'as' || w[i] === ')') qualifiers.add(w[i + 1]);
    if (['from', 'join', 'using', 'update', 'into'].includes(w[i])) {
      const table = i + (w[i + 2] === '.' ? 3 : 1);
      qualifiers.add(w[table]);
      qualifiers.add(w[table + 1]);
    }
  }
  for (let i = 0; i < w.length; i++) {
    const name = w[i],
      prev = w[i - 1],
      next = w[i + 1];
    check(
      !blocked.test(name) && !forbidden.has(name) && (!ident.test(name) || name.length <= 63),
      400,
      'Restricted SQL identifier or command: ' + name.slice(0, 64),
    );
    if (
      ['create', 'alter', 'comment', 'insert', 'update', 'delete', 'into', 'set', 'do'].includes(
        name,
      )
    ) {
      const ok =
        !read &&
        (i === 0 ||
          (head === 'insert' &&
            ((i === 1 && name === 'into') ||
              (name === 'do' && ['nothing', 'update'].includes(next)) ||
              (name === 'update' && prev === 'do') ||
              (name === 'set' && prev === 'update'))) ||
          (head === 'update' && name === 'set') ||
          // Row-lock clause of a nested SELECT (FOR UPDATE / FOR NO KEY UPDATE [SKIP LOCKED]),
          // so concurrent writers can claim different rows inside one commit.
          (name === 'update' &&
            depth > 0 &&
            (prev === 'for' || (prev === 'key' && w[i - 2] === 'no' && w[i - 3] === 'for'))));
      check(ok, 400, 'Restricted SQL command: ' + name);
    }
    if (read && name === 'for')
      check(!['key', 'share', 'no', 'update'].includes(next), 400, 'Row locks are not allowed');
    if (name === 'returning') {
      // One top-level RETURNING list on a row change. Its expressions pass the same checks below.
      check(
        !read &&
          ['insert', 'update', 'delete'].includes(head) &&
          depth === 0 &&
          !returning &&
          !parts[i].startsWith('"'),
        400,
        'RETURNING is only allowed once, at the end of INSERT, UPDATE or DELETE in commit',
      );
      returning = true;
    }
    if (name === '(') depth++;
    if (name === ')') {
      from.delete(depth);
      depth--;
    }
    if (name === 'from' || name === 'join') from.add(depth);
    if (['where', 'group', 'order', 'having', 'limit', 'union', 'select'].includes(name))
      from.delete(depth);
    check(depth >= 0 && depth <= 64, 400, 'Invalid SQL nesting');
    if (head === 'alter' && depth === 0 && name === ',')
      check(next === 'add' && w[i + 2] === 'column', 400, 'Only ADD COLUMN is allowed');
    if (name === 'current_setting' && next === '(')
      check(
        prev !== '.' &&
          !parts[i].startsWith('"') &&
          identity.has(parts[i + 2]) &&
          (w[i + 3] === ')' ||
            (w[i + 3] === ',' && ['true', 'false'].includes(w[i + 4]) && w[i + 5] === ')')),
        400,
        "current_setting may only read 'app.agent_name', 'app.token_id' or 'app.actor_type'",
      );
    else if (
      next === '(' &&
      ident.test(name) &&
      i !== target &&
      i !== indexName &&
      prev !== 'references'
    )
      check(
        callable.has(name) && !parts[i].startsWith('"'),
        400,
        'Unsupported SQL function: ' + name,
      );
    if (name === '.') {
      const relation =
        ['from', 'join', 'into', 'update', 'references', 'table', 'view', 'only', 'using'].includes(
          w[i - 2],
        ) ||
        i - 1 === target ||
        (w[i - 2] === ',' && from.has(depth));
      if (read && aliases.has(prev) && relation) parts[i - 1] = aliases.get(prev)!;
      else
        check(
          ((!relation && qualifiers.has(prev)) ||
            (head === 'comment' && w[2] === 'column' && i === 4)) &&
            ident.test(prev) &&
            (ident.test(next) || next === '*') &&
            w[i - 2] !== '.',
          400,
          'Cross-schema references require a listed circle in query',
        );
    }
  }
  check(depth === 0, 400, 'Unbalanced SQL');
  return {
    sql: parts.join(' '),
    table: parts[target]?.startsWith('"') ? parts[target].slice(1, -1) : w[target],
    instrument,
    returning,
    // Schema-changing statements, gated by circles.allow_agent_ddl for agents.
    ddl: isDdl(head),
  };
}

export function guardQuery(sql: string, aliases = new Map<string, string>()) {
  const statements = split(sql);
  check(statements.length === 1, 400, 'Supply one SELECT');
  return guard(statements[0], true, aliases).sql;
}
export function guardCommit(sql: string) {
  return split(sql).map((s) => guard(s, false, new Map()));
}
export function hasSchemaStatements(sql: string) {
  try {
    return split(sql).some(([head]) => isDdl(head.toLowerCase()));
  } catch (error) {
    // Legacy entries can contain empty or unrecognized SQL.
    if (error instanceof Problem) return false;
    throw error;
  }
}

export type TableRef = { qualifier: string | null; table: string };
// Relations a guarded SELECT reads, from the same token stream the guard checked. Best effort
// for telemetry: CTE names are skipped and callers keep only names that exist in the catalog.
export function readTables(sql: string): TableRef[] {
  const w = split(sql)[0].map((x) => x.replaceAll('"', '').toLowerCase());
  const ctes = new Set<string>();
  for (let i = 0; i < w.length; i++)
    if (w[i + 1] === 'as' && w[i + 2] === '(' && (w[i - 1] === 'with' || w[i - 1] === ','))
      ctes.add(w[i]);
  const found = new Map<string, TableRef>();
  const from = new Set<number>();
  let depth = 0;
  for (let i = 0; i < w.length; i++) {
    const name = w[i];
    if (name === '(') depth++;
    if (name === ')') {
      from.delete(depth);
      depth--;
    }
    if (['where', 'group', 'order', 'having', 'limit', 'union', 'select', 'on', 'using'].includes(name))
      from.delete(depth);
    const relation =
      (name === 'from' && w[i - 1] !== 'distinct') || name === 'join' || (name === ',' && from.has(depth));
    if (name === 'from' || name === 'join') from.add(depth);
    if (!relation) continue;
    const qualified = w[i + 2] === '.';
    const table = w[i + (qualified ? 3 : 1)];
    const after = w[i + (qualified ? 4 : 2)];
    if (!table || !ident.test(table) || after === '(' || (!qualified && ctes.has(table))) continue;
    const ref = { qualifier: qualified ? w[i + 1] : null, table };
    found.set(ref.qualifier + '.' + table, ref);
  }
  return [...found.values()];
}
