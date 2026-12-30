// Standalone client. No feedback content or credentials enter the report.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

function timestamp(value) {
  // Parse the whole second with its UTC offset, preserving all six Postgres digits.
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  const ms = parts ? Date.parse(parts[1] + parts[3]) : NaN;
  if (!Number.isFinite(ms)) throw Error('Expected timestamp with timezone');
  return BigInt(ms) * 1000n + BigInt((parts[2] ?? '').padEnd(6, '0'));
}

function passed(check) {
  return check?.passed === true && typeof check.ref === 'string' && check.ref.trim().length > 0;
}

export function score(rows, asOf, receipts = [], quota = undefined) {
  const now = timestamp(asOf);
  if (!Array.isArray(rows) || rows.some(row => Number(row.total) !== rows.length)) {
    throw Error('Incomplete feedback snapshot');
  }
  const seen = new Set();
  let oldest = null;
  let open = 0;
  for (const row of rows) {
    const logged = timestamp(row.logged_at);
    if (logged > now || row.id == null || seen.has(row.id)) throw Error('Invalid feedback snapshot');
    seen.add(row.id);
    if (row.status === 'closed' && receipts.some(r => r.id === row.id && timestamp(r.logged_at) === logged
        && passed(r.regression_test) && passed(r.live_check))) continue;
    open++;
    oldest = oldest === null || logged < oldest ? logged : oldest;
  }
  if (quota !== undefined && (!Number.isSafeInteger(quota?.size_bytes) || quota.size_bytes < 0
      || !Number.isSafeInteger(quota.limit_bytes) || quota.limit_bytes <= 0)) {
    throw Error('Unreadable quota');
  }
  return {
    as_of: asOf,
    open_count: open,
    oldest_open_age_seconds: oldest === null ? null : Number((now - oldest) / 1000000n),
    quota: quota === undefined ? 'unmeasured' : { size_bytes: quota.size_bytes, limit_bytes: quota.limit_bytes },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: Object.fromEntries(
    ['workspace', 'circle', 'as-of', 'receipts', 'quota'].map(key => [key, { type: 'string' }]),
  ) });
  if (!values.workspace || !values.circle || !values['as-of']) throw Error('Require --workspace --circle --as-of');
  const sql = 'SELECT id, status, logged_at, count(*) OVER () AS total FROM ctx_feedback ORDER BY logged_at, id';
  const { rows } = JSON.parse(execFileSync('ctx', ['query', values.circle, sql,
    '--workspace', values.workspace, '--all', '--json'], { encoding: 'utf8' }));
  const load = file => JSON.parse(readFileSync(file, 'utf8'));
  console.log(JSON.stringify(score(rows, values['as-of'],
    values.receipts === undefined ? [] : load(values.receipts),
    values.quota === undefined ? undefined : load(values.quota))));
}
