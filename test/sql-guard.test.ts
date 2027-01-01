import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { guardCommit, guardQuery, hasSelectWildcard, isAllowedRelationName } from '../src/sql-guard.ts';
import { appFixture, setup } from './fixture.ts';
import { test } from './runner.ts';

test('soft words can name columns and aliases throughout the supported SQL statements', async () => {
  const words = [
    'role', 'grant', 'reset', 'listen', 'copy', 'lock', 'call', 'vacuum', 'cluster', 'notify',
    'execute', 'prepare', 'schema', 'policy', 'function', 'procedure', 'security', 'definer',
    'comment', 'release', 'commit', 'begin', 'rollback', 'savepoint', 'refresh', 'reindex',
    'discard', 'explain', 'analyze', 'deallocate', 'unlisten', 'extension', 'operator', 'public',
  ];
  for (const word of words) {
    for (const name of [word, '"' + word.toUpperCase() + '"']) {
      for (const sql of [`SELECT 'x' AS ${name}`, `SELECT t.${name} FROM t`])
        assert.doesNotThrow(() => guardQuery(sql), sql);
      for (const sql of [
        `CREATE TABLE t (id int PRIMARY KEY, ${name} text)`,
        `CREATE VIEW v AS SELECT ${name} FROM t`,
        `CREATE INDEX idx ON t (${name})`,
        `INSERT INTO t (${name}) VALUES ('x')`,
        `UPDATE t SET ${name} = 'x' WHERE t.${name} = 'y'`,
        `COMMENT ON COLUMN t.${name} IS 'example'`,
      ]) assert.doesNotThrow(() => guardCommit(sql), sql);
      for (const sql of [
        `SELECT ${name}()`, `SELECT * FROM ${name}`, `SELECT * FROM ${name}.t`,
        `SELECT * FROM t, ${name}`, `SELECT * FROM (${name} JOIN t ON true)`,
      ]) assert.throws(() => guardQuery(sql), { status: 400 }, sql);
      assert.throws(() => guardCommit(`CREATE TABLE ${name} (id int PRIMARY KEY)`), { status: 400 });
      assert.throws(() => guardCommit(name), { status: 400 });
    }
  }
  assert.doesNotThrow(() => guardQuery("SELECT role IS DISTINCT FROM comment FROM t"));
});

test('soft words do not open command, catalog, or schema access', async () => {
  for (const sql of [
    'GRANT SELECT ON t TO someone', 'SET ROLE someone', 'COPY t TO STDOUT', 'CALL f()',
    'EXECUTE p', 'LOCK TABLE t', "COMMENT ON SCHEMA t IS 'description'",
    'CREATE FUNCTION f() RETURNS int', 'CREATE POLICY p ON t', 'CREATE EXTENSION ext',
    'CREATE SCHEMA s', 'CREATE TABLE t (id int GENERATED ALWAYS AS (1) STORED)',
    'CREATE TABLE t (id int REFERENCES public.t(id))', 'UPDATE public.t SET id = 1',
  ]) {
    assert.throws(() => guardCommit(sql), { status: 400 }, sql);
    assert.throws(() => guardQuery(sql), { status: 400 }, sql);
  }
  for (const word of [
    'drop', 'truncate', 'revoke', 'search_path', 'session_authorization', 'system',
    'current_user', 'session_user', 'current_role', 'set_config', 'recursive', 'lateral',
    'temporary', 'temp', 'unlogged', 'inherits', 'tablespace', 'generated', 'identity',
    'concurrently', 'pg_class', 'sc_internal', 'c_123456789abc', 'information_schema',
  ]) {
    for (const name of [word, '"' + word + '"'])
      assert.throws(() => guardQuery(`SELECT 1 AS ${name}`), { status: 400 }, name);
  }
  assert.throws(() => guardQuery('SELECT * FROM public.t', new Map([['public', '"r_c_123456789abc"']])), { status: 400 });
  assert.throws(() => guardQuery('SELECT * FROM team.comment', new Map([['team', '"r_c_123456789abc"']])), { status: 400 });
});

