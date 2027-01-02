import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  assert.deepEqual(templates['message-board'].views, ['v_inbox', 'v_overdue', 'v_waiting_on']);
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
    assert.ok(plan.every(step => step.ddl && (step.instrument || step.refactor?.kind === 'create_trigger')));
    assert.deepEqual(plan.filter(step => step.instrument).map(step => step.table).sort(), [...t.tables, ...t.views].sort());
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
      await f.call(token, 'commit', { message: 'Reject null binding', sql: `
        INSERT INTO agents (agent_id,display_name,owned_by,topics,wake_mechanism,wake_config,active,token_ids)
        VALUES ('b','B','Team','[]','poll','{}',true,ARRAY[NULL])` }, 409);
      assert.deepEqual(await query('SELECT thread_id,latest_message_id,needs_reply_from,latest_preview FROM v_inbox'),
        [{ thread_id: 'live', latest_message_id: 'latest', needs_reply_from: 'b', latest_preview: 'x'.repeat(280) }]);
      assert.deepEqual(await query('SELECT thread_id FROM v_overdue'), [{ thread_id: 'expired' }]);
      await commit(`UPDATE threads SET status='answered' WHERE thread_id <> 'closed';
        INSERT INTO messages (message_id,thread_id,author_agent,kind,body,needs_reply_from,created_at) VALUES
        ('ask','live','a','question','Earlier','c','2001-01-01'),
        ('aside','live','b','note','Unrelated',NULL,'2001-01-01'),
        ('late','expired','a','question','Expired','b','2001-01-01'),
        ('done','closed','a','question','Closed','b','2001-01-01')`);
      assert.deepEqual(await query('SELECT thread_id FROM v_inbox'), [{ thread_id: 'live' }]);
      assert.deepEqual(await query('SELECT thread_id FROM v_overdue'), [{ thread_id: 'expired' }]);
      const overdue = () => query('SELECT thread_id FROM v_overdue');
      await commit("UPDATE threads SET promoted_to='   ' WHERE thread_id='expired'");
      assert.deepEqual(await overdue(), [{ thread_id: 'expired' }]);
      await commit("UPDATE threads SET promoted_to='ledger/rule' WHERE thread_id='expired'");
      assert.deepEqual(await overdue(), []);
      await commit("UPDATE threads SET status='open' WHERE thread_id='expired'");
      assert.deepEqual(await overdue(), [{ thread_id: 'expired' }]);
      const waiting = () => query('SELECT message_id FROM v_waiting_on ORDER BY message_id');
      assert.deepEqual(await waiting(), [{ message_id: 'ask' }, { message_id: 'latest' }]);
      await commit(`INSERT INTO messages (message_id,thread_id,author_agent,kind,body,created_at) VALUES
        ('reply','live','c','answer','Yes','2001-01-01'), ('new','live','b','answer','No','2999-01-01')`);
      assert.deepEqual(await waiting(), []);
      await commit("UPDATE threads SET status='waiting', waiting_on='human approval', resume_when='explicit reply' WHERE thread_id='live'");
      assert.deepEqual(await query("SELECT status, waiting_on, resume_when FROM threads WHERE thread_id='live'"),
        [{ status: 'waiting', waiting_on: 'human approval', resume_when: 'explicit reply' }]);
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

