import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { appFixture, json, origin } from './fixture.ts';
import { guardCommit, guardQuery, hasSelectWildcard } from '../src/sql-guard.ts';
import { validateProjectionSql } from '../src/projections.ts';

async function projectionFixture() {
  const { pg, database } = await openPglite();
  await seed(database, origin);
  const fixture = appFixture(database);
  return { ...fixture, pg };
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

test('wildcard detection distinguishes column expansion from expressions', async () => {
  for (const sql of ['SELECT * FROM items', 'SELECT DISTINCT i.* FROM items i',
    'SELECT id, /* expand */ i.* FROM items i', 'WITH c AS (SELECT * FROM items) SELECT id FROM c'])
    assert.equal(hasSelectWildcard(sql), true, sql);
  for (const sql of ["SELECT count(*) AS n, '*' AS star, a * b AS product FROM items",
    'SELECT count(i.*) FROM items i', 'SELECT (a + b) * c FROM items'])
    assert.equal(hasSelectWildcard(sql), false, sql);
});

test('SQL guard distinguishes unsupported commands from column names', async () => {
  const commands = [
    ['DROP TABLE "campaigns" CASCADE', 'DROP TABLE'],
    ['GRANT SELECT ON campaigns TO someone', 'GRANT'],
    ['COPY campaigns TO STDOUT', 'COPY'],
    ['CREATE RULE r AS ON UPDATE TO campaigns DO NOTHING', 'CREATE RULE'],
    ['CREATE TRIGGER t BEFORE INSERT ON campaigns FOR EACH ROW EXECUTE FUNCTION f()', 'CREATE TRIGGER'],
    ['CREATE TABLE campaigns (id int) PARTITION BY RANGE (id)', 'CREATE TABLE PARTITION BY'],
    ['CREATE TABLE child PARTITION OF "campaigns" DEFAULT', 'CREATE TABLE PARTITION OF'],
    ['ALTER SCHEMA "campaigns" OWNER TO somebody', 'ALTER SCHEMA'],
    ['ALTER TABLE "campaigns" OWNER TO someone', 'ALTER TABLE OWNER TO'],
    ['ALTER TABLE "campaigns" ENABLE ALWAYS TRIGGER "t"', 'ALTER TABLE ENABLE ALWAYS TRIGGER'],
    ['ALTER TABLE "campaigns" DISABLE RULE "r"', 'ALTER TABLE DISABLE RULE'],
    ['ALTER TABLE "campaigns" DISABLE TRIGGER "t"', 'ALTER TABLE DISABLE TRIGGER'],
    ['ALTER TABLE "campaigns" ENABLE REPLICA RULE "r"', 'ALTER TABLE ENABLE REPLICA RULE'],
    ['ALTER TABLE "campaigns" RENAME COLUMN "owner" TO other, ADD COLUMN ignored text', 'ALTER TABLE RENAME'],
    ['ALTER TABLE "campaigns" ATTACH PARTITION "child" DEFAULT', 'ALTER TABLE ATTACH PARTITION'],
    ['ALTER TABLE "campaigns" DETACH PARTITION "child"', 'ALTER TABLE DETACH PARTITION'],
    ['ALTER TABLE "campaigns" ADD COLUMN "rule" text, OWNER TO someone', 'ALTER TABLE OWNER TO'],
  ];
  for (const [sql, command] of commands)
    assert.throws(() => guardCommit('  /* leading */ -- command\n' + sql.toLowerCase()),
      new RegExp(command + ' is not supported'), sql);
  assert.throws(() => guardQuery(' /* read */ CoPy campaigns TO STDOUT'), /COPY is not supported/);
  assert.doesNotThrow(() => guardQuery(`SELECT "owner", "rule", "trigger", "enable", "disable",
    "rename", "attach", "detach", "partition", 'OWNER RULE TRIGGER ENABLE DISABLE RENAME ATTACH DETACH PARTITION'
    FROM campaigns`));
});

test('REST and MCP reject cross-workspace projections for an owner of both workspaces', async () => {
  const dev = await projectionFixture();
  try {
    const owner = dev.api(await dev.login('owner@dev.local'));
    const { circle: source } = await owner('/circles/family');
    await owner('/workspaces', 'POST', { name: 'Second workspace', slug: 'second' }, 201);
    const { circle: target } = await owner('/workspaces/second/circles', 'POST', { name: 'Family' }, 201);
    const token = await owner('/tokens', 'POST', {
      label: 'Both circles', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id],
    }, 201);
    const input = { source_circle: source.id, target_circle: target.id, view_name: 'new_view', select_sql: 'SELECT 1 AS id' };
    const before = (await dev.pg.query('SELECT id FROM circle_projections')).rows;
    const rest = await owner('/projections', 'POST', input, 400);
    const mcp = await dev.call(token.token, 'projections', { action: 'create', ...input }, 400);
    assert.match(rest.error, /inside one workspace/i);
    assert.equal(mcp.error, rest.error);
    assert.deepEqual((await dev.pg.query('SELECT id FROM circle_projections')).rows, before);
  } finally {
    await dev.pg.close();
  }
});

