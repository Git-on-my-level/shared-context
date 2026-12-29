import assert from 'node:assert/strict';
import { json, setup } from './fixture.ts';
import { test } from './runner.ts';

test('discover groups guidance by reachable workspace, including a workspace without circles', async () => {
  const f = await setup();
  const [ws] = (await f.a('/workspaces')).workspaces;
  assert.equal(ws.guidance, '');
  const path = '/workspaces/' + ws.slug;
  const guidance = 'First line\nSecond line';
  await f.a(path, 'PATCH', { name: 'Team', guidance });
  const { workspace: other } = await f.a('/workspaces', 'POST', { name: 'Other' }, 201);
  assert.equal(other.guidance, '');
  await f.a('/workspaces/other', 'PATCH', { guidance: 'Private note' });
  const { circle } = await f.a(path + '/circles', 'POST', { name: 'Second' }, 201);
  const grant = async (workspace_id: string) => (await f.a('/tokens', 'POST', {
    workspace_id, label: 'Reader', scopes: ['read'],
  }, 201)).token;
  const reader = await grant(ws.id);
  const args = { name: 'discover', arguments: {} };
  const { result } = await json(await f.rpc(reader, 'tools/call', args));
  const index = result.content[0].text;
  assert.equal(index.split('Workspace guidance (' + ws.slug + ')').length, 2);
  assert.ok(index.indexOf('First line') < index.indexOf(ws.slug + '/family'));
  assert.doesNotMatch(index, /Private note/);
  const found = await f.call(reader, 'discover', { format: 'json' });
  assert.deepEqual(found.workspace_guidance, { [ws.slug]: guidance });
  assert.equal(found.circles.length, 2);
  assert.ok(!JSON.stringify(found.circles).includes('First line'));
  assert.deepEqual((await f.a('/discover')).workspace_guidance, found.workspace_guidance);
  const empty = await f.call(await grant(other.id), 'discover');
  assert.deepEqual(empty.workspace_guidance, { other: 'Private note' });
  assert.deepEqual(empty.circles, []);
  const second = await f.a('/workspaces/other/circles', 'POST', { name: 'Third' }, 201);
  const multi = await f.a('/tokens', 'POST', {
    label: 'Two', scopes: ['read'], allowed_circle_ids: [circle.id, second.circle.id],
  }, 201);
  assert.deepEqual((await f.call(multi.token, 'discover')).workspace_guidance,
    { [ws.slug]: guidance, other: 'Private note' });
  assert.deepEqual((await f.call(multi.token, 'discover', { circle: 'third' })).workspace_guidance,
    { other: 'Private note' });
  assert.deepEqual((await f.run('discover')).workspace_guidance, { [ws.slug]: guidance });
});

test('workspace guidance checks live roles, bearer reach, Origin, length and secrets', async () => {
  const f = await setup();
  const [ws] = (await f.a('/workspaces')).workspaces;
  const path = '/workspaces/' + ws.slug;
  const { workspace: other } = await f.a('/workspaces', 'POST', { name: 'Other' }, 201);
  const grant = async (scopes: string[], reach: { workspace_id: string } | { allowed_circle_ids: string[] } = { workspace_id: ws.id }, api = f.a) =>
    (await api('/tokens', 'POST', { label: 'Agent', scopes, ...reach }, 201)).token;
  const scopes = ['read', 'write', 'admin'];
  const admin = await grant(scopes);
  const rest = async (token: string, guidance?: string, status = 200, cookie?: string) =>
    json(await f.request('/api' + (guidance === undefined ? '/workspaces' : path), {
      method: guidance === undefined ? 'GET' : 'PATCH',
      headers: { authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: guidance === undefined ? undefined : JSON.stringify({ guidance }),
    }), status);
  const mcp = (token: string, guidance: string, status = 200) =>
    f.call(token, 'admin', { action: 'set_workspace_guidance', workspace: ws.slug, guidance }, status);
  await f.a(path, 'PATCH', {}, 400);
  await f.a(path, 'PATCH', { guidance: 12 }, 400);
  await rest(admin, 'a'.repeat(4096));
  assert.equal((await rest(admin)).workspaces[0].guidance.length, 4096);
  await mcp(admin, 'Saved');
  for (const token of [admin, f.token.token]) {
    const { workspaces } = await rest(token);
    assert.deepEqual(workspaces.map((w: {slug: string}) => w.slug), [ws.slug]);
    assert.equal(workspaces[0].guidance, 'Saved');
  }
  await rest(admin, 'Blocked', 403, f.cookie);
  await rest('sc_' + 'x'.repeat(43), 'Blocked', 401);
  for (const token of [await grant(['read']), await grant(['read', 'write']),
    await grant(scopes, { allowed_circle_ids: [f.circle.id] }), await grant(scopes, { workspace_id: other.id })]) {
    await rest(token, 'Denied', 403);
    await mcp(token, 'Denied', 403);
  }
  for (const guidance of ['a'.repeat(4097), 'sk-' + 'a'.repeat(48)]) {
    await f.a(path, 'PATCH', { guidance }, 400);
    await rest(admin, guidance, 400);
    await mcp(admin, guidance, 400);
  }
  assert.equal((await rest(admin)).workspaces[0].guidance, 'Saved');
  const email = 'bob@example.test';
  const members = path + '/members';
  await f.a(members, 'POST', { email, role: 'admin' }, 201);
  const bob = f.api(await f.login(email));
  await bob(path, 'PATCH', { guidance: 'Bob' });
  const delegated = await grant(scopes, { workspace_id: ws.id }, bob);
  await rest(delegated, 'Updated');
  await mcp(delegated, '');
  assert.equal((await f.run('discover')).workspace_guidance, undefined);
  await f.a(members, 'PATCH', { email, role: 'member' });
  await bob(path, 'PATCH', { guidance: 'Denied' }, 403);
  await rest(delegated, 'Denied', 403);
  await mcp(delegated, 'Denied', 403);
  assert.equal((await bob('/workspaces')).workspaces[0].guidance, '');
});
