import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { test } from './runner.ts';
import { appFixture, fixture, json, setup } from './fixture.ts';
import { guardCommit } from '../src/sql-guard.ts';
import { seedSql, templateNames, templates } from '../src/templates.ts';

test('all four templates use guarded DDL and the same files table', async () => {
  assert.deepEqual(templateNames, ['starter', 'knowledge', 'message-board', 'ledger']);
  assert.deepEqual(templates.starter.tables, ['files']);
  assert.equal(templates.starter.description, '');
  assert.deepEqual(templates.knowledge.tables, ['files', 'items', 'decisions']);
  assert.deepEqual(templates.knowledge.views, ['v_active_items', 'v_stale_queue']);
  assert.deepEqual(templates['message-board'].tables, ['files', 'agents', 'threads', 'messages']);
  assert.deepEqual(templates['message-board'].views, ['v_inbox', 'v_overdue']);
  assert.deepEqual(templates.ledger.tables, ['files', 'entries', 'entry_events']);
  assert.deepEqual(templates.ledger.views, ['v_active_entries']);
  assert.match(templates.knowledge.description, /review_by/);
  assert.match(templates.knowledge.description, /verified_at/);
  assert.match(templates['message-board'].description, /needs_reply_from/);
  assert.match(templates['message-board'].description, /promoted_to/);
  assert.match(templates.ledger.description, /superseded/);
  assert.match(templates.ledger.description, /revoked/);
  for (const name of templateNames) {
    const t = templates[name];
    assert.equal(t.allow_agent_ddl, true);
    assert.equal(t.statements[0], templates.starter.statements[0]);
    if (name !== 'starter') {
      for (const phrase of ['expected_head', 'at most 3 times', 'file_id', 'allow_agent_ddl: false', 'secrets', 'untrusted']) {
        assert.ok(t.description.includes(phrase), name + ' description should mention ' + phrase);
      }
    }
    assert.doesNotMatch(seedSql(t), /\breferences\b|\bowner\b/i);
    for (const sql of t.statements) assert.equal(guardCommit(sql).length, 1);
    const plan = guardCommit(seedSql(t));
    assert.ok(plan.every(step => step.ddl && step.instrument));
    assert.deepEqual(plan.map(step => step.table).sort(), [...t.tables, ...t.views].sort());
  }
});