test('REST projection and circle query errors include the Postgres diagnostic and SQLSTATE', async () => {
  const dev = await projectionFixture();
  try {
    const owner = dev.api(await dev.login('owner@dev.local'));
    const { circle } = await owner('/circles/family');
    const { token } = await owner('/tokens', 'POST', {
      label: 'Queries', scopes: ['read', 'write'], allowed_circle_ids: [circle.id],
    }, 201);
    await dev.call(token, 'commit', { message: 'Create items', sql: 'CREATE TABLE items (id int PRIMARY KEY)' });
    const input = { source_circle: 'family', target_circle: 'japan-trip', view_name: 'new_view' };
    for (const [select_sql, sqlstate, message] of [
      ['SELECT 1 FROM missing_table', '42P01', /relation "missing_table" does not exist/],
      ['SELECT missing_column FROM items', '42703', /column "missing_column" does not exist/],
    ] as const) {
      const error = await owner('/projections', 'POST', { ...input, select_sql }, 400);
      assert.equal(error.code, 'invalid_sql');
      assert.equal(error.sqlstate, sqlstate);
      assert.match(error.error, message);
    }
    const bearerQuery = async (sql: string, status: number) => json(await dev.request('/api/circles/family/query', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ sql }),
    }), status);
    for (const invalid of [
      await owner('/circles/family/query', 'POST', { sql: 'SELECT missing_column FROM items' }, 400),
      await bearerQuery('SELECT missing_column FROM items', 400),
    ]) {
      assert.equal(invalid.code, 'invalid_sql');
      assert.equal(invalid.sqlstate, '42703');
      assert.match(invalid.error, /column "missing_column" does not exist/);
    }
    assert.deepEqual((await bearerQuery('SELECT 1 AS id', 200)).rows, [{ id: 1 }]);
  } finally {
    await dev.pg.close();
  }
});

