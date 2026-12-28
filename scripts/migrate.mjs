#!/usr/bin/env node
// Database migration lever for Shared Context.
// Usage:
//   npm run migrate -- status [--check] [--json] [--include-deferred]
//   npm run migrate -- apply [--dry-run] [--json] [--include-deferred] [--no-backup] [--backup-days=14]
import { spawnSync } from 'node:child_process';
import {
  buildLegacyProbeSql,
  ENSURE_SCHEMA_MIGRATIONS_SQL,
  isNeonUrl,
  isPooledNeonUrl,
  listMigrations,
  planMigrations,
  sqlLiteral,
  wrapMigrationSql,
} from './lib/migrations.mjs';

function parseArgs(argv) {
  const args = {
    command: 'status',
    check: false,
    dryRun: false,
    json: false,
    includeDeferred: false,
    noBackup: false,
    backupDays: 14,
    keepBackups: 3,
    lockTimeout: '5s',
    statementTimeout: '60s',
    projectId: process.env.NEON_PROJECT_ID || '',
    url: process.env.DATABASE_URL_UNPOOLED || '',
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--check') args.check = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--include-deferred') args.includeDeferred = true;
    else if (arg === '--no-backup') args.noBackup = true;
    else if (arg.startsWith('--backup-days=')) args.backupDays = Number(arg.split('=')[1]);
    else if (arg.startsWith('--keep-backups=')) args.keepBackups = Number(arg.split('=')[1]);
    else if (arg.startsWith('--lock-timeout=')) args.lockTimeout = arg.split('=')[1];
    else if (arg.startsWith('--statement-timeout=')) args.statementTimeout = arg.split('=')[1];
    else if (arg.startsWith('--project-id=')) args.projectId = arg.split('=')[1];
    else if (arg === '--project-id') args.projectId = argv[++i] ?? '';
    else if (arg.startsWith('--url=')) args.url = arg.split('=')[1];
    else if (arg === '--url') args.url = argv[++i] ?? '';
    else if (arg.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length > 1) throw new Error(`Unexpected arguments: ${positional.slice(1).join(' ')}`);
  if (positional.length === 1) args.command = positional[0];
  if (!['status', 'apply'].includes(args.command)) {
    throw new Error(`Unknown command "${args.command}": expected "status" or "apply"`);
  }
  if (!Number.isInteger(args.backupDays) || args.backupDays < 1 || args.backupDays > 90) {
    throw new Error('--backup-days must be an integer between 1 and 90');
  }
  if (!Number.isInteger(args.keepBackups) || args.keepBackups < 1 || args.keepBackups > 20) {
    throw new Error('--keep-backups must be an integer between 1 and 20');
  }
  return args;
}

function usage() {
  return [
    'Usage: node scripts/migrate.mjs <status|apply> [options]',
    '',
    'Commands:',
    '  status    Inspect applied, pending, and deferred migrations (read-only)',
    '  apply     Create a Neon backup branch (via neonctl) and apply pending migrations',
    '',
    'Options:',
    '  --check               (status) Exit non-zero if pending migrations or checksum drift exist',
    '  --dry-run             (apply) Print planned migrations without modifying Neon or Postgres',
    '  --include-deferred    Include deferred migrations (e.g. 015_mcp_events.sql)',
    '  --no-backup           Skip neonctl backup branch creation (for non-Neon or already-backed-up DBs)',
    '  --backup-days=<n>     Expiration in days for Neon backup branch (default: 14)',
    '  --keep-backups=<n>    Max pre-migrate-* backup branches to retain (default: 3)',
    '  --lock-timeout=<dur>  Postgres lock_timeout per migration (default: 5s)',
    '  --statement-timeout=<dur>  Postgres statement_timeout per migration (default: 60s)',
    '  --project-id=<id>     Neon project ID (defaults to NEON_PROJECT_ID or .neon)',
    '  --url=<connstr>       Direct Postgres URL (defaults to DATABASE_URL_UNPOOLED)',
    '  --json                Emit compact JSON output',
  ].join('\n');
}

