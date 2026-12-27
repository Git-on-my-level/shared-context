// Local-only Postgres for `npm run dev:local`. Never imported by src/ or the Worker bundle.
// PGlite is real Postgres compiled to WASM with a single connection, so transactions from
// concurrent requests are serialized behind a mutex instead of a pool.
import { PGlite, types } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { postgres, type SqlConnection } from '../src/postgres.ts';
import type { Database } from '../src/model.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
export const migrations = ['001_init.sql', '002_workspaces_invites_usage.sql', '003_templates_radar_bootstrap.sql', '004_workspace_tokens.sql', '005_token_seen.sql', '006_projections.sql', '007_webhooks.sql', '008_table_activity.sql', '009_concurrent_commit_seq.sql', '010_membership_root.sql', '011_token_history_rotation.sql', '012_workspace_slugs_archive.sql', '013_session_epoch.sql', '014_proposals_trash.sql', '015_mcp_events.sql', '016_webhook_auth_header.sql', '017_admin_agent_scope.sql', '018_default_workspace_names.sql'];

/** Applies the real migration files unmodified, each in one transaction like `psql -1`. */
async function migrate(pg: PGlite) {
  const applied: string[] = [];
  const [{ fresh }] = (await pg.query<{ fresh: boolean }>(
    "SELECT to_regclass('public.users') IS NULL AS fresh",
  )).rows;
  for (const file of migrations) {
    // 001 is a one-time baseline; 002 is written to be re-applied safely.
    if (file.startsWith('001') && !fresh) continue;
    const sql = readFileSync(root + 'migrations/' + file, 'utf8');
    await pg.exec('BEGIN;\n' + sql + '\nCOMMIT;').catch(async (error) => {
      await pg.exec('ROLLBACK').catch(() => {});
      throw Object.assign(error, { message: file + ': ' + error.message });
    });
    applied.push(file);
  }
  return applied;
}

export async function openPglite(dir?: string) {
  // Match the Neon/pg driver: int8 as string, timestamptz as Date, json parsed.
  const pg = await PGlite.create(dir ? 'file://' + dir : undefined, {
    parsers: { [types.INT8]: (value: string) => value },
  });
  const applied = await migrate(pg);
  let tail: Promise<void> = Promise.resolve();
  function open(): SqlConnection {
    let release: (() => void) | undefined;
    return {
      async connect() {
        const previous = tail;
        tail = new Promise<void>((resolve) => (release = resolve));
        await previous;
      },
      async query(sql, params) {
        const result = await pg.query<Record<string, unknown>>(sql, params);
        return { rows: result.rows, rowCount: result.affectedRows };
      },
      async end() {
        release?.();
        release = undefined;
      },
    };
  }
  const database: Database = postgres(open);
  return { pg, database, applied };
}
