import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { migrationSnapshot, migrations, openPglite } from '../dev/pglite.ts';
import { listMigrations } from '../scripts/lib/migrations.mjs';
import { test } from './runner.ts';

test('PGlite restores independent tables, roles, sequences and sessions from the migrated archive', async () => {
  const first = await openPglite();
  try {
    await first.pg.exec(`
      INSERT INTO users(email, display_name) VALUES ('test@example.test', 'Test');
      CREATE SCHEMA private_copy;
      CREATE ROLE snapshot_role;
      SELECT nextval('public.sc_commit_seq_tmp');
      SET app.snapshot_test = 'changed';
      SET ROLE snapshot_role;
    `);
    first.applied.length = 0;
    const second = await openPglite();
    try {
      assert.deepEqual(second.applied, migrations);
      const { rows } = await second.pg.query(`
        SELECT (SELECT count(*) FROM users) AS users,
               to_regnamespace('private_copy') IS NULL AS no_schema,
               to_regrole('snapshot_role') IS NULL AS no_role,
               current_user = session_user AS original_user,
               current_setting('app.snapshot_test', true) AS setting,
               nextval('public.sc_commit_seq_tmp') AS seq,
               to_regclass('public.mcp_event_subscriptions') IS NOT NULL AS includes_deferred
      `);
      assert.deepEqual(rows, [{ users: '0', no_schema: true, no_role: true, original_user: true,
        setting: null, seq: '-1', includes_deferred: true }]);
      await second.pg.exec('DROP SCHEMA public CASCADE');
      await first.pg.exec('RESET ROLE');
      assert.deepEqual((await first.pg.query('SELECT display_name FROM users')).rows, [{ display_name: 'Test' }]);
    } finally {
      await second.pg.close();
    }
  } finally {
    await first.pg.close();
  }
});

test('concurrent snapshot requests share one build until migration contents or names change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-migrations-'));
  try {
    const file = join(dir, '001_probe.sql');
    writeFileSync(file, 'CREATE TABLE original (id int);');
    const archive = migrationSnapshot(listMigrations(dir));
    assert.equal(migrationSnapshot(listMigrations(dir)), archive);
    await archive;
    writeFileSync(file, 'CREATE TABLE revised (id int);');
    const revised = await migrationSnapshot(listMigrations(dir));
    assert.notEqual(revised, await archive);
    renameSync(file, join(dir, '001_renamed.sql'));
    const pg = await PGlite.create({ loadDataDir: await migrationSnapshot(listMigrations(dir)) });
    try {
      const result = await pg.query("SELECT filename, to_regclass('revised') IS NOT NULL AS revised FROM schema_migrations");
      assert.deepEqual(result.rows, [{ filename: '001_renamed.sql', revised: true }]);
    } finally {
      await pg.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
