import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { file, json, setup } from './fixture.ts';

test('a single identity reads the workspace and writes only selected circles across MCP and REST', async () => {
  const f = await setup();
  const [w] = (await f.a('/workspaces')).workspaces;
  const { circle: other } = await f.a('/circles', 'POST', { name: 'Other' }, 201);
  const grant = { label: 'Writer', scopes: ['read', 'write'], workspace_id: w.id, write_circle_ids: [f.circle.id] };
  await f.a('/tokens', 'POST', { ...grant, scopes: ['read'] }, 400);
  await f.a('/bootstrap-tokens', 'POST', { ...grant, write_circle_ids: [crypto.randomUUID()] }, 400);
  await f.a('/tokens', 'POST', { ...grant, workspace_id: null, allowed_circle_ids: [other.id] }, 400);
  const code = await f.a('/bootstrap-tokens', 'POST', grant, 201);
  const t = await json(await f.request('/api/tokens/exchange', {
    method: 'POST', headers: { authorization: 'Bearer ' + code.bootstrap_token },
  }));
  const headers = { authorization: 'Bearer ' + t.token, 'content-type': 'application/json' };
  assert.deepEqual(t.write_circle_ids, grant.write_circle_ids);
  assert.deepEqual((await json(await f.request('/api/me', { headers }))).token.write_circle_ids, grant.write_circle_ids);
  const discover = await f.call(t.token, 'discover');
  assert.deepEqual(discover.caller.write_circle_ids, grant.write_circle_ids);
  assert.deepEqual(discover.circles.map((c: { permissions: { write: boolean } }) => c.permissions.write), [true, false]);
  const write = { message: 'test', sql: 'CREATE TABLE sample(id int PRIMARY KEY)' };
  await f.call(t.token, 'commit', { ...write, circle: 'family' });
  await f.call(t.token, 'query', { circle: 'other', sql: 'SELECT 1' });
  await f.call(t.token, 'commit', { ...write, circle: 'other' }, 403);
  for (const [route, body] of [['commit', write], ['files', file]])
    await json(await f.request('/api/circles/other/' + route, { method: 'POST', headers, body: JSON.stringify(body) }), 403);
  for (const action of ['revert', 'redact', 'purge_trash'])
    await f.call(t.token, 'history', { action, circle: 'other', commit_id: crypto.randomUUID() }, 403);
  await f.call(t.token, 'proposals', { action: 'propose_description', circle: 'other', description: 'new' }, 403);
  await f.call(t.token, 'projections', { action: 'create', source_circle: 'family', target_circle: 'other',
    view_name: 'shared', select_sql: 'SELECT 1 AS id' }, 403);
  const path = '/tokens/' + t.token_id;
  await f.a(path, 'PATCH', { write_circle_ids: [crypto.randomUUID()] }, 400);
  const narrowed = await f.a(path, 'PATCH', { allowed_circle_ids: [other.id] });
  assert.deepEqual(narrowed.token.write_circle_ids, []);
  const expanded = await f.a(path, 'PATCH', { workspace_id: w.id });
  assert.deepEqual(expanded.token.write_circle_ids, []);
  await f.a(path, 'PATCH', { write_circle_ids: [] });
  await f.call(t.token, 'files', { circle: 'family', action: 'request_upload', ...file }, 403);
  await f.a(path, 'PATCH', { write_circle_ids: null });
  await f.call(t.token, 'commit', { ...write, circle: 'other' });
});

test('membership loss prunes explicit writes on workspace, circle and pending grants without widening', async () => {
  const f = await setup();
  const [w] = (await f.a('/workspaces')).workspaces;
  const { circle: other } = await f.a('/circles', 'POST', { name: 'Other' }, 201);
  const email = 'bob@example.test';
  const bob = f.api(await f.login(email));
  for (const circle of [f.circle, other])
    await f.a('/circles/' + circle.slug + '/members', 'POST', { email, role: 'editor' }, 201);
  const grant = { label: 'Writer', scopes: ['read', 'write'], write_circle_ids: [other.id] };
  const workspace = { ...grant, workspace_id: w.id };
  const t = await bob('/tokens', 'POST', workspace, 201);
  const both = await bob('/tokens', 'POST', { ...grant, allowed_circle_ids: [other.id, f.circle.id] }, 201);
  const code = await bob('/bootstrap-tokens', 'POST', workspace, 201);
  await f.a('/circles/other/members/' + email, 'DELETE');
  await f.a('/circles/other/members', 'POST', { email, role: 'editor' }, 201);
  const minted = await json(await f.request('/api/tokens/exchange', {
    method: 'POST', headers: { authorization: 'Bearer ' + code.bootstrap_token },
  }));
  for (const token of [t, both, minted]) {
    const discover = await f.call(token.token, 'discover');
    assert.deepEqual(discover.caller.write_circle_ids, []);
    assert.ok(discover.circles.every((c: { permissions: { write: boolean } }) => !c.permissions.write));
  }
});