test('scalar-to-array comparisons accept ANY, SOME, ALL and ILIKE', async () => {
  for (const condition of [
    "id = any(array['a','b'])", 'id = ANY($1)', 'id <> ALL($1)',
    'id <= SOME($1)', "id ILIKE ANY(ARRAY['a%'])",
  ]) assert.doesNotThrow(() => guardQuery('SELECT id FROM t WHERE ' + condition), condition);
  for (const sql of ['SELECT any($1)', 'SELECT some($1)', 'SELECT id = "any"($1) FROM t'])
    assert.throws(() => guardQuery(sql), /Unsupported SQL function/, sql);
});

test('search and tag functions pass the allowlist while regex and trigram functions stay blocked', async () => {
  for (const expression of [
    "position('a' IN 'abc')",
    "to_tsvector('english', text) @@ to_tsquery('english', 'word')",
    "ARRAY['one'] && ARRAY['one', 'two']",
    ...[
      'plainto_tsquery', 'phraseto_tsquery', 'websearch_to_tsquery', 'ts_rank', 'ts_rank_cd',
      'ts_headline', 'setweight', 'string_to_array', 'array_to_string', 'array_position',
      'array_cat', 'array_append', 'array_remove', 'unnest', 'lpad', 'rpad', 'translate',
      'md5', 'jsonb_extract_path_text', 'jsonb_object_keys', 'jsonb_array_elements_text',
      'jsonb_each_text', 'to_json', 'json_build_array', 'date_part', 'make_interval',
      'justify_days', 'isfinite', 'nullif',
    ].map((fn) => fn + '(x)'),
  ]) assert.doesNotThrow(() => guardQuery('SELECT ' + expression), expression);
  for (const fn of ['regexp_like', 'regexp_replace', 'regexp_split_to_table', 'similarity', 'word_similarity'])
    assert.throws(() => guardQuery(`SELECT ${fn}('a', 'b')`), /Unsupported SQL function/, fn);
});

test('PGlite runs full-text indexing and search, soft column names and array parameters through MCP', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const api = f.api(await f.login());
    const { circle } = await api('/circles', 'POST', { name: 'Search', template: 'starter' }, 201);
    const { token } = await api('/tokens', 'POST', {
      label: 'Search', scopes: ['read', 'write'], allowed_circle_ids: [circle.id],
    }, 201);
    await f.call(token, 'commit', {
      message: 'Index searchable documents',
      sql: `CREATE TABLE docs (id text PRIMARY KEY, role text, "grant" text, comment text, tags text[]);
        CREATE INDEX docs_search ON docs USING gin (to_tsvector('english', comment));
        CREATE VIEW docs_summary AS SELECT role, "grant", comment, tags FROM docs;
        COMMENT ON COLUMN docs.comment IS 'Searchable text';
        INSERT INTO docs (id, role, "grant", comment, tags) VALUES
          ('a', 'reader', 'read', 'The otters swim', ARRAY['river']),
          ('b', 'writer', 'write', 'An eagle flies', ARRAY['sky']);`,
    });
    await f.call(token, 'commit', {
      message: 'Update the matching role',
      sql: "UPDATE docs SET role = 'editor' WHERE id = ANY($1)",
      params: [['a', 'missing']],
    });
    const matched = await f.call(token, 'query', {
      sql: 'SELECT id FROM docs WHERE id = ANY($1)',
      params: [['b', 'missing']],
    });
    assert.deepEqual(matched.rows, [{ id: 'b' }]);
    const result = await f.call(token, 'query', {
      sql: `SELECT role AS public, "grant" AS release, comment FROM docs_summary
        WHERE to_tsvector('english', comment) @@ websearch_to_tsquery('english', $1)
          AND tags && $2 AND comment ILIKE ANY(ARRAY['%otter%'])`,
      params: ['otter', ['river', 'ocean']],
    });
    assert.deepEqual(result.rows, [{ public: 'editor', release: 'read', comment: 'The otters swim' }]);
    const invalid = await f.call(token, 'commit', {
      message: 'Reject ambiguous bindings', sql: 'UPDATE docs SET role = $1; DELETE FROM docs', params: ['writer'],
    }, 400);
    assert.equal(invalid.error, 'Commit params require a single SQL statement. Use statements to bind params per statement.');
  } finally {
    await pg.close();
  }
});

