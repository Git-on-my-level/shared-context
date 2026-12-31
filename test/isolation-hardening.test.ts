import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openPglite } from '../dev/pglite.ts';
import { issue } from '../src/auth.ts';
import { hash, random } from '../src/crypto.ts';
import { write } from '../src/engine.ts';
import { HeadCacheStorage, type HeadCacheStub } from '../src/head-cache.ts';
import { commit, tokenInput, webhookInput } from '../src/model.ts';
import { searchCircles } from '../src/search.ts';
import { catalogTrigger, firstKeyword, guardCommit, guardQuery, splitStatementTexts } from '../src/sql-guard.ts';
import { blockedWebhookIp, deliverWebhooks, webhookUrl } from '../src/webhooks.ts';
import { appFixture, file, json, setup, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

test('seeded supported SQL grammar preserves literals and normalizes idempotently', async () => {
  let seed = 0x3e521;
  function pick(items: string[]) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return items[Math.floor(seed / 2 ** 32 * items.length)];
  }
  for (let i = 0; i < 512; i++) {
    const gap = pick([' ', '\n', ' /* note */ ', ' -- note\r\n', '\t']);
    const literal = "'" + i + pick(["''s", ';', 'résumé', '/* note */', '$a$line$a$', '🌱']) + "'";
    const expr = pick([literal, 'lower(' + literal + ')', 'coalesce(' + literal + ", '')"]);
    const source = pick(['items', 'unnest($1::text[], $2::int[]) AS u(a,b)', 'jsonb_array_elements($1::jsonb) AS u(a)']);
    const sql = ['SELECT', expr, 'AS label FROM', source].join(gap);
    const normalized = guardQuery(sql);
    assert.ok(normalized.includes(literal));
    assert.equal(guardQuery(normalized), normalized);
    const update = ['UPDATE items SET label =', expr, 'WHERE id =', String(i)].join(gap);
    const [statement] = guardCommit(update);
    assert.equal(statement.table, 'items');
    assert.equal(statement.ddl, false);
    assert.deepEqual(guardCommit(statement.sql), [statement]);
    assert.deepEqual(splitStatementTexts(sql + ';' + update), [sql, update]);
  }
});

test('legacy feed handles nested comments, tagged literals and CR lines independently of execution', async () => {
  const first = '/* outer /* inner */ ; still a comment */ SELECT $a$one;$b$two;$b$$a$';
  const second = '-- next\rCREATE TABLE items (id int PRIMARY KEY)';
  assert.deepEqual(splitStatementTexts(first + ';' + second).map(firstKeyword), ['select', 'create']);
  for (const sql of [first, 'SELECT $a$value$a$', 'SELECT U&"label"', 'EXPLAIN (ANALYZE) SELECT 1']) {
    assert.throws(() => guardQuery(sql), { status: 400 });
  }
  const trigger = "CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON items FOR EACH ROW EXECUTE FUNCTION sc_tpl_protect('label')";
  assert.equal(catalogTrigger(trigger, 'items').kind, 'create_trigger');
  for (const sql of ['', '/* comment */', trigger + ';' + trigger, 'DROP TRIGGER guard ON items'])
    assert.throws(() => catalogTrigger(sql, 'items'), { status: 409 });
  assert.throws(() => catalogTrigger(trigger, 'different'), { status: 409 });
});

test('expect_rows accepts zero bounds and rejects incomplete or unsafe counts', async () => {
  const valid = (expect_rows: unknown) => commit.safeParse({
    message: 'Update', statements: [{ sql: 'UPDATE items SET n=1', expect_rows }],
  }).success;
  for (const count of [0, { min: 0 }, { max: 0 }, { min: 2, max: 2 }]) assert.ok(valid(count));
  for (const count of [-1, 0.5, '0', Number.MAX_SAFE_INTEGER + 1, null, {}, { min: 1, max: 0 }, { min: 1, extra: 0 }])
    assert.equal(valid(count), false);
});