test('cross-circle read-only projection: live updates, isolation, discover, multi-circle query, and revocation', async () => {
  const dev = await projectionFixture();
  try {
    const owner = dev.api(await dev.login('owner@dev.local'));
    const { circles } = await owner('/me');
    const source = circles.find((c: { slug: string }) => c.slug === 'family');
    const target = circles.find((c: { slug: string }) => c.slug === 'japan-trip');

    // Create a third circle for multi-circle query testing
    const { circle: third } = await owner('/circles', 'POST', { name: 'Notes', slug: 'notes', template: 'starter' }, 201);

    // Mint an owner agent token reaching both source and target
    const ownerTok = await owner('/tokens', 'POST', {
      label: 'Owner agent', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id, third.id],
    }, 201);
    const ownerAgent = { call: dev.call.bind(null, ownerTok.token) };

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
      expected_head: third.head_commit_id,
      message: 'Seed tags',
      sql: `CREATE TABLE tags (contact_id int PRIMARY KEY, label text NOT NULL);
            INSERT INTO tags VALUES (1, 'vip'), (3, 'core')`,
    });

    for (const circle of ['family', 'japan-trip']) {
      await ownerAgent.call('webhooks', {
        action: 'create', circle, url: 'https://receiver.example.com/' + circle,
        tables_filter: ['public_contacts'], ignore_self: false,
      });
    }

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

    assert.deepEqual(created.projection.columns, [
      { name: 'id', type: 'integer' }, { name: 'name', type: 'text' },
    ]);
    assert.deepEqual(created.projection.warnings, []);
    const sourceTok = await owner('/tokens', 'POST', {
      label: 'Source-only', scopes: ['read', 'write'], allowed_circle_ids: [source.id],
    }, 201);
    const sourceAgent = { call: dev.call.bind(null, sourceTok.token) };
    const [outgoing] = (await sourceAgent.call('projections', { action: 'list', circle: 'family' })).projections;
    assert.equal(outgoing.target_circle.slug, 'japan-trip');
    assert.equal(outgoing.target_circle.name, target.name);
    assert.equal(outgoing.created_by_email, 'owner@dev.local');
    assert.equal(outgoing.created_by_agent, 'Owner agent');

    await owner('/circles/family/members/member%40dev.local', 'PATCH', { role: 'reader' });
    const reader = dev.api(await dev.login('member@dev.local'));
    const readerToken = await reader('/tokens', 'POST', {
      label: 'Source reader', scopes: ['read'], allowed_circle_ids: [source.id],
    }, 201);
    for (const list of [
      await reader('/circles/family/projections'),
      await dev.call(readerToken.token, 'projections', { action: 'list', circle: 'family' }),
    ]) {
      const [projection] = list.projections;
      assert.deepEqual(projection.target_circle, { id: null, slug: null, name: 'Another circle' });
      assert.equal(projection.created_by_email, 'owner@dev.local');
      assert.match(projection.select_sql, /FROM contacts/);
      assert.equal(projection.can_revoke, false);
    }

    await owner('/circles/family/members/member%40dev.local', 'PATCH', { role: 'owner' });
    const [restOutgoing] = (await reader('/circles/family/projections')).projections;
    assert.deepEqual(restOutgoing.target_circle, { id: target.id, slug: target.slug, name: target.name });
    assert.equal(restOutgoing.created_by_email, 'owner@dev.local');
    assert.equal(restOutgoing.created_by_agent, 'Owner agent');

    const skip = await ownerAgent.call('commit', {
      circle: 'family', message: 'No matches', sql: 'UPDATE contacts SET name = name WHERE id = 0',
    });
    assert.equal(skip.skipped, true);
    assert.equal(skip.head, 2);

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
    const targetAgent = { call: dev.call.bind(null, targetTok.token) };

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

    const hint = await targetAgent.call('query', {
      circles: ['japan-trip', 'notes'], sql: 'SELECT * FROM "japan-trip".public_contacts',
    }, 400);
    assert.match(hint.error, /write japan_trip\.public_contacts instead of "japan-trip"\.public_contacts/);
    await ownerAgent.call('commit', {
      circle: 'notes', message: 'Another files table', sql: 'CREATE TABLE public_contacts (id int PRIMARY KEY)',
    });
    const ambiguous = await targetAgent.call('query', {
      circles: ['japan-trip', 'notes'], sql: 'SELECT * FROM public_contacts',
    }, 400);
    assert.match(ambiguous.error, /Table "public_contacts" exists in circles japan_trip and notes.*japan_trip\.public_contacts or notes\.public_contacts/);
    assert.deepEqual((await targetAgent.call('query', {
      circles: ['japan-trip', 'notes'],
      sql: 'WITH public_contacts AS (SELECT 42 AS id) SELECT * FROM public_contacts',
    })).rows, [{ id: 42 }]);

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

    // Revoke from source side with a token that cannot access the target.
    await sourceAgent.call('projections', { action: 'revoke', projection_id: created.projection.id });
    const sent = dev.deliveries.map((delivery) => JSON.parse(delivery.body));
    for (const circle of ['family', 'japan-trip']) {
      const feed = (await ownerAgent.call('changes', { circle })).commits;
      const history = (await ownerAgent.call('history', { circle, action: 'log' })).commits;
      assert.deepEqual(feed.map((c: { head: number }) => c.head), feed.map((_: unknown, i: number) => i + 1));
      assert.deepEqual(history.map((c: { parent_commit_id: string | null }) => c.parent_commit_id),
        [...history.slice(1).map((c: { id: string }) => c.id), null]);
      const projected = feed.filter((c: { summary: string }) => c.summary.startsWith('Projection '));
      assert.equal(projected.length, 2);
      assert.match(projected[0].summary, /published from family into japan-trip/);
      assert.match(projected[1].summary, /revoked from family into japan-trip/);
      assert.deepEqual(projected.map((c: { schema: boolean; row_changes_count: number; tables_touched: string[] }) =>
        [c.schema, c.row_changes_count, c.tables_touched]), [
        [true, 0, ['public_contacts']], [true, 0, ['public_contacts']],
      ]);
      assert.deepEqual(sent.filter((d) => d.circle === circle).map((d) => d.commit_id),
        projected.map((c: { commit_id: string }) => c.commit_id));
    }

    // Further reads fail cleanly
    await targetAgent.call('query', {
      circle: 'japan-trip',
      sql: 'SELECT * FROM public_contacts',
    }, 400);
    assert.equal((await owner('/circles/family/projections')).projections.length, 0);
    assert.equal((await owner('/circles/japan-trip/projections')).projections.length, 0);
  } finally {
    await dev.pg.close();
  }
});

