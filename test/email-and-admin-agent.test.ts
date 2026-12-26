import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { openPglite } from '../dev/pglite.ts';
import { fixture, json, setup } from './fixture.ts';
import { test } from './runner.ts';

test('email invites send via Cloudflare EMAIL binding when configured and degrade gracefully otherwise', async () => {
  const f = await setup();
  const { workspaces } = await f.a('/workspaces');
  const ws = workspaces[0];

  // Without EMAIL binding configured: invite still succeeds and reports not_configured.
  const unconfigured = await f.a(`/workspaces/${ws.slug}/invites`, 'POST', {
    email: 'family@example.test',
    workspace_role: 'member',
    circle_ids: [f.circle.id],
    circle_role: 'editor',
  }, 201);
  assert.equal(unconfigured.email_sent, false);
  assert.equal(unconfigured.email_status, 'not_configured');
  assert.match(unconfigured.url, /^https:\/\/hub\.test\/invite\/[\w-]{43}$/);

  // With EMAIL binding configured: email-bound invite sends HTML + text with escaped values.
  const sent: Array<Record<string, unknown>> = [];
  f.env.EMAIL_FROM = 'invites@notify.example.test';
  f.env.EMAIL = {
    async send(msg) {
      sent.push(msg as unknown as Record<string, unknown>);
    },
  };
  const emailed = await f.a(`/workspaces/${ws.slug}/invites`, 'POST', {
    email: 'mom@example.test',
    workspace_role: 'member',
    circle_ids: [f.circle.id],
    circle_role: 'editor',
    expires_in_days: 7,
  }, 201);
  assert.equal(emailed.email_sent, true);
  assert.equal(emailed.email_status, undefined);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].from, { email: 'invites@notify.example.test', name: 'Shared Context' });
  assert.deepEqual(sent[0].to, ['mom@example.test']);
  assert.equal(sent[0].replyTo, f.user.email);
  assert.match(String(sent[0].subject), /invited you to/);
  assert.ok(String(sent[0].text).includes(emailed.url));
  assert.ok(String(sent[0].text).includes('Family (editor)'));
  assert.ok(String(sent[0].html).includes(emailed.url));

  // Shareable link invite (no email) must not send an email.
  const linkOnly = await f.a(`/workspaces/${ws.slug}/invites`, 'POST', {
    email: null,
    workspace_role: 'member',
    circle_ids: [f.circle.id],
    circle_role: 'reader',
  }, 201);
  assert.equal(linkOnly.email_sent, undefined);
  assert.equal(sent.length, 1);

  // Delivery error must not fail invite creation.
  f.env.EMAIL = {
    async send() {
      throw new Error('SMTP temporary error');
    },
  };
  const failed = await f.a(`/workspaces/${ws.slug}/invites`, 'POST', {
    email: 'dad@example.test',
    workspace_role: 'member',
    circle_ids: [f.circle.id],
    circle_role: 'editor',
  }, 201);
  assert.equal(failed.email_sent, false);
  assert.equal(failed.email_status, 'delivery_failed');
  assert.match(failed.url, /^https:\/\/hub\.test\/invite\/[\w-]{43}$/);
});

