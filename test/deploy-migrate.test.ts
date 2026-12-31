import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyMigrationsWithClient,
  DEFERRED_MIGRATIONS,
  findNeonProjectId,
  migrationProvider,
  isNeonUrl,
  isPooledNeonUrl,
  lintMigration,
  listMigrations,
  planMigrations,
  wrapMigrationSql,
} from '../scripts/lib/migrations.mjs';
import { createPlanetScaleBackup, selectBackupBranchesToPrune, validateDirectUrl } from '../scripts/migrate.mjs';
import { parseArgs, checkDeployGitState, parseWranglerDeployOutput, verifyLiveHealth } from '../scripts/deploy.mjs';
import { sanitizePgConnectionString } from '../src/pg-url.mjs';
import { postgres } from '../src/postgres.ts';
import { createApp } from '../src/app.ts';
import { fixture, origin } from './fixture.ts';
import { test } from './runner.ts';

test('migrations inventory is well-formed, ordered, and passes DDL lock-hygiene lint', async () => {
  const migrations = listMigrations();
  assert.ok(migrations.length >= 18);
  assert.equal(migrations[0].filename, '001_init.sql');
  assert.ok(DEFERRED_MIGRATIONS.has('015_mcp_events.sql'));
  for (const m of migrations) {
    assert.deepEqual(lintMigration(m), [], `DDL hygiene issue in ${m.filename}`);
  }
  // Future migrations (019+) catch blocking DDL patterns unless annotated or safe.
  assert.ok(
    lintMigration({
      filename: '019_bad_index.sql',
      number: 19,
      sql: 'CREATE INDEX idx_users_created ON users(created_at);',
    }).length > 0,
  );
  assert.deepEqual(
    lintMigration({
      filename: '019_good_index.sql',
      number: 19,
      sql: '-- no-transaction\nCREATE INDEX CONCURRENTLY idx_users_created ON users(created_at);',
    }),
    [],
  );
  assert.deepEqual(
    lintMigration({
      filename: '019_new_table.sql',
      number: 19,
      sql: 'CREATE TABLE new_thing (id uuid PRIMARY KEY);\nCREATE INDEX idx_new_thing ON new_thing(id);',
    }),
    [],
  );
  assert.ok(
    lintMigration({
      filename: '019_bad_check.sql',
      number: 19,
      sql: 'ALTER TABLE agent_tokens ADD CONSTRAINT bad_chk CHECK (length(label) > 0);',
    }).length > 0,
  );
  assert.deepEqual(
    lintMigration({
      filename: '019_not_valid_check.sql',
      number: 19,
      sql: 'ALTER TABLE agent_tokens ADD CONSTRAINT good_chk CHECK (length(label) > 0) NOT VALID;\nALTER TABLE agent_tokens VALIDATE CONSTRAINT good_chk;',
    }),
    [],
  );
  assert.deepEqual(
    lintMigration({
      filename: '019_checked_lock.sql',
      number: 19,
      sql: '-- lock-checked: tiny lookup table\nLOCK TABLE workspaces IN SHARE ROW EXCLUSIVE MODE;',
    }),
    [],
  );
});

