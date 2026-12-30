#!/usr/bin/env node
// Gated production deploy lever for Shared Context.
// Runs local verification, checks migration state, deploys to Cloudflare Workers with a git SHA message,
// and verifies the live /api/health endpoint reports the newly uploaded Worker version ID.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './lib/migrations.mjs';

const DEFAULT_ORIGIN = 'https://ctx.scalingforever.com';

function configuredProvider(toml) {
  let vars = false;
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) vars = /^\s*\[\s*vars\s*\]\s*(?:#.*)?$/.test(line);
    if (vars) {
      const match = /^\s*DB_PROVIDER\s*=\s*(["'])(neon|planetscale)\1\s*(?:#.*)?$/.exec(line);
      if (match) return match[2];
    }
  }
}

export function parseArgs(argv, toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')) {
  const args = {
    expectProvider: configuredProvider(toml),
    dryRun: false,
    allowDirty: false,
    allowBranch: false,
    skipChecks: false,
    skipMigrationCheck: false,
    migrate: false,
    message: '',
    origin: process.env.APP_ORIGIN || '',
    verifyAttempts: 30,
    verifyIntervalMs: 2000,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--allow-dirty') args.allowDirty = true;
    else if (arg === '--allow-branch') args.allowBranch = true;
    else if (arg === '--skip-checks') args.skipChecks = true;
    else if (arg === '--skip-migration-check') args.skipMigrationCheck = true;
    else if (arg === '--migrate') args.migrate = true;
    else if (arg.startsWith('--expect-provider=')) {
      args.expectProvider = arg.slice('--expect-provider='.length);
      if (!['neon', 'planetscale'].includes(args.expectProvider)) throw new Error('Expected --expect-provider=neon|planetscale');
    } else if (arg.startsWith('--expect-db=')) {
      args.expectDb = arg.slice('--expect-db='.length);
      if (!args.expectDb) throw new Error('Missing --expect-db name');
    }
    else if (arg.startsWith('--message=')) args.message = arg.slice('--message='.length);
    else if (arg === '--message' || arg === '-m') args.message = argv[++i] ?? '';
    else if (arg.startsWith('--origin=')) args.origin = arg.slice('--origin='.length);
    else if (arg === '--origin') args.origin = argv[++i] ?? '';
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return args;
}

export function checkDeployGitState({ branch, headSha, originMainSha, dirty, allowDirty = false, allowBranch = false }) {
  if (dirty && !allowDirty) {
    throw new Error('Working tree has uncommitted changes. Commit or stash first, or pass --allow-dirty.');
  }
  if (!allowBranch) {
    if (branch !== 'main') {
      throw new Error(`Refusing to deploy branch "${branch}": deploy from "main" synced with origin/main (or pass --allow-branch).`);
    }
    if (!originMainSha || headSha !== originMainSha) {
      throw new Error(
        `Refusing to deploy: HEAD (${headSha.slice(0, 7)}) does not match origin/main (${(originMainSha || 'missing').slice(0, 7)}). Pull or push first, or pass --allow-branch.`,
      );
    }
  }
}

export function parseWranglerDeployOutput(output) {
  const versionMatch = output.match(/Current Version ID:\s*([0-9a-f-]{36})/i);
  const urlMatch = output.match(/https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s)]*)?/i);
  return {
    versionId: versionMatch ? versionMatch[1] : null,
    url: urlMatch ? urlMatch[0].replace(/\/+$/, '') : null,
  };
}

function usage() {
  return [
    'Usage: npm run deploy -- [options]',
    '',
    'Options:',
    '  --dry-run                Run checks and migration verification without deploying',
    '  --expect-provider=<name>  Require neon or planetscale (default: wrangler.toml [vars] DB_PROVIDER)',
    '  --expect-db=<name>       Require this database on the deployed version',
    '  --migrate                Apply pending migrations (with provider backup) before deploying',
    '  --message <text>         Custom Cloudflare deployment message (defaults to "<sha>: <subject>")',
    '  --origin <url>           Origin to verify /api/health against (default: APP_ORIGIN or https://ctx.scalingforever.com)',
    '  --allow-dirty            Allow deploying with uncommitted working-tree changes',
    '  --allow-branch           Allow deploying from a non-main branch or unpushed/stale HEAD',
    '  --skip-checks            Skip typecheck, test, and dry-run build gates',
    '  --skip-migration-check   Skip database migration verification (not recommended)',
  ].join('\n');
}