test('lexical errors report the token and its position without echoing literals', async () => {
  for (const [sql, message] of [
    [" SELECT '🔎' ~* 'private'", '~* is not supported at character 13; use ILIKE'],
    ["SELECT 'a' !~* 'b'", '!~* is not supported at character 12; use NOT ILIKE'],
    ["SELECT 'a' ~ 'b'", '~ is not supported at character 12; use LIKE'],
    ["SELECT 'a' !~ 'b'", '!~ is not supported at character 12; use NOT LIKE'],
    ['SELECT $$private$$', "$$ is not supported at character 8; dollar-quoted strings are not supported; use '...' with doubled quotes"],
    ['SELECT $' + 'x'.repeat(60) + '$private$' + 'x'.repeat(60) + '$', '$' + 'x'.repeat(39) + ' is not supported at character 8'],
    ["SELECT E'private'", "E' is not supported at character 8; use '...' with doubled quotes"],
    ['SELECT @', '"@" is not supported at character 8'],
  ]) {
    assert.throws(() => guardQuery(sql), (error: Error) =>
      error.message.startsWith(message) && !error.message.includes('private'), sql);
  }
});

test('unsupported syntax errors carry the raw token and its position in details', async () => {
  for (const [sql, token, position] of [
    ["SELECT '🔎' ~* 'x'", '~*', 12],
    ['SELECT $tag$private$tag$', '$tag$', 8],
    ['SELECT $' + 'x'.repeat(60) + '$private$' + 'x'.repeat(60) + '$', '$' + 'x'.repeat(39), 8],
    ["SELECT E'private'", "E'", 8],
    ['SELECT @', '@', 8],
    ["SELECT 'private", "'", 8],
    ['SELECT /* open', '/*', 8],
  ] as const) assert.throws(() => guardQuery(sql), { status: 400, details: { token, position } }, sql);
  assert.throws(() => guardCommit("DELETE FROM t; DELETE FROM t WHERE a ~ 'b'", true),
    { details: { token: '~', position: 38, statement: 1 } });
  assert.doesNotThrow(() => guardQuery('SELECT id FROM t WHERE tags && $1'));
  const { run } = await setup();
  const failed = await run('query', { sql: "SELECT 'a' ~ 'b'" }, 400);
  assert.deepEqual(failed, {
    error: '~ is not supported at character 12; use LIKE for wildcard matching', status: 400, token: '~', position: 12,
  });
});

test('foreign keys reject referential actions with a precise diagnostic', async () => {
  for (const sql of [
    'CREATE TABLE t(id int PRIMARY KEY, child int REFERENCES parent(id) ON DELETE SET NULL)',
    'CREATE TABLE t(id int PRIMARY KEY, FOREIGN KEY (id) REFERENCES parent ON DELETE CASCADE)',
    'ALTER TABLE t ADD COLUMN child int REFERENCES parent(id) ON UPDATE NO ACTION',
  ]) assert.throws(() => guardCommit(sql), {
    status: 400,
    message: 'Referential actions (ON DELETE/ON UPDATE) are not supported; delete child rows explicitly',
  }, sql);
  assert.doesNotThrow(() => guardCommit(
    "CREATE TABLE t(id int PRIMARY KEY, child int REFERENCES parent(id), note text DEFAULT 'ON DELETE CASCADE')",
  ));
});

test('commit counts COMMENT ON separately and reports the total sent over MCP', async () => {
  const insert = 'INSERT INTO t VALUES (1);';
  const comment = "/* metadata */ CoMmEnT ON COLUMN t.comment IS 'note; note';";
  assert.equal(guardCommit(insert.repeat(50) + comment.repeat(200)).length, 250);
  assert.equal(guardCommit(comment.repeat(250)).length, 250);
  assert.throws(() => guardQuery('SELECT 1; SELECT 2'), { status: 400, message: 'Supply one SELECT' });
  const { commit } = await setup();
  for (const [sql, received] of [[insert.repeat(51) + comment, 52], [comment.repeat(251), 251], ['', 0]] as const) {
    const result = await commit(sql, 'Invalid batch size', 400);
    assert.deepEqual(result, {
      error: `Supply 1–50 SQL statements (COMMENT ON statements do not count, up to 250 in total); received ${received}`,
      status: 400, limit: 50, received,
    });
  }
});

