import { Client } from 'pg';
import { createApp } from './app.ts';
import { sanitizePgConnectionString } from './pg-url.mjs';
import type { Env } from './auth.ts';
import { compactBacklog } from './compaction.ts';
import { postgres, type SqlTags } from './postgres.ts';

const connect = (env: Env, tags?: SqlTags) => postgres(() => {
  const url = env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error('The HYPERDRIVE binding is required');
  return new Client({
    connectionString: sanitizePgConnectionString(url),
    connectionTimeoutMillis: 5_000,
    application_name: 'shared-context-worker',
  });
}, { simpleQuery: true, tags });

export default {
  fetch: createApp(connect).fetch,
  async scheduled(_controller: ScheduledController, env: Env) {
    if (env.AUTO_COMPACT_HISTORY === '1' && env.MAINTENANCE_FREEZE !== '1' && env.MAINTENANCE_FREEZE !== 'true') {
      const { compacted, backlog } = await compactBacklog(connect(env));
      console.log(`History compaction: ${compacted} commits compacted, ${backlog ? 'backlog remains' : 'backlog drained'}`);
    }
  },
};
export { HeadCacheDO } from './head-cache-do.ts';
