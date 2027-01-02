import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, json, origin } from './fixture.ts';
import { namespace } from './cache-fixture.ts';
import { matchesCircle } from '../src/model.ts';
import { rateRoutes } from '../src/rate-limit.ts';
import { test } from './runner.ts';

async function setup(cache = false) {
  const { pg, database } = await openPglite();
  const f = appFixture(database);
  if (cache) f.env.HEAD_CACHE = namespace();
  const owner = f.api(await f.login());
  const { workspace } = await owner('/workspaces', 'POST', { name: 'Acme', slug: 'acme' }, 201);
  const { circle } = await owner('/workspaces/acme/circles', 'POST', { name: 'General', template: 'starter' }, 201);
  const mint = async (api = owner, scopes = ['read', 'write', 'admin'], grant: object = { workspace_id: workspace.id }) =>
    (await api('/tokens', 'POST', { label: 'Agent', scopes, ...grant }, 201)).token as string;
  const aliases = async () =>
    (await pg.query<{ alias: string }>('SELECT alias FROM workspace_slug_aliases ORDER BY alias')).rows.map(r => r.alias);
  return { ...f, pg, database, owner, workspace, circle, mint, aliases };
}

test('only owners rename a workspace, and slugs and aliases cannot collide', async () => {
  const f = await setup();
  try {
    await f.owner('/workspaces', 'POST', { name: 'Beta', slug: 'beta' }, 201);
    const bob = f.api(await f.login('bob@example.test'));
    await bob('/workspaces/acme', 'PATCH', { slug: 'stolen' }, 404);
    await f.owner('/workspaces/acme/members', 'POST', { email: 'bob@example.test' }, 201);
    await bob('/workspaces/acme', 'PATCH', { slug: 'stolen' }, 403);
    await f.owner('/workspaces/acme/members/bob@example.test', 'PATCH', { role: 'admin' });
    assert.match((await bob('/workspaces/acme', 'PATCH', { name: 'Kept', slug: 'stolen' }, 403)).error, /Only owners/);
    assert.equal((await bob('/workspaces')).workspaces.find((w: { slug: string }) => w.slug === 'acme').name, 'Acme');
    const bobAdmin = await f.mint(bob);
    await f.call(bobAdmin, 'admin', { action: 'rename_workspace', workspace: 'acme', new_slug: 'stolen' }, 403);

    for (const slug of ['Bad', '-bad', 'a'.repeat(64)]) await f.owner('/workspaces/acme', 'PATCH', { slug }, 400);
    assert.match((await f.owner('/workspaces/acme', 'PATCH', { slug: 'beta' }, 409)).error, /"beta" is already taken/);
    assert.equal((await f.owner('/workspaces/acme', 'PATCH', { slug: 'acme' })).workspace.slug, 'acme');
    assert.deepEqual(await f.aliases(), []);

    assert.deepEqual((await f.owner('/workspaces')).workspaces.find((w: { slug: string }) => w.slug === 'acme').aliases, []);
    const { workspace } = await f.owner('/workspaces/acme', 'PATCH', { name: 'Apex', slug: 'apex' });
    assert.deepEqual([workspace.slug, workspace.aliases, workspace.name, workspace.id], ['apex', ['acme'], 'Apex', f.workspace.id]);
    await f.owner('/workspaces/beta', 'PATCH', { slug: 'acme' }, 409);
    await f.owner('/workspaces', 'POST', { name: 'Acme', slug: 'acme' }, 409);
    assert.equal((await f.owner('/workspaces', 'POST', { name: 'Acme' }, 201)).workspace.slug, 'acme-2');

    const { events } = await f.owner('/workspaces/apex/audit-log?action=workspace.slug_changed');
    assert.deepEqual(events.map((e: { details: object }) => e.details), [{ old_slug: 'acme', new_slug: 'apex' }]);
    const updates = (await f.owner('/workspaces/apex/audit-log?action=workspace.updated')).events;
    assert.deepEqual(updates.map((e: { details: object }) => e.details), [{ fields: ['name'] }]);
  } finally { await f.pg.close(); }
});

test('renaming back reclaims the alias without leaving a self-alias', async () => {
  const f = await setup();
  try {
    await f.owner('/workspaces/acme', 'PATCH', { slug: 'apex' });
    // Address the workspace by its old slug while reclaiming it.
    const reclaimed = (await f.owner('/workspaces/acme', 'PATCH', { slug: 'acme' })).workspace;
    assert.deepEqual([reclaimed.slug, reclaimed.aliases], ['acme', ['apex']]);
    assert.deepEqual(await f.aliases(), ['apex']);
    const summit = (await f.owner('/workspaces/apex', 'PATCH', { slug: 'summit' })).workspace;
    assert.deepEqual(await f.aliases(), ['acme', 'apex']);
    await f.owner('/workspaces', 'POST', { name: 'Beta', slug: 'beta' }, 201);
    const listed = (await f.owner('/workspaces')).workspaces as { slug: string; aliases: string[] }[];
    assert.deepEqual(listed.find(w => w.slug === 'summit')!.aliases, summit.aliases);
    assert.deepEqual(summit.aliases, ['apex', 'acme']);
    assert.deepEqual(listed.find(w => w.slug === 'beta')!.aliases, []);
    for (const slug of ['acme', 'apex', 'summit'])
      assert.equal((await f.owner('/workspaces/' + slug + '/circles')).circles[0].workspace_slug, 'summit');
    await f.pg.query('DELETE FROM workspace_slug_aliases WHERE workspace_id=$1', [f.workspace.id]);
    await f.owner('/workspaces/acme/circles', 'GET', undefined, 404);
  } finally { await f.pg.close(); }
});