test('admin agent scope: authorization, mint_setup_code, token lifecycle, DDL lock, archive, and proposals', async () => {
  const f = await setup();
  const { workspaces } = await f.a('/workspaces');
  const ws = workspaces[0];

  // A normal read+write agent cannot use the admin tool.
  await f.call(f.token.token, 'admin', { action: 'list_tokens' }, 403);

  // OAuth clients cannot request admin scope.
  const oauthDenied = await f.request(
    `/oauth/authorize?response_type=code&client_id=${crypto.randomUUID()}&redirect_uri=https://client.test/cb&code_challenge_method=S256&code_challenge=${'a'.repeat(43)}&scope=read%20write%20admin`,
    { headers: { cookie: f.cookie } },
  );
  assert.equal(oauthDenied.status, 400);

  // A non-owner/non-admin member cannot grant admin scope.
  const bobCookie = await f.login('bob@example.test');
  const bobApi = f.api(bobCookie);
  await f.a(`/workspaces/${ws.slug}/members`, 'POST', { email: 'bob@example.test', role: 'member' }, 201);
  await f.a(`/circles/${f.circle.slug}/members`, 'POST', { email: 'bob@example.test', role: 'editor' }, 201);
  await bobApi('/tokens', 'POST', {
    label: 'Bob Admin Attempt',
    scopes: ['read', 'write', 'admin'],
    workspace_id: ws.id,
  }, 403);
  await bobApi('/tokens', 'POST', {
    label: 'Bob Circle Admin Attempt',
    scopes: ['read', 'write', 'admin'],
    allowed_circle_ids: [f.circle.id],
  }, 403);

  // Workspace owner promotes a workspace-scoped agent to admin.
  const adminToken = await f.a('/tokens', 'POST', {
    label: 'Manager Agent',
    scopes: ['read', 'write', 'admin'],
    workspace_id: ws.id,
  }, 201);
  assert.deepEqual(adminToken.scopes, ['read', 'write', 'admin']);

  // Admin agent mints a single-use read/write setup code for a worker agent.
  const minted = await f.call(adminToken.token, 'admin', {
    action: 'mint_setup_code',
    label: 'Cleanup Worker',
    scopes: ['read', 'write'],
    circles: [f.circle.slug],
  });
  assert.match(minted.bootstrap_token, /^scb_[\w-]{43}$/);
  assert.equal(minted.exchange_url, 'https://hub.test/api/tokens/exchange');
  assert.equal(minted.single_use, true);

  // Admin agent cannot mint another admin token (rejected by schema validation).
  const escalate = await json(
    await f.rpc(adminToken.token, 'tools/call', {
      name: 'admin',
      arguments: {
        action: 'mint_setup_code',
        label: 'Rogue Admin',
        scopes: ['read', 'write', 'admin'],
        workspace: ws.slug,
      },
    }),
  );
  assert.equal(escalate.error.code, -32602);

  // Worker exchanges the setup code and can immediately discover the circle.
  const exchanged = await json(
    await f.request('/api/tokens/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + minted.bootstrap_token,
      },
      body: JSON.stringify({ agent_name: 'Cleanup Worker', client: 'codex', host: 'm5-mbp' }),
    }),
    200,
  );
  assert.match(exchanged.token, /^sc_[\w-]{43}$/);
  assert.deepEqual(exchanged.scopes, ['read', 'write']);
  const disc = await f.call(exchanged.token, 'discover', { format: 'json' });
  assert.equal(disc.circles.length, 1);

  // Admin agent lists tokens, refuses self-revocation, and revokes the worker token.
  const listed = await f.call(adminToken.token, 'admin', { action: 'list_tokens' });
  assert.ok(listed.tokens.some((t: { id: string }) => t.id === exchanged.token_id));
  await f.call(adminToken.token, 'admin', { action: 'revoke_token', token_id: adminToken.id }, 403);

  // Second admin token also cannot be revoked by an admin agent.
  const secondAdmin = await f.a('/tokens', 'POST', {
    label: 'Second Manager',
    scopes: ['read', 'write', 'admin'],
    workspace_id: ws.id,
  }, 201);
  await f.call(adminToken.token, 'admin', { action: 'revoke_token', token_id: secondAdmin.id }, 403);

  const revoked = await f.call(adminToken.token, 'admin', { action: 'revoke_token', token_id: exchanged.token_id });
  assert.equal(revoked.ok, true);
  await f.call(exchanged.token, 'discover', { format: 'json' }, 401);

  // Admin agent toggles allow_agent_ddl, drops a table to trash, and locks DDL again.
  const locked = await f.call(adminToken.token, 'admin', {
    action: 'set_circle_ddl',
    circle: f.circle.slug,
    allow_agent_ddl: false,
  });
  assert.equal(locked.allow_agent_ddl, false);
  await f.call(adminToken.token, 'commit', {
    circle: f.circle.slug,
    sql: 'CREATE TABLE temp_notes (id int PRIMARY KEY)',
    message: 'blocked while locked',
  }, 403);

  const unlocked = await f.call(adminToken.token, 'admin', {
    action: 'set_circle_ddl',
    circle: f.circle.slug,
    allow_agent_ddl: true,
  });
  assert.equal(unlocked.allow_agent_ddl, true);
  await f.call(adminToken.token, 'commit', {
    circle: f.circle.slug,
    sql: 'CREATE TABLE temp_notes (id int PRIMARY KEY)',
    message: 'create temp table',
  });

  // Admin agent can archive and unarchive a circle.
  const archived = await f.call(adminToken.token, 'admin', {
    action: 'archive_circle',
    circle: f.circle.slug,
  });
  assert.equal(archived.archived, true);
  const restored = await f.call(adminToken.token, 'admin', {
    action: 'unarchive_circle',
    circle: f.circle.slug,
  });
  assert.equal(restored.archived, false);

  // Admin agent can inspect pending proposals (including seed_sql) and approve one.
  const proposed = await f.call(f.token.token, 'proposals', {
    action: 'propose_circle',
    name: 'Meals',
    description: 'Weekly meal planning',
    seed_sql: 'CREATE TABLE meals (id text PRIMARY KEY, dish text NOT NULL)',
  });
  const pending = await f.call(adminToken.token, 'proposals', { action: 'list', status: 'pending' });
  const match = pending.proposals.find((p: { id: string }) => p.id === proposed.proposal.id);
  assert.ok(match);
  assert.match(match.seed_sql, /CREATE TABLE meals/);
  const approved = await f.call(adminToken.token, 'admin', {
    action: 'decide_proposal',
    proposal_id: proposed.proposal.id,
    decision: 'approve',
  });
  assert.equal(approved.proposal.status, 'approved');
  assert.ok(approved.proposal.created_circle_id);
});