test('real Postgres: tracked migrations skip deferred 015, stay idempotent, and revoke executor privileges', { timeout: 30_000 }, async () => {
  const pg = new PGlite();
  try {
    const first = await applyMigrationsWithClient(pg);
    assert.ok(first.applied.includes('001_init.sql'));
    assert.ok(first.applied.includes('018_default_workspace_names.sql'));
    assert.ok(first.applied.includes('019_workspace_guidance.sql'));
    assert.ok(!first.applied.includes('015_mcp_events.sql'));
    assert.deepEqual(first.skippedDeferred, ['015_mcp_events.sql']);

    // Second run is a clean no-op.
    const second = await applyMigrationsWithClient(pg);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skippedDeferred, ['015_mcp_events.sql']);

    // shared_context_sql_exec must have no privileges on schema_migrations.
    const privs = await pg.query<{ ok: boolean }>(
      "SELECT has_table_privilege('shared_context_sql_exec', 'public.schema_migrations', 'SELECT') AS ok",
    );
    assert.equal(privs.rows[0].ok, false);

    const grantPrivileges = await pg.query(
      `SELECT has_column_privilege('shared_context_app','public.oauth_codes','workspace_id','INSERT') AS grantable,
              has_column_privilege('shared_context_app','public.oauth_codes','workspace_id','SELECT') AS readable,
              has_table_privilege('shared_context_app','public.oauth_codes','DELETE') AS consumable,
              has_column_privilege('shared_context_app','public.circle_members','circle_only','INSERT') AS guest,
              has_table_privilege('shared_context_sql_exec','public.oauth_codes','SELECT,INSERT,UPDATE,DELETE') AS exposed`);
    assert.deepEqual(grantPrivileges.rows, [{ grantable: true, readable: true, consumable: true, guest: true, exposed: false }]);

    const auditPrivileges = await pg.query(
      `SELECT has_table_privilege('shared_context_app','public.workspace_audit_log','SELECT') AS readable,
              has_table_privilege('shared_context_app','public.workspace_audit_log','INSERT') AS appendable,
              has_table_privilege('shared_context_app','public.workspace_audit_log','UPDATE,DELETE,TRUNCATE') AS mutable,
              has_table_privilege('shared_context_sql_exec','public.workspace_audit_log','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS exposed`);
    assert.deepEqual(auditPrivileges.rows, [{ readable: true, appendable: true, mutable: false, exposed: false }]);

    // Explicitly opting into deferred applies only 015.
    const deferred = await applyMigrationsWithClient(pg, { includeDeferred: true });
    assert.deepEqual(deferred.applied, ['015_mcp_events.sql']);
    assert.deepEqual(deferred.skippedDeferred, []);
  } finally {
    await pg.close();
  }
});

test('migration 022 upgrades existing stamps and shares a directory guard', async () => {
  const pg = new PGlite();
  try {
    const migrations = listMigrations();
    await pg.exec('CREATE ROLE shared_context_sql_exec');
    await pg.exec(migrations.find(m => m.number === 20)!.sql);
    await pg.exec(`
      CREATE SCHEMA c_123456abcdef;
      SET search_path = c_123456abcdef;
      CREATE TABLE directory (id text PRIMARY KEY, tokens text[]);
      CREATE TABLE posts (id text PRIMARY KEY, actor text, author text);
      CREATE TABLE replies (id text PRIMARY KEY, actor text, author text);
      CREATE TABLE archived (id text PRIMARY KEY, actor text, author text);
      CREATE TRIGGER old_stamp BEFORE INSERT ON archived FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','author','missing','id','tokens');
      ALTER TABLE archived RENAME TO __sc_trash_archived;
      CREATE TRIGGER broken BEFORE INSERT ON __sc_trash_archived FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','author','directory','id','tokens');
      CREATE TABLE renamed (id text PRIMARY KEY, actor text, author text);
      INSERT INTO renamed VALUES ('a','original','name');
      CREATE TRIGGER stale BEFORE INSERT ON renamed FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','author','missing','id','tokens');
      CREATE TRIGGER malformed BEFORE INSERT ON renamed FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor');
      CREATE TRIGGER binding_guard_1 AFTER INSERT ON directory FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_handoff('posts','id','id','id','handoff','id','author');
      CREATE TRIGGER stamp BEFORE INSERT ON posts FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','author','directory','id','tokens');
      CREATE TRIGGER stamp BEFORE INSERT ON replies FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','author','directory','id','tokens');
    `);
    const migrate = () => pg.exec('BEGIN; ' + migrations.find(m => m.number === 22)!.sql + '; COMMIT;');
    await migrate();
    await migrate();
    const privileges = await pg.query(`SELECT has_function_privilege(
      'shared_context_sql_exec', 'public.sc_stamp_created()', 'EXECUTE') AS allowed`);
    assert.deepEqual(privileges.rows, [{ allowed: false }]);
    const skipped = await pg.query("SELECT tgname FROM pg_trigger WHERE tgname IN ('broken','old_stamp','malformed') AND tgtype=7");
    assert.equal(skipped.rows.length, 3);
    await pg.exec("SET ctx.actor='original'; SET app.token_id='own'");
    await assert.rejects(pg.exec("UPDATE renamed SET actor='fake'"), /immutable/);
    await pg.exec(`BEGIN;
      CREATE TABLE incomplete (id text PRIMARY KEY);
      CREATE TABLE fresh (id text PRIMARY KEY, actor text, author text);
      CREATE TABLE fresh_directory (id text PRIMARY KEY, tokens text[]);
      CREATE TRIGGER rollout BEFORE INSERT ON fresh FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','author','fresh_directory','id','tokens');
      INSERT INTO fresh_directory VALUES ('name',ARRAY['own']);
      INSERT INTO fresh VALUES ('a','fake','name');
      CREATE TRIGGER missing_column BEFORE INSERT ON renamed FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','author','incomplete','id','tokens');
      CREATE TRIGGER invalid_stamp BEFORE INSERT ON renamed FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('bad argument')`);
    assert.deepEqual((await pg.query("SELECT tgtype FROM pg_trigger WHERE tgname='missing_column'")).rows, [{ tgtype: 23 }]);
    for (const sql of ["UPDATE fresh SET actor='fake'", "UPDATE fresh SET author='fake'",
      "UPDATE fresh_directory SET tokens=ARRAY['other']"]) {
      await pg.exec('SAVEPOINT attempt');
      await assert.rejects(pg.exec(sql), /immutable|Only admins/);
      await pg.exec('ROLLBACK TO SAVEPOINT attempt');
    }
    await pg.exec('COMMIT');
    const { rows } = await pg.query<{ tgname: string; definition: string }>(`SELECT tgname, pg_get_triggerdef(oid) AS definition FROM pg_trigger
      WHERE tgrelid IN ('directory'::regclass, 'posts'::regclass, 'replies'::regclass) ORDER BY tgname`);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map(row => row.tgname), ['binding_guard_1', 'binding_guard_2', 'stamp', 'stamp']);
    for (const row of rows.slice(2)) assert.match(String(row.definition), /BEFORE INSERT OR UPDATE/);
    await pg.exec(`SET ctx.actor='original'; SET app.token_id='own'; INSERT INTO posts VALUES ('a','fake','name')`);
    await assert.rejects(pg.exec("UPDATE posts SET actor='fake'"), /immutable/);
    await assert.rejects(pg.exec("INSERT INTO directory VALUES ('name',ARRAY['other'])"), /Only admins/);
  } finally {
    await pg.close();
  }
});

