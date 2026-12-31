// Shared migration inventory, deferred allowlist, schema-marker bootstrap, and DDL hygiene lint.
// Used by scripts/migrate.mjs, scripts/deploy.mjs, dev/pglite.ts, and tests.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const MIGRATIONS_DIR = join(REPO_ROOT, 'migrations');
export const MIGRATION_FILE_RE = /^(\d{3})_[a-z0-9_]+\.sql$/;

/** Migrations intentionally held back from production until their operational prerequisite ships. */
export const DEFERRED_MIGRATIONS = new Map([
  [
    '015_mcp_events.sql',
    'Deferred until hosted MCP push has a self-hosted relay or verified egress adapter (#49).',
  ],
]);

/**
 * Observable Postgres boolean probes for legacy migrations (001-018) that predated schema_migrations.
 * Used only once when bootstrapping schema_migrations on an already-initialized database.
 * Migrations 019+ are never marker-bootstrapped; they are tracked strictly via schema_migrations.
 */
export const LEGACY_SCHEMA_MARKERS = new Map([
  ['001_init.sql', "to_regclass('public.users') IS NOT NULL"],
  ['002_workspaces_invites_usage.sql', "to_regclass('public.workspaces') IS NOT NULL"],
  ['003_templates_radar_bootstrap.sql', "to_regclass('public.bootstrap_tokens') IS NOT NULL"],
  [
    '004_workspace_tokens.sql',
    "EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tokens' AND column_name='workspace_id')",
  ],
  [
    '005_token_seen.sql',
    "EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tokens' AND column_name='last_host')",
  ],
  ['006_projections.sql', "to_regclass('public.circle_projections') IS NOT NULL"],
  ['007_webhooks.sql', "to_regclass('public.circle_webhooks') IS NOT NULL"],
  ['008_table_activity.sql', "to_regclass('public.table_activity_daily') IS NOT NULL"],
  ['009_concurrent_commit_seq.sql', "to_regclass('public.sc_commit_seq_tmp') IS NOT NULL"],
  [
    '010_membership_root.sql',
    "to_regclass('public.workspace_members') IS NOT NULL AND NOT EXISTS (" +
      'SELECT 1 FROM public.circle_members m JOIN public.circles c ON c.id=m.circle_id ' +
      'WHERE c.workspace_id IS NOT NULL AND NOT EXISTS (' +
      'SELECT 1 FROM public.workspace_members wm WHERE wm.workspace_id=c.workspace_id AND wm.email=m.email))',
  ],
  [
    '011_token_history_rotation.sql',
    "EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='bootstrap_tokens' AND column_name='setup_code')",
  ],
  [
    '012_workspace_slugs_archive.sql',
    "EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='circles' AND column_name='archived_at')",
  ],
  [
    '013_session_epoch.sql',
    "EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='session_epoch')",
  ],
  [
    '014_proposals_trash.sql',
    "to_regclass('public.circle_proposals') IS NOT NULL AND to_regclass('public.circle_trash') IS NOT NULL",
  ],
  ['015_mcp_events.sql', "to_regclass('public.mcp_event_subscriptions') IS NOT NULL"],
  [
    '016_webhook_auth_header.sql',
    "EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='circle_webhooks' AND column_name='auth_header_sealed')",
  ],
  [
    '017_admin_agent_scope.sql',
    "to_regclass('public.agent_tokens') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.agent_tokens'::regclass AND conname='agent_tokens_scopes_check')",
  ],
  [
    '018_default_workspace_names.sql',
    "to_regclass('public.workspaces') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.workspaces WHERE name='Personal' AND slug ~ '^personal-[0-9a-f-]{36}$')",
  ],
]);

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sqlLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/**
 * Lists all migration files in migrations/ sorted by sequence number.
 * Throws if any .sql file does not match NNN_name.sql or shares a duplicate sequence number.
 */
