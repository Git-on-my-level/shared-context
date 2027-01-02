import assert from 'node:assert/strict';
import { setup } from './fixture.ts';
import { test } from './runner.ts';

test('circle descriptions change only after a proposal is approved, with an audit entry', async () => {
  const f = await setup();
  const circle = f.circle.slug;
  const [w] = (await f.a('/workspaces')).workspaces;
  const audited = async () => (await f.a('/workspaces/' + w.slug + '/audit-log?action=circle.updated')).events;
  const description = async () => (await f.run('discover')).circles[0].description;
  const propose = async (text: string) =>
    (await f.run('proposals', { action: 'propose_description', circle, description: text })).proposal.id;
  const admin = await f.a('/tokens', 'POST', { label: 'Admin bot', scopes: ['read', 'write', 'admin'], workspace_id: w.id }, 201);
  const decide = (token: string, proposal_id: string, decision: string, status = 200) =>
    f.call(token, 'admin', { action: 'decide_proposal', proposal_id, decision }, status);
  const before = await description();
  const initial = (await audited()).length;

  // Writers can propose but not decide. Proposing and declining change nothing.
  const declined = await propose('Declined');
  await decide(f.token.token, declined, 'approve', 403);
  await decide(admin.token, declined, 'decline');
  const overview = await propose('From Overview');
  assert.equal(await description(), before);
  assert.equal((await audited()).length, initial);

  await f.a('/proposals/' + overview + '/approve', 'POST');
  assert.equal(await description(), 'From Overview');
  await decide(admin.token, await propose('From an admin agent'), 'approve');
  assert.equal(await description(), 'From an admin agent');

  const events = await audited();
  assert.equal(events.length, initial + 2);
  assert.deepEqual(events.slice(0, 2).map((e: Record<string, unknown>) => [e.circle_id, e.actor_token_id, e.details]), [
    [f.circle.id, admin.id, { fields: ['description'] }],
    [f.circle.id, null, { fields: ['description'] }],
  ]);
  await f.run('proposals', { action: 'propose_description', circle, description: 'Use ghp_' + 'aB3'.repeat(12) }, 400);
});
