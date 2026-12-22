import { circleNotFound } from '../src/model.ts';
import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { setup, file } from './fixture.ts';

test('token circle allowlist is enforced even when the same user belongs to both circles', async () => {
  const f = await setup();
  const work = (await f.a('/circles', 'POST', { name: 'Work', slug: 'work', template: 'blank' }, 201)).circle;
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

  const inaccessible = [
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
    ['mutate rows', 'commit', {
      circle: 'work',
      message: 'unauthorized',
      sql: "UPDATE entries SET body='changed'",
    }],
    ['download blob', 'files', { action: 'get_download_url', file_id: upload.file_id }],
    ['download blob through explicit circle', 'files', {
      circle: 'work',
      action: 'get_download_url',
      file_id: upload.file_id,
    }],
    ['upload blob', 'files', { circle: 'work', action: 'request_upload', ...file }],
  ] as const;
  for (const [label, tool, args] of inaccessible) {
    const failure = await f.run(tool, args, 404);
    assert.equal(failure.error, label === 'download blob' ? 'Not found or inaccessible' : circleNotFound, label);
    assert.equal(failure.status, 404, label);
    assert.equal(JSON.stringify(failure).includes('work-secret'), false, label);
  }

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
  const bobCircle = (await bobApi('/circles', 'POST', { name: 'Bob', slug: 'bob-circle', template: 'blank' }, 201)).circle;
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
