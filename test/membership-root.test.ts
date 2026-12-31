import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { migrations, openPglite } from '../dev/pglite.ts';
import { appFixture, googleEmail, json } from './fixture.ts';
import { test } from './runner.ts';

const bobEmail = 'bob@example.test';
const mint = (allowed_circle_ids: string[]) => ({ label: 'Agent', scopes: ['read'], allowed_circle_ids });
const workspaceGrant = (workspace_id: string) => ({ label: 'Workspace agent', scopes: ['read'], workspace_id });
const reader = (email: string) => ({ email, role: 'reader' });

test('010 backfills linked and pending members once per workspace and preserves existing roles', async () => {
  const pg = await PGlite.create();
  const apply = (file: string) => pg.exec('BEGIN;\n' + readFileSync('migrations/' + file, 'utf8') + '\nCOMMIT;');
  const migration = '010_membership_root.sql';
  try {
    for (const file of migrations.slice(0, migrations.indexOf(migration))) await apply(file);
    await pg.exec(`
      INSERT INTO users(email,display_name) VALUES ('admin@example.test','Admin'), ('member@example.test','Member');
      INSERT INTO workspaces(slug,name) VALUES ('home','Home'), ('other','Other');
      INSERT INTO workspace_members(workspace_id,email,user_id,role)
        SELECT w.id,u.email,u.id,'admin' FROM workspaces w,users u WHERE w.slug='home' AND u.email='admin@example.test';
      INSERT INTO circles(slug,name,schema_name,role_name,workspace_id)
        SELECT x.slug,x.slug,'c_'||x.suffix,'role_c_'||x.suffix,w.id
        FROM (VALUES ('one','111111111111','home'),('two','222222222222','home'),
          ('three','333333333333','other')) x(slug,suffix,workspace) JOIN workspaces w ON w.slug=x.workspace;
      INSERT INTO circle_members(circle_id,email,user_id,role)
        SELECT c.id,u.email,u.id,'reader' FROM circles c CROSS JOIN users u
        WHERE u.email='member@example.test' OR c.slug='one';
      INSERT INTO circle_members(circle_id,email,role)
        SELECT id,'pending@example.test','editor' FROM circles WHERE slug='one';`);
    const members = async () => (await pg.query(`
      SELECT w.slug,m.email,m.role,m.user_id IS NOT NULL AS linked
      FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id ORDER BY w.slug,m.email`)).rows;
    const expected = [
      { slug: 'home', email: 'admin@example.test', role: 'admin', linked: true },
      { slug: 'home', email: 'member@example.test', role: 'member', linked: true },
      { slug: 'home', email: 'pending@example.test', role: 'member', linked: false },
      { slug: 'other', email: 'member@example.test', role: 'member', linked: true },
    ];
    await apply(migration);
    assert.deepEqual(await members(), expected);
    await apply(migration);
    assert.deepEqual(await members(), expected);
  } finally {
    await pg.close();
  }
});

