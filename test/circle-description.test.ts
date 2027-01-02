import assert from 'node:assert/strict';
import { json, setup } from './fixture.ts';
import { test } from './runner.ts';

test('circle descriptions change through approved proposals or directly with admin access', async () => {
  const f = await setup();
  const circle = f.circle.slug;
  const [w] = (await f.a('/workspaces')).workspaces;
  const log = '/workspaces/' + w.slug + '/audit-log?action=circle.updated';
  const description = async () => (await f.run('discover')).circles[0].description;
  const set = (token: string, value: string, status = 200) =>
    f.call(token, 'admin', { action: 'set_circle_description', circle, description: value }, status);
  const before = await description();

  const { proposal } = await f.run('proposals', { action: 'propose_description', circle, description: 'Proposed' });
  assert.equal(await description(), before);
  await f.a('/proposals/' + proposal.id + '/approve', 'POST');
  assert.equal(await description(), 'Proposed');
  await set(f.token.token, 'Blocked', 403);

  const scopes = ['read', 'write', 'admin'];
  const owner = await f.a('/tokens', 'POST', { label: 'Owner bot', scopes, allowed_circle_ids: [f.circle.id] }, 201);
  const audited = (await f.a(log)).events.length;
  assert.deepEqual(await set(owner.token, 'Direct'),
    { ok: true, circle: w.slug + '/' + circle, circle_id: f.circle.id, description: 'Direct' });
  assert.equal(await description(), 'Direct');
  const { events } = await f.a(log);
  assert.equal(events.length, audited + 1);
  assert.deepEqual([events[0].circle_id, events[0].actor_token_id, events[0].details], [f.circle.id, owner.id, { fields: ['description'] }]);

  // Workspace admins qualify without owning the circle, and lose access when demoted.
  const email = 'bob@example.test';
  const bob = f.api(await f.login(email));
  await f.a('/circles/' + circle + '/members', 'POST', { email, role: 'editor' }, 201);
  await f.a('/workspaces/' + w.slug + '/members/' + email, 'PATCH', { role: 'admin' });
  const admin = await bob('/tokens', 'POST', { label: 'Admin bot', scopes, allowed_circle_ids: [f.circle.id] }, 201);
  await set(admin.token, 'By workspace admin');
  await f.a('/workspaces/' + w.slug + '/members/' + email, 'PATCH', { role: 'member' });
  await set(admin.token, 'Blocked', 403);

  await set(owner.token, 'Use ghp_' + 'aB3'.repeat(12), 400);
  for (const args of [{ circle }, { description: 'x' }, { circle, description: 'x'.repeat(4001) }]) {
    const invalid = await json(await f.rpc(owner.token, 'tools/call', { name: 'admin', arguments: { action: 'set_circle_description', ...args } }));
    assert.equal(invalid.error.code, -32602);
  }
  assert.equal(await description(), 'By workspace admin');
});