test('real Postgres: legacy pre-tracker database bootstraps schema_migrations via live schema markers without re-applying', { timeout: 30_000 }, async () => {
  const pg = new PGlite();
  try {
    // Simulate existing production DB: 001-014 and 016-018 applied directly, 015 skipped, no schema_migrations table.
    const all = listMigrations();
    for (const m of all) {
      if (m.filename === '015_mcp_events.sql' || m.number > 18) continue;
      await pg.exec('BEGIN;\n' + m.sql + '\nCOMMIT;');
    }
    const before = await pg.query<{ exists: boolean }>(
      "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists",
    );
    assert.equal(before.rows[0].exists, false);

    // Bootstrapping detects all 17 legacy migrations and applies 019–031 with 015 still deferred.
    const result = await applyMigrationsWithClient(pg);
    assert.deepEqual(result.applied, ['019_workspace_guidance.sql', '020_template_triggers.sql', '021_subscriptions_billing.sql', '022_authorship_hardening.sql', '023_billing_tiers_and_history_storage.sql', '024_runtime_role_separation.sql', '025_protect_trigger_and_irreversible.sql', '026_webhook_row_match_and_compaction.sql', '027_compaction_circle_index.sql', '028_history_skeleton_and_views.sql', '029_durable_oauth_grants_and_audit.sql', '030_commit_idempotency.sql', '031_oauth_workspace_grants.sql']);
    assert.deepEqual(result.skippedDeferred, ['015_mcp_events.sql']);
    assert.equal(result.totalTracked, all.length - 1);

    const tracked = await pg.query<{ filename: string }>(
      'SELECT filename FROM public.schema_migrations ORDER BY filename',
    );
    assert.equal(tracked.rows.length, all.length - 1);
    assert.ok(!tracked.rows.some((r) => r.filename === '015_mcp_events.sql'));
  } finally {
    await pg.close();
  }
});

