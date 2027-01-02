// Offline integration fixture. Run the production Worker, store and transaction
// code against SQLite. Emulate PG-only catalog/trigger operations here. Real
// role privileges and the PL/pgSQL implementation are tested by pg-smoke.sql.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { postgres } from '../src/postgres.ts';
import { catalogTrigger, isTrashName } from '../src/sql-guard.ts';
import { identifier } from '../src/schema-refactor.ts';

function migrateBilling(sql: DatabaseSync) {
  sql.exec(readFileSync('migrations/021_subscriptions_billing.sql', 'utf8')
    .replaceAll('public.', '')
    .replace(/ALTER TABLE workspaces\s+/, '')
    .replace(/ADD COLUMN IF NOT EXISTS (.*)[,;]/g, 'ALTER TABLE workspaces ADD COLUMN $1;')
    .replace(/REVOKE ALL .*;/, '')
    .replace('DEFAULT now()', 'DEFAULT (now())'));
}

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
function migrateProjections(sql: DatabaseSync) {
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
function migrateTableActivity(sql: DatabaseSync) {
  sql.exec(readFileSync('migrations/008_table_activity.sql', 'utf8')
    .replace(/SET LOCAL .*;/, '')
    .replace(/REVOKE ALL .*;/g, '')
    .replaceAll(/REFERENCES \w+/g, '$& (id)'));
}

function migrateProposalsTrash(sql: DatabaseSync) {
  const added = sql.prepare("SELECT 1 FROM pragma_table_info('commits') WHERE name='schema_changes'").get();
  sql.exec(readFileSync('migrations/014_proposals_trash.sql', 'utf8').split('-- The gateway drops')[0]
    .replace(/SET LOCAL .*;/, '')
    .replace(/ALTER TABLE commits ADD COLUMN IF NOT EXISTS (.*);/, added ? '' : 'ALTER TABLE commits ADD COLUMN $1;')
    .replace(/REVOKE ALL .*;/, '')
    .replace(/ AND slug ~ '[^']+'/g, '')
    .replaceAll('DEFAULT gen_random_uuid()', 'DEFAULT (gen_random_uuid())')
    .replaceAll('DEFAULT now()', 'DEFAULT (now())')
    .replaceAll(/REFERENCES \w+/g, '$& (id)'));
}

export function local(legacy = false) {
  const sql = new DatabaseSync(':memory:');
  let seq = 0;
  sql.function('current_database', () => 'test');
  sql.function('gen_random_uuid', () => crypto.randomUUID());
  sql.function('btrim', value => typeof value === 'string' ? value.trim() : null);
  sql.function('now', () => new Date().toISOString());
  sql.function('regexp_replace', (value, pattern, replacement) =>
    value === null ? null : String(value).replace(new RegExp(String(pattern)), String(replacement).replace('\\1', '$1')));
  // Transaction-local settings from set_config(...,true), read back by current_setting.
  const settings = new Map<string, string>();
  // SQLite cannot assign NEW in a BEFORE trigger. Mark only the internal stamp update.
  let stamping = false;
  sql.function('sc_stamping', (value) => {
    stamping = value === 1;
    return 0;
  });
  sql.function('sc_is_stamping', () => stamping ? 1 : 0);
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
        .replace('circle_id uuid NOT NULL REFERENCES circles,\n  expires_at', 'circle_id uuid REFERENCES circles, workspace_id uuid REFERENCES workspaces,\n  expires_at')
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
    migrateBilling(sql);
    sql.exec('ALTER TABLE circles ADD COLUMN history_bytes bigint NOT NULL DEFAULT 0');
    sql.exec('ALTER TABLE commits ADD COLUMN redacted_at text; ALTER TABLE commits ADD COLUMN redacted_by text; ALTER TABLE commit_changes ADD COLUMN redacted_at text');
    // SQLite stand-in for pg_column_size on the history rows.
    for (const table of ['commits', 'commit_changes']) {
      const size = (row: string) => `length(cast(json_array(${sql.prepare('PRAGMA table_info(' + table + ')').all()
        .map(col => row + '.' + col.name).join(',')}) as blob))`;
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        const delta = op === 'INSERT' ? size('new') : op === 'DELETE' ? '-' + size('old') : size('new') + '-' + size('old');
        sql.exec(`CREATE TRIGGER history_${table}_${op} AFTER ${op} ON ${table} BEGIN
          UPDATE circles SET history_bytes=max(0,history_bytes+${delta}) WHERE id=${op === 'DELETE' ? 'old' : 'new'}.circle_id;
        END`);
      }
    }
    sql.exec(readFileSync('migrations/019_workspace_guidance.sql', 'utf8').replace('SET LOCAL search_path = public;', ''));
  sql.exec('ALTER TABLE circles ADD COLUMN archived_at text; CREATE UNIQUE INDEX circles_workspace_id_slug_key ON circles(workspace_id,slug);');
    migrateTemplates(sql);
    migrateWorkspaceTokens(sql);
    migrateTokenSeen(sql);
    sql.exec(`ALTER TABLE agent_tokens ADD COLUMN write_circle_ids text;
      ALTER TABLE agent_tokens ADD COLUMN oauth_client_id text;
      ALTER TABLE agent_tokens ADD COLUMN refresh_token_hash text;
      ALTER TABLE agent_tokens ADD COLUMN refresh_expires_at text;
      ALTER TABLE bootstrap_tokens ADD COLUMN write_circle_ids text;`);
    sql.exec(readFileSync('migrations/029_durable_oauth_grants_and_audit.sql', 'utf8')
      .match(/CREATE TABLE IF NOT EXISTS public.workspace_audit_log[^;]+;/)![0].replaceAll('public.', '')
      .replace('bigserial', 'integer').replace('::jsonb', '').replace('DEFAULT now()', 'DEFAULT (now())'));
    sql.exec(readFileSync('migrations/030_commit_idempotency.sql', 'utf8')
      .replaceAll('public.', '').replace('DEFAULT now()', 'DEFAULT (now())')
      .replace(/^(REVOKE|GRANT) .*;$/gm, ''));
    sql.exec(readFileSync('migrations/033_workspace_slug_aliases.sql', 'utf8')
      .replaceAll('public.', '').replace('DEFAULT now()', 'DEFAULT (now())')
      .replace(/ AND alias ~ '[^']+'/, '').replace(/^(REVOKE|GRANT) .*;$/gm, ''));
    for (const file of ['035_magic_links.sql', '036_circle_slug_aliases.sql'])
      sql.exec(readFileSync('migrations/' + file, 'utf8')
        .replaceAll('public.', '').replaceAll('DEFAULT now()', 'DEFAULT (now())')
        .replace(/ AND alias ~ '[^']+'/, '').replace(/^(REVOKE|GRANT) .*;$/gm, ''));
    sql.exec(readFileSync('migrations/034_file_versions.sql', 'utf8')
      .replace('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN').replace('DEFAULT now()', 'DEFAULT (now())')
      .replace(/^(REVOKE|GRANT) .*;$/gm, ''));
    migrateProjections(sql);
    migrateWebhooks(sql);
    migrateTableActivity(sql);
    sql.exec(readFileSync('migrations/011_token_history_rotation.sql', 'utf8')
      .replaceAll('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN')
      .replace(/^REVOKE .*;$/gm, ''));
    migrateProposalsTrash(sql);
    sql.exec(readFileSync('migrations/016_webhook_auth_header.sql', 'utf8')
      .replace(/^SET LOCAL .*;$/gm, '')
      .replaceAll('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN')
      .replace(/^REVOKE .*;$/gm, ''));
    sql.exec(readFileSync('migrations/026_webhook_row_match_and_compaction.sql', 'utf8')
      .replaceAll('public.', '').replaceAll('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN'));
  }
  const calls: string[] = [];
  let schema = '',
    cid = '',
    revision = '';
  const arrays = ['aliases', 'workspace_aliases', 'write_circle_ids', 'allowed_circle_ids', 'scopes', 'redirect_uris', 'tables_touched', 'tables_filter'];
  const json = ['details', 'pk', 'before_diff', 'after_diff', 'circle_ids', 'schema_changes', 'row_match', 'response_json'];
  function reviewFlags(columns: Record<string, unknown>[]) {
    const review_columns = columns.filter(c => ['review_by', 'expires_at'].includes(String(c.name)) &&
      /^(date|timestamp|timestamptz)$/i.test(String(c.type))).map(c => String(c.name));
    return {
      has_review_by: review_columns.length > 0,
      review_columns,
      has_status: columns.some(c => c.name === 'status' && /^(text|varchar)/i.test(String(c.type))),
    };
  }
  function instrument(target = schema) {
    for (const row of sql.prepare("SELECT name FROM temp.sqlite_schema WHERE type='trigger' AND name LIKE ?").all('audit_' + target + '_%'))
      sql.exec('DROP TRIGGER temp.' + identifier(String(row.name)));
    const tables = sql.prepare(`SELECT name FROM ${target}.sqlite_schema WHERE type='table'`).all();
    return tables.filter(({ name }) => !isTrashName(String(name))).map(({ name }) => {
      const columns = sql.prepare(`PRAGMA ${target}.table_info("${name}")`).all();
      const keys = columns.filter((c) => c.pk);
      if (!keys.length)
        throw Object.assign(Error('Declare a PRIMARY KEY on table ' + name), { code: 'P0001' });
      const obj = (alias: string, cols = columns) =>
        'json_object(' + cols.map((c) => `'${c.name}',${alias}."${c.name}"`).join(',') + ')';
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        sql.exec(`CREATE TEMP TRIGGER IF NOT EXISTS audit_${target}_${name}_${op} AFTER ${op} ON ${target}."${name}"
          BEGIN SELECT audit('${name}','${op}',${obj(op === 'DELETE' ? 'old' : 'new', keys)},
          ${op === 'INSERT' ? 'NULL' : obj('old')},${op === 'DELETE' ? 'NULL' : obj('new')}); END`);
      }
      return {
        name,
        columns: columns.filter(c => !isTrashName(String(c.name))).map((c) => ({
          name: c.name,
          type: c.type,
          pk: !!c.pk,
          nullable: !c.notnull,
        })),
      };
    });
  }
  sql.function('audit', (name, op, pk, before, after) => {
    if (op === 'UPDATE' || op === 'DELETE') settings.set('app.commit_destructive', 'yes');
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
  const pgTypeNames = new Map([
    ['int', 'integer'], ['int4', 'integer'], ['serial', 'integer'],
    ['int8', 'bigint'], ['bigserial', 'bigint'],
    ['int2', 'smallint'], ['smallserial', 'smallint'],
    ['real', 'double precision'], ['float8', 'double precision'],
    ['decimal', 'numeric'], ['bool', 'boolean'], ['varchar', 'character varying'],
  ]);
  function sqliteColumns(targetSchema: string, table: string) {
    return sql.prepare(`PRAGMA ${identifier(targetSchema)}.table_info(${identifier(table)})`).all();
  }
  function existsSchema(name: string) {
    return sql.prepare('PRAGMA database_list').all().some(d => d.name === name);
  }
  function changeNullability(table: string, column: string, required: boolean) {
    const target = identifier(schema) + '.' + identifier(table);
    const catalog = identifier(schema) + '.sqlite_schema';
    const row = sql.prepare(`SELECT sql FROM ${catalog} WHERE name=? AND type='table'`).get(table);
    if (required && sql.prepare(`SELECT 1 FROM ${target} WHERE ${identifier(column)} IS NULL LIMIT 1`).get())
      throw Object.assign(Error('Column ' + column + ' contains null values'), { code: '23502' });
    const ddl = String(row?.sql);
    const start = ddl.indexOf('(') + 1;
    const end = ddl.lastIndexOf(')');
    const definitions = ddl.slice(start, end).match(/(?:'[^']*'|"[^"]*"|\([^()]*\)|[^,])+?(?=,|$)/g) ?? [];
    const updated = definitions.map(def => {
      const match = /^\s*(?:"([^"]+)"|([\w]+))/.exec(def);
      if ((match?.[1] ?? match?.[2]) !== column) return def;
      return required ? def + ' NOT NULL' : def.replace(/\bNOT\s+NULL\b/i, '');
    });
    // SQLite's defensive mode blocks catalog writes even with writable_schema enabled.
    sql.enableDefensive?.(false);
    try {
      sql.exec('PRAGMA writable_schema=ON');
      sql.prepare(`UPDATE ${catalog} SET sql=? WHERE name=?`).run(ddl.slice(0, start) + updated.join(',') + ddl.slice(end), table);
      const { schema_version } = sql.prepare(`PRAGMA ${identifier(schema)}.schema_version`).get()!;
      sql.exec(`PRAGMA ${identifier(schema)}.schema_version=${Number(schema_version) + 1}`);
    } finally {
      sql.exec('PRAGMA writable_schema=RESET');
      sql.enableDefensive?.(true);
    }
  }
  // Keep trigger definitions transactional alongside SQLite's emulated catalog.
  sql.exec('CREATE TEMP TABLE template_triggers (schema_name, table_name, name, definition, PRIMARY KEY(schema_name,table_name,name))');

  function installTrigger(statement: string, target: string, table: string) {
    const definition = statement.replace(' ON "' + target + '"."' + table + '"', ' ON ' + table)
      .replace(' FUNCTION public.', ' FUNCTION ');
    const op = catalogTrigger(definition);
    if (op?.kind !== 'create_trigger') throw Error('Expected a template trigger');
    const { name, fn, args: a } = op.trigger;
    const install = (event: string, body: string) => {
      const id = identifier('tpl_' + table + '_' + name + '_' + event);
      sql.exec(`CREATE TRIGGER ${target}.${id} AFTER ${event} ON "${table}" BEGIN ${body}; END`);
    };
    sql.prepare('INSERT INTO template_triggers VALUES (?,?,?,?)').run(target, table, name, definition);
    if (fn === 'sc_tpl_stamp_actor') {
      install('INSERT', `SELECT RAISE(ABORT,'Claimed name requires a bound token')
        WHERE EXISTS (SELECT 1 FROM "${a[2]}" WHERE "${a[3]}"=new."${a[1]}" AND json_array_length("${a[4]}")>0
          AND NOT EXISTS (SELECT 1 FROM json_each("${a[4]}") WHERE value=current_setting('app.token_id')));
        SELECT sc_stamping(1);
        UPDATE "${table}" SET "${a[0]}"=current_setting('ctx.actor') WHERE rowid=new.rowid AND "${a[0]}" IS NOT current_setting('ctx.actor');
        SELECT sc_stamping(0)`);
      // SQLite stamps via an internal UPDATE after inserting the row.
      install('UPDATE', `SELECT RAISE(ABORT,'Actor stamp and claimed author are immutable')
        WHERE current_setting('app.replay_table',true) IS NOT '${table}' AND
          (new."${a[1]}" IS NOT old."${a[1]}" OR (new."${a[0]}" IS NOT old."${a[0]}"
          AND NOT sc_is_stamping()))`);
    } else if (fn === 'sc_tpl_protect') {
      const denied = `NOT sc_is_stamping() AND (current_setting('app.circle_admin',true) IS NOT 'yes' OR current_setting('app.replaying',true) IS NOT 'yes' OR current_setting('app.replay_table',true) IS NOT '${table}')
        AND (current_setting('app.circle_admin',true) IS NOT 'yes' OR current_setting('app.allow_protected',true) IS NOT 'yes')`;
      const changed = a.map(col => `new."${col}" IS NOT old."${col}"`).join(' OR ') || '1';
      const refuse = `SELECT RAISE(ABORT,'${a.length ? 'Protected columns ' + a.join(', ') : 'Append-only table'}. Circle admins can pass allow_protected: true') WHERE ${denied}`;
      install('UPDATE', `${refuse} AND (${changed})`);
      install('DELETE', refuse);
    } else if (fn === 'sc_tpl_guard_binding') {
      const writer = "current_setting('app.circle_admin') IS NOT 'yes'";
      install('INSERT', `SELECT RAISE(ABORT,'Only admins can bind other tokens')
        WHERE ${writer} AND EXISTS (SELECT 1 FROM json_each(new."${a[1]}")
          WHERE value IS NULL OR value IS NOT nullif(current_setting('app.token_id'),''))`);
      install('UPDATE', `SELECT RAISE(ABORT,'Only admins can change directory keys or token bindings')
        WHERE ${writer} AND (new."${a[0]}" IS NOT old."${a[0]}" OR new."${a[1]}" IS NOT old."${a[1]}")`);
      install('DELETE', `SELECT RAISE(ABORT,'Only admins can delete directory rows') WHERE ${writer}`);
    } else if (fn === 'sc_tpl_handoff') {
      install('INSERT', `UPDATE "${a[0]}" SET "${a[6]}"=new."${a[5]}"
        WHERE "${a[1]}"=new."${a[2]}" AND new."${a[3]}"='${a[4]}' AND new."${a[5]}" IS NOT NULL`);
    } else {
      const latest = `FROM "${table}" c WHERE c."${a[2]}"="${a[0]}"."${a[1]}" ORDER BY c."${a[4]}" DESC,c."${a[7]}" DESC LIMIT 1`;
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const keys = event === 'UPDATE' ? 'old."' + a[2] + '",new."' + a[2] + '"' :
          (event === 'DELETE' ? 'old' : 'new') + '."' + a[2] + '"';
        install(event, `UPDATE "${a[0]}" SET ("${a[3]}","${a[5]}") =
          (SELECT c."${a[4]}",c."${a[6]}" ${latest})
          WHERE "${a[1]}" IN (${keys}) AND EXISTS (SELECT 1 ${latest})`);
      }
    }
  }

  function execute(statement: string, params: unknown[]): Record<string, unknown>[] {
    calls.push(statement);
    let s = statement;
    if (s.startsWith('BEGIN')) {
      schema = '';
      settings.clear();
      stamping = false;
      s = 'BEGIN';
    }
    if (s === 'SET LOCAL search_path = public' || s === 'RESET search_path') schema = '';
    if (s.startsWith('SET LOCAL search_path = "')) schema = s.split('"')[1].replace(/^[rw]_/, '');
    if (/^(SET LOCAL|RESET (?:ROLE|search_path|statement_timeout)|GRANT |REVOKE |SELECT pg_advisory|EXPLAIN |SELECT public\.sc_read_view|DROP VIEW IF EXISTS "[rw]_|CREATE SCHEMA IF NOT EXISTS|CREATE OR REPLACE VIEW "w_)/.test(s)) return [];
    if (/^CREATE VIEW "c_/.test(s) && s.includes('security_barrier') && !schema) return [];
    s = s.replace(' WITH (security_barrier=true) AS ', ' AS ');
    if (/^WITH RECURSIVE view_(dependents|sources)|^SELECT DISTINCT n.nspname AS schema_name,v.relname/.test(s)) return [];
    if (/^COMMENT ON VIEW "c_[a-f0-9]+"\./.test(s)) return [];
    if (s.includes('a.attidentity') && s.includes('pg_attrdef')) return [];
    if (s === 'SET CONSTRAINTS ALL IMMEDIATE') return [];
    // Overwrite notices need LATERAL and jsonb keys. commit-overwrites.test.ts covers them on PGlite.
    if (s.startsWith('WITH mine AS MATERIALIZED')) return [];
    if (s.includes("FROM jsonb_array_elements(current_setting('app.refresh_keys')")) return [];
    // SQLite fixtures only install normalized triggers through the current gateway.
    if (s.startsWith('SELECT public.sc_repair_stamp(')) return [];
    if (s.startsWith('SELECT t.relname AS table_name,pg_get_triggerdef'))
      return sql.prepare('SELECT table_name,definition FROM template_triggers WHERE schema_name=?').all(String(params[0]));
    const createTrigger = /^CREATE TRIGGER .* ON "(c_[a-f0-9]+)"."(\w+)" FOR EACH ROW EXECUTE FUNCTION public.sc_tpl_/.exec(s);
    if (createTrigger) {
      installTrigger(s, createTrigger[1], createTrigger[2]);
      return [];
    }
    const dropTrigger = /^DROP TRIGGER "(\w+)" ON "(c_[a-f0-9]+)"."(\w+)"$/.exec(s);
    if (dropTrigger) {
      const [, name, target, table] = dropTrigger;
      for (const event of ['INSERT', 'UPDATE', 'DELETE'])
        sql.exec('DROP TRIGGER IF EXISTS ' + target + '.' + identifier('tpl_' + table + '_' + name + '_' + event));
      sql.prepare('DELETE FROM template_triggers WHERE schema_name=? AND table_name=? AND name=?').run(target, table, name);
      return [];
    }
    if (s.startsWith('SELECT t.oid::text AS id,t.relkind::text AS kind')) {
      const [targetSchema, name] = params as [string, string];
      if (!existsSchema(targetSchema)) return [];
      const row = sql.prepare(`SELECT rowid,type,sql FROM ${identifier(targetSchema)}.sqlite_schema WHERE name=?`).get(name);
      return row ? [{ id: String(row.rowid), kind: row.type === 'view' ? 'v' : 'r',
        definition: row.type === 'view' ? String(row.sql).replace(/^.*?\sAS\s/is, '') : null, comment: null }] : [];
    }
    if (s.startsWith('SELECT a.attnum AS id,a.attname AS name')) {
      return sqliteColumns(String(params[0]), String(params[1])).map(c => ({
        id: Number(c.cid) + 1, name: c.name, not_null: !!c.notnull || !!c.pk,
      }));
    }
    if (/^SELECT 1 AS dependency FROM (?:pg_depend|pg_class)/.test(s)) return [];
    const nullability = /^ALTER TABLE "([^"]+)" ALTER COLUMN "([^"]+)" (SET|DROP) NOT NULL$/.exec(s);
    if (nullability) {
      changeNullability(nullability[1], nullability[2], nullability[3] === 'SET');
      return [];
    }
    const replaceView = /^CREATE OR REPLACE VIEW ("c_[a-f0-9]+"\."[^"]+") AS /.exec(s);
    if (replaceView) {
      sql.exec('DROP VIEW IF EXISTS ' + replaceView[1]);
      s = s.replace('CREATE OR REPLACE VIEW', 'CREATE VIEW');
    }
    const purgeColumn = /^ALTER TABLE IF EXISTS ("c_[a-f0-9]+")\.("[^"]+") DROP COLUMN IF EXISTS ("[^"]+")$/.exec(s);
    if (purgeColumn) {
      const [, sch, table, col] = purgeColumn;
      const targetSchema = sch.slice(1, -1);
      const targetTable = table.slice(1, -1);
      if (sqliteColumns(targetSchema, targetTable).some(c => c.name === col.slice(1, -1))) {
        for (const op of ['INSERT', 'UPDATE', 'DELETE'])
          sql.exec('DROP TRIGGER IF EXISTS temp.' + identifier(`audit_${targetSchema}_${targetTable}_${op}`));
        sql.exec(`ALTER TABLE ${sch}.${table} DROP COLUMN ${col}`);
      }
      return [];
    }
    if (s.startsWith('SELECT coalesce(jsonb_agg(jsonb_build_array(c.oid')) {
      const rows = sql.prepare('SELECT type,name,sql FROM "' + params[0] + '".sqlite_schema ORDER BY name').all();
      return [{ fingerprint: JSON.stringify(rows) }];
    }
    if (s.startsWith("SELECT h.seq,op->>'table'")) return [];
    if (s.startsWith('WITH bounded_diff AS')) {
      const rows = execute('SELECT id,table_name,op,pk,before_diff,after_diff FROM commit_changes WHERE circle_id=$1 AND commit_id=$2 ORDER BY id LIMIT $3 OFFSET $4', params);
      return rows.map((payload) => {
        for (const key of ['pk', 'before_diff', 'after_diff']) if (payload[key]) {
          payload[key] = Object.fromEntries(Object.entries(payload[key] as object).filter(([name]) => !isTrashName(name)));
        }
        return { payload: JSON.stringify(payload) };
      });
    }
    if (s.includes('to_json(sql_text)')) {
      s = s.replace(/CASE WHEN octet_length\(to_json\((sql_text|tables_touched|schema_changes)\)[\s\S]*?END AS \1/g, '$1');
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
    if (s.startsWith('SELECT a.attname AS name, format_type(a.atttypid, NULL) AS type,')) {
      const [targetSchema, table] = params as [string, string];
      if (!existsSchema(targetSchema)) return [];
      return sqliteColumns(targetSchema, table).map(col => {
        const type = String(col.type).split('(')[0].trim().toLowerCase();
        return { name: col.name, type: pgTypeNames.get(type) ?? type, is_pk: Number(col.pk) > 0 };
      });
    }
    if (s.startsWith('SELECT a.attname AS name,format_type')) {
      return (params[0] as string[]).flatMap(schema_name =>
        sql.prepare(`PRAGMA "${schema_name}".table_info(files)`).all().map((col, _, cols) => ({
          schema_name, name: col.name, type: String(col.type).toLowerCase(),
          required: !!col.notnull && col.dflt_value === null,
          unique_key: !!col.pk && cols.filter((c) => c.pk).length === 1, generated: false,
        })));
    }
    if (s.startsWith('SELECT public.sc_provision')) {
      sql.exec(`ATTACH DATABASE ':memory:' AS "${params[1]}"`);
      return [];
    }
    if (s.startsWith('UPDATE circles SET head_commit_id=$1,')) {
      // SQLite history triggers already applied the delta.
      s = 'UPDATE circles SET head_commit_id=$1 WHERE id=$2';
    }
    if (s.startsWith("SELECT pg_catalog.set_config('search_path'")) return [];
    if (s.startsWith('SELECT set_config')) {
      for (const [, name, position] of s.matchAll(/set_config\('([\w.]+)',\$(\d+)/g))
        settings.set(name, String(params[Number(position) - 1]));
      if (s.includes("set_config('app.commit_destructive','no'")) settings.set('app.commit_destructive', 'no');
      if (s.includes('commit_id')) [cid, revision] = [settings.get('app.circle_id')!, settings.get('app.commit_id')!];
      return [];
    }
    if (s.startsWith('SELECT public.sc_instrument')) {
      const row = sql.prepare('SELECT schema_name FROM circles WHERE id=?').get(String(params[0]));
      instrument(row?.schema_name ? String(row.schema_name) : schema);
      return [];
    }
    if (s.startsWith('SELECT n.nspname AS schema_name')) return radarCatalog(params[0] as string[]);
    if (s.includes('pg_total_relation_size')) return [];
    if (s.startsWith('SELECT t.relname')) {
      const targets = Array.isArray(params[0]) ? (params[0] as string[]) : [String(params[0])];
      return targets.flatMap(target => {
        const views = sql.prepare("SELECT name,sql AS definition FROM " + target + ".sqlite_schema WHERE type='view'").all();
        return [
          ...instrument(target).map((t) => ({ schema_name: target, ...t, ...reviewFlags(t.columns), kind: 'table' })),
          ...views.map(({ name, definition }) => ({ schema_name: target, name, kind: 'view',
            definition: String(definition).replace(/^.*?\sAS\s/is, ''), columns: [] })),
        ];
      });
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
    // SQLite stores arrays as JSON. Zip the parallel usage columns by index.
    if (s.startsWith('INSERT INTO usage_daily') && s.includes('FROM unnest(')) {
      const columns = params.map((_, i) => `json_extract($${i + 1}, '$[' || key || ']')`);
      s = s.replace(/SELECT u\.\*,0,0 FROM unnest\([^)]*\) AS u/,
        `SELECT ${columns.join(',')},0,0 FROM json_each($1) WHERE true`);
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
      if (!s.startsWith('CREATE VIEW "c_')) s = s.replace('CREATE VIEW ', 'CREATE VIEW ' + schema + '.');
    } else if (
      schema &&
      (read ||
        (/^(INSERT INTO|CREATE TABLE|ALTER TABLE|UPDATE |DELETE FROM)/i.test(s) &&
          !/^(INSERT INTO|UPDATE) (circles|commits|circle_trash|circle_proposals|workspace_audit_log)\b/.test(s) &&
          s !== 'DELETE FROM commits WHERE id=$1'))
    ) {
      s = s
        .replaceAll('"r_c_', '"c_')
        .replace(/(?<!\bDO )\b(FROM|INTO|TABLE|UPDATE) (?!"c_)/gi, '$1 ' + schema + '.');
    }
    const implicitInsert = /^(INSERT INTO \w+\.("[^"]+"|\w+)) (VALUES\b)/i.exec(s);
    if (implicitInsert) {
      const cols = sqliteColumns(schema, implicitInsert[2].replaceAll('"', ''));
      if (cols.some(c => isTrashName(String(c.name)))) {
        const visible = cols.filter(c => !isTrashName(String(c.name))).map(c => identifier(String(c.name)));
        s = s.replace(implicitInsert[0], `${implicitInsert[1]} (${visible.join(',')}) ${implicitInsert[3]}`);
      }
    }
    if (read) {
      s = s.replace(/\b(FROM|JOIN) (c_[a-f0-9]+)\.("[^"]+"|\w+)/gi, (original, verb, targetSchema, table) => {
        const name = table.replaceAll('"', '');
        const cols = sqliteColumns(targetSchema, name);
        if (!cols.some(c => isTrashName(String(c.name)))) return original;
        const visible = cols.filter(c => !isTrashName(String(c.name))).map(c => identifier(String(c.name)));
        return `${verb} (SELECT ${visible.join(',')} FROM ${targetSchema}.${table}) AS ${table}`;
      });
    }
    if (/^(SELECT request_hash,response_json FROM|INSERT INTO|DELETE FROM) public\.commit_idempotency\b/.test(s)) {
      s = s.replaceAll('public.commit_idempotency', 'main.commit_idempotency')
        .replaceAll(/\bctid\b/g, 'rowid')
        .replace("now() - interval '7 days'", "strftime('%Y-%m-%dT%H:%M:%fZ',now(),'-7 days')");
    }
    const raw = s.includes('pk::text');
    s = s
      // Array overlap (a && $n::text[]) over JSON-encoded arrays.
      .replaceAll(/(\w+) && (\$\d+)::(?:text|uuid)\[\]/g, 'EXISTS (SELECT 1 FROM json_each($1) a JOIN json_each($2) b ON a.value=b.value)')
      .replaceAll(/=ANY\((\$\d+)::\w+\[\]\)/g, ' IN (SELECT value FROM json_each($1))')
      .replaceAll("now() - interval '5 minutes'", "strftime('%Y-%m-%dT%H:%M:%fZ',now(),'-5 minutes')")
      .replaceAll(/\bARRAY\(SELECT (\w+) FROM/g, '(SELECT json_group_array($1) FROM')
      .replaceAll(/ARRAY \[ ([^\]]*) \]/gi, 'json_array($1)')
      .replaceAll(/ARRAY \[ \]/gi, 'json_array()')
      .replaceAll(/text \[ \]/gi, 'text')
      .replaceAll(/DEFAULT now \( \)/gi, 'DEFAULT (now())')
      .replaceAll(/DEFAULT (current_setting \( '[\w.]+' (?:, \w+ )?\))/gi, 'DEFAULT ($1)')
      .replaceAll("nextval('public.sc_commit_seq_tmp')", "NULL")
      .replaceAll(/\s*::\s*\w+/g, '');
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
        const capped = Object.fromEntries(Object.entries(row).filter(([key]) => !isTrashName(key)).map(([key, value]) => {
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
      for (const k of ['stripe_cancel_at_period_end', 'has_stripe_customer', 'has_stripe_subscription', 'truncated', 'shared_executor', 'allow_agent_ddl', 'ignore_self', 'enabled', 'writer', 'was_not_null', 'expired', 'has_seed_sql', 'seed_sql_truncated', 'admin'])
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
        AND name NOT LIKE 'sqlite_%' AND lower(name) NOT LIKE '__sc_trash_%' ORDER BY name`).all().map(({ name, type }) => {
        const columns = sql.prepare(`PRAGMA "${x}".table_info("${name}")`).all();
        const rows = Number(sql.prepare(`SELECT count(*) n FROM "${x}"."${name}"`).get()?.n);
        const table = type === 'table';
        return {
          schema_name: x,
          name,
          kind: table ? 'table' : 'view',
          bytes: table ? 8192 + 100 * rows : 0,
          approx_rows: table ? rows : null,
          ...reviewFlags(columns),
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
        if (e instanceof Error && e.message.includes('NOT NULL constraint'))
          throw Object.assign(e, { code: '23502' });
        // SQLITE_CONSTRAINT_TRIGGER from RAISE(ABORT) in the emulated guards.
        if (e instanceof Error && 'errcode' in e && e.errcode === 1811)
          throw Object.assign(e, { code: '23514' });
        if (e instanceof Error && e.message.includes('no such table'))
          throw Object.assign(e, { code: '42P01' });
        if (e instanceof Error && e.message.includes('no such column'))
          throw Object.assign(e, { code: '42703' });
        if (!String(e).includes('PRIMARY KEY')) console.error(s, e);
        throw e;
      }
    },
  }));
  // One SQLite connection cannot interleave transactions. Queue them, which also
  // models Postgres row locks for tests that race two requests.
  let queue: Promise<unknown> = Promise.resolve();
  const serial: typeof db = {
    transaction(fn, options) {
      const run = queue.then(() => db.transaction(fn, options));
      queue = run.catch(() => {});
      return run;
    },
  };
  return { db: serial, sql, calls };
}