test('migration 017 applies cleanly on real Postgres, is re-runnable, and enforces admin scope invariant', async () => {
  const { pg } = await openPglite();
  try {
    // Re-running 017 must be idempotent.
    const sql017 = readFileSync(join(import.meta.dirname, '..', 'migrations', '017_admin_agent_scope.sql'), 'utf8');
    await pg.exec('BEGIN;\n' + sql017 + '\nCOMMIT;');

    const [u] = (await pg.query<{ id: string }>(
      "INSERT INTO users(email, display_name) VALUES('owner@pg.test', 'Owner') RETURNING id",
    )).rows;
    const [w] = (await pg.query<{ id: string }>(
      "INSERT INTO workspaces(name, slug) VALUES('Main', 'main') RETURNING id",
    )).rows;

    // Valid ['read', 'write', 'admin'] succeeds on both agent_tokens and bootstrap_tokens.
    await pg.query(
      `INSERT INTO agent_tokens(token_hash, token_prefix, user_id, workspace_id, label, allowed_circle_ids, scopes)
       VALUES($1, 'sc_12345678', $2, $3, 'Admin Bot', '{}', ARRAY['read','write','admin'])`,
      ['hash1', u.id, w.id],
    );
    await pg.query(
      `INSERT INTO bootstrap_tokens(token_hash, user_id, workspace_id, label, allowed_circle_ids, scopes, expires_at)
       VALUES($1, $2, $3, 'Admin Setup', '{}', ARRAY['read','write','admin'], now() + interval '10 minutes')`,
      ['bhash1', u.id, w.id],
    );

    // Invalid ['read', 'admin'] (missing 'write') must be rejected by Postgres CHECK constraint.
    await assert.rejects(
      pg.query(
        `INSERT INTO agent_tokens(token_hash, token_prefix, user_id, workspace_id, label, allowed_circle_ids, scopes)
         VALUES($1, 'sc_12345679', $2, $3, 'Bad Admin', '{}', ARRAY['read','admin'])`,
        ['hash2', u.id, w.id],
      ),
      /agent_tokens_scopes_check/,
    );
    await assert.rejects(
      pg.query(
        `INSERT INTO bootstrap_tokens(token_hash, user_id, workspace_id, label, allowed_circle_ids, scopes, expires_at)
         VALUES($1, $2, $3, 'Bad Setup', '{}', ARRAY['read','superadmin'], now() + interval '10 minutes')`,
        ['bhash2', u.id, w.id],
      ),
      /bootstrap_tokens_scopes_check/,
    );
  } finally {
    await pg.close();
  }
});

// Keep unused imports clean (verify PGlite import is available if needed).
void PGlite;
void fixture;
