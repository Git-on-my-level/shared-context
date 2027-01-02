import { check, Problem } from './model.ts';

// Parse a deliberately small lexical subset. Emit the token stream we checked,
// never splice replacements into raw SQL (comments, escapes and dollar quotes).
const token =
  /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'\0])*'|"[a-zA-Z_][a-zA-Z_0-9-]*"|[a-zA-Z_][a-zA-Z_0-9]*|\$[1-9]\d*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|::|->>|->|#>>|#>|<>|!=|<=|>=|\|\||@>|<@|@@|&&|[.,;()\[\]*%=<>+\-/?:]/y;
const ident = /^[a-z_][a-z0-9_]*$/;
const blocked =
  /^(__sc_trash_|pg_|[rw]_c_[a-f0-9]{12}$|c_[a-f0-9]{12}$|sc_|reg(class|proc|procedure|type|namespace|role|oper|operator|config|dictionary|collation)$)/;
const forbidden = new Set(
  `information_schema drop truncate revoke search_path temporary temp unlogged inherits tablespace
  generated identity concurrently session_authorization recursive lateral system
  current_user session_user current_role set_config`.split(/\s+/),
);
const soft = new Set(
  `public grant copy role reset function procedure security definer execute prepare deallocate call
  begin rollback commit savepoint release listen notify unlisten vacuum analyze refresh reindex
  cluster discard explain extension policy schema operator lock comment`.split(/\s+/),
);
const callable = new Set(
  `abs avg ceil ceiling count floor max min mod power random round sum trunc
  lower upper initcap length char_length octet_length trim btrim ltrim rtrim left right concat concat_ws
  replace substring substr split_part strpos string_agg repeat reverse format to_char position
  lpad rpad translate md5 sha256 percentile_cont jsonb_object_agg jsonb_strip_nulls
  now date_part date_trunc extract age make_date to_date to_timestamp make_interval justify_days isfinite
  gen_random_uuid uuidv4 uuidv7
  coalesce nullif greatest least cast array_agg array_length cardinality unnest generate_series
  string_to_array array_to_string array_position array_cat array_append array_remove
  json_agg jsonb_agg json_build_object json_build_array jsonb_build_object jsonb_build_array
  jsonb_array_elements jsonb_extract_path_text jsonb_object_keys jsonb_array_elements_text jsonb_each_text
  jsonb_array_length jsonb_typeof jsonb_set to_json to_jsonb bool_and bool_or row_number rank dense_rank lag lead
  to_tsvector to_tsquery plainto_tsquery phraseto_tsquery websearch_to_tsquery ts_rank ts_rank_cd ts_headline setweight
  numeric decimal varchar character char timestamp timestamptz time
  in not and or where as values select from join on using exists having over filter by
  key unique check conflict constraint default when then else distinct union all btree gin gist hash`.split(
    /\s+/,
  ),
);

// The only settings SQL may read: the gateway-set actor identity (see identify in engine.ts).
// Each must be an exact literal, so app.read_ids, server settings or a dynamic name never pass.
const identity = new Set(["'app.agent_name'", "'app.token_id'", "'app.actor_type'", "'ctx.actor'", "'ctx.actor_label'"]);

