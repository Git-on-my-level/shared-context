#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Client } from 'pg';
import { compactExpiredHistory } from '../src/compaction.ts';
import { sanitizePgConnectionString } from '../src/pg-url.mjs';
import { postgres } from '../src/postgres.ts';
import { validateDirectUrl } from './migrate.mjs';

const { values } = parseArgs({
  options: {
    'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' },
    'max-commits': { type: 'string' },
    url: { type: 'string' },
  },
});
if (values.apply && values['dry-run']) throw new Error('Choose either --apply or --dry-run');
const url = values.url ?? process.env.DATABASE_URL_UNPOOLED;
validateDirectUrl(url);
const connectionString = sanitizePgConnectionString(url);
const db = postgres(() => new Client({ connectionString, application_name: 'shared-context-compaction' }));
const result = await compactExpiredHistory(db, {
  dryRun: !values.apply,
  maxCommits: values['max-commits'] === undefined ? undefined : Number(values['max-commits']),
});
console.log(JSON.stringify(result));