test('workspace roots gate stale circle grants and preserve admin reach, direct adds and invite grants', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const owner = f.api(await f.login());
    const bob = f.api(await f.login(bobEmail));
    const { workspace } = await owner('/workspaces', 'POST', { name: 'Team' }, 201);
    const path = '/workspaces/team';
    const createCircle = (name: string) => owner(path + '/circles', 'POST', { name, template: 'starter' }, 201);
    const { circle } = await createCircle('Shared');
    await createCircle('Hidden');
    const circlePath = '/circles/shared';

    const invite = await owner(path + '/invites', 'POST', { email: bobEmail, circle_ids: [circle.id] }, 201);
    await bob('/invites/' + invite.url.split('/').at(-1) + '/accept', 'POST', {}, 200);
    const count = async (api: typeof owner) =>
      (await api('/workspaces')).workspaces.find((w: { slug: string }) => w.slug === 'team')?.circles_count;
    assert.equal((await owner(path + '/members')).members.find((m: { email: string }) => m.email === bobEmail).role, 'member');
    assert.equal(await count(owner), 2);
    assert.equal(await count(bob), 1);
    assert.deepEqual((await bob(path + '/circles')).circles.map((c: { slug: string }) => c.slug), ['shared']);
    const token = await bob('/tokens', 'POST', mint([circle.id]), 201);
    await bob(circlePath + '/changes');
    await owner(path + '/members/' + bobEmail, 'PATCH', { role: 'admin' });
    const staleInvite = await bob(path + '/invites', 'POST', { circle_ids: [circle.id] }, 201);

    // Emulate an inconsistent roster without invoking offboard, to exercise the access gates themselves.
    await pg.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND email=$2', [workspace.id, bobEmail]);
    assert.equal((await pg.query('SELECT 1 FROM circle_members WHERE circle_id=$1 AND email=$2', [circle.id, bobEmail])).rows.length, 1);
    for (const suffix of ['/members', '/changes', '/webhooks', '/projections', '/summary'])
      await bob(circlePath + suffix, 'GET', undefined, 404);
    assert.deepEqual((await bob('/circles')).circles, []);
    await bob('/tokens', 'POST', mint([circle.id]), 403);
    await bob('/tokens', 'POST', workspaceGrant(workspace.id), 403);
    await bob('/bootstrap-tokens', 'POST', mint([circle.id]), 403);
    await owner('/invites/' + staleInvite.url.split('/').at(-1) + '/accept', 'POST', {}, 410);
    assert.deepEqual((await f.call(token.token, 'discover')).circles, []);
    await f.call(token.token, 'query', { circle: 'shared', sql: 'SELECT 1' }, 404);
    await f.call(token.token, 'files', { action: 'list', circle: 'shared' }, 404);

    await owner(path + '/members', 'POST', { email: bobEmail, role: 'admin' }, 201);
    assert.equal(await count(bob), 2);
    await bob('/circles/hidden', 'PATCH', { description: 'Managed by Bob' });
    await bob('/circles/hidden/members', 'POST', { email: bobEmail, role: 'owner' }, 201);
    assert.equal((await owner(path + '/members')).members.find((m: { email: string }) => m.email === bobEmail).role, 'admin');
    assert.equal((await bob('/circles')).circles.find((c: { slug: string }) => c.slug === 'hidden').role, 'owner');

    const guestEmail = 'guest@example.test';
    await bob('/circles/hidden/members', 'POST', reader(guestEmail), 201);
    const pending = (await owner(path + '/members')).members.find((m: { email: string }) => m.email === guestEmail);
    assert.equal(pending.user_id, null);
    assert.equal(pending.role, 'member');
    const guest = f.api(await f.login(guestEmail));
    assert.equal(await count(guest), 1);
    assert.equal((await owner(path + '/members')).members.find((m: { email: string }) => m.email === guestEmail).user_id,
      (await guest('/me')).user.id);
    await owner(circlePath + '/members', 'POST', reader(guestEmail), 201);
    assert.equal(await count(guest), 2);
  } finally {
    await pg.close();
  }
});