test('rotation rechecks the idle deadline at replacement, rolls back on expiry and preserves write restrictions', async () => {
  const f = await setup();
  const client_id = crypto.randomUUID();
  const refresh_token = 'scr_' + random();
  const digest = await hash(refresh_token);
  const deadline = Date.now() + 86400000;
  const issued = await f.db.transaction(async db => {
    await db.register({ id: client_id, name: 'Local', redirect_uris: ['https://client.example.com/callback'] });
    return issue(db, { user: f.user }, tokenInput.parse({
      label: 'Local', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id], write_circle_ids: [],
    }), { client_id, hash: digest, expires_at: new Date(deadline).toISOString() });
  });
  const rotate = (value: string) => f.request('/oauth/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token: value }),
  });
  // Advance only this fixture's database clock, between the lock and the UPDATE.
  let reads = 0;
  f.sql.function('clock_timestamp', () => new Date(++reads === 1 ? deadline - 1 : deadline).toISOString());
  assert.equal((await json(await rotate(refresh_token), 400)).error, 'invalid_grant');
  assert.equal(f.sql.prepare('SELECT refresh_token_hash FROM agent_tokens WHERE id=?').get(issued.id)?.refresh_token_hash, digest);
  f.sql.function('clock_timestamp', () => new Date().toISOString());
  const outcomes = await Promise.all([rotate(refresh_token), rotate(refresh_token)]);
  assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 400]);
  const next = await json(outcomes.find(r => r.ok)!);
  assert.deepEqual((await f.call(next.access_token, 'discover')).caller.write_circle_ids, []);
  await f.a('/tokens/' + issued.id, 'DELETE');
  assert.equal((await json(await rotate(next.refresh_token), 400)).error, 'invalid_grant');
});

test('empty circle write grant keeps reads and subscriptions, null restores writes, cookie requests require Origin', async () => {
  const f = await setup();
  const [workspace] = (await f.a('/workspaces')).workspaces;
  const { workspace: other } = await f.a('/workspaces', 'POST', { name: 'Other' }, 201);
  const { circle } = await f.a('/workspaces/' + other.slug + '/circles', 'POST', { name: 'Separate' }, 201);
  const grant = { label: 'Scoped', workspace_id: workspace.id, scopes: ['read', 'write'] };
  for (const id of [circle.id, 'invalid', crypto.randomUUID()])
    await f.a('/tokens', 'POST', { ...grant, write_circle_ids: [id] }, 400);
  const t = await f.a('/tokens', 'POST', { ...grant, write_circle_ids: [] }, 201);
  const headers = { authorization: 'Bearer ' + t.token, 'content-type': 'application/json' };
  const post = (route: string, body: object, status = 200) => f.request('/api/circles/family/' + route, {
    method: 'POST', headers, body: JSON.stringify(body),
  }).then(r => json(r, status));
  assert.deepEqual((await json(await f.request('/api/me', { headers }))).token.write_circle_ids, []);
  const query = { sql: 'SELECT 1 AS n' };
  assert.deepEqual((await post('query', query)).rows, [{ n: 1 }]);
  assert.deepEqual((await f.call(t.token, 'query', query)).rows, [{ n: 1 }]);
  await json(await f.request('/api/circles/family/query', {
    method: 'POST', headers: { ...headers, cookie: f.cookie }, body: JSON.stringify(query),
  }), 403);
  const change = { message: 'Add example', sql: 'CREATE TABLE entries(id int PRIMARY KEY)' };
  await assert.rejects(f.db.transaction(async db => {
    const p = { user: f.user, agent: t };
    const member = (await db.memberships(p)).find(c => c.id === f.circle.id)!;
    return write(db.query, member, p, change);
  }), { status: 403 });
  await f.call(t.token, 'commit', change, 403);
  await post('commit', change, 403);
  await post('files', file, 403);
  await f.call(t.token, 'files', { ...file, action: 'request_upload' }, 403);
  const commit_id = crypto.randomUUID();
  await post('history/redact', { commit_id }, 403);
  for (const action of ['redact', 'revert', 'purge_trash'])
    await f.call(t.token, 'history', { action, commit_id }, 403);
  await f.call(t.token, 'proposals', { action: 'propose_description', circle: 'family', description: 'Update' }, 403);
  const { webhook } = await post('webhooks', { url: 'https://receiver.example.com/feed' }, 201);
  assert.equal((await f.call(t.token, 'webhooks', { action: 'list' })).webhooks[0].id, webhook.id);
  await f.a('/tokens/' + t.id, 'PATCH', { write_circle_ids: null });
  await post('commit', change);
  await f.a('/circles/family/archive', 'POST');
  await post('query', query);
  await post('commit', change, 409);
});

