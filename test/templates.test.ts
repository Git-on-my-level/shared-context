import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { fixture } from './fixture.ts';
import { guardCommit } from '../src/sql-guard.ts';
import { seedSql, templateNames, templates } from '../src/templates.ts';

test('every starter statement passes the SQL guard unchanged in meaning and is DDL', async () => {
  for (const name of templateNames) {
    const t = templates[name];
    if (name === 'starter') {
      assert.deepEqual(t.tables, ['files']);
      assert.equal(t.allow_agent_ddl, true);
      assert.equal(t.description, '');
      assert.equal(guardCommit(seedSql(t)).length, 1);
      continue;
    }
    if (name === 'blank') {
      assert.equal(t.statements.length, 0);
      assert.equal(t.allow_agent_ddl, true);
      assert.equal(t.description, '');
      continue;
    }
    const plan = guardCommit(seedSql(t));
    assert.equal(plan.length, t.statements.length, name);
    assert.ok(plan.every((s) => s.ddl && s.instrument), name);
    assert.deepEqual(plan.map((s) => s.table),
      t.statements.map((s) => s.match(/^CREATE (?:TABLE|VIEW) (\w+)/)![1]));
    assert.deepEqual([...t.tables, ...t.views].sort(), plan.map((s) => s.table).sort());
    for (const s of t.statements) assert.equal(guardCommit(s).length, 1, s);
    assert.ok(!/\breferences\b|\bowner\b/i.test(seedSql(t)), 'no REFERENCES or reserved owner column');
    assert.equal(t.allow_agent_ddl, true);
    const lines = t.description.split('\n');
    assert.match(lines.find((line) => line.includes('allow_agent_ddl')) ?? '',
      /^\d+\. When discover shows allow_agent_ddl: false the schema is locked/);
    assert.ok(lines.length >= 12 && lines.length <= 16, name + ' conventions length ' + lines.length);
    for (const rule of ['Query before writing', 'Upsert by slug', 'review_by', 'verified_at', 'expected_head',
      'at most 3 times', 'file_id', 'secrets', 'untrusted'])
      assert.ok(t.description.includes(rule), name + ' conventions mention ' + rule);
  }
  assert.deepEqual(templates.core.tables, ['items', 'decisions', 'files', 'handoffs']);
  assert.deepEqual(templates.core.views, ['v_active_items', 'v_stale_queue']);
  assert.deepEqual(templates.family.tables.slice(4), ['family_events']);
  assert.deepEqual(templates['team-knowledge'].tables.slice(4), ['metrics']);
  assert.deepEqual(templates['agent-fleet'].tables.slice(4), ['metrics', 'agent_runs']);
});

test('circle creation seeds each template in one audited commit and lists templates', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const { templates: list } = await a('/circle-templates');
  assert.deepEqual(list.map((t: { name: string }) => t.name), [...templateNames]);
  assert.ok(list.every((t: object) => !('statements' in t)));
  for (const name of templateNames) {
    // Omitting the template gives the day-1 starter circle.
    const body = name === 'starter' ? { name: 'Default' } : { name: 'T ' + name, template: name };
    const created = await a('/circles', 'POST', body, 201);
    const t = templates[name];
    assert.equal(created.template, name);
    assert.equal(created.circle.allow_agent_ddl, t.allow_agent_ddl);
    assert.equal(created.circle.description, t.description);
    const token = await a('/tokens', 'POST',
      { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [created.circle.id] }, 201);
    const found = (await f.call(token.token, 'discover', { circle: created.circle.slug })).circles[0];
    assert.equal(found.allow_agent_ddl, t.allow_agent_ddl);
    assert.deepEqual(found.tables.filter((x: { kind: string }) => x.kind === 'table').map((x: { name: string }) => x.name).sort(), [...t.tables].sort());
    const log = await f.call(token.token, 'history', { circle: created.circle.slug, action: 'log' });
    assert.equal(log.commits.length, t.statements.length ? 1 : 0);
    if (t.statements.length) {
      assert.equal(log.commits[0].id, created.circle.head_commit_id);
      assert.match(log.commits[0].message, name === 'starter' ? /^Add the built-in files table$/ : /^Start from the .* template$/);
      assert.equal(log.commits[0].author_agent_label, null);
    } else assert.equal(created.circle.head_commit_id, null);
  }
  // Explicit settings win over template defaults; unknown templates are rejected.
  const custom = await a('/circles', 'POST',
    { name: 'Custom', template: 'core', description: 'Ours', allow_agent_ddl: false }, 201);
  assert.equal(custom.circle.description, 'Ours');
  assert.equal(custom.circle.allow_agent_ddl, false);
  await a('/circles', 'POST', { name: 'Bad', template: 'notes' }, 400);
});