test('after each ordering of workspace removal, circle removal and token revocation only authorized pipes survive', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const owner = f.api(await f.login());
    const bob = f.api(await f.login(bobEmail));
    const bobId = (await bob('/me')).user.id;
    const operations = [
      ['workspace', 'circle', 'token'], ['workspace', 'token', 'circle'],
      ['circle', 'workspace', 'token'], ['circle', 'token', 'workspace'],
      ['token', 'workspace', 'circle'], ['token', 'circle', 'workspace'],
    ];
    for (const [index, order] of operations.entries()) {
      const { workspace: home } = await owner('/workspaces', 'POST', { name: 'Home ' + index }, 201);
      const { workspace: away } = await owner('/workspaces', 'POST', { name: 'Away ' + index }, 201);
      const homePath = '/workspaces/' + home.slug;
      const addCircle = async (workspace: string, name: string) =>
        (await owner('/workspaces/' + workspace + '/circles', 'POST', { name: name + ' ' + index, template: 'starter' }, 201)).circle;
      const inside = await addCircle(home.slug, 'Inside');
      const outside = await addCircle(away.slug, 'Outside');
      const retained = await addCircle(away.slug, 'Retained');
      const path = (circle: { slug: string }) => '/circles/' + circle.slug;
      await owner(homePath + '/members', 'POST', { email: bobEmail, role: 'admin' }, 201);
      for (const circle of [inside, outside, retained])
        await owner(path(circle) + '/members', 'POST', reader(bobEmail), 201);

      const homeToken = await bob('/tokens', 'POST', workspaceGrant(home.id), 201);
      const awayToken = await bob('/tokens', 'POST', workspaceGrant(away.id), 201);
      const single = await bob('/tokens', 'POST', mint([outside.id]), 201);
      const mixed = await bob('/tokens', 'POST', mint([inside.id, outside.id, retained.id]), 201);
      const revoked = await bob('/tokens', 'POST', mint([retained.id]), 201);
      for (const circle of [inside, outside, retained])
        await bob(path(circle) + '/webhooks', 'POST', { url: 'https://bob.example.com/session' }, 201);
      await owner(path(inside) + '/webhooks', 'POST', { url: 'https://owner.example.com/keep' }, 201);
      await f.call(homeToken.token, 'webhooks', { action: 'create', circle: inside.slug, url: 'https://bob.example.com/home' });
      await f.call(revoked.token, 'webhooks', { action: 'create', circle: retained.slug, url: 'https://bob.example.com/revoked' });
      await json(await f.request('/api' + path(outside) + '/webhooks', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + awayToken.token, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://bob.example.com/away' }),
      }), 201);
      const pending = await bob(homePath + '/invites', 'POST', { circle_ids: [inside.id] }, 201);
      const ownerInvite = await owner(homePath + '/invites', 'POST', {}, 201);
      const accept = (url: string) => '/invites/' + url.split('/').at(-1) + '/accept';
      const list = async (token: { token: string }) =>
        (await f.call(token.token, 'discover')).circles.map((c: { id: string }) => c.id).sort();
      const denied = async (circle: { id: string; slug: string }) => {
        await bob(path(circle) + '/members', 'GET', undefined, 404);
        await bob(path(circle) + '/changes', 'GET', undefined, 404);
        await bob('/tokens', 'POST', mint([circle.id]), 403);
        await f.call(mixed.token, 'query', { circle: circle.slug, sql: 'SELECT 1' }, 404);
      };

      // Derive each pipe's permitted reach from current memberships after every operation.
      const invariant = async (step: string) => {
        const circles = (await pg.query<{ id: string; workspace_id: string }>(`
          SELECT c.id,c.workspace_id FROM circles c
          JOIN circle_members cm ON cm.circle_id=c.id
          JOIN workspace_members wm ON wm.workspace_id=c.workspace_id AND wm.user_id=cm.user_id
          WHERE cm.user_id=$1`, [bobId])).rows;
        const roots = (await pg.query<{ workspace_id: string; role: string }>(
          'SELECT workspace_id,role FROM workspace_members WHERE user_id=$1', [bobId])).rows;
        const tokens = (await pg.query<{ id: string; workspace_id: string | null; allowed_circle_ids: string[] }>(
          'SELECT id,workspace_id,allowed_circle_ids FROM agent_tokens WHERE user_id=$1 AND revoked_at IS NULL', [bobId])).rows;
        const canRead = (id: string) => circles.find(c => c.id === id);
        assert.ok(tokens.every(t => t.workspace_id ? roots.some(w => w.workspace_id === t.workspace_id) :
          t.allowed_circle_ids.length > 0 && t.allowed_circle_ids.every(canRead)), step + ' left an invalid token');

        const hooks = (await pg.query<{ circle_id: string; created_by_token_id: string | null }>(
          'SELECT circle_id,created_by_token_id FROM circle_webhooks WHERE created_by_user_id=$1', [bobId])).rows;
        for (const hook of hooks) {
          const circle = canRead(hook.circle_id);
          assert.ok(circle, step + ' left a webhook without a circle grant');
          if (hook.created_by_token_id) assert.ok(tokens.some(t => t.id === hook.created_by_token_id &&
            (t.workspace_id === circle.workspace_id || t.allowed_circle_ids.includes(circle.id))),
          step + ' left a webhook without a live token that reaches it');
        }

        const invites = (await pg.query<{ workspace_id: string; workspace_role: string }>(`
          SELECT workspace_id,workspace_role FROM invites WHERE created_by=$1 AND revoked_at IS NULL
          AND (max_uses IS NULL OR uses_count<max_uses) AND (expires_at IS NULL OR expires_at>now())`, [bobId])).rows;
        assert.ok(invites.every(i => roots.some(w => w.workspace_id === i.workspace_id &&
          (w.role === 'owner' || w.role === 'admin' && i.workspace_role !== 'owner'))), step + ' left an invalid invite');
      };
      await invariant('setup');
      const removed = new Set<string>();
      for (const operation of order) {
        if (operation === 'workspace') {
          await owner(homePath + '/members/' + bobEmail, 'DELETE');
          await denied(inside);
          await bob('/tokens', 'POST', workspaceGrant(home.id), 403);
          await f.call(homeToken.token, 'discover', {}, 401);
          await bob(accept(pending.url), 'POST', {}, 410);
          assert.equal((await owner(homePath + '/invites')).invites.find((i: { id: string }) => i.id === ownerInvite.invite.id).state, 'active');
          assert.deepEqual((await owner(path(inside) + '/webhooks')).webhooks.map((w: { url: string }) => w.url),
            ['https://owner.example.com/keep']);
          removed.add(inside.id);
        } else if (operation === 'circle') {
          await owner(path(outside) + '/members/' + bobEmail, 'DELETE');
          await denied(outside);
          await f.call(single.token, 'discover', {}, 401);
          assert.deepEqual(await list(awayToken), [retained.id]);
          removed.add(outside.id);
        } else {
          await bob('/tokens/' + revoked.id, 'DELETE');
          await f.call(revoked.token, 'discover', {}, 401);
          assert.deepEqual((await bob(path(retained) + '/webhooks')).webhooks.map((w: { url: string }) => w.url),
            ['https://bob.example.com/session']);
        }
        await invariant(order.join(', ') + ' after ' + operation);
        assert.deepEqual(await list(mixed),
          [inside.id, outside.id, retained.id].filter(id => !removed.has(id)).sort());
      }
    }
  } finally {
    await pg.close();
  }
});

