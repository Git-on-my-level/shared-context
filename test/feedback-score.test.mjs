import { expect, test } from 'vitest';
import { score } from '../scripts/feedback-score.mjs';

const at = '2026-12-30T00:00:00Z';
const row = { id: 1, logged_at: '2026-12-28T00:00:00Z', status: 'open', total: 1 };
const closed = { ...row, status: 'closed' };
const receipt = { id: 1, logged_at: row.logged_at, regression_test: { passed: true, ref: 'test.js' },
  live_check: { passed: true, ref: 'probe-1' } };

test('requires both checks on the same item, and preserves age on reopen', () => {
  const baseline = score([row], at);
  expect(baseline.oldest_open_age_seconds).toBe(172800);
  expect(score([closed], at)).toEqual(baseline);
  for (const change of [{ regression_test: null }, { live_check: null }, { id: 2 },
    { live_check: { passed: false, ref: 'probe' } }, { logged_at: at }]) {
    expect(score([closed], at, [{ ...receipt, ...change }])).toEqual(baseline);
  }
  expect(score([closed], at, [receipt])).toMatchObject({ open_count: 0, oldest_open_age_seconds: null });
  expect(score([row], at, [receipt])).toEqual(baseline);
});

test('rejects partial snapshots and unreadable quota', () => {
  expect(() => score([{ ...row, total: 2 }], at)).toThrow(/Incomplete/);
  expect(score([], at).quota).toBe('unmeasured');
  for (const invalid of [null, {}, { size_bytes: 1, limit_bytes: 0 }]) {
    expect(() => score([], at, [], invalid)).toThrow(/quota/);
  }
  const quota = { size_bytes: 10, limit_bytes: 20 };
  expect(score([], at, [], quota).quota).toEqual(quota);
});

test('matches a UTC receipt to the equivalent Postgres timestamp', () => {
  const postgres = { ...closed, logged_at: '2026-12-28T00:00:00+00:00' };
  expect(score([postgres], at, [receipt]).open_count).toBe(0);
});

test('preserves Postgres microseconds while normalizing offsets', () => {
  const postgres = { ...closed, logged_at: '2026-12-28T00:00:00.123456+00:00' };
  const matching = { ...receipt, logged_at: '2026-12-27T19:00:00.123456-05:00' };
  const later = { ...receipt, logged_at: '2026-12-28T00:00:00.123789Z' };
  expect(score([postgres], at, [matching]).open_count).toBe(0);
  expect(score([postgres], at, [later]).open_count).toBe(1);
});