test('planMigrations detects checksum mismatches and wrapMigrationSql enforces lock_timeout', async () => {
  const migrations = listMigrations();
  const applied = [{ filename: '001_init.sql', sha256: 'deadbeef', applied_at: '2026-12-28T00:00:00Z' }];
  const plan = planMigrations(migrations, applied);
  assert.equal(plan.checksumMismatches.length, 1);
  assert.equal(plan.checksumMismatches[0].filename, '001_init.sql');

  const wrapped = wrapMigrationSql(migrations[0], { lockTimeout: '3s', statementTimeout: '30s' });
  assert.match(wrapped, /SET LOCAL lock_timeout = '3s';/);
  assert.match(wrapped, /SET LOCAL statement_timeout = '30s';/);
  assert.match(wrapped, /INSERT INTO public\.schema_migrations/);

  const concurrent = wrapMigrationSql({
    filename: '019_concurrent.sql',
    sql: '-- no-transaction\nCREATE INDEX CONCURRENTLY idx_x ON users(created_at);',
    sha256: 'abc',
  });
  assert.ok(!concurrent.startsWith('BEGIN;'));
  assert.match(concurrent, /^SET lock_timeout = '5s';/m);
});

test('URL validation refuses pooled Neon URLs and detects Neon hosts', async () => {
  assert.equal(isNeonUrl('postgres://u:p@ep-cool-123.us-east-2.aws.neon.tech/neondb'), true);
  assert.equal(isNeonUrl('postgres://u:p@localhost:5432/db'), false);
  assert.equal(isPooledNeonUrl('postgres://u:p@ep-cool-123-pooler.us-east-2.aws.neon.tech/neondb'), true);
  assert.equal(isPooledNeonUrl('postgres://u:p@ep-cool-123.us-east-2.aws.neon.tech/neondb'), false);
  assert.throws(
    () => validateDirectUrl('postgres://u:p@ep-cool-123-pooler.us-east-2.aws.neon.tech/neondb'),
    /pooled Neon URL/i,
  );
  assert.throws(() => validateDirectUrl(''), /DATABASE_URL_UNPOOLED/);
  assert.doesNotThrow(() => validateDirectUrl('postgres://u:p@ep-cool-123.us-east-2.aws.neon.tech/neondb'));
});

test('deploy helpers parse wrangler version ID and verify live /api/health version', async () => {
  const sample = `
Uploaded shared-context (2.15 sec)
Deployed shared-context triggers (0.81 sec)
  https://ctx.scalingforever.com
Current Version ID: 270f715b-e60f-41c2-b0e1-8ce4fa62f32c
`;
  const parsed = parseWranglerDeployOutput(sample);
  assert.equal(parsed.versionId, '270f715b-e60f-41c2-b0e1-8ce4fa62f32c');
  assert.equal(parsed.url, 'https://ctx.scalingforever.com');

  let calls = 0;
  const verified = await verifyLiveHealth('https://ctx.scalingforever.com', '270f715b-e60f-41c2-b0e1-8ce4fa62f32c', {
    attempts: 3,
    intervalMs: 1,
    fetchImpl: async () => {
      calls++;
      const version = calls === 1 ? 'old-version' : '270f715b-e60f-41c2-b0e1-8ce4fa62f32c';
      return new Response(JSON.stringify({ ok: true, db: 'ok', version }), { status: 200 });
    },
  });
  assert.equal(verified.attempt, 2);
  assert.equal(verified.body.version, '270f715b-e60f-41c2-b0e1-8ce4fa62f32c');

  await assert.rejects(
    () =>
      verifyLiveHealth('https://ctx.scalingforever.com', 'expected-id', {
        attempts: 2,
        intervalMs: 1,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, db: 'ok', version: 'wrong' }), { status: 200 }),
      }),
    /version mismatch/,
  );
});