function runInherited(cmd, cmdArgs, label) {
  console.log(`\n==> ${label}`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
  if (res.error) throw new Error(`${label} failed to launch: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${label} failed (exit ${res.status})`);
}

function runCapture(cmd, cmdArgs) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
  if (res.error) throw new Error(`Failed to run ${cmd}: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || `${cmd} exited ${res.status}`).trim());
  }
  return res.stdout.trim();
}

class DatabaseMismatch extends Error {}

export async function verifyLiveHealth(origin, expectedVersionId, {
  attempts = 30,
  intervalMs = 2000,
  fetchImpl = fetch,
  expectProvider = '', expectDb = '',
} = {}) {
  const url = origin.replace(/\/+$/, '') + '/api/health';
  let lastError = 'no response';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      });
      const body = await response.json().catch(() => null);
      if (response.ok && body?.ok === true && body?.db === 'ok') {
        if (!expectedVersionId || body.version === expectedVersionId) {
          if (expectProvider && body.db_provider !== expectProvider)
            throw new DatabaseMismatch(`Database provider mismatch: expected ${expectProvider}, got ${body.db_provider ?? 'unset'}`);
          if (expectDb && body.db_name !== expectDb)
            throw new DatabaseMismatch(`Database name mismatch: expected ${expectDb}, got ${body.db_name ?? 'unset'}`);
          return { url, status: response.status, body, attempt };
        }
        lastError = `version mismatch: live=${body.version ?? 'unset'} expected=${expectedVersionId}`;
      } else {
        lastError = `HTTP ${response.status}: ${JSON.stringify(body)}`;
      }
    } catch (error) {
      if (error instanceof DatabaseMismatch) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  throw new Error(`Live health verification failed for ${url} after ${attempts} attempts (${lastError})`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  // 1. Git state & identity (require clean main synced with origin/main unless explicitly overridden)
  const status = runCapture('git', ['status', '--porcelain']);
  const branch = runCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headFull = runCapture('git', ['rev-parse', 'HEAD']);
  let originMainFull = '';
  if (!args.allowBranch) {
    runCapture('git', ['fetch', 'origin', 'main']);
    originMainFull = runCapture('git', ['rev-parse', 'origin/main']);
  }
  checkDeployGitState({
    branch,
    headSha: headFull,
    originMainSha: originMainFull,
    dirty: Boolean(status),
    allowDirty: args.allowDirty,
    allowBranch: args.allowBranch,
  });
  const sha = headFull.slice(0, 7);
  const subject = runCapture('git', ['log', '-1', '--pretty=%s']);
  const message = args.message || `${sha} (${branch}): ${subject}`.slice(0, 120);
  console.log(`Target commit: ${sha} on ${branch}`);
  console.log(`Deploy message: ${message}`);

  // 2. Quality gates (typecheck, full test suite including CLI/discovery sync, Wrangler dry-run build)
  if (!args.skipChecks) {
    runInherited('npm', ['run', 'typecheck'], 'Typecheck');
    runInherited('npm', ['test'], 'Test suite');
    runInherited('npm', ['run', 'build'], 'Wrangler dry-run build');
  }

  // 3. Use the expected provider for the migration gate as well.
  const provider = args.expectProvider ? ['--provider=' + args.expectProvider] : [];
  if (args.skipMigrationCheck) {
    console.log('\n==> Skipping migration check (--skip-migration-check)');
  } else if (args.migrate) {
    const migrateArgs = ['scripts/migrate.mjs', 'apply', ...provider];
    if (args.dryRun) migrateArgs.push('--dry-run');
    runInherited('node', migrateArgs, args.dryRun ? 'Migration apply (dry-run)' : 'Apply pending migrations');
  } else {
    runInherited('node', ['scripts/migrate.mjs', 'status', '--check', ...provider], 'Verify database migrations are current');
  }

  if (args.dryRun) {
    console.log('\nDry run complete. No Cloudflare deployment was executed.');
    return;
  }

  // 4. Deploy Worker
  console.log('\n==> Deploy Cloudflare Worker');
  const deployRes = spawnSync(
    'npx',
    ['wrangler', 'deploy', '--message', message],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
    },
  );
  if (deployRes.stdout) process.stdout.write(deployRes.stdout);
  if (deployRes.stderr) process.stderr.write(deployRes.stderr);
  if (deployRes.error) throw new Error(`wrangler deploy failed to launch: ${deployRes.error.message}`);
  if (deployRes.status !== 0) throw new Error(`wrangler deploy failed (exit ${deployRes.status})`);

  const combined = `${deployRes.stdout ?? ''}\n${deployRes.stderr ?? ''}`;
  const { versionId } = parseWranglerDeployOutput(combined);
  if (!versionId) {
    throw new Error('Could not parse Current Version ID from wrangler deploy output');
  }

  // 5. Verify live artifact via /api/health
  const origin = args.origin || DEFAULT_ORIGIN;
  console.log(`\n==> Verify live /api/health at ${origin} (expecting version ${versionId})`);
  const verified = await verifyLiveHealth(origin, versionId, {
    expectProvider: args.expectProvider,
    expectDb: args.expectDb,
    attempts: args.verifyAttempts,
    intervalMs: args.verifyIntervalMs,
  });
  console.log(`Live verified on attempt ${verified.attempt}: ${JSON.stringify(verified.body)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
