// Standalone client. No feedback content or credentials enter the report.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

function timestamp(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !/(Z|[+-]\d\d:\d\d)$/.test(value)) throw Error('Expected timestamp with timezone');
  return ms;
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
    oldest = oldest === null ? logged : Math.min(oldest, logged);
  }
  if (quota !== undefined && (!Number.isSafeInteger(quota?.size_bytes) || quota.size_bytes < 0
      || !Number.isSafeInteger(quota.limit_bytes) || quota.limit_bytes <= 0)) {
    throw Error('Unreadable quota');
  }
  return {
    as_of: new Date(now).toISOString(),
    open_count: open,
    oldest_open_age_seconds: oldest === null ? null : Math.floor((now - oldest) / 1000),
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