test('expression FROM (DISTINCT FROM, EXTRACT, TRIM, SUBSTRING) allows qualified and soft columns without weakening cross-schema checks', async () => {
  for (const sql of [
    'SELECT t.a FROM t WHERE t.a IS DISTINCT FROM t.b',
    'SELECT t.a FROM t WHERE t.a IS NOT DISTINCT FROM t.b',
    'SELECT t.a IS DISTINCT FROM t.b, t.c FROM t',
    'SELECT t.a IS DISTINCT FROM t.role FROM t',
    'SELECT extract(year FROM t.created_at) FROM t',
    "SELECT trim(BOTH ' ' FROM t.name) FROM t",
    "SELECT trim(BOTH ' ' FROM comment) FROM t",
    'SELECT substring(t.name FROM t.pos FOR 3) FROM t',
  ]) assert.doesNotThrow(() => guardQuery(sql), sql);

  // Multi-circle alias must rewrite only the relation FROM, never expression-context FROM.
  const rewritten = guardQuery(
    'SELECT extract(year FROM team.created_at) FROM team.notes AS team WHERE team.a IS DISTINCT FROM team.b',
    new Map([['team', '"r_c_0123456789ab"']]),
  );
  assert.match(rewritten, /FROM "r_c_0123456789ab" \. notes AS team/);
  assert.match(rewritten, /extract \( year FROM team \. created_at \)/);
  assert.match(rewritten, /IS DISTINCT FROM team \. b/);

  // Cross-schema references remain blocked inside expression FROM and nested subqueries.
  for (const sql of [
    'SELECT extract(year FROM other_schema.ts) FROM t',
    'SELECT extract(year FROM public.ts) FROM t',
    'SELECT t.a FROM t WHERE t.a IS DISTINCT FROM other_schema.b',
    'SELECT t.a FROM t WHERE t.a IS DISTINCT FROM public.users',
    'SELECT extract(year FROM (SELECT x FROM other_schema.t)) FROM t',
    'SELECT t.a FROM t WHERE t.a IS DISTINCT FROM (SELECT x FROM other_schema.t)',
  ]) assert.throws(() => guardQuery(sql), { status: 400 }, sql);

  assert.equal(hasSelectWildcard('SELECT a IS DISTINCT FROM b, * FROM t'), true);
});

test('guard blocks renaming a table to unqueryable soft/only identifiers and rejects CREATE UNIQUE TABLE/VIEW', async () => {
  for (const sql of [
    'ALTER TABLE t RENAME TO role',
    'ALTER TABLE t RENAME TO public',
    'ALTER TABLE t RENAME TO "Public"',
    'ALTER TABLE t RENAME TO only',
    'CREATE UNIQUE TABLE t (id int PRIMARY KEY)',
    'CREATE UNIQUE VIEW v AS SELECT 1 AS id',
  ]) assert.throws(() => guardCommit(sql), { status: 400 }, sql);

  // Renaming a column to a soft word stays supported.
  assert.doesNotThrow(() => guardCommit('ALTER TABLE t RENAME COLUMN a TO role'));
});

test('guard blocks schema-qualified functions/casts, CREATE TABLE LIKE, and unqueryable relation names', async () => {
  for (const sql of [
    "SELECT 1 AS s, s.md5('x')",
    'SELECT s.count(*) FROM t AS s',
    'SELECT s.lower(s.a) FROM t AS s',
    "SELECT CAST('1' AS other_schema.text)",
    "SELECT CAST('1' AS other_schema.varchar(10))",
    "SELECT 1 AS s, '1'::s.text",
  ]) assert.throws(() => guardQuery(sql), { status: 400 }, sql);

  for (const sql of [
    'CREATE TABLE t (LIKE other)',
    'CREATE TABLE t (id int PRIMARY KEY, LIKE _commits)',
    'CREATE TABLE t (id int PRIMARY KEY CHECK (1 = (SELECT 1 AS s)), LIKE s.u)',
  ]) assert.throws(() => guardCommit(sql), { status: 400 }, sql);

  // Column casts and CHECK (... LIKE ...) remain supported.
  assert.doesNotThrow(() => guardQuery('SELECT t.a::text, CAST(t.a AS varchar(10)) FROM t'));
  assert.doesNotThrow(() => guardCommit("CREATE TABLE t (id int PRIMARY KEY, name text CHECK (name LIKE 'a%'))"));

  for (const name of ['create', 'alter', 'insert', 'update', 'delete', 'into', 'set', 'do', 'returning'])
    assert.equal(isAllowedRelationName(name), false, name);
  for (const name of ['notes', 'updates', 'deleted_items'])
    assert.equal(isAllowedRelationName(name), true, name);
});