test('GET /api/health includes Cloudflare version metadata when bound and preserves 503 secrecy', async () => {
  const f = fixture();
  const envWithMeta = {
    ...f.env,
    CF_VERSION_METADATA: {
      id: '270f715b-e60f-41c2-b0e1-8ce4fa62f32c',
      tag: 'v1.1.0',
      timestamp: '2026-12-28T19:00:00Z',
    },
  };
  Object.assign(f.env, { CF_VERSION_METADATA: envWithMeta.CF_VERSION_METADATA });
  const ok = await f.request('/api/health');
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    ok: true,
    db: 'ok', db_name: 'test', db_provider: 'neon', frozen: false,
    version: '270f715b-e60f-41c2-b0e1-8ce4fa62f32c',
    version_tag: 'v1.1.0',
    version_timestamp: '2026-12-28T19:00:00Z',
  });

  const broken = createApp(() => ({
    transaction: async () => {
      throw new Error('sensitive db secret');
    },
  }));
  const down = await broken.request(origin + '/api/health', {}, envWithMeta, {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  });
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), {
    ok: false,
    db: 'error', db_name: null, db_provider: 'neon', frozen: false,
    version: '270f715b-e60f-41c2-b0e1-8ce4fa62f32c',
    version_tag: 'v1.1.0',
    version_timestamp: '2026-12-28T19:00:00Z',
  });
});

test('selectBackupBranchesToPrune prunes oldest pre-migrate-* and legacy backup-* when near branch cap', async () => {
  const branches = [
    { id: '1', name: 'production', default: true, protected: true, created_at: '2026-12-16T00:00:00Z' },
    { id: '2', name: 'backup-pre-018-2026-12-26', default: false, protected: false, created_at: '2026-12-27T02:00:00Z' },
    { id: '3', name: 'pre-migrate-20261228T010000Z', default: false, protected: false, created_at: '2026-12-28T01:00:00Z' },
    { id: '4', name: 'pre-migrate-20261228T020000Z', default: false, protected: false, created_at: '2026-12-28T02:00:00Z' },
    { id: '5', name: 'pre-migrate-20261228T030000Z', default: false, protected: false, created_at: '2026-12-28T03:00:00Z' },
    { id: '6', name: 'pre-migrate-20261228T040000Z', default: false, protected: true, created_at: '2026-12-28T04:00:00Z' },
  ];
  // keepBackups=3 leaves room for 1 new branch => retain at most 2 existing unprotected pre-migrate-* branches.
  assert.deepEqual(
    selectBackupBranchesToPrune(branches, 3).map((b: { name: string }) => b.name),
    ['pre-migrate-20261228T010000Z'],
  );
  assert.deepEqual(selectBackupBranchesToPrune(branches, 5), []);

  // When total branches hit maxTotalBranches=10 because of legacy manual `backup-*` branches,
  // oldest unprotected `backup-*` branches are pruned to keep headroom while leaving default/protected intact.
  const atQuota = [
    { id: 'p', name: 'production', default: true, protected: false, created_at: '2026-12-16T00:00:00Z' },
    { id: 'b1', name: 'backup-old-1', default: false, protected: false, created_at: '2026-12-22T01:00:00Z' },
    { id: 'b2', name: 'backup-old-2', default: false, protected: false, created_at: '2026-12-23T01:00:00Z' },
    { id: 'b3', name: 'backup-old-3', default: false, protected: false, created_at: '2026-12-24T01:00:00Z' },
    { id: 'b4', name: 'backup-old-4', default: false, protected: false, created_at: '2026-12-25T01:00:00Z' },
    { id: 'b5', name: 'backup-old-5', default: false, protected: false, created_at: '2026-12-26T01:00:00Z' },
    { id: 'b6', name: 'backup-old-6', default: false, protected: false, created_at: '2026-12-27T01:00:00Z' },
    { id: 'b7', name: 'backup-old-7', default: false, protected: false, created_at: '2026-12-27T02:00:00Z' },
    { id: 'm1', name: 'pre-migrate-20261228T010000Z', default: false, protected: false, created_at: '2026-12-28T01:00:00Z' },
    { id: 'm2', name: 'pre-migrate-20261228T020000Z', default: false, protected: false, created_at: '2026-12-28T02:00:00Z' },
  ];
  assert.deepEqual(
    selectBackupBranchesToPrune(atQuota, { keepBackups: 3, maxTotalBranches: 10 }).map((b: { name: string }) => b.name),
    ['backup-old-1'],
  );
});

