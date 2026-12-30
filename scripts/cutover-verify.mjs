#!/usr/bin/env node
// Compare two read-only snapshots after draining writes. Never print URLs,
// circle data or raw driver errors. Counts remain bigint strings throughout.
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { Client, escapeIdentifier } from 'pg';
import { sanitizePgConnectionString } from '../src/pg-url.mjs';

async function snapshot(url) {
  const client = new Client({
    connectionString: sanitizePgConnectionString(url),
    application_name: 'shared-context-cutover-verify',
    connectionTimeoutMillis: 5000,
  });
  const rows = async sql => (await client.query(sql)).rows;
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL search_path = pg_catalog; SET LOCAL statement_timeout = '15s'");
    const circles = await rows(`SELECT id, slug, head_commit_id, shared_executor, history_bytes, role_name
      FROM public.circles ORDER BY id`);
    const commits = await rows(`SELECT circle_id, max(seq) AS max_seq, count(*) AS count
      FROM public.commits GROUP BY circle_id ORDER BY circle_id`);
    const changes = await rows('SELECT count(*) AS count FROM public.commit_changes');
    const migrations = await rows('SELECT filename, sha256 FROM public.schema_migrations ORDER BY filename COLLATE "C"');
    const [trigger] = await rows("SELECT evtenabled FROM pg_event_trigger WHERE evtname='sc_stamp_created'");
    const [app] = await rows(`SELECT oid FROM pg_roles WHERE rolname='shared_context_app'
      AND NOT (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)`);
    const roles = await rows(`WITH required(name) AS (
        SELECT 'shared_context_sql_exec'::text
        UNION SELECT role_name FROM public.circles WHERE NOT shared_executor
        UNION SELECT rolname::text FROM pg_roles WHERE rolname ~ '^role_c_'
      )
      SELECT name, EXISTS (
        SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid
          JOIN pg_roles a ON a.oid=m.member
        WHERE a.rolname='shared_context_app' AND r.rolname=name AND m.inherit_option AND m.set_option
      ) AS granted FROM required ORDER BY name COLLATE "C"`);
    const tables = await rows(`SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind IN ('r','p') AND (n.nspname='public' OR n.nspname ~ '^c_')
      ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`);
    // Batch counts to avoid a network round trip per table. Identifiers come
    // from the catalog and must be quoted even for agent-created tables.
    for (let i = 0; i < tables.length; i += 100) {
      const batch = tables.slice(i, i + 100);
      const counts = await rows(batch.map(({ nspname, relname }, j) =>
        `SELECT ${j} AS idx, count(*) AS count FROM ${escapeIdentifier(nspname)}.${escapeIdentifier(relname)}`
      ).join(' UNION ALL '));
      for (const { idx, count } of counts) batch[idx].count = count;
    }
    return { circles, commits, changes, migrations, tables, roles,
      app: !!app, trigger: trigger?.evtenabled === 'O' };
  } finally {
    // Closing rolls back the read-only transaction, including on error.
    await client.end();
  }
}

async function main() {
  const { values } = parseArgs({ options: { source: { type: 'string' }, target: { type: 'string' } } });
  if (!values.source || !values.target) return { ok: false, error: 'Required: --source <url> --target <url>' };
  const results = await Promise.allSettled([snapshot(values.source), snapshot(values.target)]);
  if (results.some(result => result.status === 'rejected'))
    return { ok: false, error: 'Could not read cutover snapshots',
      source_read: results[0].status === 'fulfilled', target_read: results[1].status === 'fulfilled' };
  const [source, target] = results.map(result => result.value);
  const checks = Object.fromEntries(Object.keys(source).map(key => [key, isDeepStrictEqual(source[key], target[key])]));
  checks.app = source.app && target.app;
  checks.trigger = source.trigger && target.trigger;
  checks.roles &&= source.roles.every(r => r.granted);
  return { ok: Object.values(checks).every(Boolean), checks,
    source_tables: source.tables.length, target_tables: target.tables.length };
}

// Bound the entire check, including connection setup and all count batches.
// Both connections are read-only and are closed on process exit.
const timer = setTimeout(() => {
  console.log(JSON.stringify({ ok: false, error: 'Verification timed out' }));
  process.exit(1);
}, 20_000);
const result = await main().catch(() => ({ ok: false, error: 'Could not read cutover snapshots' }));
clearTimeout(timer);
console.log(JSON.stringify(result));
if (!result.ok) process.exitCode = 1;