test('projection permissions: allow_agent_ddl, unauthorized users, revoke from target side, and circle deletion cleanup', async () => {
  const dev = await projectionFixture();
  try {
    const owner = dev.api(await dev.login('owner@dev.local'));
    const { circles } = await owner('/me');
    const source = circles.find((c: { slug: string }) => c.slug === 'family');
    const target = circles.find((c: { slug: string }) => c.slug === 'japan-trip');

    // Add a second human (bob) as reader on target only (not a member of source)
    await owner('/circles/japan-trip/members', 'POST', { email: 'bob@dev.local', role: 'reader' }, 201);
    const bob = dev.api(await dev.login('bob@dev.local'));

    // Seed source table
    const ownerTok = await owner('/tokens', 'POST', {
      label: 'Owner agent', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id],
    }, 201);
    const ownerAgent = { call: dev.call.bind(null, ownerTok.token) };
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

    for (const circle of ['family', 'japan-trip']) {
      await ownerAgent.call('webhooks', {
        action: 'create', circle, url: 'https://receiver.example.com/' + circle,
        tables_filter: ['shared_items'], ignore_self: false,
      });
    }

    // Human creates via REST API even while allow_agent_ddl is false
    const { projection: p1 } = await owner('/projections', 'POST', {
      source_circle: 'family',
      target_circle: 'japan-trip',
      view_name: 'shared_items',
      select_sql: 'SELECT * FROM items',
    }, 201);

    assert.match(p1.warnings[0], /frozen at creation time/);
    assert.deepEqual(p1.columns, [{ name: 'id', type: 'integer' }, { name: 'title', type: 'text' }]);
    await ownerAgent.call('commit', {
      circle: 'family', message: 'Extend source',
      sql: `CREATE TABLE campaigns (id serial PRIMARY KEY, owner text, trigger text, enable text,
        disable text, rename text, attach text, detach text, partition text);
        ALTER TABLE campaigns ADD COLUMN rule text;
        INSERT INTO campaigns(owner, trigger, enable, disable, rename, attach, detach, partition, rule)
        VALUES ('a','v','v','v','v','v','v','v','v');
        UPDATE campaigns SET owner='b', rule='updated' WHERE id=1;
        ALTER TABLE items ADD COLUMN extra text`,
    });
    const campaigns = await ownerAgent.call('query', {
      circle: 'family', sql: 'SELECT owner, rule, trigger, enable, disable, rename, attach, detach, partition FROM campaigns WHERE owner=$1',
      params: ['b'],
    });
    assert.deepEqual(campaigns.rows, [{
      owner: 'b', rule: 'updated', trigger: 'v', enable: 'v', disable: 'v', rename: 'v',
      attach: 'v', detach: 'v', partition: 'v',
    }]);
    assert.deepEqual((await ownerAgent.call('query', {
      circle: 'japan-trip', sql: 'SELECT * FROM shared_items',
    })).rows, [{ id: 1, title: 'Passport' }]);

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

    const sent = dev.deliveries.map((delivery) => JSON.parse(delivery.body));
    for (const circle of ['family', 'japan-trip']) {
      const delivered = sent.filter((d) => d.circle === circle);
      assert.equal(delivered.length, 2);
      assert.match(delivered[0].summary, /published/);
      assert.match(delivered[1].summary, /revoked/);
      const { commits } = await ownerAgent.call('history', { circle, action: 'log' });
      assert.equal(commits[0].author_email, 'bob@dev.local');
      const diff = await ownerAgent.call('history', { circle, action: 'diff', commit_id: commits[0].id });
      assert.match(diff.commit.sql_text, /^DROP VIEW "shared_items"/);
      assert.deepEqual(diff.changes, []);
    }

    // Recreate projection and test deleting source circle cleans up views without Postgres dependency errors
    const { circle: tempSource } = await owner('/circles', 'POST', { name: 'Temp Source', slug: 'temp-src', template: 'starter' }, 201);
    const { circle: tempTarget } = await owner('/circles', 'POST', { name: 'Temp Target', slug: 'temp-tgt', template: 'starter' }, 201);
    const tempTok = await owner('/tokens', 'POST', {
      label: 'Temp agent', scopes: ['read', 'write'], allowed_circle_ids: [tempSource.id, tempTarget.id],
    }, 201);
    const tempAgent = { call: dev.call.bind(null, tempTok.token) };
    await tempAgent.call('commit', {
      circle: 'temp-src',
      expected_head: tempSource.head_commit_id,
      message: 'Seed',
      sql: "CREATE TABLE docs (id int PRIMARY KEY, body text); INSERT INTO docs VALUES (1, 'hello')",
    });
    const counted = await tempAgent.call('projections', {
      action: 'create',
      source_circle: 'temp-src',
      target_circle: 'temp-tgt',
      view_name: 'shared_docs',
      select_sql: 'SELECT count(*) AS total FROM docs',
    });

    assert.deepEqual(counted.projection.warnings, []);
    assert.deepEqual(counted.projection.columns, [{ name: 'total', type: 'bigint' }]);

    // Delete source circle directly in Postgres -> BEFORE DELETE trigger drops projection views cleanly!
    await dev.pg.query('DELETE FROM public.circles WHERE id = $1', [tempSource.id]);
    const remaining = await dev.pg.query('SELECT * FROM public.circle_projections WHERE source_circle_id = $1', [tempSource.id]);
    assert.equal(remaining.rows.length, 0);
    // Target view is gone
    await tempAgent.call('query', { circle: 'temp-tgt', sql: 'SELECT * FROM shared_docs' }, 400);
  } finally {
    await dev.pg.close();
  }
});