export function listMigrations(dir = MIGRATIONS_DIR) {
  const entries = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const seenNumbers = new Set();
  return entries.map((filename) => {
    const match = MIGRATION_FILE_RE.exec(filename);
    if (!match) {
      throw new Error(`Invalid migration filename "${filename}": expected NNN_snake_case.sql`);
    }
    const number = Number.parseInt(match[1], 10);
    if (seenNumbers.has(number)) {
      throw new Error(`Duplicate migration sequence number ${match[1]} ("${filename}")`);
    }
    seenNumbers.add(number);
    const fullPath = join(dir, filename);
    const sql = readFileSync(fullPath, 'utf8');
    return {
      filename,
      number,
      path: fullPath,
      sql,
      sha256: sha256Hex(sql),
      deferredReason: DEFERRED_MIGRATIONS.get(filename) ?? null,
    };
  });
}

export const ENSURE_SCHEMA_MIGRATIONS_SQL = `SET LOCAL search_path = public;
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  filename text PRIMARY KEY,
  sha256 text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.schema_migrations FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shared_context_sql_exec') THEN
    REVOKE ALL ON public.schema_migrations FROM shared_context_sql_exec;
  END IF;
END $$;`;

/**
 * Builds a single SQL query returning one row per legacy migration whose schema marker is already satisfied.
 * Only intended when schema_migrations does not exist yet on a non-empty database.
 */
export function buildLegacyProbeSql(migrations) {
  const probes = migrations
    .filter((m) => LEGACY_SCHEMA_MARKERS.has(m.filename))
    .map((m) => `SELECT ${sqlLiteral(m.filename)} AS filename, (${LEGACY_SCHEMA_MARKERS.get(m.filename)}) AS present`);
  if (!probes.length) return 'SELECT NULL::text AS filename WHERE false';
  return `SELECT filename FROM (\n${probes.join('\nUNION ALL\n')}\n) AS probes WHERE present ORDER BY filename`;
}

/**
 * Computes applied, pending, deferred, and checksum-mismatched migrations.
 */
export function planMigrations(migrations, appliedRows, { includeDeferred = false } = {}) {
  const appliedMap = new Map(appliedRows.map((row) => [row.filename, row]));
  const applied = [];
  const pending = [];
  const deferred = [];
  const checksumMismatches = [];

  for (const migration of migrations) {
    const record = appliedMap.get(migration.filename);
    if (record) {
      applied.push({ ...migration, applied_at: record.applied_at ?? null });
      if (record.sha256 && record.sha256 !== migration.sha256) {
        checksumMismatches.push({
          filename: migration.filename,
          recorded: record.sha256,
          disk: migration.sha256,
        });
      }
      continue;
    }
    if (migration.deferredReason && !includeDeferred) {
      deferred.push(migration);
      continue;
    }
    pending.push(migration);
  }

  const known = new Set(migrations.map((m) => m.filename));
  const unknownApplied = appliedRows
    .filter((row) => !known.has(row.filename))
    .map((row) => row.filename);

  return { applied, pending, deferred, checksumMismatches, unknownApplied };
}

/**
 * Wraps a single migration file in a bounded transaction that records its application in schema_migrations.
 * Concurrent index builds (-- no-transaction) cannot run inside a transaction block.
 */
export function isNonTransactionalMigration(sql) {
  return /^--\s*no-transaction\b/im.test(sql) || /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(sql);
}

