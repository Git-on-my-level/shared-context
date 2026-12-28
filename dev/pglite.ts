// Local-only Postgres for `npm run dev:local`. Never imported by src/ or the Worker bundle.
// PGlite is real Postgres compiled to WASM with a single connection, so transactions from
// concurrent requests are serialized behind a mutex instead of a pool.
import { PGlite, types } from '@electric-sql/pglite';
import { applyMigrationsWithClient, listMigrations } from '../scripts/lib/migrations.mjs';
import { postgres, type SqlConnection } from '../src/postgres.ts';
import type { Database } from '../src/model.ts';

export const migrations = listMigrations().map((m) => m.filename);

/** Applies the real migration files unmodified through the shared migration tracker. */
async function migrate(pg: PGlite) {
  const { applied } = await applyMigrationsWithClient(pg, { includeDeferred: true });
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
