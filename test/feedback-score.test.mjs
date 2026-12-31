import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { score } from '../scripts/feedback-score.mjs';

const at = '2026-12-30T00:00:00Z';
const row = { id: 1, logged_at: '2026-12-28T00:00:00Z', status: 'open', total: 1 };
const closed = { ...row, status: 'closed' };
const receipt = { id: 1, logged_at: row.logged_at, regression_test: { passed: true, ref: 'test.js' },
  live_check: { passed: true, ref: 'probe-1' } };

test('requires both checks on the same item, and preserves age on reopen', () => {
  const baseline = score([row], at);
  assert.equal(baseline.oldest_open_age_seconds, 172800);
  assert.deepEqual(score([closed], at), baseline);
  for (const change of [{ regression_test: null }, { live_check: null }, { id: 2 },
    { live_check: { passed: false, ref: 'probe' } }, { logged_at: at }]) {
    assert.deepEqual(score([closed], at, [{ ...receipt, ...change }]), baseline);
  }
  const verified = score([closed], at, [receipt]);
  assert.equal(verified.open_count, 0);
  assert.equal(verified.oldest_open_age_seconds, null);
  assert.deepEqual(score([row], at, [receipt]), baseline);
});

test('rejects partial snapshots and unreadable quota', () => {
  assert.throws(() => score([{ ...row, total: 2 }], at), /Incomplete/);
  assert.equal(score([], at).quota, 'unmeasured');
  for (const invalid of [null, {}, { size_bytes: 1, limit_bytes: 0 }]) {
    assert.throws(() => score([], at, [], invalid), /quota/);
  }
  const quota = { size_bytes: 10, limit_bytes: 20 };
  assert.deepEqual(score([], at, [], quota).quota, quota);
});

test('matches a UTC receipt to the equivalent Postgres timestamp', () => {
  const postgres = { ...closed, logged_at: '2026-12-28T00:00:00+00:00' };
  assert.equal(score([postgres], at, [receipt]).open_count, 0);
});

test('preserves Postgres microseconds while normalizing offsets', () => {
  const postgres = { ...closed, logged_at: '2026-12-28T00:00:00.123456+00:00' };
  const matching = { ...receipt, logged_at: '2026-12-27T19:00:00.123456-05:00' };
  const later = { ...receipt, logged_at: '2026-12-28T00:00:00.123789Z' };
  assert.equal(score([postgres], at, [matching]).open_count, 0);
  assert.equal(score([postgres], at, [later]).open_count, 1);
});
