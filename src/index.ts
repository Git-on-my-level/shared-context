import { Client as NeonClient } from '@neondatabase/serverless';
import { Client } from 'pg';
import { createApp } from './app.ts';
import { sanitizePgConnectionString } from './pg-url.mjs';
import type { Env } from './auth.ts';
import { compactExpiredHistory } from './compaction.ts';
import { postgres, type SqlTags } from './postgres.ts';

const connect = (env: Env, tags?: SqlTags) => postgres(() => {
  if (env.DB_PROVIDER !== 'planetscale') return new NeonClient({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 5_000 });
  const url = env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error('DB_PROVIDER=planetscale requires the HYPERDRIVE binding');
  return new Client({
    connectionString: sanitizePgConnectionString(url),
    connectionTimeoutMillis: 5_000,
    application_name: 'shared-context-worker',
  });
}, { simpleQuery: true, tags });

export default {
  fetch: createApp(connect).fetch,
  async scheduled(_controller: ScheduledController, env: Env) {
    if (env.AUTO_COMPACT_HISTORY === '1' && env.MAINTENANCE_FREEZE !== '1' && env.MAINTENANCE_FREEZE !== 'true')
      await compactExpiredHistory(connect(env), { maxCommits: 250 });
  },
};
export { HeadCacheDO } from './head-cache-do.ts';