export function wrapMigrationSql(migration, { lockTimeout = '5s', statementTimeout = '60s', ensureTracker = migration.number === 1 } = {}) {
  const ensure = ensureTracker ? [ENSURE_SCHEMA_MIGRATIONS_SQL] : [];
  const recordSql =
    `INSERT INTO public.schema_migrations (filename, sha256) VALUES (${sqlLiteral(migration.filename)}, ${sqlLiteral(migration.sha256)}) ON CONFLICT (filename) DO NOTHING;`;

  if (isNonTransactionalMigration(migration.sql)) {
    return [
      `SET lock_timeout = ${sqlLiteral(lockTimeout)};`,
      `SET statement_timeout = ${sqlLiteral(statementTimeout)};`,
      migration.sql.trimEnd(),
      'BEGIN;',
      ...ensure,
      recordSql,
      'COMMIT;',
    ].join('\n');
  }

  return [
    'BEGIN;',
    `SET LOCAL lock_timeout = ${sqlLiteral(lockTimeout)};`,
    `SET LOCAL statement_timeout = ${sqlLiteral(statementTimeout)};`,
    migration.sql.trimEnd(),
    ...ensure,
    recordSql,
    'COMMIT;',
  ].join('\n');
}

/**
 * Runs the same tracked migration logic against any async SQL client (used by PGlite dev/tests).
 * Client must provide query(sql) -> { rows } and exec(sql).
 */
export async function applyMigrationsWithClient(client, {
  dir = MIGRATIONS_DIR,
  includeDeferred = false,
  lockTimeout = '5s',
  statementTimeout = '60s',
} = {}) {
  const migrations = listMigrations(dir);
  const { rows: stateRows } = await client.query(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS has_tracker, to_regclass('public.users') IS NOT NULL AS has_users",
  );
  const hasTracker = Boolean(stateRows[0]?.has_tracker);
  const hasUsers = Boolean(stateRows[0]?.has_users);

  let appliedRows = [];
  if (hasTracker) {
    const res = await client.query('SELECT filename, sha256, applied_at FROM public.schema_migrations ORDER BY filename');
    appliedRows = res.rows;
  } else if (hasUsers) {
    // Existing pre-tracker database: probe real schema markers and seed schema_migrations idempotently.
    const probeRes = await client.query(buildLegacyProbeSql(migrations));
    const detected = new Set(probeRes.rows.map((r) => r.filename));
    const seedInserts = migrations
      .filter((m) => detected.has(m.filename))
      .map(
        (m) =>
          `INSERT INTO public.schema_migrations (filename, sha256) VALUES (${sqlLiteral(m.filename)}, ${sqlLiteral(m.sha256)}) ON CONFLICT (filename) DO NOTHING;`,
      );
    await client.exec(['BEGIN;', ENSURE_SCHEMA_MIGRATIONS_SQL, ...seedInserts, 'COMMIT;'].join('\n'));
    const res = await client.query('SELECT filename, sha256, applied_at FROM public.schema_migrations ORDER BY filename');
    appliedRows = res.rows;
  }

  const plan = planMigrations(migrations, appliedRows, { includeDeferred });
  if (plan.checksumMismatches.length) {
    const list = plan.checksumMismatches.map((m) => m.filename).join(', ');
    throw new Error(`Migration checksum mismatch for already-applied file(s): ${list}`);
  }

  let trackerReady = hasTracker || hasUsers;
  const newlyApplied = [];
  for (const migration of plan.pending) {
    const wrapped = wrapMigrationSql(migration, {
      lockTimeout,
      statementTimeout,
      ensureTracker: !trackerReady || migration.number === 1,
    });
    await client.exec(wrapped).catch(async (error) => {
      await client.exec('ROLLBACK;').catch(() => {});
      throw Object.assign(error, { message: `${migration.filename}: ${error.message}` });
    });
    trackerReady = true;
    newlyApplied.push(migration.filename);
  }
  return { applied: newlyApplied, skippedDeferred: plan.deferred.map((m) => m.filename), totalTracked: plan.applied.length + newlyApplied.length };
}

/**
 * DDL lock-hygiene lint for new migrations (019+).
 * Historical migrations (001-018) are immutable and skipped.
 * Add a `-- lock-checked: <reason>` comment in a migration when a lock is intentionally reviewed.
 */