test('history, constraints and search retain circle and column boundaries through rename, trash and restore', async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    const undo = (commit_id: string, status = 200) => f.run('history', { action: 'revert', commit_id }, status);
    const inserted = await f.commit(`CREATE TABLE entries(id int PRIMARY KEY, label text, note text);
      INSERT INTO entries VALUES(1,'needle','private-text'),(2,'second','other')`);
    await f.commit(`ALTER TABLE entries ADD CONSTRAINT positive CHECK (id>0) NOT VALID;
      ALTER TABLE entries VALIDATE CONSTRAINT positive;
      ALTER TABLE entries ALTER COLUMN label SET NOT NULL`);
    const dropped = await f.commit('ALTER TABLE entries DROP CONSTRAINT positive');
    await undo(dropped.commit_id);
    await f.commit("INSERT INTO entries VALUES(0,'zero',null)", 'Check restored constraint', 409);
    const edited = await f.commit("UPDATE entries SET label='needle-edited' WHERE id=1");
    await f.commit('ALTER TABLE entries RENAME COLUMN id TO k; ALTER TABLE entries RENAME TO records');
    const trash = await f.commit('ALTER TABLE records DROP COLUMN note');
    await undo(edited.commit_id);
    const { circle } = await f.a('/circles', 'POST', { name: 'Separate' }, 201);
    const other = await f.a('/tokens', 'POST', { label: 'Separate', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] }, 201);
    await f.call(other.token, 'commit', { message: 'Seed separate',
      sql: "CREATE TABLE excluded_records (id int PRIMARY KEY, label text); INSERT INTO excluded_records VALUES (1,'needle-extra')" });
    const results = [
      await f.run('search', { query: 'needle' }),
      await json(await f.request('/api/search', { method: 'POST', body: JSON.stringify({ query: 'needle' }),
        headers: { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' } })),
      // Pass the complete membership list to exercise the search boundary itself.
      await database.transaction(async db => {
        const p = { user: f.user, agent: f.token };
        return searchCircles(db, p, await db.memberships(p), 'needle');
      }),
    ];
    for (const result of results) {
      assert.deepEqual(result.searched_circles, [f.circle.workspace_slug + '/family']);
      assert.deepEqual(result.matches.map((m: { row: object }) => m.row), [{ k: 1, label: 'needle' }]);
      assert.doesNotMatch(JSON.stringify(result), /separate|excluded_records|needle-extra|private-text|__sc_trash_/i);
    }
    assert.deepEqual((await f.run('search', { query: 'private-text' })).matches, []);
    await undo(trash.commit_id);
    assert.deepEqual((await f.run('query', { sql: 'SELECT note FROM records WHERE k=1' })).rows, [{ note: 'private-text' }]);
    const erased = await f.run('history', { action: 'redact', table: 'records', pk: 1, redact_pk: true });
    assert.ok(erased.changes >= 2);
    assert.equal((await undo(inserted.commit_id, 409)).code, 'history_redacted');
    const diff = await f.run('history', { action: 'diff', commit_id: inserted.commit_id });
    assert.deepEqual(diff.changes[0].pk, { $redacted: true });
    assert.equal(diff.changes[0].after_diff, null);
    assert.equal(diff.changes[1].after_diff.note, 'other');
    await f.commit("CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON records FOR EACH ROW EXECUTE FUNCTION sc_tpl_protect('label')");
    await f.commit("UPDATE records SET note='allowed' WHERE k=2");
    await f.commit("UPDATE records SET label='changed' WHERE k=2", 'Protected column', 409);
    await f.commit('DROP TRIGGER guard ON records', 'Owner token without admin scope', 403);
  } finally {
    await pg.close();
  }
});

test('projection publication uses live source membership and target write grant', async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit('CREATE TABLE records (id int PRIMARY KEY)');
    const { circle } = await f.a('/circles', 'POST', { name: 'Target' }, 201);
    const email = 'bob@example.test';
    const bob = f.api(await f.login(email));
    for (const slug of ['family', 'target'])
      await f.a('/circles/' + slug + '/members', 'POST', { email, role: 'editor' }, 201);
    const token = await bob('/tokens', 'POST', { label: 'Publish', scopes: ['read', 'write'],
      allowed_circle_ids: [f.circle.id, circle.id], write_circle_ids: [circle.id] }, 201);
    const publish = (view_name: string, status: number) => f.call(token.token, 'projections', {
      action: 'create', source_circle: 'family', target_circle: 'target', view_name, select_sql: 'SELECT id FROM records',
    }, status);
    await publish('shared_records', 200);
    await f.a('/circles/family/members/' + email, 'PATCH', { role: 'reader' });
    await publish('another', 403);
    await bob('/tokens/' + token.id, 'DELETE');
    await publish('another', 401);
    assert.deepEqual((await pg.query('SELECT view_name FROM circle_projections')).rows, [{ view_name: 'shared_records' }]);
  } finally {
    await pg.close();
  }
});