test('findNeonProjectId resolves unique shared-context project and checkDeployGitState enforces main sync', async () => {
  assert.equal(
    findNeonProjectId([
      { id: 'dry-boat-98872106', name: 'other-project' },
      { id: 'dry-lab-00000000', name: 'shared-context' },
    ]),
    'dry-lab-00000000',
  );
  assert.throws(() => findNeonProjectId([{ id: 'x', name: 'other' }]), /No Neon project named "shared-context"/);
  assert.throws(
    () =>
      findNeonProjectId([
        { id: 'a', name: 'shared-context' },
        { id: 'b', name: 'shared-context' },
      ]),
    /Multiple Neon projects/,
  );

  assert.doesNotThrow(() =>
    checkDeployGitState({ branch: 'main', headSha: 'abc1234', originMainSha: 'abc1234', dirty: false }),
  );
  assert.throws(
    () => checkDeployGitState({ branch: 'feat/x', headSha: 'abc1234', originMainSha: 'abc1234', dirty: false }),
    /Refusing to deploy branch "feat\/x"/,
  );
  assert.throws(
    () => checkDeployGitState({ branch: 'main', headSha: 'abc1234', originMainSha: 'def5678', dirty: false }),
    /does not match origin\/main/,
  );
  assert.doesNotThrow(() =>
    checkDeployGitState({ branch: 'feat/x', headSha: 'abc1234', originMainSha: 'def5678', dirty: false, allowBranch: true }),
  );
});

test('wrangler.toml configures version_metadata binding alongside keep_vars and observability', async () => {
  const toml = readFileSync(join(process.cwd(), 'wrangler.toml'), 'utf8');
  assert.match(toml, /^keep_vars\s*=\s*true$/m);
  assert.match(toml, /\[observability\][\s\S]*enabled\s*=\s*true/);
  assert.match(toml, /\[version_metadata\][\s\S]*binding\s*=\s*"CF_VERSION_METADATA"/);
});

test('migration targets and pg connection strings preserve provider and TLS intent', async () => {
  const url = 'postgresql://a:b@host.psdb.cloud:5432/db?sslmode=verify-full&sslrootcert=system&x=a%3Db';
  assert.equal(migrationProvider(url), 'planetscale');
  assert.equal(migrationProvider('postgres://host.neon.tech/db'), 'neon');
  assert.equal(migrationProvider('postgres://localhost/db'), 'neon');
  assert.equal(migrationProvider('postgres://localhost/db', 'planetscale'), 'planetscale');
  assert.throws(() => migrationProvider('', 'planetscale'), /DATABASE_URL_UNPOOLED/);
  assert.throws(() => migrationProvider(url, 'neon'), /does not match/);
  assert.throws(() => migrationProvider(url, 'typo'), /provider/);
  assert.equal(sanitizePgConnectionString(url), url.replace('&sslrootcert=system', ''));
  const file = url.replace('system', '%2Ftmp%2Fca.pem');
  assert.equal(sanitizePgConnectionString(file), file);
});