test('only fixed row triggers and literal actor settings pass the guard', async () => {
  const create = "CREATE TRIGGER stamp BEFORE INSERT OR UPDATE ON posts FOR EACH ROW EXECUTE FUNCTION sc_tpl_stamp_actor('actor','name','directory','key','tokens')";
  assert.equal(guardCommit(create)[0].ddl, true);
  assert.deepEqual(guardCommit(create.replace('INSERT OR UPDATE', 'INSERT'))[0].refactor, guardCommit(create)[0].refactor);
  assert.throws(() => guardCommit('ALTER TABLE posts DISABLE TRIGGER stamp'), { status: 400 });
  assert.throws(() => guardQuery("SELECT current_setting('app.circle_admin')"), { status: 400 });
  assert.throws(() => guardCommit("UPDATE posts SET stamp=set_config('app.circle_admin','yes',true)"), { status: 400 });
  for (const key of ['app.replaying', 'app.replay_table']) {
    assert.throws(() => guardCommit(`UPDATE posts SET stamp=pg_catalog.set_config('${key}','yes',true)`), { status: 400 });
    assert.throws(() => guardCommit(`SET LOCAL ${key} = 'yes'`), { status: 400 });
  }
  guardCommit('DROP TRIGGER IF EXISTS stamp ON posts');
  for (const sql of [
    create.replace('BEFORE', 'AFTER'), create.replace('INSERT OR UPDATE', 'UPDATE'),
    create.replace('FOR EACH ROW', 'FOR EACH STATEMENT'), create.replace('EXECUTE', 'WHEN (true) EXECUTE'),
    create.replace('CREATE', 'CREATE CONSTRAINT'), create.replace('posts', 'public.posts'),
    create.replace('sc_tpl_stamp_actor', 'sc_audit_trigger'), create.replace('sc_tpl_stamp_actor', 'public.sc_tpl_stamp_actor'),
    create.replace("'actor'", '$1'), create.replace("'actor'", '$$actor$$'), create.replace("'actor'", "'a.b'"),
    create.replace("'actor',", ''), create + ' CASCADE', 'DROP TRIGGER sc_audit ON posts',
    'DROP TRIGGER stamp ON public.posts', 'DROP TRIGGER stamp ON posts CASCADE',
    'CREATE FUNCTION arbitrary() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$',
  ]) assert.throws(() => guardCommit(sql), { status: 400 }, sql);
  for (const key of ['ctx.actor', 'ctx.actor_label']) {
    guardQuery(`SELECT current_setting('${key}',true)`);
    guardCommit(`ALTER TABLE posts ADD COLUMN stamp text DEFAULT current_setting('${key}',true)`);
    for (const sql of [
      `SET LOCAL ${key} = 'x'`, `RESET ${key}`, `ALTER ROLE test SET ${key} = 'x'`,
      `UPDATE posts SET stamp=set_config('${key}','x',true)`,
    ]) assert.throws(() => guardCommit(sql), { status: 400 }, sql);
    assert.throws(() => guardQuery(`SELECT current_setting('${key}' || '')`), { status: 400 });
  }
});

test('FROM column aliases and ordered-set aggregates use the restricted identifier grammar', async () => {
  for (const sql of [
    'SELECT u.slug FROM unnest($1::text[], $2::int[]) AS u(slug, score)',
    'SELECT r.item FROM jsonb_array_elements($1::jsonb) AS r(item)',
    'SELECT x.a FROM t x(a,b)', 'SELECT x.a FROM (SELECT 1) AS x(a)',
    'SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY score) FROM scores',
    'SELECT jsonb_strip_nulls(jsonb_object_agg(k, v)), sha256($1::bytea) FROM t',
  ]) assert.doesNotThrow(() => guardQuery(sql), sql);
  for (const list of ['', 'a,', 'a.b', 'a int', 'pg_class', '"public"', 'sc_private', 'a,1', 'abc()', 'x'.repeat(64)])
    assert.throws(() => guardQuery('SELECT * FROM unnest($1::text[]) AS u(' + list + ')'));
  for (const sql of ['SELECT * FROM unknown_fn(x) AS u(a)', 'SELECT * FROM t WHERE unknown_fn(x)',
    'SELECT * FROM LATERAL unnest($1) AS u(a)', 'WITH RECURSIVE t AS (SELECT 1) SELECT * FROM t'])
    assert.throws(() => guardQuery(sql));
});