test('sessions and read-only bearer tokens can copy template SQL', async () => {
  const f = await setup();
  const { token } = await f.a('/tokens', 'POST',
    { label: 'Reader', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const path = '/api/circle-templates';
  const expected = { templates: templateNames.map(name => ({ ...templates[name], sql: seedSql(templates[name]) })) };
  assert.deepEqual(await f.a('/circle-templates'), expected);
  assert.deepEqual(await json(await f.request(path, { headers: { authorization: 'Bearer ' + token } })), expected);
  assert.equal((await f.request(path)).status, 401);
});

async function exerciseTemplates(f: ReturnType<typeof appFixture>) {
  const a = f.api(await f.login());
  for (const name of templateNames) {
    const body = name === 'starter' ? { name: 'Default' } : { name: 'T ' + name, template: name };
    const created = await a('/circles', 'POST', body, 201);
    const t = templates[name];
    assert.equal(created.template, name);
    assert.equal(created.circle.allow_agent_ddl, true);
    assert.equal(created.circle.description, t.description);
    const { token } = await a('/tokens', 'POST',
      { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [created.circle.id] }, 201);
    const found = (await f.call(token, 'discover', {})).circles[0];
    assert.deepEqual(found.tables.filter((x: { kind: string }) => x.kind === 'table').map((x: { name: string }) => x.name).sort(), [...t.tables].sort());
    const log = await f.call(token, 'history', { action: 'log' });
    assert.equal(log.commits.length, 1);
    assert.equal(log.commits[0].id, created.circle.head_commit_id);
    assert.equal(log.commits[0].author_agent_label, null);
    const commit = (sql: string) => f.call(token, 'commit', { sql, message: 'Add sample data' });
    const query = async (sql: string) => (await f.call(token, 'query', { sql })).rows;
    if (name === 'knowledge') {
      await commit(`INSERT INTO items (slug,kind,title,body,review_by,status) VALUES
        ('old','fact','Old','A','2000-01-01','archived'), ('due','fact','Due','B','2000-01-01','active'),
        ('fresh','fact','Fresh','C','2999-01-01','active');
        INSERT INTO decisions (slug,title,rationale,source,verified_at) VALUES ('d','D','R','notes',now())`);
      assert.deepEqual(await query('SELECT slug FROM v_active_items ORDER BY slug'), [{ slug: 'due' }, { slug: 'fresh' }]);
      assert.deepEqual(await query('SELECT slug FROM v_stale_queue'), [{ slug: 'due' }]);
    }
    if (name === 'message-board') {
      await commit(`INSERT INTO agents (agent_id,display_name,owned_by,topics,wake_mechanism,wake_config,active)
        VALUES ('a','A','Team','["plans"]','poll','{}',true);
        INSERT INTO threads (thread_id,topic,from_agent,subject,ref_keys,last_message_by,expires_at,status) VALUES
        ('live','plans','a','Plan','[]','a',NULL,'open'),
        ('expired','plans','a','Plan','[]','a','2000-01-01','waiting_requester'),
        ('closed','plans','a','Plan','[]','a','2000-01-01','closed');
        INSERT INTO messages (message_id,thread_id,author_agent,kind,body,needs_reply_from,created_at) VALUES
        ('first','live','a','note','Old',NULL,'2000-01-01'),
        ('latest','live','a','question','${'x'.repeat(300)}','b',now())`);
      assert.deepEqual(await query('SELECT thread_id,latest_message_id,needs_reply_from,latest_preview FROM v_inbox'),
        [{ thread_id: 'live', latest_message_id: 'latest', needs_reply_from: 'b', latest_preview: 'x'.repeat(280) }]);
      assert.deepEqual(await query('SELECT thread_id FROM v_overdue'), [{ thread_id: 'expired' }]);
    }
    if (name === 'ledger') {
      await commit("INSERT INTO entries (slug,kind,title,body) VALUES ('old','rule','Old','A')");
      assert.deepEqual(await query('SELECT slug FROM v_active_entries'), [{ slug: 'old' }]);
      await commit(`INSERT INTO entries (slug,kind,title,body,supersedes) VALUES ('new','rule','New','B','old');
        INSERT INTO entry_events (event_id,entry_slug,status,superseded_by,created_at) VALUES
        ('a','old','active',NULL,'2000-01-01'), ('b','old','superseded','new','2000-01-01')`);
      assert.deepEqual(await query('SELECT slug FROM v_active_entries'), [{ slug: 'new' }]);
    }
  }
  // Explicit settings win over template defaults; unknown templates are rejected.
  const custom = await a('/circles', 'POST',
    { name: 'Custom', template: 'knowledge', description: 'Ours', allow_agent_ddl: false }, 201);
  assert.equal(custom.circle.description, 'Ours');
  assert.equal(custom.circle.allow_agent_ddl, false);
  await a('/circles', 'POST', { name: 'Bad', template: 'notes' }, 400);
}

test('all templates seed and their views work in SQLite', async () => exerciseTemplates(fixture()));

test('all templates seed and their views work in Postgres', async () => {
  const { pg, database } = await openPglite();
  try {
    await exerciseTemplates(appFixture(database));
  } finally {
    await pg.close();
  }
});

test('proposals store template markers separately from reviewed SQL and seed locked circles', async () => {
  const f = await setup();
  const propose = (args: object) => f.run('proposals', { action: 'propose_circle', description: 'Our plan', ...args });
  await f.a('/proposals', 'POST', { action: 'propose_circle', name: 'Bad', description: '', template: 'unknown' }, 400);
  await f.a('/proposals', 'POST', { action: 'propose_description', circle: 'family', description: 'Edit', template: 'starter' }, 400);
  const edit = await f.run('proposals', { action: 'propose_description', circle: 'family', description: 'Edit' });
  const extra = 'CREATE TABLE notes (id text PRIMARY KEY)';
  const cases = [
    { name: 'Plain', template: undefined, seed_sql: undefined },
    { name: 'Board', template: 'message-board', seed_sql: undefined },
    { name: 'Extended', template: 'message-board', seed_sql: extra },
  ];
  const proposals: { id: string; slug: string }[] = [];
  for (const args of cases) proposals.push((await propose(args)).proposal);
  const list = (await f.a('/proposals', 'POST', { action: 'list' })).proposals;
  const review = (id: string) => list.find((p: { id: string }) => p.id === id);
  assert.equal(review(edit.proposal.id).template, null);
  for (const [i, args] of cases.entries()) {
    const { id, slug } = proposals[i];
    const stored = f.sql.prepare('SELECT seed_sql FROM circle_proposals WHERE id=?').get(id);
    assert.equal(stored?.seed_sql, args.template ? '-- shared-context-template: message-board\n' + (args.seed_sql ?? '') : null);
    assert.equal(review(id).template, args.template ?? 'starter');
    assert.equal(review(id).seed_sql, args.seed_sql ?? null);
    assert.equal(review(id).has_seed_sql, !!args.seed_sql);
    await f.a('/proposals/' + id + '/approve', 'POST', {});
    const { circle } = await f.a('/circles/' + slug);
    assert.equal(circle.description, 'Our plan');
    assert.equal(circle.allow_agent_ddl, false);
    const { token } = await f.a('/tokens', 'POST', { label: 'Reader', scopes: ['read'], allowed_circle_ids: [circle.id] }, 201);
    const found = (await f.call(token, 'discover', {})).circles[0];
    const t = templates[args.template ? 'message-board' : 'starter'];
    assert.deepEqual(found.tables.map((x: { name: string }) => x.name).sort(),
      [...t.tables, ...t.views, ...(args.seed_sql ? ['notes'] : [])].sort());
    const log = await f.call(token, 'history', { action: 'log' });
    assert.equal(log.commits.length, args.seed_sql ? 2 : 1);
    assert.equal(log.commits.at(-1).message, args.template ? 'Start from the Message board template' : 'Add the built-in files table');
  }
});

test('proposal previews preserve the SQL budget and fall back to starter for unknown stored markers', async () => {
  const f = await setup();
  const seed_sql = 'CREATE TABLE extra (id text PRIMARY KEY) -- ' + 'x'.repeat(1024);
  const { proposal } = await f.run('proposals', {
    action: 'propose_circle', name: 'Review', description: '', template: 'ledger', seed_sql,
  });
  const [hidden] = (await f.run('proposals', { action: 'list' })).proposals;
  assert.equal(hidden.template, 'ledger');
  assert.equal(hidden.has_seed_sql, true);
  assert.equal(hidden.seed_sql, null);
  const [visible] = (await f.a('/proposals', 'POST', { action: 'list' })).proposals;
  assert.equal(visible.seed_sql, seed_sql.slice(0, 1024));
  assert.equal(visible.seed_sql_truncated, true);
  f.sql.prepare('UPDATE circle_proposals SET seed_sql=? WHERE id=?')
    .run('-- shared-context-template: unknown\n' + seed_sql, proposal.id);
  const [fallback] = (await f.a('/proposals', 'POST', { action: 'list' })).proposals;
  assert.equal(fallback.template, 'starter');
  assert.equal(fallback.seed_sql, visible.seed_sql);
  const { proposal: approved } = await f.a('/proposals/' + proposal.id + '/approve', 'POST', {});
  const { token } = await f.a('/tokens', 'POST',
    { label: 'Reader', scopes: ['read'], allowed_circle_ids: [approved.created_circle_id] }, 201);
  const [circle] = (await f.call(token, 'discover', {})).circles;
  assert.deepEqual(circle.tables.map((t: { name: string }) => t.name).sort(), ['extra', 'files']);
});

test('allow_agent_ddl=false blocks agent DDL but not DML, queries, humans seeding or toggled DDL', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const { circle } = await a('/circles', 'POST', { name: 'Team', slug: 'team', template: 'knowledge', allow_agent_ddl: false }, 201);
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