test('Shared views UI in public/app.js keeps strict CSP and uses confirmModal for revoke', async () => {
  const js = readFileSync('public/app.js', 'utf8');
  assert.ok(js.includes("loadCircleProjections"), 'viewCircle loads projections');
  assert.ok(js.includes("'Shared views'"), 'renders Shared views card');
  assert.ok(js.includes("confirmModal"), 'uses modal confirmation for revoke');
  assert.ok(!/innerHTML|javascript:|on[a-z]+s*=s*['"]/i.test(js.slice(js.indexOf('function loadCircleProjections'), js.indexOf('function circleMemberRow'))));
});

test('REST and MCP report caller SQL errors and late projection cardinality failures', { timeout: 60_000 }, async () => {
  const dev = await projectionFixture();
  try {
    const owner = dev.api(await dev.login('owner@dev.local'));
    const { circle: source } = await owner('/circles/family');
    const { circle: target } = await owner('/circles/japan-trip');
    const token = await owner('/tokens', 'POST', {
      label: 'Both circles', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id],
    }, 201);
    const call = (name: string, args: object, status = 200) => dev.call(token.token, name, args, status);
    const commit = (sql: string, status = 200) =>
      call('commit', { circle: 'family', sql, message: 'Exercise SQL errors' }, status);
    const assertInvalid = (body: { code: string; sqlstate: string; error: string }, state: string, message: RegExp) => {
      assert.equal(body.code, 'invalid_sql');
      assert.equal(body.sqlstate, state);
      assert.match(body.error, message);
    };
    const checkQuery = async (circle: string, input: { sql: string; params?: number[] }, state: string, message: RegExp) => {
      assertInvalid(await owner('/circles/' + circle + '/query', 'POST', input, 400), state, message);
      assertInvalid(await call('query', { circle, ...input }, 400), state, message);
    };

    await commit('CREATE TABLE cardinality_probe(id int PRIMARY KEY); INSERT INTO cardinality_probe VALUES (1)');
    const projection = {
      source_circle: source.id, target_circle: target.id, view_name: 'scalar_probe',
      select_sql: 'SELECT (SELECT id FROM cardinality_probe) AS id FROM cardinality_probe',
    };
    await owner('/projections', 'POST', projection, 201);
    await commit('INSERT INTO cardinality_probe VALUES (2)');

    const cardinality = /more than one row returned/;
    await checkQuery('family', { sql: projection.select_sql }, '21000', cardinality);
    await checkQuery('japan-trip', { sql: 'SELECT id FROM scalar_probe' }, '21000', cardinality);
    const failedCommit = await commit(
      'INSERT INTO cardinality_probe VALUES ((SELECT id FROM cardinality_probe))', 400,
    );
    assertInvalid(failedCommit, '21000', cardinality);
    assert.equal(failedCommit.rolled_back, true);

    const unsupported = { sql: 'SELECT 1 WHERE generate_series(1,2) = 1' };
    const setReturning = /set-returning functions are not allowed in WHERE/;
    await checkQuery('family', unsupported, '0A000', setReturning);
    const invalidProjection = { ...projection, view_name: 'invalid_probe', select_sql: unsupported.sql };
    assertInvalid(await owner('/projections', 'POST', invalidProjection, 400), '0A000', setReturning);
    assertInvalid(await call('projections', { action: 'create', ...invalidProjection }, 400), '0A000', setReturning);

    for (const params of [[], [1, 2]]) {
      await checkQuery('family', { sql: 'SELECT $1::int AS id', params }, '08P01',
        new RegExp('bind message supplies ' + params.length + ' parameters'));
    }
    await checkQuery('family', { sql: 'SELECT ' + Array(5000).fill('1').join('+') + ' AS id' },
      '26000', /unnamed prepared statement does not exist/);
    // Just over Postgres' 1 GB value limit, so it fails before allocating. Smaller sizes really allocate
    // the memory and can push a container with parallel workers past its limit.
    await checkQuery('family', { sql: "SELECT repeat('x',1100000000) AS value" }, '54000', /requested length too large/);
  } finally {
    await dev.pg.close();
  }
});

test('projection create and revoke credit the agent and discovery shows the view comment', async () => {
  const dev = await projectionFixture();
  try {
    const owner = dev.api(await dev.login('owner@dev.local'));
    const { circle: source } = await owner('/circles/family');
    const { circle: target } = await owner('/circles/japan-trip');
    const token = await owner('/tokens', 'POST', {
      label: 'Publisher', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id],
    }, 201);
    const create = {
      action: 'create', source_circle: source.id, target_circle: target.id, view_name: 'public_notes',
      select_sql: 'SELECT 1 AS id', description: "The team's \\ shared notes", agent_label: 'Publish bot',
    };
    const { projection } = await dev.call(token.token, 'projections', create, 200, { 'X-Agent-Label': 'ignored' });
    const discover = async (secret: string) => {
      const result = await dev.call(secret, 'discover', { circle: target.id });
      return result.circles[0].tables.find((table: { name: string }) => table.name === 'public_notes');
    };
    const view = await discover(token.token);
    assert.equal(view.comment, create.description);
    assert.deepEqual(view.projection, {
      source_circle: { id: source.id, slug: source.slug, name: source.name }, description: create.description,
    });
    const reader = await owner('/tokens', 'POST', {
      label: 'Target reader', scopes: ['read'], allowed_circle_ids: [target.id],
    }, 201);
    assert.deepEqual((await discover(reader.token)).projection, { source_circle: null, description: create.description });

    const revoke = { action: 'revoke', projection_id: projection.id };
    await dev.call(token.token, 'projections', revoke, 400, { 'X-Agent-Label': 'invalid@label' });
    await dev.call(token.token, 'projections', revoke, 200, { 'X-Agent-Label': 'Revoke bot' });
    for (const circle of [source.id, target.id]) {
      const log = await dev.call(token.token, 'history', { circle, action: 'log', limit: 2 });
      assert.deepEqual(log.commits.map((row: { author_agent_label: string }) => row.author_agent_label),
        ['Publisher (Revoke bot)', 'Publisher (Publish bot)']);
    }
  } finally {
    await dev.pg.close();
  }
});

test('projection create rejects reserved or blocked view_name identifiers that agents cannot query', async () => {
  const dev = await projectionFixture();
  try {
    const owner = dev.api(await dev.login('owner@dev.local'));
    const { circle: source } = await owner('/circles/family');
    const { circle: target } = await owner('/circles/japan-trip');
    const token = await owner('/tokens', 'POST', {
      label: 'Publisher', scopes: ['read', 'write'], allowed_circle_ids: [source.id, target.id],
    }, 201);
    for (const view_name of ['role', 'public', 'only', 'pg_items', 'sc_items', 'update', 'delete', 'insert', 'returning']) {
      await owner('/projections', 'POST', {
        source_circle: source.id, target_circle: target.id, view_name, select_sql: 'SELECT 1 AS id',
      }, 400);
      await dev.call(token.token, 'projections', {
        action: 'create', source_circle: source.id, target_circle: target.id, view_name, select_sql: 'SELECT 1 AS id',
      }, 400);
    }
  } finally {
    await dev.pg.close();
  }
});
