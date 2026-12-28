import { circleNotFound } from '../src/model.ts';
import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { setup, file, json } from './fixture.ts';

test('token circle allowlist is enforced even when the same user belongs to both circles', async () => {
  const f = await setup();
  const work = (await f.a('/circles', 'POST', { name: 'Work', slug: 'work', template: 'starter' }, 201)).circle;
  assert.deepEqual(
    (await f.run('discover')).circles.map((circle: { slug: string }) => circle.slug),
    ['family'],
    'existing tokens must not expand to circles created later',
  );

  const both = await f.a(
    '/tokens',
    'POST',
    { label: 'Both', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id, work.id] },
    201,
  );
  const workCommit = await f.call(both.token, 'commit', {
    circle: 'work',
    message: 'Work secret',
    sql: "CREATE TABLE entries(id int primary key, body text); INSERT INTO entries VALUES(1,'work-secret')",
  });
  assert.ok(workCommit.commit_id);
  const upload = await f.call(both.token, 'files', {
    circle: 'work',
    action: 'request_upload',
    ...file,
  });
  const key = upload.upload_url.split('/put/')[1];
  f.objects.set(key, file.size_bytes);
  await f.call(both.token, 'files', {
    circle: 'work',
    action: 'finalize_upload',
    file_id: upload.file_id,
  });

  const { workspaces: [home] } = await f.a('/workspaces');
  const read = await f.a('/tokens', 'POST', { label: 'Read family', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const unscoped = [
    ['changes', 'changes', { circle: 'work', since_head: 0 }],
    ['create webhook', 'webhooks', { circle: 'work', action: 'create', url: 'https://hooks.example.test/' }],
    ['discover by slug', 'discover', { circle: 'work' }],
    ['discover by id', 'discover', { circle: work.id }],
    ['query rows', 'query', { circle: 'work', sql: 'SELECT * FROM entries' }],
    ['query across circles', 'query', {
      circles: ['family', 'work'],
      sql: 'SELECT * FROM family.entries',
    }],
    ['history log', 'history', { circle: 'work', action: 'log' }],
    ['history diff', 'history', { circle: 'work', action: 'diff', commit_id: workCommit.commit_id }],
    ['history blame', 'history', {
      circle: 'work',
      action: 'blame',
      table: 'entries',
      pk: { id: 1 },
    }],
    ['history revert', 'history', {
      circle: 'work',
      action: 'revert',
      commit_id: workCommit.commit_id,
    }],
    ['history trash', 'history', { circle: 'work', action: 'trash' }],
    ['purge history trash', 'history', { circle: 'work', action: 'purge_trash' }],
    ['mutate rows', 'commit', {
      circle: 'work',
      message: 'unauthorized',
      sql: "UPDATE entries SET body='changed'",
    }],
    ['download blob through explicit circle', 'files', {
      circle: 'work',
      action: 'get_download_url',
      file_id: upload.file_id,
    }],
    ['upload blob', 'files', { circle: 'work', action: 'request_upload', ...file }],
    ['list blobs', 'files', { circle: 'work', action: 'list' }],
    ['list webhooks', 'webhooks', { circle: 'work', action: 'list' }],
    ['list projections', 'projections', { circle: 'work', action: 'list' }],
    ['project from circle', 'projections', { action: 'create', source_circle: 'work', target_circle: 'family', view_name: 'published', select_sql: 'SELECT id FROM entries' }],
    ['project into circle', 'projections', { action: 'create', source_circle: 'family', target_circle: 'work', view_name: 'published', select_sql: 'SELECT id FROM entries' }],
    ['propose description', 'proposals', { circle: 'work', action: 'propose_description', description: 'Change it' }],
  ] as const;
  for (const [label, tool, args] of unscoped) {
    for (const key of ['work', work.id, home.slug + '/work']) {
      const input = JSON.parse(JSON.stringify(args, (_, value) => value === 'work' ? key : value));
      const failure = await f.call(read.token, tool, input, 403);
      assert.equal(failure.code, 'token_not_scoped', label);
      assert.match(failure.error, /not scoped to this circle.*Entire workspace under Agents in the web UI/, label);
      assert.equal(JSON.stringify(failure).includes('work-secret'), false, label);
    }
  }
  const blob = await f.run('files', { action: 'get_download_url', file_id: upload.file_id }, 404);
  assert.equal(blob.error, 'Not found or inaccessible');

  const missing = await f.run('discover', { circle: crypto.randomUUID() }, 404);
  assert.equal(missing.error, circleNotFound);

  const aliasAttack = await f.run(
    'query',
    { circle: 'family', sql: 'SELECT * FROM work.entries' },
    400,
  );
  assert.match(aliasAttack.error, /Cross-schema references/);
  const schema = String(
    (f.sql.prepare('SELECT schema_name FROM circles WHERE id=?').get(work.id) as { schema_name: string })
      .schema_name,
  );
  const physicalAttack = await f.run(
    'query',
    { circle: 'family', sql: 'SELECT * FROM ' + schema + '.entries' },
    400,
  );
  assert.match(physicalAttack.error, /Restricted SQL identifier|Cross-schema references/);

  const control = await f.call(both.token, 'query', {
    circle: 'work',
    sql: 'SELECT body FROM entries',
  });
  assert.deepEqual(control.rows, [{ body: 'work-secret' }]);
});

test('different users and their tokens cannot enumerate or mutate rows, revisions or blobs across circles', async () => {
  const f = await setup();
  await f.commit("CREATE TABLE entries(id int primary key, body text); INSERT INTO entries VALUES(1,'alice-secret')");
  const aliceUpload = await f.run('files', { action: 'request_upload', ...file });
  f.objects.set(aliceUpload.upload_url.split('/put/')[1], file.size_bytes);
  await f.run('files', { action: 'finalize_upload', file_id: aliceUpload.file_id });

  const bobApi = f.api(await f.login('bob@example.test'));
  const bobCircle = (await bobApi('/circles', 'POST', { name: 'Bob', slug: 'bob-circle', template: 'starter' }, 201)).circle;
  const bobToken = await bobApi(
    '/tokens',
    'POST',
    { label: 'Bob agent', scopes: ['read', 'write'], allowed_circle_ids: [bobCircle.id] },
    201,
  );
  await f.call(bobToken.token, 'commit', {
    circle: 'bob-circle',
    message: 'Bob secret',
    sql: "CREATE TABLE entries(id int primary key, body text); INSERT INTO entries VALUES(1,'bob-secret')",
  });

  const discovered = await f.call(bobToken.token, 'discover');
  assert.deepEqual(
    discovered.circles.map((circle: { slug: string }) => circle.slug),
    ['bob-circle'],
  );
  for (const [label, args] of [
    ['read Alice rows', { circle: 'family', sql: 'SELECT * FROM entries' }],
    ['join Alice rows', {
      circles: ['bob-circle', 'family'],
      sql: 'SELECT * FROM bob_circle.entries',
    }],
  ] as const) {
    const failure = await f.call(bobToken.token, 'query', args, 404);
    assert.equal(failure.error, circleNotFound, label);
  }
  const aliceBlob = await f.call(
    bobToken.token,
    'files',
    { action: 'get_download_url', file_id: aliceUpload.file_id },
    404,
  );
  assert.equal(aliceBlob.error, 'Not found or inaccessible');
  const aliceMutation = await f.call(
    bobToken.token,
    'commit',
    { circle: 'family', message: 'unauthorized', sql: 'DELETE FROM entries' },
    404,
  );
  assert.equal(aliceMutation.error, circleNotFound);

  const stillThere = await f.run('query', { sql: 'SELECT body FROM entries' });
  assert.deepEqual(stillThere.rows, [{ body: 'alice-secret' }]);

  await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role: 'reader' }, 201);
  const afterInvite = await f.call(bobToken.token, 'discover');
  assert.deepEqual(
    afterInvite.circles.map((circle: { slug: string }) => circle.slug),
    ['bob-circle'],
    'membership alone is insufficient: the token allowlist must also contain the circle',
  );
});

