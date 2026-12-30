import { Client as NeonClient } from '@neondatabase/serverless';
import { Client } from 'pg';
import { createApp } from './app.ts';
import { sanitizePgConnectionString } from './pg-url.mjs';
import { postgres } from './postgres.ts';

export default createApp((env, tags) => postgres(() => {
  if (env.DB_PROVIDER !== 'planetscale') return new NeonClient({ connectionString: env.DATABASE_URL });
  const url = env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error('DB_PROVIDER=planetscale requires the HYPERDRIVE binding');
  return new Client({
    connectionString: sanitizePgConnectionString(url),
    application_name: 'shared-context-worker',
  });
}, { simpleQuery: true, tags }));
export { HeadCacheDO } from './head-cache-do.ts';