test('old slugs resolve on REST and MCP while responses use the current slug', async () => {
  const f = await setup();
  try {
    const admin = await f.mint();
    const narrow = await f.mint(f.owner, ['read', 'write'], { allowed_circle_ids: [f.circle.id] });
    assert.deepEqual(await f.call(admin, 'admin', { action: 'rename_workspace', workspace: 'acme', new_slug: 'apex' }),
      { ok: true, workspace: 'apex' });
    const invalid = await json(await f.rpc(admin, 'tools/call', { name: 'admin', arguments: { action: 'rename_workspace', workspace: 'acme' } }));
    assert.match(invalid.error.message, /new_slug: Required/);

    const outputs: unknown[] = [];
    for (const workspace of ['acme', 'apex']) {
      const circle = workspace + '/general';
      for (const token of [admin, narrow]) {
        const found = await f.call(token, 'discover', { circle, format: 'json' });
        assert.equal(found.circles[0].workspace_slug, 'apex');
        outputs.push(found);
        await f.call(token, 'commit', { circle, message: 'Write', sql: 'CREATE TABLE IF NOT EXISTS notes (id int PRIMARY KEY, body text)' });
        assert.deepEqual((await f.call(token, 'query', { circle, sql: 'SELECT 1 AS n' })).rows, [{ n: 1 }]);
        outputs.push(await f.call(token, 'changes', { circles: [circle], since_heads: { [f.circle.id]: 0 } }),
          await f.call(token, 'search', { circle, query: 'nothing' }), await f.call(token, 'history', { action: 'log', circle }));
      }
      const handle = encodeURIComponent(circle);
      for (const path of ['', '/summary', '/members', '/export', '/webhooks', '/changes'])
        outputs.push(await f.owner('/circles/' + handle + path));
      for (const path of ['/circles', '/members', '/invites', '/usage', '/usage/daily', '/tokens', '/radar', '/proposals', '/audit-log'])
        outputs.push(await f.owner('/workspaces/' + workspace + path));
      assert.equal((await f.owner('/workspaces/' + workspace, 'PATCH', { guidance: 'Via ' + workspace })).workspace.slug, 'apex');

      const proposed = await f.call(admin, 'proposals', { action: 'propose_circle', workspace, name: 'P ' + workspace, description: 'D' });
      const { proposals } = await f.call(admin, 'proposals', { action: 'list', workspace });
      assert.deepEqual(proposals.map((p: { workspace_slug: string }) => p.workspace_slug), ['apex']);
      await f.call(admin, 'admin', { action: 'decide_proposal', proposal_id: proposed.proposal.id, decision: 'decline' });
      const code = await f.call(admin, 'admin', { action: 'mint_setup_code', label: 'Setup', workspace });
      assert.equal(code.workspace, 'apex');
      assert.ok((await f.call(admin, 'admin', { action: 'list_tokens', workspace })).tokens.length);
      assert.equal((await f.call(admin, 'admin', { action: 'set_workspace_guidance', workspace, guidance: 'x' })).workspace, 'apex');
      assert.equal((await f.call(admin, 'admin', { action: 'set_circle_ddl', circle, allow_agent_ddl: true })).circle, 'apex/general');
      const bearer = await json(await f.request('/api/workspaces/' + workspace, {
        method: 'PATCH', headers: { authorization: 'Bearer ' + admin, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ guidance: 'Bearer' }),
      }));
      assert.equal(bearer.workspace.slug, 'apex');
      const made = await f.owner('/circles', 'POST', { name: 'Via ' + workspace, workspace_slug: workspace }, 201);
      assert.equal(made.circle.workspace_slug, 'apex');
      outputs.push(made);
    }
    await f.owner('/workspaces/apex/circles', 'POST', { name: 'Both', workspace_slug: 'acme' }, 201);
    await f.owner('/workspaces', 'POST', { name: 'Beta', slug: 'beta' }, 201);
    await f.owner('/workspaces/apex/circles', 'POST', { name: 'No', workspace_slug: 'beta' }, 400);
    await f.call(admin, 'discover', { circle: 'beta/general' }, 404);
    outputs.push(await f.owner('/me'), await f.owner('/circles'), await f.owner('/discover'), await f.call(admin, 'discover'));
    assert.ok(!JSON.stringify(outputs).includes('workspace_aliases'));

    // An alias grants nothing to people outside the workspace.
    const bob = f.api(await f.login('bob@example.test'));
    await bob('/workspaces/acme/circles', 'GET', undefined, 404);
    await bob('/circles/acme%2Fgeneral', 'GET', undefined, 404);

    const [route] = await f.database.transaction(db => rateRoutes(db.query, { workspace_id: null, allowed_circle_ids: [f.circle.id] }));
    assert.deepEqual([route.workspace_slug, route.workspace_aliases], ['apex', ['acme']]);
    assert.ok(matchesCircle(route, 'acme/general'));
    // Rate routing reads unvalidated bodies. A throw here would skip the limit.
    assert.equal(matchesCircle(route, 5 as never), false);
  } finally { await f.pg.close(); }
});

test('a rename invalidates cached polls, which then answer both slugs', async () => {
  const f = await setup(true);
  try {
    const token = await f.mint();
    const poll = async (workspace: string) => {
      const response = await f.request('/api/circles/' + encodeURIComponent(workspace + '/general') + '/head', {
        headers: { authorization: 'Bearer ' + token },
      });
      await json(response);
      return response.headers.get('x-head-cache');
    };
    await poll('acme');
    assert.equal(await poll('acme'), 'hit');
    await f.owner('/workspaces/acme', 'PATCH', { slug: 'apex' });
    assert.equal(await poll('apex'), 'miss');
    assert.equal(await poll('apex'), 'hit');
    assert.equal(await poll('acme'), 'hit');
  } finally { await f.pg.close(); }
});