test('privilege reductions reap affected pipes and workspace offboarding preserves projections', async () => {
  const { pg, database } = await openPglite();
  try {
    const f = appFixture(database);
    const owner = f.api(await f.login());
    const bob = f.api(await f.login(bobEmail));
    const { workspace } = await owner('/workspaces', 'POST', { name: 'Project' }, 201);
    const path = '/workspaces/' + workspace.slug;
    const createCircle = (name: string) => owner(path + '/circles', 'POST', { name }, 201);
    const { circle: source } = await createCircle('Source');
    const { circle: target } = await createCircle('Target');
    const roster = path + '/members';
    await owner(roster, 'POST', { email: bobEmail, role: 'owner' }, 201);
    await owner('/circles/source/members', 'POST', reader(bobEmail), 201);
    await owner('/circles/target/members', 'POST', { email: bobEmail, role: 'editor' }, 201);
    const publish = {
      source_circle: source.slug, target_circle: target.slug,
      view_name: 'shared_files', select_sql: 'SELECT file_id,title FROM files',
    };
    const writer = await bob('/tokens', 'POST', {
      label: 'Publisher', scopes: ['read', 'write'], workspace_id: workspace.id, write_circle_ids: [target.id],
    }, 201);
    for (const denied of [
      await bob('/projections', 'POST', publish, 403),
      await f.call(writer.token, 'projections', { action: 'create', ...publish }, 403),
    ]) assert.equal(denied.error, 'Owner or editor access on the source circle is required to publish a projection');
    await owner('/circles/source/members/' + bobEmail, 'PATCH', { role: 'editor' });
    const { projection } = await f.call(writer.token, 'projections', { action: 'create', ...publish });
    await owner('/circles/source/members/' + bobEmail, 'PATCH', { role: 'reader' });
    const token = await bob('/tokens', 'POST', mint([source.id, target.id]), 201);
    for (const circle of [source, target])
      await f.call(token.token, 'webhooks', { action: 'create', circle: circle.slug, url: 'https://bob.example.com/hook' });
    await bob('/tokens/' + token.id, 'PATCH', { allowed_circle_ids: [target.id] });
    assert.equal((await owner('/circles/source/webhooks')).webhooks.length, 0);
    assert.equal((await owner('/circles/target/webhooks')).webhooks.length, 1);
    const invitedOwner = await bob(path + '/invites', 'POST', { workspace_role: 'owner' }, 201);
    const invitedMember = await bob(path + '/invites', 'POST', { workspace_role: 'member' }, 201);
    const inviteState = async (id: string) =>
      (await owner(path + '/invites')).invites.find((i: { id: string }) => i.id === id).state;

    // The last-owner check rolls back a workspace delete.
    await bob(roster + '/' + googleEmail, 'PATCH', { role: 'admin' });
    await bob(roster + '/' + bobEmail, 'DELETE', undefined, 409);
    assert.equal(await inviteState(invitedOwner.invite.id), 'active');
    assert.equal((await bob('/circles/target/webhooks')).webhooks.length, 1);
    await bob(roster + '/' + googleEmail, 'PATCH', { role: 'owner' });
    await owner(roster + '/' + bobEmail, 'PATCH', { role: 'admin' });
    assert.equal(await inviteState(invitedOwner.invite.id), 'revoked');
    assert.equal(await inviteState(invitedMember.invite.id), 'active');
    await owner(roster + '/' + bobEmail, 'PATCH', { role: 'member' });
    assert.equal(await inviteState(invitedMember.invite.id), 'revoked');
    await owner(roster + '/' + bobEmail, 'DELETE');
    assert.equal((await owner('/circles/target/projections')).projections[0].id, projection.id);
    const [outgoing] = (await owner('/circles/source/projections')).projections;
    assert.equal(outgoing.direction, 'outgoing');
    assert.equal(outgoing.can_revoke, true);
    const limited = await owner('/tokens', 'POST', {
      label: 'Source review', scopes: ['read', 'write'], allowed_circle_ids: [source.id], write_circle_ids: [],
    }, 201);
    const list = () => f.call(limited.token, 'projections', { action: 'list', circle: source.id });
    assert.equal((await list()).projections[0].can_revoke, false);
    const revoke = { action: 'revoke', projection_id: projection.id };
    await f.call(limited.token, 'projections', revoke, 403);
    await owner('/tokens/' + limited.id, 'PATCH', { write_circle_ids: [source.id] });
    assert.equal((await list()).projections[0].can_revoke, true);
    await f.call(limited.token, 'projections', revoke);
    assert.equal((await owner('/circles/target/webhooks')).webhooks.length, 0);
  } finally {
    await pg.close();
  }
});