test('audit is workspace-admin only, bounded, attributable and transactional', async () => {
  const f = await setup();
  const [w] = (await f.a('/workspaces')).workspaces;
  const path = '/workspaces/' + w.slug;
  const log = path + '/audit-log';
  const scope = { scopes: ['read', 'write', 'admin'], label: 'Operator', write_circle_ids: [] };
  const admin = await f.a('/tokens', 'POST', { ...scope, workspace_id: w.id }, 201);
  const limited = await f.a('/tokens', 'POST', { ...scope, allowed_circle_ids: [f.circle.id] }, 201);
  const audit = (token: string, status: number) =>
    f.request('/api' + log, { headers: { authorization: 'Bearer ' + token } }).then(r => json(r, status));
  await audit(f.token.token, 403);
  await audit(limited.token, 403);
  const other = (await f.a('/workspaces', 'POST', { name: 'Second' }, 201)).workspace;
  const wrong = await f.a('/tokens', 'POST', { ...scope, workspace_id: other.id }, 201);
  await audit(wrong.token, 403);
  await f.a(log + '?limit=201', 'GET', undefined, 400);
  await f.a(log + '?offset=-1', 'GET', undefined, 400);
  const email = 'bob@example.test';
  const bob = f.api(await f.login(email));
  await f.a(path + '/members', 'POST', { email, role: 'member' }, 201);
  await bob(log, 'GET', undefined, 403);
  await f.a(path + '/members/' + email, 'PATCH', { role: 'admin' });
  await bob(log);
  await f.a(path + '/members/' + email, 'DELETE');
  await f.call(admin.token, 'admin', { action: 'set_circle_ddl', circle: f.circle.id, allow_agent_ddl: false }, 403);
  const setupCode = await f.call(admin.token, 'admin', { action: 'mint_setup_code', workspace: w.slug, label: 'Child' });
  assert.deepEqual(setupCode.write_circle_ids, []);
  const { proposal } = await f.run('proposals', {
    action: 'propose_description', circle: f.circle.id, description: 'Shared notes',
  });
  await f.a('/proposals/' + proposal.id + '/approve', 'POST');
  await f.call(admin.token, 'admin', { action: 'set_workspace_guidance', workspace: w.slug, guidance: 'Use UTC' });
  const { events } = await audit(admin.token, 200);
  assert.ok(events.some((e: { action: string; actor_token_id: string }) =>
    e.action === 'workspace.updated' && e.actor_token_id === admin.id));
  assert.ok(events.some((e: { action: string; target: string }) =>
    e.action === 'proposal.decided' && e.target === proposal.id));
  assert.ok(!JSON.stringify(events).includes(admin.token));
  const before = (await f.a(log)).events.length;
  await f.a(path + '/members/' + f.user.email, 'DELETE', undefined, 409);
  assert.equal((await f.a(log)).events.length, before);
  const filtered = await f.a(log + '?action=circle.created&circle_id=' + f.circle.id);
  assert.deepEqual(filtered.events.map((e: { circle_id: string }) => e.circle_id), [f.circle.id]);
  assert.deepEqual((await f.a(log + '?offset=1&limit=2')).events, events.slice(1, 3));
  f.sql.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON workspace_audit_log BEGIN SELECT RAISE(ABORT, 'fail'); END");
  const response = await f.request('/api' + path, {
    method: 'PATCH', headers: { cookie: f.cookie, origin: f.env.APP_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Must roll back' }),
  });
  assert.ok(!response.ok);
  assert.equal((await f.a('/workspaces')).workspaces.find((row: { id: string }) => row.id === w.id).name, w.name);
});
