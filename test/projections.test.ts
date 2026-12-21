import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { startDevServer } from '../dev/server.ts';
import { validateProjectionSql } from '../src/projections.ts';

async function signIn(dev: Awaited<ReturnType<typeof startDevServer>>, email: string) {
  const start = await fetch(dev.origin + '/auth/google', { redirect: 'manual' });
  assert.equal(start.status, 302);
  const picker = new URL(start.headers.get('location')!, dev.origin);
  const login = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const pick = new URL('/__dev/google/pick', dev.origin);
  pick.searchParams.set('state', picker.searchParams.get('state')!);
  pick.searchParams.set('email', email);
  const code = await fetch(pick, { redirect: 'manual' });
  const callback = await fetch(new URL(code.headers.get('location')!), {
    redirect: 'manual',
    headers: { cookie: login },
  });
  assert.equal(callback.status, 302);
  const session = callback.headers.getSetCookie().find((c) => c.startsWith('__Host-sc='));
  return { cookie: session!.split(';')[0] };
}
function client(dev: Awaited<ReturnType<typeof startDevServer>>, cookie: string) {
  return async (path: string, method = 'GET', body?: unknown, status = 200) => {
    const r = await fetch(dev.origin + '/api' + path, {
      method,
      headers: {
        cookie,
        origin: dev.origin,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    assert.equal(r.status, status, method + ' ' + path + ': ' + text);
    return JSON.parse(text);
  };
}

function mcp(dev: Awaited<ReturnType<typeof startDevServer>>, token: string) {
  let seq = 1;
  async function rpc(method: string, params: Record<string, unknown> = {}) {
    const r = await fetch(dev.origin + '/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method, params }),
    });
    return { status: r.status, body: await r.json() };
  }
  async function call(name: string, args: Record<string, unknown>, expectErrorStatus?: number) {
    const res = await rpc('tools/call', { name, arguments: args });
    assert.equal(res.status, 200);
    const structured = res.body.result?.structuredContent;
    if (expectErrorStatus !== undefined) {
      assert.equal(res.body.result.isError, true, JSON.stringify(res.body));
      assert.equal(structured.status, expectErrorStatus, JSON.stringify(structured));
      return structured;
    }
    assert.equal(res.body.result?.isError, false, JSON.stringify(res.body));
    return structured;
  }
  return { rpc, call };
}

test('validateProjectionSql blocks cross-schema, public.*, catalog, DML, and $1 params', async () => {
  assert.equal(
    validateProjectionSql("SELECT id, title FROM notes WHERE is_public = true"),
    "SELECT id , title FROM notes WHERE is_public = true",
  );
  for (const bad of [
    'SELECT * FROM public.users',
    'SELECT * FROM "public".agent_tokens',
    'SELECT * FROM information_schema.tables',
    'SELECT * FROM pg_class',
    'SELECT * FROM c_0123456789ab.notes',
    'SELECT * FROM r_c_0123456789ab.notes',
    'SELECT * FROM other_circle.notes',
    'DELETE FROM notes',
    'WITH d AS (DELETE FROM notes RETURNING *) SELECT * FROM d',
    'SELECT * FROM notes WHERE id = $1',
    'SELECT * FROM notes FOR UPDATE',
    "SELECT set_config('role','x',true)",
    'SELECT 1; DROP TABLE notes',
  ]) {
    assert.throws(() => validateProjectionSql(bad), 'should reject: ' + bad);
  }
});

test('cross-circle read-only projection: live updates, isolation, discover, multi-circle query, and revocation', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const owner = client(dev, (await signIn(dev, 'owner@dev.local')).cookie);
    const { circles } = await owner('/me');
    const source = circles.find((c: { slug: string }) => c.slug === 'family');
    const target = circles.find((c: { slug: string }) => c.slug === 'japan-trip');

    // Create a third circle for multi-circle query testing
    const { circle: third } = await owner('/circles', 'POST', { name: 'Notes', slug: 'notes', template: 'blank' }, 201);

    // Mint an owner agent token reaching both source and target
    const ownerTok = await owner('/tokens', 'POST', {
      label: 'Owner agent', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id, third.id],
    }, 201);
    const ownerAgent = mcp(dev, ownerTok.token);

    // Seed source circle with sensitive and public rows/columns
    await ownerAgent.call('commit', {
      circle: 'family',
      expected_head: null,
      message: 'Seed contacts',
      sql: `CREATE TABLE contacts (id int PRIMARY KEY, name text NOT NULL, phone text NOT NULL, is_public boolean NOT NULL, internal_note text);
            INSERT INTO contacts VALUES
              (1, 'Ada', '555-0100', true, 'secret-1'),
              (2, 'Grace', '555-0200', false, 'secret-2'),
              (3, 'Linus', '555-0300', true, 'secret-3')`,
    });

    // Seed third circle for multi-circle join test
    await ownerAgent.call('commit', {
      circle: 'notes',
      expected_head: null,
      message: 'Seed tags',
      sql: `CREATE TABLE tags (contact_id int PRIMARY KEY, label text NOT NULL);
            INSERT INTO tags VALUES (1, 'vip'), (3, 'core')`,
    });

    // Create a read-only projection from family -> japan-trip (column subset + WHERE filter)
    const created = await ownerAgent.call('projections', {
      action: 'create',
      source_circle: 'family',
      target_circle: 'japan-trip',
      view_name: 'public_contacts',
      select_sql: 'SELECT id, name FROM contacts WHERE is_public = true',
    });
    assert.equal(created.projection.view_name, 'public_contacts');
    assert.equal(created.projection.source_circle.slug, 'family');
    assert.equal(created.projection.target_circle.slug, 'japan-trip');

    // Duplicate view name in target is rejected with 409
    await ownerAgent.call('projections', {
      action: 'create',
      source_circle: 'family',
      target_circle: 'japan-trip',
      view_name: 'public_contacts',
      select_sql: 'SELECT id FROM contacts',
    }, 409);

    // Mint a target-only agent (NO access to source circle 'family')
    const targetTok = await owner('/tokens', 'POST', {
      label: 'Trip-only agent', scopes: ['read', 'write'], allowed_circle_ids: [target.id, third.id],
    }, 201);
    const targetAgent = mcp(dev, targetTok.token);

    // Target-only agent queries the projected view -> gets ONLY projected columns & filtered rows
    const q1 = await targetAgent.call('query', {
      circle: 'japan-trip',
      sql: 'SELECT * FROM public_contacts ORDER BY id',
    });
    assert.deepEqual(q1.rows, [
      { id: 1, name: 'Ada' },
      { id: 3, name: 'Linus' },
    ]);

    // Target-only agent CANNOT query underlying table 'contacts'
    await targetAgent.call('query', {
      circle: 'japan-trip',
      sql: 'SELECT * FROM contacts',
    }, 400);

    // Target-only agent CANNOT query hidden columns through the view
    await targetAgent.call('query', {
      circle: 'japan-trip',
      sql: 'SELECT phone FROM public_contacts',
    }, 400);

    // Target-only agent CANNOT write through the projection view
    await targetAgent.call('commit', {
      circle: 'japan-trip',
      message: 'Attempt write through projection',
      sql: "INSERT INTO public_contacts (id, name) VALUES (99, 'Mallory')",
    }, 400);

    // Live updates (zero storage duplication): update & insert in source immediately reflect in target
    await ownerAgent.call('commit', {
      circle: 'family',
      message: 'Update contacts',
      sql: `UPDATE contacts SET is_public = true WHERE id = 2;
            UPDATE contacts SET name = 'Ada L.' WHERE id = 1`,
    });
    const q2 = await targetAgent.call('query', {
      circle: 'japan-trip',
      sql: 'SELECT * FROM public_contacts ORDER BY id',
    });
    assert.deepEqual(q2.rows, [
      { id: 1, name: 'Ada L.' },
      { id: 2, name: 'Grace' },
      { id: 3, name: 'Linus' },
    ]);

    // Multi-circle query reads through r_c_... barrier view on the projection!
    const multi = await targetAgent.call('query', {
      circles: ['japan-trip', 'notes'],
      sql: 'SELECT p.id, p.name, t.label FROM japan_trip.public_contacts p JOIN notes.tags t ON t.contact_id = p.id ORDER BY p.id',
    });
    assert.deepEqual(multi.rows, [
      { id: 1, name: 'Ada L.', label: 'vip' },
      { id: 3, name: 'Linus', label: 'core' },
    ]);

    // discover in target circle shows the view & columns, but hides definition (no source schema / WHERE leak!)
    const disc = await targetAgent.call('discover', { circle: 'japan-trip' });
    const viewInfo = disc.circles[0].tables.find((t: { name: string }) => t.name === 'public_contacts');
    assert.ok(viewInfo, 'discover should list public_contacts view');
    assert.equal(viewInfo.kind, 'view');
    assert.equal(viewInfo.definition, undefined, 'must not leak source schema or WHERE filter');
    assert.equal(viewInfo.comment, 'Read-only cross-circle projection');
    assert.deepEqual(
      viewInfo.columns.map((c: { name: string }) => c.name),
      ['id', 'name'],
    );

    // Target-only agent listing projections does NOT see source circle identity or select_sql
    const targetList = await targetAgent.call('projections', { action: 'list', circle: 'japan-trip' });
    assert.equal(targetList.projections.length, 1);
    assert.equal(targetList.projections[0].direction, 'incoming');
    assert.equal(targetList.projections[0].select_sql, null);
    assert.equal(targetList.projections[0].source_circle.slug, null);
    assert.equal(targetList.projections[0].source_circle.name, 'Another circle');

    // Target builds a downstream view on top of the projection, then source owner revokes -> CASCADE succeeds!
    await targetAgent.call('commit', {
      circle: 'japan-trip',
      message: 'Downstream view',
      sql: 'CREATE VIEW names_only AS SELECT name FROM public_contacts',
    });

    // Revoke from source side via REST API
    await owner('/projections/' + created.projection.id, 'DELETE', undefined, 200);

    // Further reads fail cleanly
    await targetAgent.call('query', {
      circle: 'japan-trip',
      sql: 'SELECT * FROM public_contacts',
    }, 400);
    assert.equal((await owner('/circles/family/projections')).projections.length, 0);
    assert.equal((await owner('/circles/japan-trip/projections')).projections.length, 0);
  } finally {
    await dev.close();
  }
});