test('webhook validation keeps only public destinations and exact scalar alternatives', async () => {
  const url = 'https://receiver.example.com/events';
  assert.equal(webhookUrl('https://Receiver.example.com.:443/events#fragment'), url);
  for (const target of ['http://receiver.example.com', 'https://receiver..example.com', 'https://' + 'a'.repeat(64) + '.com',
    'https://localhost', 'https://169.254.169.254', 'https://[fe80::1]', 'https://[::ffff:127.0.0.1]'])
    assert.throws(() => webhookUrl(target), { status: 400 });
  assert.equal(blockedWebhookIp('2606:4700:4700::1111'), false);
  assert.equal(blockedWebhookIp('2606:4700:4700:0::0:0:0:1111'), true);
  for (const row_match of [{ label: null }, { label: [] }, { label: { nested: 1 } }, { label: [[1]] },
    JSON.parse('{"__proto__":1,"id":2}'), { constructor: { nested: true } }])
    assert.equal(webhookInput.safeParse({ url, row_match }).success, false);
  const filter = { constructor: ['one', 1, true], id: 1 };
  assert.deepEqual(webhookInput.parse({ url, row_match: filter }).row_match, filter);
});

test('delivery redacts legacy metadata, signs only metadata and never follows redirects', async () => {
  const f = await setup();
  const row = await f.commit("CREATE TABLE records(id int PRIMARY KEY, label text); INSERT INTO records VALUES(1,'row-value')");
  const url = 'https://receiver.example.com/feed';
  await f.run('webhooks', { action: 'create', url, ignore_self: false });
  const legacy = 'ghp_' + 'A'.repeat(30);
  f.sql.prepare('UPDATE commits SET message=?,author_agent_label=?,tables_touched=? WHERE id=?')
    .run(legacy, legacy, JSON.stringify(['records', legacy]), row.commit_id);
  const calls: RequestInit[] = [];
  await deliverWebhooks(f.db, f.env.SESSION_SECRET, async (_, init) => {
    calls.push(init);
    return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example.com/' } });
  }, [{ user_id: f.user.id, token_id: f.token.id, circle_id: f.circle.id, commit_id: row.commit_id }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, 'manual');
  const body = JSON.parse(String(calls[0].body));
  assert.deepEqual(Object.keys(body).sort(), ['agent', 'at', 'circle', 'circle_id', 'commit_id', 'event', 'head', 'summary', 'tables_touched']);
  assert.equal(body.agent, '[redacted]');
  assert.equal(body.summary, '[redacted]');
  assert.deepEqual(body.tables_touched, ['records', '[redacted]']);
  assert.doesNotMatch(JSON.stringify(body), /ghp_|row-value/);
});

test('row matching on partial updates uses the live row, typed alternatives and metadata-only overflow hints', async () => {
  const { database, pg } = await openPglite();
  try {
    const f = await setupAgent(appFixture(database));
    await f.commit(`CREATE TABLE records(id int PRIMARY KEY, constructor text, n int);
      INSERT INTO records VALUES(1,'eligible',0),(2,'other',0)`);
    await f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/feed',
      ignore_self: false, tables_filter: ['records'], row_match: { constructor: 'eligible', n: [1, 2] } });
    await f.commit('UPDATE records SET n=1 WHERE id=2');
    assert.equal(f.deliveries.length, 0);
    await f.commit('UPDATE records SET n=1 WHERE id=1');
    assert.equal(f.deliveries.length, 1);
    const result = await f.commit("INSERT INTO records SELECT i,'other',0 FROM generate_series(3,503) i");
    assert.equal(result.truncated, true);
    assert.equal(f.deliveries.length, 2);
    for (const event of f.deliveries) assert.doesNotMatch(event.body, /constructor|eligible|row_match|after_diff|before_diff/);
  } finally {
    await pg.close();
  }
});

