import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { migrations, openPglite } from '../dev/pglite.ts';
import { appFixture, file, origin, setup } from './fixture.ts';
import { test } from './runner.ts';

test('012 preserves existing circles, scopes slug uniqueness and can be reapplied', async () => {
  const pg = await PGlite.create();
  const migration = '012_workspace_slugs_archive.sql';
  const apply = (name: string) => pg.exec('BEGIN;\n' + readFileSync('migrations/' + name, 'utf8') + '\nCOMMIT;');
  const insert = (workspace: string, schema: string) => pg.query(
    "INSERT INTO circles(slug,name,schema_name,role_name,workspace_id) SELECT 'general','General',$2,'role_'||$2,id FROM workspaces WHERE slug=$1",
    [workspace, schema],
  );
  try {
    for (const name of migrations.slice(0, migrations.indexOf(migration))) await apply(name);
    await pg.exec("INSERT INTO workspaces(slug,name) VALUES ('acme','Acme'),('beta','Beta')");
    await insert('acme', 'c_111111111111');
    const before = (await pg.query('SELECT id, schema_name FROM circles')).rows;
    await apply(migration);
    assert.deepEqual((await pg.query('SELECT id, schema_name FROM circles')).rows, before);
    await insert('beta', 'c_222222222222');
    await assert.rejects(insert('acme', 'c_333333333333'), { code: '23505' });
    await pg.exec("UPDATE circles SET archived_at=now() WHERE schema_name='c_111111111111'");
    await apply(migration);
    assert.equal((await pg.query('SELECT id FROM circles WHERE archived_at IS NOT NULL')).rows.length, 1);
  } finally {
    await pg.close();
  }
});