test('PlanetScale migration status uses local credentials only after CLI and environment URLs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migration-creds-'));
  try {
    const file = join(dir, 'admin.json');
    const base = 'postgresql://admin:fixture%40password@db.psdb.cloud/';
    const query = '?sslmode=verify-full&sslrootcert=system&options=a%2Bb';
    writeFileSync(join(dir, 'psql'), `#!${process.execPath}
      if (process.argv[3] !== process.env.EXPECTED) process.exit(2);
      if (process.env.FAIL) {
        console.error(process.argv[3], 'fixture@password');
        process.exit(1);
      }
      console.log('false\\tfalse');
    `, { mode: 0o700 });
    function status(expected: string, env = {}, args: string[] = [], error = '') {
      const run = spawnSync(process.execPath, ['scripts/migrate.mjs', 'status', '--json', ...args], {
        encoding: 'utf8', env: { PATH: dir, HOME: dir, DB_PROVIDER: 'planetscale',
          PLANETSCALE_ADMIN_CREDS_FILE: file, EXPECTED: expected, ...env },
      });
      assert.doesNotMatch(run.stdout + run.stderr, /fixture|postgresql:\/\//);
      assert.equal(run.status, error ? 1 : 0, run.stderr);
      if (error) assert.equal(run.stderr.trim(), error);
      else assert.equal(JSON.parse(run.stdout).ok, true);
    }
    status('', {}, [], 'PlanetScale requires a direct --url or DATABASE_URL_UNPOOLED');
    writeFileSync(file, JSON.stringify({ database_url: base + 'postgres' + query }));
    const config = join(dir, '.config/shared-context');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'pscale-migrate-admin.json'), JSON.stringify({ database_url: base + 'default' }));
    status(base + 'default', { PLANETSCALE_ADMIN_CREDS_FILE: '', DB_PROVIDER: '' }, ['--provider=planetscale']);
    status(base + 'shared_context' + query);
    status(base + 'shared_context' + query, { FAIL: '1' }, [], '[redacted] [redacted]');
    status('', {}, ['--url='], 'Missing --url value');
    status(base + 'custom' + query, { PLANETSCALE_DATABASE_NAME: 'custom' });
    writeFileSync(file, JSON.stringify({ database_url: base + 'existing' + query }));
    status(base + 'existing' + query, { PLANETSCALE_DATABASE_NAME: 'custom' });
    writeFileSync(file, 'fixture-password is not JSON');
    status('', {}, [], 'Invalid PlanetScale migration credentials: expected a direct Postgres database_url');
    const env = { DATABASE_URL_UNPOOLED: base + 'postgres' };
    status(base + 'postgres', env);
    status(base + 'cli', env, ['--url', base + 'cli']);
    writeFileSync(file, JSON.stringify({ database_url: 'postgres://db-pooler.psdb.cloud/postgres' }));
    status('', {}, [], 'Refusing pooled Neon URL (-pooler.): migrations require the direct unpooled connection string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PlanetScale apply probes before backup and waits for completion before writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migration-stubs-'));
  try {
    const log = join(dir, 'calls');
    const stub = (name: string, script: string) => writeFileSync(join(dir, name),
      `#!${process.execPath}
      const fs = require('node:fs');
      const record = action => fs.appendFileSync(process.env.LOG, action + '\\n');
      ${script}`, { mode: 0o700 });
    stub('psql', `
      const sql = fs.readFileSync(0, 'utf8');
      if (sql.startsWith('SELECT (to_regclass')) { record('probe'); console.log('true\\ttrue'); }
      else if (sql.startsWith('SELECT filename')) { record('plan'); console.log(process.env.TRACKED); }
      else record('write');
    `);
    stub('pscale', `
      record(process.argv[3]);
      console.log(JSON.stringify({ id: 'test', state: process.env.STATE }));
    `);
    const migrations = listMigrations().filter(m => !DEFERRED_MIGRATIONS.has(m.filename));
    function apply(pending: number, dryRun = false, state = 'completed') {
      writeFileSync(log, '');
      const tracked = migrations.slice(0, migrations.length - pending).map(m => m.filename + '\t' + m.sha256).join('\n');
      const run = spawnSync(process.execPath, ['scripts/migrate.mjs', 'apply', '--provider=planetscale',
        '--url=postgres://localhost/test', '--json', ...(dryRun ? ['--dry-run'] : [])],
        { encoding: 'utf8', env: { PATH: dir, LOG: log, TRACKED: tracked, STATE: state } });
      assert.equal(run.status, state === 'failed' ? 1 : 0, run.stderr);
      return readFileSync(log, 'utf8').trim().split('\n');
    }
    assert.deepEqual(apply(0), ['probe', 'plan']);
    assert.deepEqual(apply(1, true), ['probe', 'plan']);
    assert.deepEqual(apply(1), ['probe', 'plan', 'create', 'show', 'write']);
    assert.deepEqual(apply(1, false, 'failed'), ['probe', 'plan', 'create', 'show']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy defaults to the top-level Wrangler vars provider and respects overrides', async () => {
  assert.equal(parseArgs([]).expectProvider, 'planetscale');
  const toml = "[vars] # production\nDB_PROVIDER = 'neon' # direct\n[env.dev.vars]\nDB_PROVIDER = 'planetscale'";
  assert.equal(parseArgs([], toml).expectProvider, 'neon');
  assert.equal(parseArgs(['--expect-provider=planetscale'], toml).expectProvider, 'planetscale');
  assert.equal(parseArgs([], toml.replace('neon', 'other')).expectProvider, undefined);
});