export function lintMigration(migration) {
  if (migration.number <= 18) return [];
  const sql = migration.sql;
  const issues = [];
  const lockChecked = /^--\s*lock-checked:/im.test(sql);

  // Tables newly created in this same migration are empty, so locks on them cannot block live traffic.
  const createdTables = new Set(
    [...sql.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi)].map((m) =>
      m[1].toLowerCase(),
    ),
  );

  // Strip SQL line comments for pattern matching.
  const stripped = sql.replace(/--[^\n]*/g, '');

  if (!lockChecked) {
    if (/\bLOCK\s+TABLE\b/i.test(stripped)) {
      issues.push('Uses LOCK TABLE without a `-- lock-checked: <reason>` justification');
    }

    for (const m of stripped.matchAll(
      /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)(?:IF\s+NOT\s+EXISTS\s+)?[a-z_][a-z0-9_]*\s+ON\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi,
    )) {
      const table = m[1].toLowerCase();
      if (!createdTables.has(table)) {
        issues.push(
          `Non-concurrent index on existing table "${table}": use CREATE INDEX CONCURRENTLY (with -- no-transaction) or document -- lock-checked: <reason>`,
        );
      }
    }

    for (const m of stripped.matchAll(
      /\bALTER\s+TABLE\s+(?:ONLY\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\s+ADD\s+CONSTRAINT\s+[a-z_][a-z0-9_]*\s+(CHECK|FOREIGN\s+KEY)\b([^;]*)/gi,
    )) {
      const table = m[1].toLowerCase();
      const kind = m[2].toUpperCase();
      const tail = m[3] ?? '';
      if (!createdTables.has(table) && !/\bNOT\s+VALID\b/i.test(tail)) {
        issues.push(
          `ALTER TABLE ${table} ADD CONSTRAINT ${kind} without NOT VALID: add NOT VALID then VALIDATE CONSTRAINT, or document -- lock-checked: <reason>`,
        );
      }
    }
  }

  return issues;
}

export const DEFAULT_NEON_PROJECT_NAME = 'shared-context';
export const DEFAULT_NEON_DATABASE_NAME = 'shared_context';

export function isPooledNeonUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return /-pooler\./i.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function isNeonUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return /\.neon\.tech$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Resolves the Neon project ID matching projectName from `neonctl projects list -o json` output.
 */
export function findNeonProjectId(projectsJson, projectName = DEFAULT_NEON_PROJECT_NAME) {
  const parsed = typeof projectsJson === 'string' ? JSON.parse(projectsJson) : projectsJson;
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.projects) ? parsed.projects : [];
  const matches = list.filter((p) => p && p.name === projectName && typeof p.id === 'string');
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    throw new Error(
      `Multiple Neon projects named "${projectName}" (${matches.map((m) => m.id).join(', ')}). Pass NEON_PROJECT_ID or --project-id.`,
    );
  }
  const available = list.map((p) => `${p.name} (${p.id})`).join(', ') || 'none';
  throw new Error(
    `No Neon project named "${projectName}" found (available: ${available}). Pass NEON_PROJECT_ID or --project-id.`,
  );
}

export function configuredProvider(toml) {
  let vars = false;
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) vars = /^\s*\[\s*vars\s*\]\s*(?:#.*)?$/.test(line);
    if (vars) {
      const match = /^\s*DB_PROVIDER\s*=\s*(["'])(neon|planetscale)\1\s*(?:#.*)?$/.exec(line);
      if (match) return match[2];
    }
  }
}

export function migrationProvider(url, requested) {
  if (requested !== undefined && !['neon', 'planetscale'].includes(requested))
    throw new Error('Expected --provider=neon|planetscale');
  const host = url ? new URL(url).hostname : '';
  const detected = /\.psdb\.cloud$/i.test(host) ? 'planetscale' : isNeonUrl(url) ? 'neon' : undefined;
  if (requested && detected && requested !== detected)
    throw new Error('Database URL does not match the requested provider');
  if (requested === 'planetscale' && !url)
    throw new Error('PlanetScale requires a direct --url or DATABASE_URL_UNPOOLED');
  return requested ?? detected ?? 'neon';
}