test('REST bearer circle routes distinguish an unscoped circle from an invisible or missing circle', async () => {
  const f = await setup();
  const bob = f.api(await f.login('bob@example.test'));
  const { circle: visible } = await f.a('/circles', 'POST', { name: 'Shared' }, 201);
  const { circle: invisible } = await f.a('/circles', 'POST', { name: 'Private' }, 201);
  for (const circle of [f.circle, visible]) {
    await f.a('/circles/' + circle.id + '/members', 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
  }
  const { token } = await bob('/tokens', 'POST', {
    label: 'Limited', allowed_circle_ids: [f.circle.id], scopes: ['read', 'write'],
  }, 201);
  for (const path of ['/api/projections', '/api/proposals']) {
    const denied = await json(await f.request(path, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}',
    }), 403);
    assert.equal(denied.code, 'use_mcp_or_token_route');
  }
  const resource = crypto.randomUUID();
  const { workspaces: [home] } = await f.a('/workspaces');
  for (const [circle, status] of [
    [visible.slug, 403], [visible.id, 403], [home.slug + '/' + visible.slug, 403],
    [invisible.id, 404], [crypto.randomUUID(), 404],
  ] as const) {
    const path = '/api/circles/' + encodeURIComponent(circle);
    const calls = [
      ['GET', '/api/discover?circle=' + circle],
      ['POST', path + '/query', { sql: 'SELECT 1 AS id' }],
      ['POST', path + '/commit', { sql: 'CREATE TABLE notes (id int PRIMARY KEY)', message: 'Add notes' }],
      ['GET', path + '/changes'],
      ['POST', '/api/changes', { circles: [f.circle.id, circle] }],
      ['GET', path + '/history/' + resource],
      ['GET', path + '/files'],
      ['GET', path + '/webhooks'],
      ['POST', path + '/webhooks', { url: 'https://hooks.example.test/' }],
      ['DELETE', path + '/webhooks/' + resource],
    ] as const;
    for (const [method, url, body] of calls) {
      const result = await json(await f.request(url, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }), status);
      if (status === 403) {
        assert.equal(result.code, 'token_not_scoped', url);
        assert.match(result.error, /not scoped to this circle.*Entire workspace under Agents in the web UI/, url);
      } else {
        assert.deepEqual(result, { error: circleNotFound }, url);
      }
    }
    for (const [tool, args] of [
      ['discover', { circle }],
      ['query', { circle, sql: 'SELECT 1' }],
      ['commit', { circle, sql: 'CREATE TABLE notes (id int PRIMARY KEY)', message: 'Add notes' }],
    ] as const) {
      const result = await f.call(token, tool, args, status);
      if (status === 403) assert.equal(result.code, 'token_not_scoped');
      else assert.deepEqual(result, { error: circleNotFound, status });
    }
  }
});

