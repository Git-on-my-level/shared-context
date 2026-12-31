// Local-only Postgres for `npm run dev:local`. Never imported by src/ or the Worker bundle.
// PGlite is real Postgres compiled to WASM with a single connection, so transactions from
// concurrent requests are serialized behind a mutex instead of a pool.
import { PGlite, types } from '@electric-sql/pglite';
import { applyMigrationsWithClient, listMigrations } from '../scripts/lib/migrations.mjs';
import { postgres, type SqlConnection } from '../src/postgres.ts';
import type { Database } from '../src/model.ts';

export const migrations = listMigrations().map((m) => m.filename);

// Keep the same int8 parser as Neon/pg on both fresh and restored connections.
const parsers = { [types.INT8]: (value: string) => value };

type Inventory = ReturnType<typeof listMigrations>;

async function buildSnapshot(inventory: Inventory) {
  const pg = await PGlite.create({ parsers });
  try {
    await applyMigrationsWithClient(pg, { migrations: inventory, includeDeferred: true });
    return await pg.dumpDataDir('none');
  } finally {
    await pg.close();
  }
}

// One immutable, checkpointed archive per worker. Cache the in-flight promise too:
// concurrent opens can share a build, but never a live connection or writable PGDATA.
let snapshot: { key: string; data: Promise<Blob> } | undefined;

export function migrationSnapshot(inventory: Inventory) {
  const key = JSON.stringify(inventory.map(({ filename, sha256 }) => [filename, sha256]));
  if (snapshot?.key !== key) {
    const data = buildSnapshot(inventory);
    snapshot = { key, data };
    data.catch(() => {
      if (snapshot?.data === data) snapshot = undefined;
    });
  }
  return snapshot.data;
}

export async function openPglite(dir?: string) {
  if (dir) return openFreshPglite(dir);
  const inventory = listMigrations();
  const pg = await PGlite.create({ loadDataDir: await migrationSnapshot(inventory), parsers });
  return adapt(pg, inventory.map(m => m.filename));
}

// The dev server, persistent directories and migration tests run the tracker directly.
export async function openFreshPglite(dir?: string) {
  const pg = await PGlite.create(dir ? 'file://' + dir : undefined, { parsers });
  try {
    const { applied } = await applyMigrationsWithClient(pg, { includeDeferred: true });
    return adapt(pg, applied);
  } catch (error) {
    await pg.close();
    throw error;
  }
}

function adapt(pg: PGlite, applied: string[]) {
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