function runPsql(url, sql, { tuples = false } = {}) {
  const psqlArgs = ['-X', url, '-v', 'ON_ERROR_STOP=1'];
  if (tuples) psqlArgs.push('-A', '-t', '-F', '\t');
  const res = spawnSync('psql', psqlArgs, {
    input: sql,
    encoding: 'utf8',
    env: { ...process.env, PGCONNECT_TIMEOUT: '15' },
  });
  if (res.error) throw new Error(`Failed to run psql: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || `psql exited with status ${res.status}`).trim());
  }
  return res.stdout;
}

const PRE_MIGRATE_BRANCH_RE = /^pre-migrate-\d{8}T\d{6}Z$/;

export function selectBackupBranchesToPrune(branches, keepBackups = 3) {
  const candidates = branches
    .filter(
      (b) =>
        b &&
        typeof b.name === 'string' &&
        PRE_MIGRATE_BRANCH_RE.test(b.name) &&
        !b.default &&
        !b.protected,
    )
    .sort((a, b) => String(a.created_at || a.name).localeCompare(String(b.created_at || b.name)));
  const maxExisting = Math.max(0, keepBackups - 1);
  return candidates.length > maxExisting ? candidates.slice(0, candidates.length - maxExisting) : [];
}

function pruneOldBackupBranches({ projectId, keepBackups }) {
  const listArgs = ['branches', 'list', '-o', 'json'];
  if (projectId) listArgs.push('--project-id', projectId);
  const res = spawnSync('neonctl', listArgs, { encoding: 'utf8' });
  if (res.error || res.status !== 0) return [];
  let branches;
  try {
    const parsed = JSON.parse(res.stdout);
    branches = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.branches) ? parsed.branches : [];
  } catch {
    return [];
  }
  const toDelete = selectBackupBranchesToPrune(branches, keepBackups);
  const pruned = [];
  for (const branch of toDelete) {
    const delArgs = ['branches', 'delete', branch.id || branch.name];
    if (projectId) delArgs.push('--project-id', projectId);
    const del = spawnSync('neonctl', delArgs, { encoding: 'utf8' });
    if (!del.error && del.status === 0) pruned.push(branch.name);
  }
  return pruned;
}

function createNeonBackupBranch({ projectId, backupDays, keepBackups }) {
  pruneOldBackupBranches({ projectId, keepBackups });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const branchName = `pre-migrate-${stamp}`;
  const expiresAt = new Date(Date.now() + backupDays * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const cliArgs = [
    'branches',
    'create',
    '--name',
    branchName,
    '--no-compute',
    '--no-secrets',
    '--expires-at',
    expiresAt,
    '-o',
    'json',
  ];
  if (projectId) cliArgs.push('--project-id', projectId);

  const res = spawnSync('neonctl', cliArgs, { encoding: 'utf8' });
  if (res.error) {
    throw new Error(
      `Failed to invoke neonctl (${res.error.message}). Install neonctl or pass --no-backup if targeting a non-Neon database.`,
    );
  }
  if (res.status !== 0) {
    throw new Error(
      `neonctl backup branch failed:\n${(res.stderr || res.stdout || `exit ${res.status}`).trim()}`,
    );
  }
  try {
    const parsed = JSON.parse(res.stdout);
    const branch = parsed.branch ?? parsed;
    return {
      name: branch.name ?? branchName,
      id: branch.id ?? null,
      expires_at: branch.expires_at ?? expiresAt,
    };
  } catch {
    return { name: branchName, id: null, expires_at: expiresAt };
  }
}

function inspectDatabase(url, migrations) {
  const probe = runPsql(
    url,
    "SELECT (to_regclass('public.schema_migrations') IS NOT NULL)::text || E'\\t' || (to_regclass('public.users') IS NOT NULL)::text;",
    { tuples: true },
  ).trim();
  const [hasTrackerRaw, hasUsersRaw] = probe.split('\t');
  const hasTracker = hasTrackerRaw === 'true';
  const hasUsers = hasUsersRaw === 'true';

  if (hasTracker) {
    const rowsRaw = runPsql(
      url,
      "SELECT filename, sha256, to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') FROM public.schema_migrations ORDER BY filename;",
      { tuples: true },
    ).trim();
    const appliedRows = rowsRaw
      ? rowsRaw.split('\n').filter(Boolean).map((line) => {
          const [filename, sha256, applied_at] = line.split('\t');
          return { filename, sha256, applied_at };
        })
      : [];
    return { hasTracker, hasUsers, bootstrappedFromMarkers: false, appliedRows };
  }

  if (hasUsers) {
    const detectedRaw = runPsql(url, buildLegacyProbeSql(migrations) + ';', { tuples: true }).trim();
    const detected = new Set(detectedRaw ? detectedRaw.split('\n').filter(Boolean) : []);
    const appliedRows = migrations
      .filter((m) => detected.has(m.filename))
      .map((m) => ({ filename: m.filename, sha256: m.sha256, applied_at: null }));
    return { hasTracker, hasUsers, bootstrappedFromMarkers: true, appliedRows };
  }

  return { hasTracker, hasUsers, bootstrappedFromMarkers: false, appliedRows: [] };
}

function emit(payload, { json }) {
  if (json) {
    process.stdout.write(JSON.stringify(payload) + '\n');
    return;
  }
  if (payload.backup) {
    console.log(`Neon backup branch: ${payload.backup.name} (expires ${payload.backup.expires_at})`);
  }
  if (payload.bootstrapped_tracker) {
    console.log(
      `schema_migrations: ${payload.bootstrapped_count} existing legacy migration(s) detected via schema markers`,
    );
  }
  console.log(
    `Migrations: ${payload.applied.length} applied, ${payload.pending.length} pending, ${payload.deferred.length} deferred`,
  );
  if (payload.pending.length) {
    console.log('Pending:');
    for (const f of payload.pending) console.log(`  - ${f}`);
  }
  if (payload.deferred.length) {
    console.log('Deferred:');
    for (const d of payload.deferred) console.log(`  - ${d.filename}: ${d.reason}`);
  }
  if (payload.checksum_mismatches.length) {
    console.error('Checksum mismatches (already-applied files modified on disk):');
    for (const m of payload.checksum_mismatches) {
      console.error(`  - ${m.filename} (db=${m.recorded.slice(0, 12)} disk=${m.disk.slice(0, 12)})`);
    }
  }
  if (payload.newly_applied?.length) {
    console.log('Applied now:');
    for (const f of payload.newly_applied) console.log(`  + ${f}`);
  }
}

export function validateDirectUrl(url) {
  if (!url) {
    throw new Error('DATABASE_URL_UNPOOLED is required (pass via env or --url)');
  }
  if (isPooledNeonUrl(url)) {
    throw new Error('Refusing pooled Neon URL (-pooler.): migrations require the direct unpooled connection string');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  validateDirectUrl(args.url);

  const migrations = listMigrations();
  const state = inspectDatabase(args.url, migrations);
  const plan = planMigrations(migrations, state.appliedRows, { includeDeferred: args.includeDeferred });

  if (args.command === 'status') {
    const payload = {
      ok: plan.checksumMismatches.length === 0 && (!args.check || plan.pending.length === 0),
      command: 'status',
      tracker_present: state.hasTracker,
      bootstrapped_tracker: !state.hasTracker && state.bootstrappedFromMarkers,
      bootstrapped_count: state.bootstrappedFromMarkers ? state.appliedRows.length : 0,
      applied: plan.applied.map((m) => m.filename),
      pending: plan.pending.map((m) => m.filename),
      deferred: plan.deferred.map((m) => ({ filename: m.filename, reason: m.deferredReason })),
      checksum_mismatches: plan.checksumMismatches,
      unknown_applied: plan.unknownApplied,
    };
    emit(payload, { json: args.json });
    if (!payload.ok) process.exit(1);
    return;
  }

  // command === 'apply'
  if (plan.checksumMismatches.length > 0) {
    const names = plan.checksumMismatches.map((m) => m.filename).join(', ');
    throw new Error(`Refusing to migrate: already-applied migration(s) modified on disk: ${names}`);
  }

  const needsTrackerBootstrap = !state.hasTracker && state.bootstrappedFromMarkers;
  if (plan.pending.length === 0 && !needsTrackerBootstrap) {
    emit(
      {
        ok: true,
        command: 'apply',
        dry_run: args.dryRun,
        tracker_present: state.hasTracker,
        bootstrapped_tracker: false,
        bootstrapped_count: 0,
        backup: null,
        applied: plan.applied.map((m) => m.filename),
        pending: [],
        newly_applied: [],
        deferred: plan.deferred.map((m) => ({ filename: m.filename, reason: m.deferredReason })),
        checksum_mismatches: [],
      },
      { json: args.json },
    );
    return;
  }

  if (args.dryRun) {
    emit(
      {
        ok: true,
        command: 'apply',
        dry_run: true,
        tracker_present: state.hasTracker,
        bootstrapped_tracker: needsTrackerBootstrap,
        bootstrapped_count: needsTrackerBootstrap ? state.appliedRows.length : 0,
        backup: !args.noBackup && isNeonUrl(args.url) ? { name: '(would create via neonctl)', expires_at: `+${args.backupDays}d` } : null,
        applied: plan.applied.map((m) => m.filename),
        pending: plan.pending.map((m) => m.filename),
        newly_applied: [],
        deferred: plan.deferred.map((m) => ({ filename: m.filename, reason: m.deferredReason })),
        checksum_mismatches: [],
      },
      { json: args.json },
    );
    return;
  }

  // Create a Neon backup branch before mutating any Neon database.
  let backup = null;
  if (!args.noBackup && isNeonUrl(args.url)) {
    backup = createNeonBackupBranch({
      projectId: args.projectId,
      backupDays: args.backupDays,
      keepBackups: args.keepBackups,
    });
  } else if (args.noBackup && isNeonUrl(args.url) && !args.json) {
    console.warn('Warning: skipping Neon backup branch (--no-backup).');
  }

  if (needsTrackerBootstrap) {
    const seedSql = [
      'BEGIN;',
      `SET LOCAL lock_timeout = ${sqlLiteral(args.lockTimeout)};`,
      ENSURE_SCHEMA_MIGRATIONS_SQL,
      ...state.appliedRows.map(
        (row) =>
          `INSERT INTO public.schema_migrations (filename, sha256) VALUES (${sqlLiteral(row.filename)}, ${sqlLiteral(row.sha256)}) ON CONFLICT (filename) DO NOTHING;`,
      ),
      'COMMIT;',
    ].join('\n');
    runPsql(args.url, seedSql);
  }

  let trackerReady = state.hasTracker || needsTrackerBootstrap;
  const newlyApplied = [];
  for (const migration of plan.pending) {
    const wrapped = wrapMigrationSql(migration, {
      lockTimeout: args.lockTimeout,
      statementTimeout: args.statementTimeout,
      ensureTracker: !trackerReady || migration.number === 1,
    });
    runPsql(args.url, wrapped);
    trackerReady = true;
    newlyApplied.push(migration.filename);
  }

  emit(
    {
      ok: true,
      command: 'apply',
      dry_run: false,
      tracker_present: true,
      bootstrapped_tracker: needsTrackerBootstrap,
      bootstrapped_count: needsTrackerBootstrap ? state.appliedRows.length : 0,
      backup,
      applied: [...plan.applied.map((m) => m.filename), ...newlyApplied],
      pending: [],
      newly_applied: newlyApplied,
      deferred: plan.deferred.map((m) => ({ filename: m.filename, reason: m.deferredReason })),
      checksum_mismatches: [],
    },
    { json: args.json },
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