test('cross-workspace scope misses respect human memberships and ambiguous slugs reveal only reachable circles', async () => {
  const f = await setup();
  const { workspaces: [home] } = await f.a('/workspaces');
  const { token: workspaceToken } = await f.a('/tokens', 'POST', {
    label: 'Workspace', workspace_id: home.id, scopes: ['read'],
  }, 201);
  const { circle: later } = await f.a('/circles', 'POST', { name: 'Later' }, 201);
  assert.equal((await f.call(workspaceToken, 'discover', { circle: later.id })).circles[0].id, later.id);
  async function duplicate(slug: string) {
    await f.a('/workspaces', 'POST', { name: slug, slug }, 201);
    return (await f.a('/workspaces/' + slug + '/circles', 'POST', { name: 'Family' }, 201)).circle;
  }
  const other = await duplicate('other');
  await duplicate('third');
  const bob = f.api(await f.login('bob@example.test'));
  const { circle: privateCircle } = await bob('/circles', 'POST', { name: 'Private' }, 201);
  for (const token of [f.token.token, workspaceToken]) {
    const discover = (circle: string, status = 200) => f.call(token, 'discover', { circle }, status);
    assert.equal((await discover('family')).circles[0].id, f.circle.id);
    assert.equal((await discover('other/family', 403)).code, 'token_not_scoped');
    assert.equal((await discover(privateCircle.id, 404)).error, circleNotFound);
  }

  const { token: two } = await f.a('/tokens', 'POST', {
    label: 'Two circles', allowed_circle_ids: [f.circle.id, other.id], scopes: ['read'],
  }, 201);
  const ambiguous = await f.call(two, 'discover', { circle: 'family' }, 400);
  assert.match(ambiguous.error, /other\/family/);
  assert.doesNotMatch(ambiguous.error, /third\/family/);
  const { token: neither } = await f.a('/tokens', 'POST', {
    label: 'Later only', allowed_circle_ids: [later.id], scopes: ['read'],
  }, 201);
  assert.deepEqual(await f.call(neither, 'discover', { circle: 'family' }, 404), { error: circleNotFound, status: 404 });
});