test('board-subscriber inbox and waiting SQL execute cleanly on Postgres message-board circles', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const a = f.api(await f.login());
    const { circle } = await a('/circles', 'POST', { name: 'Board SQL', template: 'message-board' }, 201);
    const { token } = await a('/tokens', 'POST',
      { label: 'Subscriber', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
    await f.call(token, 'commit', {
      message: 'Seed board threads for subscriber queries',
      sql: `
        INSERT INTO agents (agent_id,display_name,owned_by,topics,wake_mechanism,wake_config,active)
        VALUES ('alice','Alice','Team','["ops"]','poll','{}',true),
               ('bob','Bob','Team','["ops"]','poll','{}',true);
        INSERT INTO threads (thread_id,topic,from_agent,to_agent,status,priority,subject,ref_keys,waiting_on,resume_when,last_message_by)
        VALUES
          ('t-open','ops','bob','alice','open','normal','Need help','[]',NULL,NULL,'bob'),
          ('t-wait','ops','bob','alice','waiting','normal','Paused','[]','human','approval','bob'),
          ('t-ans','ops','alice','bob','answered','normal','Question','[]',NULL,NULL,'bob'),
          ('t-ans-fu','ops','alice','bob','answered','normal','Question followup','[]',NULL,NULL,'bob'),
          ('t-trail','ops','bob','alice','open','normal','Trailing status','[]',NULL,NULL,'bob'),
          ('t-status-only','ops','bob','alice','open','normal','Status after reply','[]',NULL,NULL,'bob');
        INSERT INTO messages (message_id,thread_id,author_agent,kind,body,needs_reply_from,created_at)
        VALUES
          ('m-open','t-open','bob','question','Can you check?','alice','2027-01-02T10:00:00Z'),
          ('m-wait','t-wait','bob','status','Waiting on external event',NULL,'2027-01-02T10:00:00Z'),
          ('m-ans','t-ans','bob','answer','Done, see https://example.com/pr/1',NULL,'2027-01-02T10:00:00Z'),
          ('m-ans-close','t-ans','bob','closing','Closing note',NULL,'2027-01-02T10:01:00Z'),
          ('m-ans-fu-1','t-ans-fu','bob','answer','Initial answer',NULL,'2027-01-02T10:00:00Z'),
          ('m-ans-fu-2','t-ans-fu','bob','followup','Extra note',NULL,'2027-01-02T10:01:00Z'),
          ('m-trail-handoff','t-trail','bob','handoff','Please take over',NULL,'2027-01-02T10:00:00Z'),
          ('m-trail-status','t-trail','bob','status','FYI status update',NULL,'2027-01-02T10:01:00Z'),
          ('m-so-1','t-status-only','bob','question','Earlier Q',NULL,'2027-01-02T10:00:00Z'),
          ('m-so-2','t-status-only','alice','answer','Answered',NULL,'2027-01-02T10:01:00Z'),
          ('m-so-3','t-status-only','bob','status','Thanks',NULL,'2027-01-02T10:02:00Z');
      `,
    });
    const subscriberPy = readFileSync('scripts/board-subscriber/board_subscriber.py', 'utf8');
    const extractSql = (name: string) => {
      const block = subscriberPy.match(new RegExp(`^${name} = \\(([\\s\\S]*?)^\\)`, 'm'))?.[1];
      assert.ok(block, 'missing ' + name);
      return [...block.matchAll(/"([^"]*)"/g)].map(([, s]) => s).join('')
        .replace('{limit}', '50').replace('{offset}', '0');
    };
    const waitingRows = (await f.call(token, 'query', { sql: extractSql('WAITING_SQL'), params: ['alice'] })).rows;
    const byId = Object.fromEntries(waitingRows.map((r: { thread_id: string }) => [r.thread_id, r]));
    assert.deepEqual(Object.keys(byId).sort(), ['t-ans', 't-ans-fu', 't-open', 't-status-only', 't-trail']);
    assert.equal(byId['t-ans'].actionable_message_id, 'm-ans');
    assert.equal(byId['t-ans'].actionable_kind, 'answer');
    assert.equal(byId['t-ans'].answer_message_id, 'm-ans');
    assert.equal(byId['t-ans-fu'].latest_kind, 'followup');
    assert.equal(byId['t-ans-fu'].answer_message_id, 'm-ans-fu-1');
    assert.equal(byId['t-trail'].latest_kind, 'status');
    assert.equal(byId['t-trail'].actionable_message_id, 'm-trail-handoff');
    assert.equal(byId['t-trail'].actionable_kind, 'handoff');
    assert.equal(byId['t-status-only'].actionable_message_id, null);
    for (const row of waitingRows) {
      assert.ok('thread_last_message_at' in row);
    }
    const inboxRows = (await f.call(token, 'query', { sql: extractSql('INBOX_SQL'), params: ['alice'] })).rows;
    const inboxById = Object.fromEntries(inboxRows.map((r: { thread_id: string }) => [r.thread_id, r]));
    assert.equal(inboxById['t-trail'].actionable_message_id, 'm-trail-handoff');
    assert.equal(inboxById['t-status-only'].actionable_message_id, null);
    assert.equal(inboxById['t-wait'].latest_kind, 'status');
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

test('message board enforces token bindings, stamps inserts and maintains audited thread state', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const a = f.api(await f.login());
    const { circle } = await a('/circles', 'POST', { name: 'Board', template: 'message-board' }, 201);
    const issue = (label: string) => a('/tokens', 'POST',
      { label, scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
    const first = await issue('First');
    const second = await issue('Second');
    const admin = await a('/tokens', 'POST',
      { label: 'Admin', scopes: ['read', 'write', 'admin'], allowed_circle_ids: [circle.id] }, 201);
    const commit = (sql: string, status = 200, token = first.token) =>
      f.call(token, 'commit', { sql, message: 'Board change' }, status);
    const query = async (sql: string) => (await f.call(first.token, 'query', { sql })).rows;
    const revert = (commit_id: string) => f.call(admin.token, 'history', { action: 'revert', commit_id });
    const override = (sql: string) => f.call(admin.token, 'commit', { sql, message: 'Board repair', allow_protected: true });
    await commit(`INSERT INTO agents (agent_id,display_name,owned_by,topics,wake_mechanism,wake_config,active,token_ids)
      VALUES ('bound','A','Team','[]','poll','{}',true,ARRAY[current_setting('app.token_id')]),
             ('free','B','Team','[]','poll','{}',true,NULL),
             ('empty','C','Team','[]','poll','{}',true,ARRAY[]::text[]);
      INSERT INTO threads (thread_id,topic,from_agent,subject,ref_keys,last_message_by,status) VALUES
      ('one','x','free','A','[]','initial','in_progress'), ('two','x','free','B','[]','initial','waiting')`);
    const bind = "UPDATE agents SET token_ids=ARRAY[current_setting('app.token_id')] WHERE agent_id='bound'";
    const remove = "DELETE FROM agents WHERE agent_id='bound'";
    const register = `INSERT INTO agents (agent_id,display_name,owned_by,topics,wake_mechanism,wake_config,active,token_ids)
      VALUES ('bound','A','Team','[]','poll','{}',true,ARRAY[current_setting('app.token_id')])`;
    await commit(bind, 409, second.token);
    await commit(register.replace("'bound'", "'other'").replace("current_setting('app.token_id')", "current_setting('app.token_id'),NULL"), 409);
    await commit("UPDATE agents SET token_ids=NULL WHERE agent_id='bound'", 409);
    await commit("UPDATE agents SET agent_id='other' WHERE agent_id='bound'", 409);
    await commit(remove + ';' + register, 409, second.token);
    await commit(register + ' ON CONFLICT (agent_id) DO UPDATE SET token_ids=excluded.token_ids', 409, second.token);
    await commit(register.replace("'bound'", "'other'").replace("current_setting('app.token_id')", "'other'"), 409);
    await commit('CREATE VIEW directory_view AS SELECT agent_id,token_ids FROM agents');
    await commit(bind.replace('agents', 'directory_view'), 409, second.token);
    await commit("UPDATE agents SET display_name='Updated' WHERE agent_id='bound'");
    await commit(remove + ';' + register, 200, admin.token);
    await commit(bind, 200, admin.token);
    const binding = await commit(bind.replace("current_setting('app.token_id')", "'" + first.id + "'"), 200, admin.token);
    await f.call(first.token, 'history', { action: 'revert', commit_id: binding.commit_id }, 409);
    await commit('DROP TABLE agents', 409);
    await commit('ALTER TABLE agents DROP COLUMN token_ids', 409);
    await commit('DROP TRIGGER binding_guard_1 ON agents', 403);
    await commit('DROP TRIGGER binding_guard_1 ON agents', 409, admin.token);
    const post = (id: string, author: string, kind = 'status') =>
      `INSERT INTO messages (message_id,thread_id,author_agent,kind,body,created_at,written_by,handoff_to)
       VALUES ('${id}','one','${author}','${kind}','text','2026-01-01','fake','new')`;
    await commit(post('a', 'bound'), 409, second.token);
    await commit(post('a', 'free'), 200, second.token);
    await commit(post('b', 'empty'), 200, second.token);
    const handoff = await commit(post('c', 'bound', 'handoff'));
    const inbox = () => query('SELECT thread_id,to_agent,last_message_by,latest_message_id FROM v_inbox ORDER BY thread_id');
    const waiting = { thread_id: 'two', to_agent: null, last_message_by: 'initial', latest_message_id: null };
    assert.deepEqual(await inbox(), [
      { thread_id: 'one', to_agent: 'new', last_message_by: 'bound', latest_message_id: 'c' }, waiting,
    ]);
    assert.deepEqual(await query("SELECT written_by = current_setting('ctx.actor') AS stamped, current_setting('ctx.actor_label') AS label FROM messages WHERE message_id='c'"),
      [{ stamped: true, label: 'First' }]);
    assert.deepEqual(await query("SELECT last_message_at = '2026-01-01' AS synced FROM threads WHERE thread_id='one'"), [{ synced: true }]);
    await f.call(first.token, 'history', { action: 'revert', commit_id: handoff.commit_id }, 403);
    await revert(handoff.commit_id);
    assert.deepEqual((await inbox())[0], { thread_id: 'one', to_agent: null, last_message_by: 'empty', latest_message_id: 'b' });
    await commit('ALTER TABLE threads RENAME TO other', 409);
    await commit('DROP TABLE messages', 409);
    await commit('ALTER TABLE messages DROP COLUMN written_by', 409);
    await commit("UPDATE messages SET written_by='fake' WHERE message_id='b'", 409);
    await commit("UPDATE messages SET author_agent='unknown' WHERE message_id='b'", 409);
    const removeMessage = "DELETE FROM messages WHERE message_id='b'";
    const editMessage = "UPDATE messages SET body='edited' WHERE message_id='b'";
    for (const sql of [removeMessage, editMessage]) {
      assert.match((await commit(sql, 409)).error, /append-only/);
      await commit(sql, 409, admin.token);
    }
    const deletion = await override(removeMessage);
    assert.equal((await inbox())[0].last_message_by, 'free');
    await revert(deletion.commit_id);
    assert.equal((await inbox())[0].last_message_by, 'empty');
    const update = await override(editMessage);
    assert.deepEqual(await query("SELECT body FROM messages WHERE message_id='b'"), [{ body: 'edited' }]);
    await revert(update.commit_id);
    assert.equal((await inbox())[0].last_message_by, 'empty');
    assert.deepEqual(await query("SELECT body FROM messages WHERE message_id='b'"), [{ body: 'text' }]);
    await commit('DROP TRIGGER message_latest ON messages', 403);
    const drop = await commit('DROP TRIGGER message_latest ON messages', 200, admin.token);
    await revert(drop.commit_id);
    await override("UPDATE messages SET thread_id='two' WHERE message_id='b'");
    assert.deepEqual((await inbox()).map((r: { last_message_by: string }) => r.last_message_by), ['free', 'empty']);
  } finally {
    await pg.close();
  }
});

test('documented board upgrade installs reversible triggers under the shared executor', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const a = f.api(await f.login());
    const { circle } = await a('/circles', 'POST', { name: 'Existing' }, 201);
    await pg.query('UPDATE circles SET shared_executor=true WHERE id=$1', [circle.id]);
    const { token } = await a('/tokens', 'POST',
      { label: 'Writer', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
    const commit = (sql: string) => f.call(token, 'commit', { sql, message: 'Board upgrade' });
    const prior = templates['message-board'].statements.slice(1)
      .filter(sql => !sql.startsWith('CREATE TRIGGER') && !sql.startsWith('CREATE VIEW v_waiting_on'))
      .map(sql => sql.replace(/    (token_ids|handoff_to|written_by) .*\n/g, '')
        .replace("status <> 'closed'", "status IN ('open', 'waiting_requester')"));
    await commit(prior.join(';'));
    const upgrade = readFileSync('README.md', 'utf8').split('### Upgrade an existing message-board circle')[1]
      .split('```sql').slice(1, 3).map(block => block.split('```')[0]);
    for (const sql of upgrade) await commit(sql);
    assert.deepEqual((await f.call(token, 'query', { sql: 'SELECT * FROM v_waiting_on' })).rows, []);
    const insert = "INSERT INTO messages (message_id,thread_id,author_agent,kind,body,written_by) VALUES ('m','t','unknown','status','text','fake')";
    await commit(insert);
    const { rows } = await f.call(token, 'query', { sql: "SELECT written_by=current_setting('ctx.actor') AS stamped FROM messages" });
    assert.deepEqual(rows, [{ stamped: true }]);
    const create = await commit("CREATE TRIGGER extra_stamp BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION sc_tpl_stamp_actor('written_by','author_agent','agents','agent_id','token_ids')");
    // Pre-021 commits recorded an insert-only definition even after the catalog upgrade.
    await pg.query("UPDATE commits SET schema_changes=replace(schema_changes::text,'before insert or update','before insert')::jsonb WHERE id=$1", [create.commit_id]);
    const undo = { action: 'revert', commit_id: create.commit_id };
    await f.call(token, 'history', undo, 403);
    const admin = await a('/tokens', 'POST',
      { label: 'Admin', scopes: ['read', 'write', 'admin'], allowed_circle_ids: [circle.id] }, 201);
    const removed = await f.call(admin.token, 'history', undo);
    await f.call(token, 'history', { action: 'revert', commit_id: removed.commit_id });
    await f.call(token, 'commit', { sql: 'DROP TRIGGER extra_stamp ON messages', message: 'Remove' }, 403);
    await f.call(admin.token, 'commit', { sql: 'DROP TRIGGER extra_stamp ON messages', message: 'Remove' });
    await f.call(token, 'commit', { sql: "UPDATE messages SET author_agent='fake'", message: 'Change' }, 409);
    const { rows: privileges } = await pg.query("SELECT has_function_privilege('shared_context_sql_exec','public.sc_tpl_stamp_actor()','EXECUTE') AS allowed");
    assert.deepEqual(privileges, [{ allowed: false }]);
  } finally {
    await pg.close();
  }
});

test('rollout stamps protect authorship immediately and a writer can replay an audited legacy edit', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const a = f.api(await f.login());
    const { circle } = await a('/circles', 'POST', { name: 'Rollout' }, 201);
    const { token } = await a('/tokens', 'POST',
      { label: 'Writer', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
    const commit = (sql: string, status = 200) => f.call(token, 'commit', { sql, message: 'Rollout' }, status);
    const revert = (commit_id: string) => f.call(token, 'history', { action: 'revert', commit_id });
    await commit(`CREATE TABLE directory (id text PRIMARY KEY, tokens text[]);
      CREATE TABLE posts (id text PRIMARY KEY, actor text, claim text);
      INSERT INTO posts VALUES ('a','original','first')`);
    const edit = await commit("UPDATE posts SET actor='changed',claim='second'");
    const { rows: [{ schema_name }] } = await pg.query<{ schema_name: string }>(
      'SELECT schema_name FROM circles WHERE id=$1', [circle.id]);
    // Simulate the old Worker installing a stamp after the migration finished.
    await pg.exec(`BEGIN; CREATE TRIGGER stamp BEFORE INSERT ON ${schema_name}.posts FOR EACH ROW
      EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','claim','directory','id','tokens')`);
    const definitions = async () => (await pg.query<{ definition: string }>(
      "SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgname IN ('stamp','binding_guard_1') ORDER BY tgname"
    )).rows.map(row => row.definition);
    const repaired = await definitions();
    assert.equal(repaired.length, 2);
    assert.match(repaired[0], /BEFORE INSERT OR DELETE OR UPDATE/);
    assert.match(repaired[1], /BEFORE INSERT OR UPDATE/);
    await pg.exec('COMMIT');
    await a('/circles/' + circle.id, 'PATCH', { allow_agent_ddl: false });
    await commit("INSERT INTO directory VALUES ('first',NULL)");
    await commit("UPDATE posts SET actor='fake'", 409);
    await commit("UPDATE posts SET claim='fake'", 409);
    await commit("UPDATE directory SET tokens=ARRAY['other']", 409);
    const restored = await revert(edit.commit_id);
    const read = async () => (await f.call(token, 'query', { sql: 'SELECT actor,claim FROM posts' })).rows;
    assert.deepEqual(await read(), [{ actor: 'original', claim: 'first' }]);
    await revert(restored.commit_id);
    assert.deepEqual(await read(), [{ actor: 'changed', claim: 'second' }]);
    await commit("UPDATE posts SET actor='fake'", 409);
    // A modern stamp with a missing guard needs only the companion.
    await pg.exec(`DROP TRIGGER binding_guard_1 ON ${schema_name}.directory`);
    await pg.exec(`CREATE TRIGGER unknown_stamp BEFORE INSERT ON ${schema_name}.posts FOR EACH ROW
      EXECUTE FUNCTION public.sc_tpl_stamp_actor('invalid')`);
    // Simulate an overlooked legacy stamp with a missing directory.
    await pg.exec(`ALTER EVENT TRIGGER sc_stamp_created DISABLE;
      CREATE TRIGGER stale BEFORE INSERT ON ${schema_name}.posts FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','claim','missing','id','tokens');
      ALTER EVENT TRIGGER sc_stamp_created ENABLE`);
    const staleEvents = async () => (await pg.query("SELECT tgtype FROM pg_trigger WHERE tgname='stale'")).rows;
    await f.call(token, 'commit', { sql: 'UPDATE directory SET id=id WHERE false', message: 'Preview', dry_run: true });
    assert.deepEqual(await staleEvents(), [{ tgtype: 7 }]);
    assert.equal((await definitions()).length, 1);
    const skipped = await commit('UPDATE directory SET id=id WHERE false');
    assert.equal(skipped.skipped, true);
    assert.deepEqual(await staleEvents(), [{ tgtype: 23 }]);
    assert.deepEqual(await definitions(), repaired);
    await commit("INSERT INTO directory VALUES ('second',NULL)");
    assert.deepEqual(await definitions(), repaired);
    await commit("DELETE FROM directory", 409);
  } finally {
    await pg.close();
  }
});

test('legacy directory dependencies are guarded before the next statement and on trash restore', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const a = f.api(await f.login());
    const { circle } = await a('/circles', 'POST', { name: 'Dependencies', allow_agent_ddl: true }, 201);
    const { token } = await a('/tokens', 'POST',
      { label: 'Writer', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
    const commit = (sql: string, status = 200, dry_run = false) =>
      f.call(token, 'commit', { sql, message: 'Dependencies', dry_run }, status);
    const { rows: [{ schema_name }] } = await pg.query<{ schema_name: string }>(
      'SELECT schema_name FROM circles WHERE id=$1', [circle.id]);
    await commit(`CREATE TABLE posts (id text PRIMARY KEY, actor text, claim text);
      INSERT INTO posts VALUES ('a','original','first');
      CREATE TABLE partial_dir (id text PRIMARY KEY);
      INSERT INTO partial_dir VALUES ('victim');
      CREATE TABLE archived_dir (id text PRIMARY KEY, tokens text[]);
      DROP TABLE archived_dir`);
    const [trash] = (await f.call(token, 'history', { action: 'trash' })).trash;
    await pg.exec(`ALTER EVENT TRIGGER sc_stamp_created DISABLE;
      CREATE TRIGGER stale BEFORE INSERT ON ${schema_name}.posts FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','claim','missing','id','tokens');
      ALTER EVENT TRIGGER sc_stamp_created ENABLE`);
    await commit("UPDATE posts SET claim='fake'", 409, true);
    assert.deepEqual((await pg.query("SELECT tgtype FROM pg_trigger WHERE tgname='stale'")).rows, [{ tgtype: 7 }]);
    await commit("UPDATE posts SET claim='fake'", 409);
    await pg.exec(`CREATE TRIGGER partial_stamp BEFORE INSERT ON ${schema_name}.posts FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','claim','partial_dir','id','tokens');
      CREATE TRIGGER archived_stamp BEFORE INSERT ON ${schema_name}.posts FOR EACH ROW
        EXECUTE FUNCTION public.sc_tpl_stamp_actor('actor','claim','archived_dir','id','tokens')`);
    const create = 'CREATE TABLE missing (id text PRIMARY KEY, tokens text[])';
    const foreign = create + "; INSERT INTO missing VALUES ('victim', ARRAY['other','another'])";
    await commit(foreign, 409, true);
    await commit(foreign, 409);
    await commit("ALTER TABLE partial_dir ADD COLUMN tokens text[]; UPDATE partial_dir SET tokens=ARRAY['other']", 409);
    const mixed = await commit("ALTER TABLE partial_dir ADD COLUMN tokens text[]; UPDATE posts SET id='b'");
    const undone = await f.call(token, 'history', { action: 'revert', commit_id: mixed.commit_id });
    assert.equal(undone.schema_not_reverted, true);
    await commit("UPDATE partial_dir SET tokens=ARRAY['other']", 409);
    await commit(create + "; INSERT INTO missing VALUES ('self', ARRAY[current_setting('app.token_id')])");
    await commit("UPDATE missing SET tokens=NULL", 409);
    await commit("CREATE TRIGGER arbitrary BEFORE INSERT OR UPDATE OR DELETE ON posts " +
      "FOR EACH ROW EXECUTE FUNCTION sc_tpl_guard_binding('id','actor')", 400);
    await a('/circles/' + circle.id + '/trash/' + trash.id + '/restore', 'POST', {});
    const { rows } = await pg.query(`SELECT tgname FROM pg_trigger
      WHERE tgrelid='${schema_name}.archived_dir'::regclass AND tgfoid='public.sc_tpl_guard_binding()'::regprocedure`);
    assert.equal(rows.length, 1);
  } finally {
    await pg.close();
  }
});

test('reverting a stamp installation removes only its unused companion and redo restores both', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const a = f.api(await f.login());
    const { circle } = await a('/circles', 'POST', { name: 'Directory' }, 201);
    const { token } = await a('/tokens', 'POST',
      { label: 'Admin', scopes: ['read', 'write', 'admin'], allowed_circle_ids: [circle.id] }, 201);
    const commit = (sql: string) => f.call(token, 'commit', { sql, message: 'Directory schema' });
    const revert = (commit_id: string) => f.call(token, 'history', { action: 'revert', commit_id });
    await commit('CREATE TABLE directory (id text PRIMARY KEY, tokens text[], actor text, claim text)');
    const installed = await commit(`CREATE TRIGGER binding_guard_1 BEFORE INSERT OR UPDATE ON directory
      FOR EACH ROW EXECUTE FUNCTION sc_tpl_stamp_actor('actor','claim','directory','id','tokens')`);
    const removed = await revert(installed.commit_id);
    const { rows } = await pg.query("SELECT tgname FROM pg_trigger WHERE tgname IN ('binding_guard_1','binding_guard_2')");
    assert.deepEqual(rows, []);
    await revert(removed.commit_id);
    await commit("INSERT INTO directory (id,claim) VALUES ('free','unknown')");
    await f.call(token, 'commit', { sql: "UPDATE directory SET actor='fake'", message: 'Change' }, 409);
    await f.call(token, 'commit', { sql: 'DROP TRIGGER binding_guard_2 ON directory', message: 'Remove' }, 409);
    const shared = await commit(`CREATE TRIGGER extra BEFORE INSERT OR UPDATE ON directory
      FOR EACH ROW EXECUTE FUNCTION sc_tpl_stamp_actor('actor','claim','directory','id','tokens')`);
    const drop = await commit('DROP TRIGGER binding_guard_1 ON directory');
    const guards = async () => (await pg.query("SELECT tgname FROM pg_trigger WHERE tgname='binding_guard_2'")).rows;
    assert.equal((await guards()).length, 1);
    const last = await revert(shared.commit_id);
    assert.deepEqual(await guards(), []);
    await revert(last.commit_id);
    assert.equal((await guards()).length, 1);
    await commit('DROP TRIGGER extra ON directory');
    assert.deepEqual(await guards(), []);
    await revert(drop.commit_id);
    assert.equal((await guards()).length, 1);
    await f.call(token, 'commit', { sql: 'DROP TRIGGER binding_guard_2 ON directory', message: 'Remove' }, 409);
  } finally {
    await pg.close();
  }
});