test('PlanetScale backup waits for the created ID and fails closed', async () => {
  const target = { db: 'test', org: 'org', branch: 'main' };
  const commands: string[][] = [];
  const result = await createPlanetScaleBackup(target, {
    intervalMs: 0,
    run(args) {
      commands.push(args);
      return { id: 'abc', state: commands.length < 3 ? 'pending' : 'completed' };
    },
  });
  assert.match(result.name, /^pre-migrate-\d{8}T\d{6}Z$/);
  const show = ['backup', 'show', 'test', 'main', 'abc', '--org', 'org', '--format', 'json'];
  assert.deepEqual(commands, [
    ['backup', 'create', 'test', 'main', '--org', 'org', '--name', result.name, '--format', 'json'], show, show,
  ]);
  const pgBackup = await createPlanetScaleBackup(target, { intervalMs: 0, run: () => ({ id: 'pg1', state: 'success' }) });
  assert.equal(pgBackup.state, 'success');
  await assert.rejects(createPlanetScaleBackup(target, { run: () => ({}) }), /Missing/);
  await assert.rejects(createPlanetScaleBackup(target, { run: () => ({ id: 'abc', state: 'failed' }) }), /failed/);
  await assert.rejects(createPlanetScaleBackup(target, { timeoutMs: 0 }), /timed out/);
});

test('deploy rejects database mismatches immediately on the expected version', async () => {
  const flags = parseArgs(['--expect-provider=planetscale', '--expect-db=ctx']);
  assert.throws(() => parseArgs(['--expect-provider=typo']));
  for (const mismatch of [{ db_provider: 'neon' }, { db_name: 'wrong' }]) {
    let attempts = 0;
    await assert.rejects(verifyLiveHealth(origin, 'new', {
      ...flags, intervalMs: 0,
      fetchImpl: async () => {
        attempts++;
        return Response.json({ ok: true, db: 'ok', db_provider: 'planetscale', db_name: 'ctx', version: 'new', ...mismatch });
      },
    }), /mismatch/);
    assert.equal(attempts, 1);
  }
});

test('maintenance fences all DB routes before authentication, preserving assets and probes', async () => {
  const f = fixture();
  Object.assign(f.env, { DB_PROVIDER: 'planetscale', CF_VERSION_METADATA: { id: 'new' } });
  const missing = await f.request('/api/me');
  assert.equal(missing.status, 503);
  assert.match(await missing.text(), /HYPERDRIVE/);
  for (const flag of ['1', 'true']) {
    f.env.MAINTENANCE_FREEZE = flag;
    for (const [method, path] of [['GET', '/api/me'], ['POST', '/api/billing/webhook'], ['POST', '/mcp'],
      ['GET', '/mcp'], ['GET', '/oauth/authorize'], ['POST', '/oauth/token'], ['GET', '/auth/google/callback']]) {
      const r = await f.request(path, { method });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get('retry-after'), '30');
      assert.deepEqual(await r.json(), { error: 'Service temporarily paused for maintenance', code: 'maintenance_freeze' });
    }
  }
  assert.equal((await f.request('/')).status, 200);
  assert.deepEqual(await (await f.request('/api/live')).json(), { ok: true, version: 'new' });
  assert.equal(f.calls.length, 0);
  f.env.HYPERDRIVE = { connectionString: 'postgres://test' };
  assert.deepEqual(await (await f.request('/api/health')).json(), {
    ok: true, db: 'ok', db_name: 'test', db_provider: 'planetscale', frozen: true, version: 'new',
  });
});

test('Insights comments preserve SQL parameters', async () => {
  const calls: [string, unknown[] | undefined][] = [];
  const db = postgres(() => ({
    async connect() {}, async end() {},
    async query(sql, params) { calls.push([sql, params]); return { rows: [] }; },
  }), { simpleQuery: true, tags: { route: 'mcp', tool: 'commit' } });
  await db.transaction(store => store.query('SELECT $1', ['secret']));
  assert.deepEqual(calls[1], ["/*route='mcp',tool='commit'*/ SELECT $1", ['secret']]);
});
