// In-memory only. npm run bench -- dist/plans.json saves the untimed plan pass.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { openPglite } from '../dev/pglite.ts';
import { namespace } from '../test/cache-fixture.ts';
import { appFixture, setupAgent } from '../test/fixture.ts';

const { pg, database } = await openPglite();
try {
  const f = await setupAgent(appFixture(database));
  const circles = ['family', 'projects', 'support'];
  const ids = [f.circle.id];
  for (const slug of circles.slice(1)) {
    const { circle } = await f.a('/circles', 'POST', { slug, name: slug, template: 'starter' }, 201);
    ids.push(circle.id);
  }
  const { token } = await f.a('/tokens', 'POST', {
    label: 'Benchmark', scopes: ['read', 'write'], allowed_circle_ids: ids,
  }, 201);
  const call = async (name, args, cache) => {
    const response = await f.rpc(token, 'tools/call', { name, arguments: args });
    if (cache) assert.equal(response.headers.get('x-head-cache'), cache);
    const { result, error } = await response.json();
    assert.equal(result?.isError, false, JSON.stringify(error ?? result?.structuredContent?.error));
    return result.structuredContent;
  };
  const circle = circles[0];
  const commit = (sql, extra) => call('commit', { circle, sql, message: 'Update tasks', ...extra });
  for (const slug of circles) {
    await commit('CREATE TABLE tasks (id integer PRIMARY KEY, title text, active boolean, priority integer)', { circle: slug });
    for (let start = 0; start < 1200; start += 100) {
      const values = Array.from({ length: 100 }, (_, i) => {
        const id = start + i + 1;
        return `(${id},'Task ${id} ${id === 42 ? 'followup' : 'routine'}',true,0)`;
      });
      await commit('INSERT INTO tasks VALUES ' + values.join(','), { circle: slug });
    }
    if (slug !== circle) await call('projections', {
      action: 'create', source_circle: circle, target_circle: slug, view_name: 'shared_tasks',
      select_sql: 'SELECT id, title FROM tasks WHERE id <= 100',
    });
  }
  const update = 'UPDATE tasks SET priority=priority+1 WHERE id=42';
  const retry = () => commit(update, { idempotency_key: 'once' });
  const original = await retry();
  await pg.exec('ANALYZE');
  const listing = await (await f.rpc(token, 'tools/list')).text();
  assert.equal(JSON.parse(listing).result.tools.length, 11);
  console.log('tools/list bytes:', Buffer.byteLength(listing));

  // Count each adapter call, including BEGIN/COMMIT, auth, usage and waitUntil work.
  // Collect plans in a separate pass under the actual role, GUCs and parameters.
  const query = pg.query.bind(pg);
  let count = 0, trace;
  pg.query = async (sql, params) => {
    count++;
    if (trace) {
      const entry = { sql };
      trace.push(entry);
      const write = /^UPDATE tasks /i.test(sql);
      if (write || (/^\s*(SELECT|WITH)\b/i.test(sql) && /\bFROM\b/i.test(sql) && !/set_config\(/i.test(sql))) {
        if (write) await query('SAVEPOINT bench_update');
        const { rows } = await query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, params);
        entry.plan = rows[0]['QUERY PLAN'][0];
        if (write) {
          await query('ROLLBACK TO SAVEPOINT bench_update');
          await query('RELEASE SAVEPOINT bench_update');
        }
      }
    }
    return query(sql, params);
  };

  const plans = {};
  async function measure(label, run, prepare = () => {}) {
    const samples = [], calls = [];
    for (let i = 0; i < 7; i++) {
      await prepare();
      count = 0;
      if (i === 6) trace = plans[label] = [];
      const start = performance.now();
      await run();
      const elapsed = performance.now() - start;
      trace = undefined;
      if (i >= 1 && i <= 5) {
        samples.push(elapsed);
        calls.push(count);
      }
    }
    assert.equal(new Set(calls).size, 1, label + ' SQL counts: ' + calls);
    const median = samples.sort((a, b) => a - b)[2];
    console.log(label.padEnd(23), median.toFixed(2).padStart(8), 'ms', String(calls[0]).padStart(4), 'SQL',
      plans[label].filter(x => x.plan).length, 'plans');
  }
  await measure('discover summary', () => call('discover', {}));
  await measure('discover full', () => call('discover', { detail: 'full' }));
  await measure('query head', async () => {
    const result = await call('query', { circle, sql: 'SELECT * FROM tasks WHERE id=$1', params: [42] });
    assert.equal(result.head, original.head);
    assert.equal(result.rows.length, 1);
  });
  await measure('query truncated', async () => {
    const result = await call('query', { circle, sql: 'SELECT * FROM tasks ORDER BY id' });
    assert.equal(result.truncated, true);
  });
  await measure('commit single', () => commit(update));
  await measure('commit bulk (100)', () => commit('UPDATE tasks SET priority=priority+1 WHERE id<=100'));
  await measure('commit retry', async () => assert.equal((await retry()).commit_id, original.commit_id));
  for (const active of [true, false]) await call('webhooks', {
    circle, action: 'create', url: 'https://receiver.example.com/' + active,
    tables_filter: ['tasks'], row_match: { active }, ignore_self: false,
  });
  await measure('commit row_match', async () => {
    await commit(update);
    assert.deepEqual(f.deliveries.splice(0).map(d => d.url), ['https://receiver.example.com/true']);
  });
  const { head } = await call('query', { circle, sql: 'SELECT 1' });
  await measure('changes poll', () => call('changes', { circle, since_head: head - 5 }, 'bypass'));
  const poll = cache => call('changes', { circle, since_head: head }, cache);
  await measure('changes cache miss', () => poll('miss'), () => { f.env.HEAD_CACHE = namespace(); });
  await measure('changes cache hit', () => poll('hit'));
  delete f.env.HEAD_CACHE;
  await measure('search multi', async () => {
    const result = await call('search', { circles, query: 'followup' });
    assert.equal(result.searched_circles.length, circles.length);
    assert.equal(result.matches.length, 5);
  });
  await measure('history log', () => call('history', { circle, action: 'log' }));
  await measure('history blame', async () => {
    const result = await call('history', { circle, action: 'blame', table: 'tasks', pk: 42 });
    assert.ok(result.commits.length);
  });
  let target;
  await measure('history revert', () => call('history', { circle, action: 'revert', commit_id: target }),
    async () => { target = (await commit(update)).commit_id; });
  await measure('export', async () => {
    const response = await f.request('/api/circles/family/export', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).tables.tasks.rows.length, 1200);
  });
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(plans, null, 2));
} finally {
  await pg.close();
}