test('same-slug circles isolate data and archive protects writes while preserving explicit reads', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const owner = f.api(await f.login());
    const email = 'bob@example.test';
    const bob = f.api(await f.login(email));
    async function create(name: string) {
      const { workspace } = await owner('/workspaces', 'POST', { name }, 201);
      const { circle } = await owner('/workspaces/' + workspace.slug + '/circles', 'POST', { name: 'General', template: 'starter' }, 201);
      return circle;
    }
    const acme = await create('Acme');
    const beta = await create('Beta');
    const { circle: source } = await owner('/workspaces/acme/circles', 'POST', { name: 'Source', template: 'starter' }, 201);
    assert.equal((await pg.query('SELECT DISTINCT schema_name FROM circles WHERE id IN ($1,$2)', [acme.id, beta.id])).rows.length, 2);
    const { token } = await owner('/tokens', 'POST', { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [acme.id, beta.id, source.id] }, 201);
    const run = (name: string, args: object, status = 200) => f.call(token, name, args, status);
    const path = '/circles/' + encodeURIComponent('acme/general');
    const commit = (circle: string, sql: string, status = 200) => run('commit', { circle, sql, message: 'Update ledger' }, status);
    await commit('acme/general', 'CREATE TABLE ledger (id int PRIMARY KEY); INSERT INTO ledger VALUES (1)');
    await commit(beta.id, 'CREATE TABLE ledger (id int PRIMARY KEY); INSERT INTO ledger VALUES (2)');
    const query = (circle: string) => run('query', { circle, sql: 'SELECT id FROM ledger' });
    assert.deepEqual((await query('acme/general')).rows, [{ id: 1 }]);
    assert.deepEqual((await query('beta/general')).rows, [{ id: 2 }]);
    for (const error of [
      await owner('/circles/general/webhooks', 'GET', undefined, 400),
      await run('discover', { circle: 'general' }, 400),
    ]) {
      assert.match(JSON.stringify(error), /acme\/general.*beta\/general/);
    }
    await run('query', { circles: [acme.id, beta.id], sql: 'SELECT id FROM general.ledger' }, 400);

    await owner(path + '/members', 'POST', { email, role: 'editor' }, 201);
    await bob(path + '/archive', 'POST', undefined, 403);
    await owner(path + '/members/' + email, 'PATCH', { role: 'reader' });
    await bob(path + '/archive', 'POST', undefined, 403);
    await commit(source.id, 'CREATE TABLE ledger (id int PRIMARY KEY); INSERT INTO ledger VALUES (3)');
    const upload = await run('files', { action: 'request_upload', circle: acme.id, ...file });
    const { webhook } = await owner(path + '/webhooks', 'POST', { url: 'https://hooks.example.com/sc' }, 201);
    const publish = { action: 'create', source_circle: source.id, target_circle: acme.id, view_name: 'published', select_sql: 'SELECT id FROM ledger' };
    const { projection } = await run('projections', publish);
    // Creating the projection committed in both circles, so the webhook already fired once. Count only deliveries after archive.
    const before = f.deliveries.length;
    assert.equal(before, 1);
    assert.ok((await owner(path + '/archive', 'POST')).circle.archived_at);
    await bob(path + '/unarchive', 'POST', undefined, 403);
    const circleIds = ({ circles }: { circles: { id: string }[] }) => new Set(circles.map(({ id }) => id));
    assert.deepEqual(circleIds(await owner('/workspaces/acme/circles')), new Set([source.id]));
    assert.deepEqual(circleIds(await owner('/workspaces/acme/circles?include_archived=true')), new Set([acme.id, source.id]));
    assert.deepEqual(circleIds(await run('discover', {})), new Set([beta.id, source.id]));
    assert.deepEqual(circleIds(await run('discover', { include_archived: true })), new Set([acme.id, beta.id, source.id]));
    assert.deepEqual((await query(acme.id)).rows, [{ id: 1 }]);
    assert.deepEqual((await run('query', { circle: acme.id, sql: 'SELECT id FROM published' })).rows, [{ id: 3 }]);
    const archived = (error: { code: string }) => assert.equal(error.code, 'circle_archived');
    archived(await commit(acme.id, 'INSERT INTO ledger VALUES (3)', 409));
    archived(await run('files', { action: 'request_upload', circle: acme.id, ...file }, 409));
    archived(await owner(path + '/webhooks', 'POST', { url: 'https://hooks.example.com/sc' }, 409));
    archived(await run('projections', publish, 409));
    archived(await run('files', { action: 'finalize_upload', file_id: upload.file_id, register: {} }, 409));
    archived(await run('files', { action: 'delete', file_id: upload.file_id }, 409));
    archived(await owner(path + '/webhooks/' + webhook.id, 'DELETE', undefined, 409));
    archived(await owner('/projections/' + projection.id, 'DELETE', undefined, 409));
    assert.equal(f.deliveries.length, before);
    archived(await owner(path + '/members/' + email, 'PATCH', { role: 'editor' }, 409));

    await owner('/workspaces/acme/members/' + email, 'PATCH', { role: 'admin' });
    assert.equal((await bob(path + '/unarchive', 'POST')).circle.archived_at, null);
    await bob(path + '/archive', 'POST');
    await owner(path + '/unarchive', 'POST');
    await commit(acme.id, 'INSERT INTO ledger VALUES (3)');
    const { circle: summary } = await owner(path + '/summary');
    assert.equal(summary.commits_7d, 4); // includes the projection meta-commit
    assert.equal(summary.rows_written_7d, 2);
    assert.ok(summary.activity.table_writes_7d > 0);
    assert.ok(summary.activity.reads_7d > 0);
  } finally {
    await pg.close();
  }
});

test('public discovery explains working with other teams', async () => {
  const f = appFixture({ transaction: async () => { throw new Error('Discovery should be public'); } });
  for (const path of ['/llms.txt', '/agents-reference.md']) {
    const response = await f.request(path);
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const phrase of ['## Working with other teams', 'trust boundary', 'unit of sharing', 'workspace/slug', 'head_conflict', 'circle_archived', 'app.token_id', 'FOR UPDATE SKIP LOCKED', 'RETURNING *']) {
      assert.ok(text.includes(phrase), path + ' is missing ' + phrase);
    }
  }
});

test('human circle lists clip descriptions and empty lifecycle POSTs succeed', async () => {
  const f = await setup();
  const description = 'A'.repeat(300);
  await f.a('/circles/family', 'PATCH', { description });
  for (const path of ['/me', '/circles', '/workspaces/' + f.circle.workspace_slug + '/circles']) {
    const { circles } = await f.a(path);
    assert.equal(circles[0].description, description.slice(0, 200));
  }
  assert.equal((await f.a('/circles/family')).circle.description, description);
  for (const action of ['archive', 'unarchive']) {
    const response = await f.request('/api/circles/family/' + action, {
      method: 'POST', headers: { cookie: f.cookie, origin },
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(!!(await response.json()).circle.archived_at, action === 'archive');
  }
});