const dollarQuote = /\$(?:[a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/y;
const regexOperator = /!?~\*?/y;
function syntaxError(sql: string, offset: number, token: string, hint = '', statement?: number, label = token): never {
  const position = Array.from(sql.slice(0, offset)).length + 1;
  throw new Problem(400, `${label.slice(0, 40)} is not supported at character ${position}${hint ? '; ' + hint : ''}`,
    { token: token.slice(0, 40), position, ...(statement === undefined ? {} : { statement }) });
}

function split(sql: string, indexed = false) {
  const nul = sql.indexOf('\0');
  if (nul !== -1) syntaxError(sql, nul, 'NUL');
  const statements: string[][] = [];
  let words: string[] = [];
  for (let i = 0; i < sql.length;) {
    token.lastIndex = i;
    const value = token.exec(sql)?.[0];
    function reject(token: string, hint?: string, label?: string): never {
      return syntaxError(sql, i, token, hint, indexed ? statements.length : undefined, label);
    }
    if (!value) {
      dollarQuote.lastIndex = regexOperator.lastIndex = i;
      const dollar = dollarQuote.exec(sql)?.[0];
      if (dollar) reject(dollar, "dollar-quoted strings are not supported; use '...' with doubled quotes");
      const regex = regexOperator.exec(sql)?.[0];
      if (regex) {
        const match = regex.endsWith('*') ? 'ILIKE' : 'LIKE';
        reject(regex, `use ${regex.startsWith('!') ? 'NOT ' : ''}${match} for wildcard matching`);
      }
      const char = String.fromCodePoint(sql.codePointAt(i)!);
      reject(char, char === "'" ? "close the string and use doubled quotes for apostrophes" : '', JSON.stringify(char));
    }
    if (/^e$/i.test(value) && sql[token.lastIndex] === "'")
      reject(value + "'", "use '...' with doubled quotes");
    if (sql.startsWith('/*', i) && (!value.startsWith('/*') || value.slice(2).includes('/*')))
      reject('/*', 'use a closed, non-nested block comment');
    i = token.lastIndex;
    if (/^\s|^--|^\/\*/.test(value)) continue;
    if (value === ';') {
      if (words.length) statements.push(words);
      words = [];
    } else words.push(value);
  }
  if (words.length) statements.push(words);
  return statements;
}

const isDdl = (head: string) => ['create', 'alter', 'comment', 'drop'].includes(head);
const isCommentOn = (parts: string[]) =>
  parts[0]?.toLowerCase() === 'comment' && parts[1]?.toLowerCase() === 'on' &&
  ['table', 'view', 'column'].includes(parts[2]?.toLowerCase());
const quantified = new Set(['any', 'some', 'all']);
const comparisons = new Set(['=', '<>', '!=', '<', '>', '<=', '>=', 'like', 'ilike']);
const relationKeywords = new Set(['from', 'join', 'into', 'update', 'references', 'table', 'view', 'only', 'using']);

function unsupported(command: string, hint = ''): never {
  throw new Problem(400, command.toUpperCase() + ' is not supported' + (hint ? '. ' + hint : ''));
}

function alterCommand(words: string[]) {
  const [action, object, clause] = words;
  if (action === 'owner' && object === 'to') return 'owner to';
  if (['enable', 'disable'].includes(action)) {
    return words.slice(0, ['always', 'replica'].includes(object) ? 3 : 2).join(' ');
  }
  if (['attach', 'detach'].includes(action) && object === 'partition') return action + ' partition';
  if (action === 'rename') return action;
  return [action, object, clause].filter(Boolean).join(' ');
}

function statementName(w: string[]) {
  const [head, kind] = w;
  if (head === 'alter' && kind === 'table') {
    let table = w[2] === 'if' && w[3] === 'exists' ? 4 : 2;
    if (w[table] === 'only') table++;
    const action = table + (w[table + 1] === '*' ? 2 : 1);
    return 'alter table ' + alterCommand(w.slice(action));
  }
  if (head === 'create' && kind === 'table') {
    const table = w[2] === 'if' ? 5 : 2;
    if (w[table + 1] === 'partition' && w[table + 2] === 'of') return 'create table partition of';
  }
  if (head === 'create' && kind === 'or' && w[2] === 'replace')
    return w.slice(0, 4).join(' ');
  if (['create', 'alter', 'drop', 'truncate'].includes(head))
    return w.slice(0, ['constraint', 'foreign', 'materialized'].includes(kind) ? 3 : 2).join(' ');
  return head;
}

const writeKeywords = new Set(['create', 'alter', 'insert', 'update', 'delete', 'into', 'set', 'do']);
export const trashPrefix = '__sc_trash_';
export const isTrashName = (name: string) => name.toLowerCase().startsWith(trashPrefix);
export function isAllowedRelationName(name: string) {
  const lower = name.toLowerCase();
  return ident.test(lower) && lower.length <= 63 && !blocked.test(lower) &&
    !forbidden.has(lower) && !soft.has(lower) && !writeKeywords.has(lower) &&
    !['_commits', '_changes', 'only', 'returning'].includes(lower);
}
export type Trigger = {
  name: string;
  fn: string;
  args: string[];
  events: string;
};

export type Refactor =
  | { kind: 'create_trigger'; trigger: Trigger }
  | { kind: 'drop_trigger'; name: string; ifExists: boolean }
  | { kind: 'drop_table'; ifExists: boolean }
  | { kind: 'drop_view'; ifExists: boolean }
  | { kind: 'rename_table'; to: string }
  | { kind: 'rename_column'; column: string; to: string }
  | { kind: 'drop_column'; column: string; ifExists: boolean }
  | { kind: 'drop_not_null'; column: string }
  | { kind: 'set_not_null'; column: string }
  | { kind: 'add_constraint'; name: string; definition: string }
  | { kind: 'drop_constraint'; name: string; ifExists: boolean }
  | { kind: 'validate_constraint'; name: string }
  | { kind: 'replace_view'; select: string };

// Accept one complete constraint clause. The normal token, function and
// identifier checks below still apply to every part of the definition.
function constraintDefinition(parts: string[]) {
  const words = parts.map(p => p.toLowerCase());
  const invalid = 'Expected CHECK (expression), UNIQUE (columns) or FOREIGN KEY (columns) REFERENCES table (columns)';
  const notValid = words.slice(-2).join(' ') === 'not valid';
  const end = words.length - (notValid ? 2 : 0);
  const columnList = (start: number) => {
    check(words[start] === '(', 400, invalid);
    let i = start + 1;
    while (true) {
      check(ident.test(words[i]?.replaceAll('"', '') ?? ''), 400, invalid);
      if (words[++i] === ')') return i + 1;
      check(words[i++] === ',', 400, invalid);
    }
  };
  if (words[0] === 'check') {
    check(words[1] === '(' && end > 3 && words[end - 1] === ')', 400, invalid);
    let depth = 1;
    for (let i = 2; i < end - 1; i++) {
      const word = words[i];
      if (word === '(') depth++;
      if (word === ')') depth--;
      check(depth > 0 && !(depth === 1 && word === ',') &&
        !['.', 'select', 'with', 'values', 'table', 'references', 'exists', 'union'].includes(word) &&
        !word.startsWith('$'), 400, 'Invalid CHECK expression');
    }
    check(depth === 1, 400, 'Invalid CHECK expression');
  } else if (words[0] === 'unique') {
    check(!notValid && columnList(1) === end, 400, invalid);
  } else {
    check(words[0] === 'foreign' && words[1] === 'key', 400, invalid);
    const ref = columnList(2);
    check(words[ref] === 'references' && isAllowedRelationName(words[ref + 1]?.replaceAll('"', '') ?? '') &&
      columnList(ref + 2) === end, 400, invalid + ' without referential actions');
  }
  return parts.join(' ');
}

function refactorCommand(parts: string[], w: string[]): { target: number; refactor: Refactor; drops?: number[] } | undefined {
  const tokens = parts.map(x => x.toLowerCase());
  const name = (i: number) => parts[i]?.startsWith('"') ? parts[i].slice(1, -1) : w[i];
  const named = (i: number) => ident.test(w[i] ?? '');
  const begins = (phrase: string, offset = 0) => tokens.slice(offset, offset + phrase.split(' ').length).join(' ') === phrase;
  if (begins('create or replace view') && named(4) && begins('as select', 5))
    return { target: 4, refactor: { kind: 'replace_view', select: parts.slice(6).join(' ') } };
  if (begins('drop table') || begins('drop view')) {
    const ifExists = begins('if exists', 2);
    const target = ifExists ? 4 : 2;
    if (named(target) && w.length === target + 1)
      return { target, refactor: { kind: w[1] === 'view' ? 'drop_view' : 'drop_table', ifExists }, drops: [0] };
  }
  if (!begins('alter table') || !named(2)) return;
  const target = 2;
  if (begins('rename to', 3) && w.length === 6 && named(5))
    return { target, refactor: { kind: 'rename_table', to: name(5) } };
  if (begins('rename column', 3) && w.length === 8 && named(5) && begins('to', 6) && named(7))
    return { target, refactor: { kind: 'rename_column', column: name(5), to: name(7) } };
  if (begins('drop column', 3)) {
    const ifExists = begins('if exists', 5);
    const column = ifExists ? 7 : 5;
    if (named(column) && w.length === column + 1)
      return { target, refactor: { kind: 'drop_column', column: name(column), ifExists }, drops: [3] };
  }
  if (begins('alter column', 3) && named(5) && begins('drop not null', 6) && w.length === 9)
    return { target, refactor: { kind: 'drop_not_null', column: name(5) }, drops: [6] };
  if (begins('alter column', 3) && named(5) && begins('set not null', 6) && w.length === 9)
    return { target, refactor: { kind: 'set_not_null', column: name(5) } };
  if (begins('add constraint', 3) && named(5))
    return { target, refactor: { kind: 'add_constraint', name: name(5), definition: constraintDefinition(parts.slice(6)) } };
  if (begins('validate constraint', 3) && named(5) && w.length === 6)
    return { target, refactor: { kind: 'validate_constraint', name: name(5) } };
  if (begins('drop constraint', 3)) {
    const ifExists = begins('if exists', 5);
    const index = ifExists ? 7 : 5;
    if (named(index) && w.length === index + 1)
      return { target, refactor: { kind: 'drop_constraint', name: name(index), ifExists }, drops: [3] };
  }
}

const triggerForms = {
  sc_tpl_sync_latest: { events: 'after insert or update or delete', count: 8 },
  sc_tpl_handoff: { events: 'after insert', count: 7 },
  sc_tpl_stamp_actor: { events: 'before insert or update', count: 5 },
  sc_tpl_guard_binding: { events: 'before insert or update or delete', count: 2 },
  sc_tpl_protect: { events: 'before update or delete', count: null },
};

export function catalogTrigger(sql: string, expectedTable?: string) {
  const statements = split(sql);
  check(statements.length === 1 && statements[0][0].toLowerCase() === 'create' &&
    statements[0][1]?.toLowerCase() === 'trigger', 409, 'Unexpected template trigger definition');
  const parsed = guardTrigger(statements[0], true);
  check(expectedTable === undefined || parsed.table === expectedTable, 409, 'Unexpected template trigger table');
  return parsed.refactor;
}

function guardTrigger(parts: string[], catalog = false) {
  const words = parts.map(word => word.toLowerCase());
  const valid = (name: string) => ident.test(name) && name.length <= 63 &&
    !blocked.test(name) && !forbidden.has(name) && !soft.has(name) && !['files', 'only'].includes(name);
  const drop = words[0] === 'drop';
  const ifExists = drop && words[2] === 'if' && words[3] === 'exists';
  const index = ifExists ? 4 : 2;
  const name = words[index];
  const on = words.indexOf('on', index + 1);
  const table = words[on + 1];
  check(on > index && valid(name) && valid(table), 400, 'Invalid trigger or table name');
  let refactor: Refactor;
  if (drop) {
    check(on === index + 1 && words.length === on + 2, 400, 'Invalid DROP TRIGGER');
    refactor = { kind: 'drop_trigger', name, ifExists };
  } else {
    const fn = words[on + 7];
    check(catalog || fn !== 'sc_tpl_guard_binding', 400, 'Binding guards are installed automatically by actor stamps');
    const form = triggerForms[fn as keyof typeof triggerForms];
    const events = words.slice(3, on).join(' ');
    // Accept legacy stamp SQL but always install the hardened form.
    check(Object.hasOwn(triggerForms, fn) && (events === form.events ||
      (fn === 'sc_tpl_stamp_actor' && events === 'before insert')) &&
      words.slice(on + 2, on + 7).join(' ') === 'for each row execute function' &&
      words[on + 8] === '(' && words.at(-1) === ')', 400, 'CREATE TRIGGER is not supported for this function or event list');
    const literals = parts.slice(on + 9, -1);
    const count = literals.length ? (literals.length + 1) / 2 : 0;
    check(Number.isInteger(count) && (form.count === null ? count <= 20 : count === form.count) &&
      literals.every((word, i) => {
        if (i % 2) return word === ',';
        if (!/^'[a-zA-Z_][a-zA-Z0-9_]{0,62}'$/.test(word)) return false;
        const arg = word.slice(1, -1);
        if (fn === 'sc_tpl_protect') return !isTrashName(arg);
        return (fn === 'sc_tpl_handoff' && i === 8) || valid(arg);
      }), 400, 'Invalid trigger arguments');
    const args = literals.filter((_, i) => i % 2 === 0).map(word => word.slice(1, -1));
    refactor = { kind: 'create_trigger', trigger: { name, fn, args, events: form.events } };
  }
  return { sql: parts.join(' '), table, refactor, ddl: true, instrument: false, returning: false, createView: undefined };
}

function guard(parts: string[], read: boolean, aliases: Map<string, string>) {
  const w = parts.map((x) => x.replaceAll('"', '').toLowerCase());
  const head = w[0];
  if (!read && ['create', 'drop'].includes(head) && parts[1]?.toLowerCase() === 'trigger')
    return guardTrigger(parts);
  const command = read ? undefined : refactorCommand(parts, w);
  let target = -1,
    indexName = -1;
  let instrument = false,
    returning = false;
  if (read) {
    if (!['select', 'with'].includes(head)) unsupported(statementName(w), 'Use a read-only SELECT.');
  } else if (command) {
    target = command.target;
    instrument = true;
    check(!w[target].startsWith('_') && w[target] !== 'files' &&
      !(command.refactor.kind === 'rename_table' &&
        (command.refactor.to.startsWith('_') || ['files', 'only'].includes(command.refactor.to.toLowerCase()))),
    400, 'System relations are protected from schema refactoring');
  } else if (head === 'create') {
    const k = w[1] === 'unique' ? 2 : 1;
    const pos = k + 1 + (w.slice(k + 1, k + 4).join(' ') === 'if not exists' ? 3 : 0);
    if (k === 1 && w[1] === 'table' && w[pos + 1] === '(') {
      target = pos;
      instrument = true;
    } else if (w[k] === 'index' && w[pos + 1] === 'on') {
      indexName = pos;
      target = pos + 2;
    } else if (k === 1 && w[1] === 'view' && w[pos + 1] === 'as' && w[pos + 2] === 'select') {
      target = pos;
      instrument = true;
    }
  } else if (head === 'alter' && w[1] === 'table' && w[3] === 'add' && w[4] === 'column') {
    target = 2;
    instrument = true;
  } else if (isCommentOn(parts)) {
    target = 3;
  } else if (head === 'insert' && w[1] === 'into') target = 2;
  else if (head === 'update') target = 1;
  else if (head === 'delete' && w[1] === 'from') target = 2;
  if (!read && (target < 0 || !ident.test(w[target] ?? '') || ['_commits', '_changes', 'only'].includes(w[target]))) {
    unsupported(statementName(w), 'Use CREATE TABLE/INDEX/VIEW, ALTER TABLE ADD COLUMN, COMMENT ON or INSERT/UPDATE/DELETE.');
  }

  let depth = 0;
  const from = new Set<number>();
  const selectDepths = new Set<number>();
  const relationFroms = new Set<number>();
  const relationEnds = new Set<number>();
  const relationParens = new Set<number>();
  const relationGroups = new Set<number>();
  const references = new Set<number>();
  const isKeyword = (idx: number, word: string) => parts[idx]?.toLowerCase() === word;
  const tableDdl = (head === 'create' || head === 'alter') && w[1] === 'table';
  const qualifiers = new Set<string>();
  // A dot outside a relation position is only a table/alias-qualified column.
  if (target >= 0) qualifiers.add(w[target]);
  if (head === 'insert') qualifiers.add('excluded');
  for (let i = 0; i < w.length; i++) {
    if ((w[i] === 'as' && w[i + 2] !== '.') || w[i] === ')') qualifiers.add(w[i + 1]);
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
    if (parts[i].startsWith('"') && name.includes('-')) {
      const alias = name.replaceAll('-', '_');
      if (read && aliases.has(alias) && next === '.' && ident.test(w[i + 2]))
        throw new Problem(400, `Circle aliases use underscores: write ${alias}.${parts[i + 2]} instead of ${parts[i]}.${parts[i + 2]}`);
      throw new Problem(400, 'Unsupported SQL identifier: ' + parts[i]);
    }
    if (head === 'create' && w[1] === 'table' && depth === 0 && parts[i].toLowerCase() === 'partition')
      unsupported('CREATE TABLE PARTITION ' + next);
    if (head === 'create' && w[1] === 'table' && depth === 1 && isKeyword(i, 'like') && (prev === '(' || prev === ','))
      unsupported('CREATE TABLE LIKE');
    if (tableDdl) {
      if (name === ',' || name === ')') references.delete(depth);
      if (parts[i].toLowerCase() === 'references') references.add(depth);
      if (references.has(depth) && parts[i - 1]?.toLowerCase() === 'on' && /^(delete|update)$/i.test(parts[i]))
        throw new Problem(400, 'Referential actions (ON DELETE/ON UPDATE) are not supported; delete child rows explicitly');
    }
    if (soft.has(name) && !(i === 0 && head === 'comment')) {
      const afterRelationKeyword = prev === 'from' ? relationFroms.has(i - 1) : relationKeywords.has(prev);
      const renameTableTarget = command?.refactor.kind === 'rename_table' && i === 5;
      const relation = i === target || i === indexName || renameTableTarget || afterRelationKeyword ||
        relationGroups.has(i - 1) || (prev === ',' && from.has(depth));
      check(i > 0 && next !== '(' && next !== '.' && !relation,
        400, 'Restricted SQL identifier or command: ' + name);
    }
    check(
      !blocked.test(name) && (!forbidden.has(name) || command?.drops?.includes(i)) && (!ident.test(name) || name.length <= 63),
      400,
      'Restricted SQL identifier or command: ' + name.slice(0, 64),
    );
    if (writeKeywords.has(name)) {
      const ok =
        !read &&
        (i === 0 ||
          (head === 'insert' &&
            ((i === 1 && name === 'into') ||
              (name === 'do' && ['nothing', 'update'].includes(next)) ||
              (name === 'update' && prev === 'do') ||
              (name === 'set' && prev === 'update'))) ||
          (command?.refactor.kind === 'drop_not_null' && i === 3) ||
          (command?.refactor.kind === 'set_not_null' && (i === 3 || i === 6)) ||
          (head === 'update' && name === 'set') ||
          // Row-lock clause of a nested SELECT (FOR UPDATE / FOR NO KEY UPDATE [SKIP LOCKED]),
          // so concurrent writers can claim different rows inside one commit.
          (name === 'update' &&
            depth > 0 &&
            (prev === 'for' || (prev === 'key' && w[i - 2] === 'no' && w[i - 3] === 'for'))));
      if (!ok) unsupported(name, read ? 'Use a read-only SELECT.' : 'Use a supported commit statement.');
    }
    if (name === 'for')
      check(next !== 'lock' && (!read || !['key', 'share', 'no', 'update'].includes(next)), 400, 'Row locks are not allowed');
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
    // Only a completed FROM item can introduce a column alias list. An AS
    // inside an expression (e.g. a cast) must never exempt a function call.
    if (relationFroms.has(i - 1) || isKeyword(i - 1, 'join') || (prev === ',' && from.has(depth))) {
      const end = next === '.' ? i + 2 : i;
      if (name === '(' || w[end + 1] === '(') relationParens.add(depth + 1);
      else if (ident.test(w[end])) relationEnds.add(end);
    }
    if (name === '(') {
      const grouped = ['from', 'join', 'using', 'only', 'lateral'].includes(prev) ||
        relationGroups.has(i - 1) || (prev === ',' && from.has(depth));
      depth++;
      if (grouped && !['select', 'with', 'values'].includes(next)) {
        relationGroups.add(i);
        from.add(depth);
      }
    }
    if (name === ')') {
      if (relationParens.delete(depth)) relationEnds.add(i);
      selectDepths.delete(depth);
      from.delete(depth);
      depth--;
    }
    if (isKeyword(i, 'select')) selectDepths.add(depth);
    if (isKeyword(i, 'from')) {
      // IS [NOT] DISTINCT FROM and function-argument FROM (EXTRACT, TRIM, SUBSTRING) take
      // expressions rather than relations; only a clause-level FROM introduces tables.
      const distinctFrom = isKeyword(i - 1, 'distinct') &&
        (isKeyword(i - 2, 'is') || (isKeyword(i - 2, 'not') && isKeyword(i - 3, 'is')));
      if (!distinctFrom && (depth === 0 || selectDepths.has(depth))) {
        relationFroms.add(i);
        from.add(depth);
      }
    } else if (name === 'join') from.add(depth);
    if (['where', 'group', 'order', 'having', 'limit', 'union', 'select'].includes(name))
      from.delete(depth);
    check(depth >= 0 && depth <= 64, 400, 'Invalid SQL nesting');
    if (head === 'alter' && depth === 0 && name === ',' && !(next === 'add' && w[i + 2] === 'column'))
      unsupported('ALTER TABLE ' + alterCommand(w.slice(i + 1)), 'Only ADD COLUMN can be chained in one ALTER TABLE statement.');
    if (name === 'current_setting' && next === '(')
      check(
        prev !== '.' &&
          !parts[i].startsWith('"') &&
          identity.has(parts[i + 2]) &&
          (w[i + 3] === ')' ||
            (w[i + 3] === ',' && ['true', 'false'].includes(w[i + 4]) && w[i + 5] === ')')),
        400,
        "current_setting may only read 'app.agent_name', 'app.token_id', 'app.actor_type', 'ctx.actor' or 'ctx.actor_label'",
      );
    else if (
      next === '(' &&
      ident.test(name) &&
      i !== target &&
      i !== indexName &&
      prev !== 'references'
    ) {
      if (name === 'group' && isKeyword(i, 'group') && isKeyword(i - 1, 'within') &&
          isKeyword(i + 2, 'order') && isKeyword(i + 3, 'by')) continue;
      if (relationEnds.has(isKeyword(i - 1, 'as') ? i - 2 : i - 1) && !['where', 'join', 'on', 'using'].includes(name)) {
        check(isAllowedRelationName(name), 400, 'Invalid table alias');
        let col = i + 2;
        for (;;) {
          check(isAllowedRelationName(w[col] ?? ''), 400, 'Invalid column alias');
          if (w[col + 1] === ')') break;
          check(w[col + 1] === ',', 400, 'Invalid column alias list');
          col += 2;
        }
        continue;
      }
      // ANY/SOME/ALL have special comparison syntax and are not function calls.
      const arrayComparison = quantified.has(name) && comparisons.has(prev) && !parts[i - 1].startsWith('"');
      check(
        prev !== '.' && (callable.has(name) || arrayComparison) && !parts[i].startsWith('"'),
        400,
        'Unsupported SQL function: ' + name,
      );
    }
    if (name === '.') {
      const relation =
        (w[i - 2] === 'from' ? relationFroms.has(i - 2) : relationKeywords.has(w[i - 2])) ||
        i - 1 === target || relationGroups.has(i - 2) ||
        (w[i - 2] === ',' && from.has(depth));
      const commentColumn = head === 'comment' && w[2] === 'column' && i === 4;
      if (relation && !commentColumn) check(!soft.has(next), 400, 'Restricted SQL identifier or command: ' + next);
      if (read && aliases.has(prev) && relation) parts[i - 1] = aliases.get(prev)!;
      else
        check(
          ((!relation && qualifiers.has(prev) && w[i - 2] !== '::' && w[i - 2] !== 'as' && w[i + 2] !== '(') || commentColumn) &&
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
    refactor: command?.refactor,
    createView: !command && head === 'create' && w[1] === 'view' ? { select: parts.slice(target + 2).join(' '), ifNotExists: target === 5 } : undefined,
  };
}

export function guardQuery(sql: string, aliases = new Map<string, string>()) {
  const statements = split(sql);
  check(statements.length === 1, 400, 'Supply one SELECT');
  return guard(statements[0], true, aliases).sql;
}
export function guardCommit(sql: string, indexed = false) {
  const statements = split(sql, indexed);
  const received = statements.length;
  if (received === 0 || received > 250 ||
    statements.filter((s) => !isCommentOn(s)).length > 50)
    throw new Problem(400, `Supply 1–50 SQL statements (COMMENT ON statements do not count, up to 250 in total); received ${received}`,
      { limit: 50, received });
  return statements.map((s, statement) => {
    try {
      return guard(s, false, new Map());
    } catch (error) {
      if (indexed && error instanceof Problem) error.details.statement = statement;
      throw error;
    }
  });
}
export function hasParameters(sql: string) {
  return /\$\d+\b/.test(sql.replace(/'(?:''|[^'])*'/g, "''"));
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

// Legacy history may contain nested comments. Keep their contents opaque to
// both feed readers without expanding the executable SQL subset.
function commentEnd(sql: string, start: number) {
  if (sql.startsWith('--', start)) {
    let i = start + 2;
    while (i < sql.length && sql[i] !== '\r' && sql[i] !== '\n') i++;
    return i;
  }
  if (!sql.startsWith('/*', start)) return start;
  let depth = 1, i = start + 2;
  while (depth && i < sql.length) {
    if (sql.startsWith('/*', i)) { depth++; i += 2; }
    else if (sql.startsWith('*/', i)) { depth--; i += 2; }
    else i++;
  }
  return i;
}

// Split a SQL batch into the source text of each statement, respecting string literals, dollar
// quoting and comments. Used by the DDL feed to inspect each statement independently, instead of
// a naive regexp on `;\n` that misclassifies `';'` inside a literal. Legacy or malformed entries
// fall back to one block for the whole input.
export function splitStatementTexts(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    const end = commentEnd(sql, i);
    if (end !== i) { i = end; continue; }
    if (ch === '$') {
      dollarQuote.lastIndex = i;
      const open = dollarQuote.exec(sql)?.[0];
      if (open) {
        const body = i + open.length;
        const close = sql.indexOf(open, body);
        if (close === -1) { i = sql.length; continue; }
        i = close + open.length;
        continue;
      }
    }
    if (ch === ';') {
      const piece = sql.slice(start, i);
      if (piece.trim()) out.push(piece);
      start = i + 1;
    }
    i++;
  }
  const tail = sql.slice(start);
  if (tail.trim()) out.push(tail);
  return out;
}

// First non-comment, non-whitespace keyword, lowercased. Empty if none (comment-only or blank).
export function firstKeyword(statement: string): string {
  let i = 0;
  while (i < statement.length) {
    const ch = statement[i];
    if (/\s/.test(ch)) { i++; continue; }
    const end = commentEnd(statement, i);
    if (end !== i) { i = end; continue; }
    const match = /^[A-Za-z_][A-Za-z_0-9]*/.exec(statement.slice(i));
    return match ? match[0].toLowerCase() : '';
  }
  return '';
}

export function hasSelectWildcard(sql: string) {
  return split(sql).some((parts) => {
    const selectLists = new Set<number>();
    let depth = 0;
    for (let i = 0; i < parts.length; i++) {
      const word = parts[i].toLowerCase();
      if (word === '(') depth++;
      if (word === ')') {
        selectLists.delete(depth);
        depth--;
      }
      if (word === 'select') selectLists.add(depth);
      if ((word === 'from' && parts[i - 1]?.toLowerCase() !== 'distinct') ||
        ['where', 'group', 'having', 'order', 'limit', 'union', 'intersect', 'except'].includes(word))
        selectLists.delete(depth);
      if (word === '*' && selectLists.has(depth) &&
        ['select', 'all', 'distinct', ',', '.', ')'].includes(parts[i - 1]?.toLowerCase()) &&
        (i === parts.length - 1 || [',', ')', 'from', 'where', 'group', 'having', 'order', 'limit',
          'union', 'intersect', 'except', 'offset', 'fetch', 'window'].includes(parts[i + 1].toLowerCase())))
        return true;
    }
    return false;
  });
}

type TableRef = { qualifier: string | null; table: string };
// Collect relation names from SELECTs, including nested queries and parenthesized joins.
export function readTables(sql: string): TableRef[] {
  return relations(split(sql)[0] ?? []).tables;
}

// Point table references that use a circle's former SQL name at its current one. Only the schema
// position of a table reference changes, so a column or table alias spelled the same is left alone.
// A query without such a reference is returned as written, which keeps its error positions.
export function renameQualifiers(sql: string, current: Map<string, string>) {
  if (!current.size) return sql;
  const statements = split(sql);
  if (statements.length !== 1) return sql;
  const [parts] = statements;
  let changed = false;
  for (const at of relations(parts).qualifiers) {
    const name = current.get(parts[at].replaceAll('"', '').toLowerCase());
    if (name) [parts[at], changed] = [name, true];
  }
  return changed ? parts.join(' ') : sql;
}

function relations(parts: string[]) {
  const keywords = parts.map((part) => part.toLowerCase());
  const name = (i: number) => parts[i]?.startsWith('"') ? parts[i].slice(1, -1) : keywords[i];
  const closing = new Map<number, number>();
  const opens: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '(') opens.push(i);
    if (parts[i] === ')') closing.set(opens.pop()!, i);
  }
  const found = new Map<string, TableRef>();
  const qualifiers: number[] = [];

  function scan(start: number, end: number, inherited: Set<string>, relation = false) {
    let i = start;
    let inFrom = relation;
    let inSelect = false;
    const ctes = new Set(inherited);
    if (keywords[i] === 'with') {
      do {
        const cte = name(++i);
        i++;
        if (parts[i] === '(') i = (closing.get(i) ?? end) + 1;
        if (keywords[i++] !== 'as') return;
        if (keywords[i] === 'not') i++;
        if (keywords[i] === 'materialized') i++;
        const close = closing.get(i);
        if (close === undefined) return;
        scan(i + 1, close, ctes);
        ctes.add(cte);
        i = close + 1;
      } while (parts[i] === ',');
    }

    for (; i < end; i++) {
      const word = keywords[i];
      if (word === 'select') {
        inSelect = true;
        relation = false;
      }
      if (relation && (word === 'only' || word === 'lateral')) continue;
      if (word === '(') {
        const close = closing.get(i);
        if (close === undefined) return;
        scan(i + 1, close, ctes, relation && !['select', 'with', 'values'].includes(keywords[i + 1]));
        i = close;
        relation = false;
        continue;
      }
      if (relation) {
        const qualified = parts[i + 1] === '.';
        const table = name(i + (qualified ? 2 : 0));
        const after = parts[i + (qualified ? 3 : 1)];
        if (table && ident.test(table.toLowerCase()) && after !== '(' && (qualified || !ctes.has(table))) {
          const qualifier = qualified ? name(i) : null;
          found.set(JSON.stringify([qualifier, table]), { qualifier, table });
          if (qualified) qualifiers.push(i);
        }
        if (qualified) i += 2;
        relation = false;
        continue;
      }
      if (['where', 'group', 'order', 'having', 'limit', 'union', 'intersect', 'except',
        'offset', 'fetch', 'window', 'for', 'select'].includes(word))
        inFrom = false;
      if (word === 'table' && ['union', 'intersect', 'except', 'all', 'distinct'].includes(keywords[i - 1]))
        relation = true;
      if ((word === 'from' && inSelect && keywords[i - 1] !== 'distinct') || word === 'join') {
        inFrom = true;
        relation = true;
      }
      if (word === ',' && inFrom) relation = true;
    }
  }

  scan(0, parts.length, new Set());
  return { tables: [...found.values()], qualifiers };
}