test('invalid feed options and missing authorization never allocate long poll waiters', async () => {
  const f = await setup();
  let waits = 0;
  const stub: Partial<HeadCacheStub> = {
    getAuth: async () => ({ hit: false, generation: 0 }),
    primeAuth: async () => ({ primed: true, generation: 1 }),
    getCircleHead: async () => ({ known: false, generation: 0, head: null, head_commit_id: null,
      table_heads_valid_from: null, table_heads: {} }),
    primeCircleHead: async () => ({ primed: true, generation: 1 }),
    waitForHead: async () => { waits++; },
  };
  f.env.HEAD_CACHE = { getByName: () => stub as HeadCacheStub };
  const route = '/api/circles/family/changes?since_head=1&wait_seconds=';
  const headers = { authorization: 'Bearer ' + f.token.token };
  for (const args of ['-1', '26', '1.25', 'Infinity', '25&limit=101', '25&tables=' + 'x'.repeat(64)])
    await json(await f.request(route + args, { headers }), 400);
  await json(await f.request(route + '25'), 401);
  assert.equal(waits, 0);
  await json(await f.request(route + '25', { headers }));
  assert.equal(waits, 1);
});

test('head cache wakes independent cursors on progress or invalidation and releases timed-out waits', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const cache = new HeadCacheStorage({
      exec<T>(sql: string, ...params: (string | number | null)[]) {
        const rows = db.prepare(sql).all(...params);
        return { toArray: () => rows as T[] };
      },
    }, fn => fn());
    cache.primeCircleHead({ expectedGeneration: 0, head: 1, head_commit_id: 'one' });
    const done: number[] = [];
    const first = cache.waitForHead(1, 25).then(() => done.push(1));
    const second = cache.waitForHead(2, 25).then(() => done.push(2));
    cache.bumpCircleHead({ head: 2, head_commit_id: 'two', tables_touched: [] });
    await first;
    assert.deepEqual(done, [1]);
    cache.invalidateCircleHead();
    await second;
    assert.deepEqual(done, [1, 2]);
    cache.primeCircleHead({ expectedGeneration: cache.getCircleHead().generation, head: 2, head_commit_id: 'two' });
    await cache.waitForHead(2, 0.005);
    await cache.waitForHead(2, 0);
    await cache.waitForHead(2, Number.NaN);
    assert.equal(cache.getCircleHead().head, 2);
  } finally {
    db.close();
  }
});
