import { Client } from '@neondatabase/serverless';
import { createApp } from './app.ts';
import { postgres } from './postgres.ts';
export default createApp((env) => postgres(() => new Client({ connectionString: env.DATABASE_URL }), { simpleQuery: true }));
export { HeadCacheDO } from './head-cache-do.ts';
