// Offline integration fixture. Run the production Worker, store and transaction
// code against SQLite. Emulate PG-only catalog/trigger operations here. Real
// role privileges and the PL/pgSQL implementation are tested by pg-smoke.sql.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { postgres } from '../src/postgres.ts';

// Execute 002's actual DDL and backfill, translating only PostgreSQL syntax.
export function migrateWorkspaces(sql: DatabaseSync) {
  const added = sql.prepare("SELECT 1 FROM pragma_table_info('circles') WHERE name='workspace_id'").get();
  sql.exec(readFileSync('migrations/002_workspaces_invites_usage.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/DO \$\$[\s\S]*?END \$\$;/, '')
    .replace(/ALTER TABLE circles ADD COLUMN .*;/,
      added ? '' : 'ALTER TABLE circles ADD COLUMN workspace_id uuid REFERENCES workspaces;')
    .replace(/ALTER TABLE circles ALTER COLUMN .*;/, '')
    .replace(/REVOKE ALL .*;/, '')
    .replaceAll('::text', '')
    .replaceAll('DEFAULT gen_random_uuid()', 'DEFAULT (gen_random_uuid())')
    .replaceAll('DEFAULT now()', 'DEFAULT (now())')
    .replaceAll(/REFERENCES \w+/g, '$& (id)'));
}

// Execute 003's DDL, translating only PostgreSQL syntax. Safe to repeat like the real file.
export function migrateTemplates(sql: DatabaseSync) {
  const added = sql.prepare("SELECT 1 FROM pragma_table_info('circles') WHERE name='allow_agent_ddl'").get();
  sql.exec(readFileSync('migrations/003_templates_radar_bootstrap.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/ALTER TABLE circles ADD COLUMN IF NOT EXISTS (.*);/,
      added ? '' : 'ALTER TABLE circles ADD COLUMN $1;')
    .replace(/REVOKE ALL .*;/, '')
    .replaceAll('uuid[]', 'text')
    .replaceAll('text[]', 'text')
    .replaceAll(/CHECK \(scopes .*\),/g, ',')
    .replace(" DEFAULT now() + interval '10 minutes'", '')
    .replaceAll('DEFAULT gen_random_uuid()', 'DEFAULT (gen_random_uuid())')
    .replaceAll('DEFAULT now()', 'DEFAULT (now())')
    .replaceAll(/REFERENCES \w+/g, '$& (id)'));
}

// Execute 004's column, translating only PostgreSQL syntax. Safe to repeat like the real file.
export function migrateWorkspaceTokens(sql: DatabaseSync) {
  const added = sql.prepare("SELECT 1 FROM pragma_table_info('agent_tokens') WHERE name='workspace_id'").get();
  sql.exec(readFileSync('migrations/004_workspace_tokens.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS (.*) REFERENCES .*;/,
      added ? '' : 'ALTER TABLE agent_tokens ADD COLUMN $1;'));
}

// Execute 005's columns, translating only PostgreSQL syntax. Safe to repeat like the real file.
export function migrateTokenSeen(sql: DatabaseSync) {
  const have = new Set(sql.prepare("SELECT name FROM pragma_table_info('agent_tokens')").all().map((r) => r.name));
  sql.exec(readFileSync('migrations/005_token_seen.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS (\w+) .*;/g,
      (_, name) => (have.has(name) ? '' : 'ALTER TABLE agent_tokens ADD COLUMN ' + name + ' text;')));
}

// Execute 006's table and indexes, translating only PostgreSQL syntax. Safe to repeat like the real file.
export function migrateProjections(sql: DatabaseSync) {
  sql.exec(readFileSync('migrations/006_projections.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/REVOKE ALL .*;/g, '')
    .replace(/REVOKE EXECUTE .*;/g, '')
    .replace(/CREATE OR REPLACE FUNCTION[\s\S]*?\$\$;/g, '')
    .replace(/DROP TRIGGER .*;/g, '')
    .replace(/CREATE TRIGGER[\s\S]*?;/g, '')
    .replace(/view_name ~ '[^']+' AND /g, '')
    .replaceAll('DEFAULT gen_random_uuid()', 'DEFAULT (gen_random_uuid())')
    .replaceAll('DEFAULT now()', 'DEFAULT (now())')
    .replaceAll(/REFERENCES \w+/g, '$& (id)'));
}

// Execute 007's commit sequence column, index and webhooks table, translating only PostgreSQL syntax.
// The seq backfill, trigger and NOT NULL are PostgreSQL-only (the Worker assigns seq itself) and run
// for real against PGlite in webhooks.test.ts. Safe to repeat like the real file.
export function migrateWebhooks(sql: DatabaseSync) {
  const added = sql.prepare("SELECT 1 FROM pragma_table_info('commits') WHERE name='seq'").get();
  sql.exec(readFileSync('migrations/007_webhooks.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/ALTER TABLE commits ADD COLUMN IF NOT EXISTS (.*);/, added ? '' : 'ALTER TABLE commits ADD COLUMN $1;')
    .replace(/LOCK TABLE .*;/, '')
    .replace(/UPDATE commits c SET seq[\s\S]*?;/, '')
    .replace(/CREATE OR REPLACE FUNCTION[\s\S]*?\$\$;/g, '')
    .replace(/DROP TRIGGER .*;/g, '')
    .replace(/CREATE TRIGGER[\s\S]*?;/g, '')
    .replace(/ALTER TABLE commits ALTER COLUMN .*;/, '')
    .replace(/REVOKE (ALL|EXECUTE) .*;/g, '')
    .replaceAll('text[]', 'text')
    .replaceAll('DEFAULT gen_random_uuid()', 'DEFAULT (gen_random_uuid())')
    .replaceAll('DEFAULT now()', 'DEFAULT (now())')
    .replaceAll(/REFERENCES \w+/g, '$& (id)'));
}

// Execute 008's table, translating only PostgreSQL syntax. Safe to repeat like the real file.
export function migrateTableActivity(sql: DatabaseSync) {
  sql.exec(readFileSync('migrations/008_table_activity.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/REVOKE ALL .*;/g, '')
    .replaceAll(/REFERENCES \w+/g, '$& (id)'));
}

export function local(legacy = false) {
  const sql = new DatabaseSync(':memory:');
  let seq = 0;
  sql.function('gen_random_uuid', () => crypto.randomUUID());
  sql.function('now', () => new Date().toISOString());
  sql.function('regexp_replace', (value, pattern, replacement) =>
    value === null ? null : String(value).replace(new RegExp(String(pattern)), String(replacement).replace('\\1', '$1')));
  // Transaction-local settings from set_config(...,true), read back by current_setting.
  const settings = new Map<string, string>();
  sql.function('current_setting', { varargs: true }, (name, missing) => {
    const value = settings.get(String(name));
    if (value === undefined && !missing) throw Error('unrecognized configuration parameter ' + name);
    return value ?? null;
  });
  sql.function('clock_timestamp', () => new Date(Date.now() + ++seq).toISOString());
  const ddl = readFileSync('migrations/001_init.sql', 'utf8').replace('slug text UNIQUE NOT NULL', 'slug text NOT NULL');
  for (const [create] of ddl.matchAll(/CREATE TABLE [^;]+;/g)) {
    sql.exec(
      create
        .replaceAll('uuid[]', 'text')
        .replaceAll('text[]', 'text')
        .replaceAll('DEFAULT gen_random_uuid()', 'DEFAULT (gen_random_uuid())')
        .replaceAll('DEFAULT now()', 'DEFAULT (now())')
        .replace("CHECK (schema_name ~ '^c_[a-f0-9]{12}$')", '')
        .replaceAll(/CHECK \(scopes .*\)/g, '')
        .replace('bigserial', 'integer')
        .replaceAll(/REFERENCES \w+/g, '$& (id)'),
    );
  }
  sql.exec(readFileSync('migrations/013_session_epoch.sql', 'utf8').replace('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN'));
  if (!legacy) {
    migrateWorkspaces(sql);
  sql.exec('ALTER TABLE circles ADD COLUMN archived_at text; CREATE UNIQUE INDEX circles_workspace_id_slug_key ON circles(workspace_id,slug);');
    migrateTemplates(sql);
    migrateWorkspaceTokens(sql);
    migrateTokenSeen(sql);
    migrateProjections(sql);
    migrateWebhooks(sql);
    migrateTableActivity(sql);
    sql.exec(readFileSync('migrations/011_token_history_rotation.sql', 'utf8')
      .replaceAll('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN')
      .replace(/^REVOKE .*;$/gm, ''));
  }
  const calls: string[] = [];
  let schema = '',
    cid = '',
    revision = '';
  const arrays = ['allowed_circle_ids', 'scopes', 'redirect_uris', 'tables_touched', 'tables_filter'];
  const json = ['pk', 'before_diff', 'after_diff', 'circle_ids'];
  function instrument() {
    const tables = sql.prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type='table'`).all();
    return tables.map(({ name }) => {
      const columns = sql.prepare(`PRAGMA ${schema}.table_info("${name}")`).all();
      const keys = columns.filter((c) => c.pk);
      if (!keys.length)
        throw Object.assign(Error('Declare a PRIMARY KEY on table ' + name), { code: 'P0001' });
      const obj = (alias: string, cols = columns) =>
        'json_object(' + cols.map((c) => `'${c.name}',${alias}."${c.name}"`).join(',') + ')';
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        sql.exec(`CREATE TEMP TRIGGER IF NOT EXISTS audit_${schema}_${name}_${op} AFTER ${op} ON ${schema}."${name}"
          BEGIN SELECT audit('${name}','${op}',${obj(op === 'DELETE' ? 'old' : 'new', keys)},
          ${op === 'INSERT' ? 'NULL' : obj('old')},${op === 'DELETE' ? 'NULL' : obj('new')}); END`);
      }
      return {
        name,
        columns: columns.map((c) => ({
          name: c.name,
          type: c.type,
          pk: !!c.pk,
          nullable: !c.notnull,
        })),
      };
    });
  }
  sql.function('audit', (name, op, pk, before, after) => {
    if (op === 'UPDATE') {
      const a = JSON.parse(String(before)),
        b = JSON.parse(String(after));
      for (const k of Object.keys(a))
        if (a[k] === b[k]) {
          delete a[k];
          delete b[k];
        }
      if (!Object.keys(a).length) return null;
      before = JSON.stringify(a);
      after = JSON.stringify(b);
    }
    const row = sql
      .prepare(
        'UPDATE commits SET row_changes_count=row_changes_count+1,truncated=row_changes_count>=500 WHERE id=? RETURNING truncated',
      )
      .get(revision);
    if (!row?.truncated)
      sql
        .prepare(
          'INSERT INTO commit_changes(commit_id,circle_id,table_name,op,pk,before_diff,after_diff) VALUES(?,?,?,?,?,?,?)',
        )
        .run(revision, cid, name, op, pk, before, after);
    return null;
  });
  function execute(statement: string, params: unknown[]): Record<string, unknown>[] {
    calls.push(statement);
    let s = statement;
    if (s.startsWith('BEGIN')) {
      schema = '';
      settings.clear();
      s = 'BEGIN';
    }
    if (s.startsWith('SET LOCAL search_path = "')) schema = s.split('"')[1].replace(/^r_/, '');
    if (/^(SET LOCAL|RESET ROLE|GRANT |REVOKE |SELECT pg_advisory|EXPLAIN |SELECT public\.sc_read_view|DROP VIEW IF EXISTS)/.test(s)) return [];
    if (/^CREATE VIEW "c_/.test(s) && s.includes('security_barrier')) return [];
    if (s.startsWith('SELECT coalesce(jsonb_agg(jsonb_build_array(c.oid')) {
      const rows = sql.prepare('SELECT type,name,sql FROM "' + params[0] + '".sqlite_schema ORDER BY name').all();
      return [{ fingerprint: JSON.stringify(rows) }];
    }
    if (s.startsWith('WITH bounded_diff AS')) {
      const rows = execute('SELECT id,table_name,op,pk,before_diff,after_diff FROM commit_changes WHERE circle_id=$1 AND commit_id=$2 ORDER BY id LIMIT 500', params);
      return rows.map((payload) => ({ payload }));
    }
    if (s.includes('to_json(sql_text)')) {
      s = s.replace(/CASE WHEN octet_length\(to_json\((sql_text|tables_touched)\)[\s\S]*?END AS \1/g, '$1');
    }
    if (s.startsWith('SELECT 1 FROM pg_class c JOIN pg_namespace')) {
      const targetSchema = String(params[0]);
      const relName = String(params[1]);
      return sql.prepare('SELECT 1 FROM "' + targetSchema + '".sqlite_schema WHERE name=?').all(relName);
    }
    if (s.startsWith('SELECT c.relname AS name,array_agg(n.nspname ORDER BY n.nspname) AS schemas')) {
      const [schemas, names] = params as [string[], string[]];
      const matches = new Map<string, string[]>();
      for (const mirror of schemas) {
        const physical = mirror.replace(/^r_/, '');
        const rows = sql.prepare(`SELECT name FROM "${physical}".sqlite_schema
          WHERE type IN ('table','view') AND name IN (SELECT value FROM json_each(?))`).all(JSON.stringify(names));
        for (const { name } of rows) {
          const table = String(name);
          matches.set(table, [...(matches.get(table) ?? []), mirror]);
        }
      }
      return [...matches].sort(([a], [b]) => a.localeCompare(b))
        .filter(([, schemas]) => schemas.length > 1)
        .map(([name, schemas]) => ({ name, schemas: schemas.sort() }));
    }
    if (s.startsWith('SELECT c.relname FROM pg_class c JOIN pg_namespace')) {
      const [targetSchema, names] = params as [string, string[]];
      return sql.prepare('SELECT name AS relname FROM "' + targetSchema +
        '".sqlite_schema WHERE type=\'table\' AND name IN (SELECT value FROM json_each(?))').all(JSON.stringify(names));
    }
    if (s.startsWith('SELECT a.attname AS name,format_type')) {
      return sql.prepare(`PRAGMA "${params[0]}".table_info(files)`).all().map((col, _, cols) => ({
        name: col.name, type: String(col.type).toLowerCase(), required: !!col.notnull && col.dflt_value === null,
        unique_key: !!col.pk && cols.filter((c) => c.pk).length === 1, generated: false,
      }));
    }
    if (s.startsWith('SELECT public.sc_provision')) {
      sql.exec(`ATTACH DATABASE ':memory:' AS "${params[1]}"`);
      return [];
    }
    if (s.startsWith('SELECT set_config')) {
      if (s.includes('commit_id')) [cid, revision] = params as string[];
      for (const [i, [, name]] of [...s.matchAll(/set_config\('([\w.]+)',\$\d/g)].entries())
        settings.set(name, String(params[i]));
      return [];
    }
    if (s.startsWith('SELECT public.sc_instrument')) {
      instrument();
      return [];
    }
    if (s.startsWith('SELECT n.nspname AS schema_name')) return radarCatalog(params[0] as string[]);
    if (s.includes('pg_total_relation_size')) return [];
    if (s.startsWith('SELECT t.relname')) {
      schema = String(params[0]);
      const views = sql.prepare("SELECT name FROM " + schema + ".sqlite_schema WHERE type='view'").all();
      return [
        ...instrument().map((t) => ({ ...t, kind: 'table' })),
        ...views.map(({ name }) => ({ name, kind: 'view', columns: [] })),
      ];
    }
    // SQLite has no data-modifying WITH. Execute the inner statement and mirror boundRows.
    const returning = s.startsWith('WITH sc_returning AS (');
    const read = s.startsWith('SELECT CASE WHEN seq = 1');
    const bounds = read || returning
      ? {
          rows: Number(/seq <= (\d+)/.exec(s)![1]),
          bytes: Number(/PRECEDING\) <= (\d+)/.exec(s)![1]),
          columnBytes: Number(/octet_length\(value::text\) > (\d+)/.exec(s)![1]),
          sample: Number(/LIMIT (\d+)\) AS r\s+\) AS bounded ORDER BY seq$/.exec(s)![1]),
        }
      : null;
    if (returning) s = s.slice('WITH sc_returning AS ('.length, s.lastIndexOf(') SELECT CASE WHEN seq = 1'));
    if (read) {
      const source = 'FROM (SELECT * FROM (';
      s = s.slice(s.indexOf(source) + source.length, s.lastIndexOf(') AS sampled LIMIT'));
    }
    // Row-lock clauses are no-ops on one SQLite connection.
    s = s.replace(/ FOR (NO KEY |KEY )?(UPDATE|SHARE)( OF \w+)?( SKIP LOCKED| NOWAIT)?/gi, '');
    if (s.includes('jsonb_populate_record') || s.includes('to_jsonb(t.*)')) {
      // Bind the same before image and compare keys/changed columns.
      const insert = s.startsWith('INSERT'),
        del = s.startsWith('DELETE');
      const prior = JSON.parse(String(params[0]));
      const match = insert
        ? {}
        : {
            ...JSON.parse(String(params[del ? 0 : 1])),
            ...JSON.parse(String(params[del ? 1 : 2])),
          };
      const verb = s.split('"')[0],
        name = s.split('"')[1];
      const cols = Object.keys(prior);
      s =
        verb +
        '"' +
        name +
        '" ' +
        (del
          ? ''
          : insert
            ? `(${cols}) VALUES (${cols.map(() => '?')})`
            : 'SET ' + cols.map((c) => c + '=?').join(','));
      if (!insert)
        s +=
          ' WHERE ' +
          Object.keys(match)
            .map((k) => k + ' IS ?')
            .join(' AND ');
      s += ' RETURNING 1';
      params = [...(del ? [] : Object.values(prior)), ...Object.values(match)];
    }
    if (schema && s.startsWith('CREATE VIEW ')) {
      // SQLite views resolve unqualified names in their own (attached) database.
      s = s.replace('CREATE VIEW ', 'CREATE VIEW ' + schema + '.');
    } else if (
      schema &&
      (read ||
        (/^(INSERT INTO|CREATE TABLE|UPDATE |DELETE FROM)/i.test(s) &&
          !s.startsWith('UPDATE circles') &&
          !s.startsWith('UPDATE commits') &&
          s !== 'DELETE FROM commits WHERE id=$1'))
    ) {
      s = s
        .replaceAll('"r_c_', '"c_')
        .replace(/(?<!\bDO )\b(FROM|INTO|TABLE|UPDATE) (?!"c_)/gi, '$1 ' + schema + '.');
    }
    const raw = s.includes('pk::text');
    s = s
      // Array overlap (a && $n::text[]) over JSON-encoded arrays.
      .replaceAll(/(\w+) && (\$\d+)::text\[\]/g, 'EXISTS (SELECT 1 FROM json_each($1) a JOIN json_each($2) b ON a.value=b.value)')
      .replaceAll(/=ANY\((\$\d+)::\w+\[\]\)/g, ' IN (SELECT value FROM json_each($1))')
      .replaceAll(/DEFAULT now \( \)/gi, 'DEFAULT (now())')
      .replaceAll(/DEFAULT (current_setting \( '[\w.]+' (?:, \w+ )?\))/gi, 'DEFAULT ($1)')
      .replaceAll("nextval('public.sc_commit_seq_tmp')", "NULL")
      .replaceAll(/::\w+/g, '');
    if (s.includes('LIMIT $3') && params[2] === null) params[2] = -1;
    const args = params.map((v) =>
      typeof v === 'boolean' ? Number(v)
        : typeof v === 'object' && v !== null ? JSON.stringify(v) : (v as string | null),
    );
    const numbered = s.includes('$1');
    const bindings = Object.fromEntries(args.map((v, i) => ['$' + (i + 1), v]));
    const stmt = sql.prepare(s);
    const rows = numbered ? stmt.all(bindings) : stmt.all(...args);
    if (bounds) {
      let used = 0;
      return rows.slice(0, bounds.sample).map((row, i) => {
        const capped = Object.fromEntries(Object.entries(row).map(([key, value]) => {
          const size = Buffer.byteLength(JSON.stringify(value));
          return [key, size > bounds.columnBytes ? { $truncated_bytes: size } : value];
        }));
        const payload = JSON.stringify(capped);
        used += Buffer.byteLength(payload);
        return {
          payload: i === 0 || (i < bounds.rows && used <= bounds.bytes) ? payload : null,
          total: rows.length,
        };
      });
    }
    return rows.map((row) => {
      for (const k of [...arrays, ...(raw ? [] : json)])
        if (row[k]) row[k] = JSON.parse(String(row[k]));
      for (const k of ['truncated', 'shared_executor', 'allow_agent_ddl', 'ignore_self', 'enabled', 'writer'])
        if (k in row) Object.assign(row, { [k]: !!row[k] });
      return row;
    });
  }
  // Emulate the radar catalog probe. Sizes are a deterministic stand-in for
  // pg_total_relation_size: 8 KiB per table plus 100 bytes per row.
  function radarCatalog(schemas: string[]) {
    const attached = new Set(sql.prepare('PRAGMA database_list').all().map((d) => d.name));
    return schemas.filter((x) => attached.has(x)).sort().flatMap((x) =>
      sql.prepare(`SELECT name,type FROM "${x}".sqlite_schema WHERE type IN ('table','view')
        AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map(({ name, type }) => {
        const columns = sql.prepare(`PRAGMA "${x}".table_info("${name}")`).all().map((c) => c.name);
        const rows = Number(sql.prepare(`SELECT count(*) n FROM "${x}"."${name}"`).get()?.n);
        const table = type === 'table';
        return {
          schema_name: x,
          name,
          kind: table ? 'table' : 'view',
          bytes: table ? 8192 + 100 * rows : 0,
          approx_rows: table ? rows : null,
          has_review_by: columns.includes('review_by'),
          has_status: columns.includes('status'),
        };
      }));
  }
  const db = postgres(() => ({
    async connect() {},
    async end() {},
    async query(s, params = []) {
      try {
        return { rows: execute(s, params) };
      } catch (e) {
        if (e instanceof Error && e.message.includes('UNIQUE constraint'))
          throw Object.assign(e, { code: '23505' });
        if (!String(e).includes('PRIMARY KEY')) console.error(s, e);
        throw e;
      }
    },
  }));
  // One SQLite connection cannot interleave transactions. Queue them, which also
  // models Postgres row locks for tests that race two requests.
  let queue: Promise<unknown> = Promise.resolve();
  const serial: typeof db = {
    transaction(fn, readOnly) {
      const run = queue.then(() => db.transaction(fn, readOnly));
      queue = run.catch(() => {});
      return run;
    },
  };
  return { db: serial, sql, calls };
}