test('projection permissions: allow_agent_ddl, unauthorized users, revoke from target side, and circle deletion cleanup', async () => {
  const dev = await startDevServer({ port: 0, quiet: true });
  try {
    const owner = client(dev, (await signIn(dev, 'owner@dev.local')).cookie);
    const { circles } = await owner('/me');
    const source = circles.find((c: { slug: string }) => c.slug === 'family');
    const target = circles.find((c: { slug: string }) => c.slug === 'japan-trip');

    // Add a second human (bob) as reader on target only (not a member of source)
    await owner('/circles/japan-trip/members', 'POST', { email: 'bob@dev.local', role: 'reader' }, 201);
    const bob = client(dev, (await signIn(dev, 'bob@dev.local')).cookie);

    // Seed source table
    const ownerTok = await owner('/tokens', 'POST', {
      label: 'Owner agent', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id],
    }, 201);
    const ownerAgent = mcp(dev, ownerTok.token);
    await ownerAgent.call('commit', {
      circle: 'family',
      expected_head: null,
      message: 'Seed items',
      sql: "CREATE TABLE items (id int PRIMARY KEY, title text); INSERT INTO items VALUES (1, 'Passport')",
    });

    // Lock allow_agent_ddl on target -> agent cannot create projection, human CAN
    await owner('/circles/japan-trip', 'PATCH', { allow_agent_ddl: false });
    await ownerAgent.call('projections', {
      action: 'create',
      source_circle: 'family',
      target_circle: 'japan-trip',
      view_name: 'shared_items',
      select_sql: 'SELECT id, title FROM items',
    }, 403);

    // Human creates via REST API even while allow_agent_ddl is false
    const { projection: p1 } = await owner('/projections', 'POST', {
      source_circle: 'family',
      target_circle: 'japan-trip',
      view_name: 'shared_items',
      select_sql: 'SELECT id, title FROM items',
    }, 201);

    // Bob (reader on target only) sees incoming projection without source name or select_sql, and cannot revoke
    const bobList = await bob('/circles/japan-trip/projections');
    assert.equal(bobList.projections.length, 1);
    assert.equal(bobList.projections[0].select_sql, null);
    assert.equal(bobList.projections[0].source_circle.name, 'Another circle');
    assert.equal(bobList.projections[0].can_revoke, false);
    await bob('/projections/' + p1.id, 'DELETE', undefined, 403);

    // Bob cannot create a projection from source (no access)
    await bob('/projections', 'POST', {
      source_circle: 'family',
      target_circle: 'japan-trip',
      view_name: 'stolen',
      select_sql: 'SELECT * FROM items',
    }, 404);

    // Promote bob to owner of target -> bob can revoke from target side!
    await owner('/circles/japan-trip/members/bob%40dev.local', 'PATCH', { role: 'owner' });
    await bob('/projections/' + p1.id, 'DELETE', undefined, 200);

    // Recreate projection and test deleting source circle cleans up views without Postgres dependency errors
    const { circle: tempSource } = await owner('/circles', 'POST', { name: 'Temp Source', slug: 'temp-src', template: 'blank' }, 201);
    const { circle: tempTarget } = await owner('/circles', 'POST', { name: 'Temp Target', slug: 'temp-tgt', template: 'blank' }, 201);
    const tempTok = await owner('/tokens', 'POST', {
      label: 'Temp agent', scopes: ['read', 'write'], allowed_circle_ids: [tempSource.id, tempTarget.id],
    }, 201);
    const tempAgent = mcp(dev, tempTok.token);
    await tempAgent.call('commit', {
      circle: 'temp-src',
      expected_head: null,
      message: 'Seed',
      sql: "CREATE TABLE docs (id int PRIMARY KEY, body text); INSERT INTO docs VALUES (1, 'hello')",
    });
    await tempAgent.call('projections', {
      action: 'create',
      source_circle: 'temp-src',
      target_circle: 'temp-tgt',
      view_name: 'shared_docs',
      select_sql: 'SELECT id, body FROM docs',
    });

    // Delete source circle directly in Postgres -> BEFORE DELETE trigger drops projection views cleanly!
    await dev.pg.query('DELETE FROM public.circles WHERE id = $1', [tempSource.id]);
    const remaining = await dev.pg.query('SELECT * FROM public.circle_projections WHERE source_circle_id = $1', [tempSource.id]);
    assert.equal(remaining.rows.length, 0);
    // Target view is gone
    await tempAgent.call('query', { circle: 'temp-tgt', sql: 'SELECT * FROM shared_docs' }, 400);
  } finally {
    await dev.close();
  }
});

test('Shared views UI in public/app.js keeps strict CSP and uses confirmModal for revoke', async () => {
  const js = readFileSync('public/app.js', 'utf8');
  assert.ok(js.includes("loadCircleProjections"), 'viewCircle loads projections');
  assert.ok(js.includes("'Shared views'"), 'renders Shared views card');
  assert.ok(js.includes("confirmModal"), 'uses modal confirmation for revoke');
  assert.ok(!/innerHTML|javascript:|on[a-z]+s*=s*['"]/i.test(js.slice(js.indexOf('function loadCircleProjections'), js.indexOf('function circleMemberRow'))));
});
