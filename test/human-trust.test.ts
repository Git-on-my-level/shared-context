import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, file } from './fixture.ts';
import { test } from './runner.ts';

async function setup() {
  const { pg, database } = await openPglite();
  const f = appFixture(database);
  const owner = f.api(await f.login());
  const { workspace } = await owner('/workspaces', 'POST', { name: 'Acme', slug: 'acme' }, 201);
  const { circle } = await owner('/workspaces/acme/circles', 'POST', { name: 'General', template: 'starter' }, 201);
  const person = async (name: string, role: string) => {
    const api = f.api(await f.login(name + '@example.test'));
    await owner('/workspaces/acme/members', 'POST', { email: name + '@example.test' }, 201);
    await owner('/circles/general/members', 'POST', { email: name + '@example.test', role }, 201);
    return api;
  };
  const mint = async (api = owner, scopes = ['read', 'write']) =>
    (await api('/tokens', 'POST', { label: 'Agent', scopes, workspace_id: workspace.id }, 201)).token as string;
  const token = await mint();
  const commit = async (sql: string, by = token) => (await f.call(by, 'commit', { circle: 'general', message: 'Change', sql })).commit_id as string;
  const rows = async (sql: string) => (await f.call(token, 'query', { circle: 'general', sql })).rows;
  return { ...f, pg, owner, circle, person, mint, token, commit, rows };
}

test('people revert a commit from the browser with their own permissions', async () => {
  const f = await setup();
  try {
    await f.commit('CREATE TABLE notes (id int PRIMARY KEY, body text)');
    const added = await f.commit("INSERT INTO notes VALUES (1,'a'),(2,'b')");
    const path = (id: string) => '/circles/general/history/' + id + '/revert';
    const [editor, reader] = [await f.person('ed', 'editor'), await f.person('ro', 'reader')];
    await reader(path(added), 'POST', {}, 403);
    await editor(path(added), 'POST', {}, 403);
    await f.api(await f.login('eve@example.test'))('/circles/' + f.circle.id + '/history/' + added + '/revert', 'POST', {}, 404);
    await f.owner('/circles/general/history/not-an-id/revert', 'POST', {}, 400);
    await f.owner(path(crypto.randomUUID()), 'POST', {}, 404);
    // The route is for people. A bearer token reverts through the history tool.
    const bearer = await f.request('/api' + path(added), { method: 'POST', headers: { authorization: 'Bearer ' + f.token, 'content-type': 'application/json' }, body: '{}' });
    assert.ok([401, 403].includes(bearer.status), String(bearer.status));
    assert.equal((await f.rows('SELECT id FROM notes')).length, 2);

    await f.owner('/circles/general/webhooks', 'POST', { url: 'https://receiver.example.com/x', ignore_self: false }, 201);
    f.deliveries.length = 0;
    const done = await f.owner(path(added), 'POST', {});
    assert.equal(done.ok, true);
    assert.deepEqual(await f.rows('SELECT id FROM notes'), []);
    // The radar counts a person's revert as a write: one create, one insert, one revert.
    const { rows: [activity] } = await f.pg.query<{ writes: number }>("SELECT sum(writes)::int AS writes FROM table_activity_daily WHERE table_name='notes'");
    assert.equal(activity.writes, 3);
    assert.equal(f.deliveries.length, 1);
    const { commit } = await f.owner('/circles/general/history/' + done.commit_id);
    assert.equal(commit.reverts_commit_id, added);
    assert.equal(commit.author_agent_label, null);

    // Editors undo what they or their agents did, and nothing newer is overwritten.
    const own = await f.commit("INSERT INTO notes VALUES (3,'mine')", await f.mint(editor));
    await editor('/circles/general/history/' + own + '/revert', 'POST', {});
    const first = await f.commit("INSERT INTO notes VALUES (4,'one')");
    await f.commit("UPDATE notes SET body='two' WHERE id=4");
    await f.owner(path(first), 'POST', {}, 409);
    assert.deepEqual(await f.rows('SELECT id,body FROM notes'), [{ id: 4, body: 'two' }]);
  } finally { await f.pg.close(); }
});

test('a revert that later rows depend on is a clear conflict', async () => {
  const f = await setup();
  try {
    await f.commit('CREATE TABLE parents (id int PRIMARY KEY); CREATE TABLE kids (id int PRIMARY KEY, parent int REFERENCES parents(id))');
    const parent = await f.commit('INSERT INTO parents VALUES (1)');
    await f.commit('INSERT INTO kids VALUES (1,1)');
    const refused = await f.owner('/circles/general/history/' + parent + '/revert', 'POST', {}, 409);
    assert.equal(refused.code, 'revert_conflict');
    assert.equal((await f.rows('SELECT id FROM parents')).length, 1);
  } finally { await f.pg.close(); }
});

test('readers download a stored file through a short-lived link', async () => {
  const f = await setup();
  try {
    const upload = await f.call(f.token, 'files', { action: 'request_upload', circle: 'general', ...file });
    const at = '/circles/general/files/' + upload.file_id + '/download';
    await f.owner(at, 'GET', undefined, 409);
    const { rows: [stored] } = await f.pg.query<{ s3_key: string }>('SELECT s3_key FROM files WHERE id=$1', [upload.file_id]);
    f.objects.set(stored.s3_key, file.size_bytes);
    await f.call(f.token, 'files', { action: 'finalize_upload', circle: 'general', file_id: upload.file_id });
    const reader = await f.person('ro', 'reader');
    const link = await reader(at);
    assert.deepEqual(link, { file_id: upload.file_id, ...file, download_url: 'https://storage.test/get/' + stored.s3_key, expires_in: link.expires_in });
    assert.ok(link.expires_in > 0 && link.expires_in <= 3600);
    await f.api(await f.login('eve@example.test'))('/circles/' + f.circle.id + '/files/' + upload.file_id + '/download', 'GET', undefined, 404);
    await f.owner('/circles/general/files/' + crypto.randomUUID() + '/download', 'GET', undefined, 404);
    // A file id from another circle does not resolve here.
    await f.owner('/workspaces/acme/circles', 'POST', { name: 'Other' }, 201);
    await f.owner('/circles/other/files/' + upload.file_id + '/download', 'GET', undefined, 404);
    await f.pg.query("UPDATE files SET status='deleted' WHERE id=$1", [upload.file_id]);
    await f.owner(at, 'GET', undefined, 404);
  } finally { await f.pg.close(); }
});
