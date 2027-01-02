#!/usr/bin/env node
// Database migration lever for Shared Context.
// Usage:
//   npm run migrate -- status [--check] [--json] [--include-deferred]
//   npm run migrate -- apply [--dry-run] [--json] [--include-deferred] [--no-backup]
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  buildLegacyProbeSql,
  configuredProvider,
  ENSURE_SCHEMA_MIGRATIONS_SQL,
  isPooledUrl,
  listMigrations,
  migrationProvider,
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
    lockTimeout: '5s',
    statementTimeout: '60s',
    provider: process.env.DB_PROVIDER || undefined,
    pscale: {
      org: process.env.PLANETSCALE_ORG || 'david-scalingforever',
      db: process.env.PLANETSCALE_DB || 'shared-context',
      branch: process.env.PLANETSCALE_BRANCH || 'main',
    },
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
    else if (arg.startsWith('--lock-timeout=')) args.lockTimeout = arg.split('=')[1];
    else if (arg.startsWith('--statement-timeout=')) args.statementTimeout = arg.split('=')[1];
    else if (arg.startsWith('--provider=')) args.provider = arg.slice('--provider='.length);
    else if (/^--pscale-(org|db|branch)(=|$)/.test(arg)) {
      const key = arg.split('=')[0].slice('--pscale-'.length);
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value || value.startsWith('-')) throw new Error('Missing PlanetScale ' + key);
      args.pscale[key] = value;
    }
    else if (arg.startsWith('--url=') || arg === '--url') {
      args.url = arg === '--url' ? argv[++i] : arg.slice('--url='.length);
      if (!args.url || args.url.startsWith('-')) throw new Error('Missing --url value');
    }
    else if (arg.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length > 1) throw new Error(`Unexpected arguments: ${positional.slice(1).join(' ')}`);
  if (positional.length === 1) args.command = positional[0];
  if (!['status', 'apply'].includes(args.command)) {
    throw new Error(`Unknown command "${args.command}": expected "status" or "apply"`);
  }
  return args;
}

function usage() {
  return [
    'Usage: node scripts/migrate.mjs <status|apply> [options]',
    '',
    'Commands:',
    '  status    Inspect applied, pending, and deferred migrations (read-only)',
    '  apply     Create a provider backup and apply pending migrations',
    '',
    'Options:',
    '  --check               (status) Exit non-zero if pending migrations or checksum drift exist',
    '  --dry-run             (apply) Print planned migrations without backups or changes',
    '  --include-deferred    Include deferred migrations (e.g. 015_mcp_events.sql)',
    '  --no-backup           Skip provider backup (local or already-backed-up DBs)',
    '  --lock-timeout=<dur>  Postgres lock_timeout per migration (default: 5s)',
    '  --statement-timeout=<dur>  Postgres statement_timeout per migration (default: 60s)',
    '  --provider=<name>     planetscale (default DB_PROVIDER, URL, or wrangler.toml [vars])',
    '  --pscale-org=<org>    Defaults to PLANETSCALE_ORG or david-scalingforever',
    '  --pscale-db=<db>      Defaults to PLANETSCALE_DB or shared-context',
    '  --pscale-branch=<br>  Defaults to PLANETSCALE_BRANCH or main',
    '  --url=<connstr>       Direct Postgres URL (defaults to DATABASE_URL_UNPOOLED, then local PlanetScale credentials)',
    '  --json                Emit compact JSON output',
  ].join('\n');
}

function runPsql(url, sql, { tuples = false } = {}) {
  const psqlArgs = ['-X', url, '-v', 'ON_ERROR_STOP=1'];
  if (tuples) psqlArgs.push('-A', '-t', '-F', '\t');
  const res = spawnSync('psql', psqlArgs, {
    input: sql,
    encoding: 'utf8',
    env: { ...process.env, PGCONNECT_TIMEOUT: '15', PGAPPNAME: 'shared-context-migrate' },
  });
  if (res.error) throw new Error(`Failed to run psql: ${res.error.message}`);
  if (res.status !== 0) {
    let detail = (res.stderr || res.stdout || `psql exited with status ${res.status}`).trim();
    const password = new URL(url).password;
    for (const secret of [url, password, decodeURIComponent(password)]) {
      if (secret) detail = detail.replaceAll(secret, '[redacted]');
    }
    throw new Error(detail);
  }
  return res.stdout;
}

function runPscale(args, timeout) {
  const result = spawnSync('pscale', args, { encoding: 'utf8', timeout });
  if (result.error || result.status !== 0)
    throw new Error(`pscale backup ${args[1]} failed (${result.error?.code ?? result.status})`);
  return JSON.parse(result.stdout);
}

export async function createPlanetScaleBackup({ db, branch, org }, {
  run = runPscale, intervalMs = 5000, timeoutMs = 15 * 60_000,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  const name = 'pre-migrate-' + new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const command = (action, args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('PlanetScale backup timed out');
    return run(['backup', action, db, branch, ...args, '--format', 'json'], remaining);
  };
  const created = command('create', ['--org', org, '--name', name]);
  const id = created.id;
  if (!id || typeof id !== 'string') throw new Error('Missing PlanetScale backup ID');
  for (;;) {
    const backup = command('show', [id, '--org', org]);
    if (backup.id !== id || !backup.state) throw new Error('Invalid PlanetScale backup status');
    if (backup.state === 'completed' || backup.state === 'success') return { provider: 'planetscale', id, name, state: backup.state };
    if (['failed', 'canceled', 'cancelled', 'errored', 'expired', 'deleted'].includes(backup.state))
      throw new Error(`PlanetScale backup ${backup.state}`);
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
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
    console.log(`PlanetScale backup: ${payload.backup.name} (${payload.backup.state})`);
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
  if (isPooledUrl(url)) {
    throw new Error('Refusing pooled Postgres URL (-pooler.): migrations require the direct unpooled connection string');
  }
}

function planetScaleAdminUrl() {
  const file = process.env.PLANETSCALE_ADMIN_CREDS_FILE || join(homedir(), '.config/shared-context/pscale-migrate-admin.json');
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new Error('Cannot read PlanetScale migration credentials');
  }
  try {
    const { database_url } = JSON.parse(raw);
    const url = new URL(database_url);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error();
    if (url.pathname === '/postgres') url.pathname = '/' + (process.env.PLANETSCALE_DATABASE_NAME || 'shared_context');
    return url.href;
  } catch {
    // JSON parse errors can include fragments of the input.
    throw new Error('Invalid PlanetScale migration credentials: expected a direct Postgres database_url');
  }
}

export function defaultMigrateProvider(
  { provider, url },
  toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8'),
) {
  return provider ?? (url ? undefined : configuredProvider(toml));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  args.provider = defaultMigrateProvider(args);
  if (args.provider === 'planetscale' && !args.url) args.url = planetScaleAdminUrl();
  const provider = migrationProvider(args.url, args.provider);
  validateDirectUrl(args.url);

  const migrations = listMigrations();
  const pscaleBackup = provider === 'planetscale' && !args.noBackup;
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
        backup: pscaleBackup ? { provider, name: '(would create via pscale)', state: 'dry-run' } : null,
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

  // Only read-only probes precede the backup. Tracker bootstrap is also a write.
  let backup = null;
  if (pscaleBackup) {
    backup = await createPlanetScaleBackup(args.pscale);
  } else if (!args.json) {
    console.warn('Warning: applying migrations without a backup.');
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