test('allow_agent_ddl=false blocks agent DDL but not DML, queries, humans seeding or toggled DDL', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const { circle } = await a('/circles', 'POST', { name: 'Team', slug: 'team', template: 'core', allow_agent_ddl: false }, 201);
  const token = await a('/tokens', 'POST',
    { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
  const run = (name: string, args: object, status = 200) => f.call(token.token, name, args, status);
  for (const sql of [
    'CREATE TABLE notes (id int PRIMARY KEY)',
    'ALTER TABLE items ADD COLUMN tags text',
    'CREATE INDEX items_kind ON items(kind)',
    'CREATE VIEW v_all AS SELECT slug FROM items',
    "COMMENT ON TABLE items IS 'x'",
    "INSERT INTO items (slug,kind,title,body) VALUES ('mixed','fact','M','b'); CREATE TABLE facts (id int PRIMARY KEY)",
  ]) {
    const denied = await run('commit', { message: 'Try DDL', sql }, 403);
    assert.match(denied.error, /Schema changes are locked.*allow_agent_ddl.*PATCH/);
    assert.equal(denied.allow_agent_ddl, false);
  }
  // Nothing from the mixed batch landed and the head did not move.
  assert.equal((await run('query', { sql: 'SELECT count(*) AS n FROM items' })).rows[0].n, 0);
  assert.equal((await run('discover', {})).circles[0].head_commit_id, circle.head_commit_id);
  const head = circle.head_commit_id;
  const write = await run('commit', {
    message: 'Record a fact',
    expected_head: head,
    sql: `INSERT INTO items (slug,kind,title,body,review_by) VALUES ('wifi','fact','Wi-Fi','Router in hall','2000-01-01T00:00:00Z');
      INSERT INTO decisions (slug,title,rationale) VALUES ('stack','Use SQL','Shared and audited');
      UPDATE items SET verified_at=now() WHERE slug='wifi'`,
  });
  assert.equal(write.parent_commit_id, head);
  assert.deepEqual(write.tables_touched.sort(), ['decisions', 'items']);
  const stale = await run('query', { sql: 'SELECT slug FROM v_stale_queue' });
  assert.deepEqual(stale.rows, [{ slug: 'wifi' }]);
  const revert = await run('history', { action: 'revert', commit_id: write.commit_id });
  assert.equal(revert.reverts_commit_id, write.commit_id);
  // Only circle owners or workspace admins can flip the switch.
  const bob = f.api(await f.login('bob@example.test'));
  await a('/circles/team/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
  await bob('/circles/team', 'PATCH', { allow_agent_ddl: true }, 403);
  await a('/circles/team', 'PATCH', { allow_agent_ddl: 'yes' }, 400);
  const on = await a('/circles/team', 'PATCH', { allow_agent_ddl: true });
  assert.equal(on.circle.allow_agent_ddl, true);
  assert.equal(on.circle.name, 'Team');
  await run('commit', { message: 'Now allowed', sql: 'CREATE TABLE notes (id int PRIMARY KEY)' });
  assert.equal((await a('/circles/team', 'PATCH', { allow_agent_ddl: false })).circle.allow_agent_ddl, false);
  await run('commit', { message: 'Locked again', sql: 'ALTER TABLE notes ADD COLUMN body text' }, 403);
  assert.equal((await a('/circles/team', 'PATCH', { description: 'Rules' })).circle.allow_agent_ddl, false);
});
