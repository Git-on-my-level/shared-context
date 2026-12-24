import assert from 'node:assert/strict';
import { z } from 'zod';
import { openPglite } from '../dev/pglite.ts';
import { findSecret, type SecretRule } from '../src/secret-guard.ts';
import { random } from '../src/crypto.ts';
import { validationIssues } from '../src/model.ts';
import { appFixture, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

// Fake credentials are assembled at run time so no scanner mistakes this file for a leak.
const body = 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9r';
const secrets: [SecretRule, string][] = [
  ['openai_key', 'sk-' + 'proj-' + body],
  ['openai_key', 'sk-' + body],
  ['anthropic_key', 'sk-' + 'ant-api03-' + body],
  ['stripe_key', 'sk_' + 'live_' + body],
  ['stripe_key', 'rk_' + 'live_' + body],
  ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'].map((prefix): [SecretRule, string] => ['github_token', prefix + body]),
  ['github_token', 'github' + '_pat_' + body],
  ['shared_context_token', 'sc' + '_' + body],
  ['shared_context_token', 'scb' + '_' + body],
  ['webhook_secret', 'whsec' + '_' + body],
  ['webhook_secret', 'whsec' + '_' + '0123456789abcdef'.repeat(4)],
  ['google_api_key', 'AI' + 'za' + body.slice(0, 35)],
  ['aws_access_key', 'AK' + 'IA' + 'ABCDEFGH12345678'],
  ['slack_token', 'xox' + 'b-123456789012-' + body],
  ...['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '].map((kind): [SecretRule, string] =>
    ['private_key', '-----BEGIN ' + kind + 'PRIVATE ' + 'KEY-----']),
];
const safe = [
  '84e8574b1c2d3e4f5061728394a5b6c7d8e9f001',
  '550e8400-e29b-41d4-a716-446655440000',
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'npx sc-mcp and bin/sc-mcp.mjs, public/sc-mcp.mjs',
  'Tokens start with "sc_" or scb_... and never go in rows',
  'sc_provision_circle sc_commit_seq_tmp sc_cleanup_circle_projections misc_settingsForAllUsers',
  'sc_YOUR_TOKEN_GOES_HERE scb_CODE sk-ant-... ghp_... github_pat_... whsec_... AIza... AKIA... xoxb-...',
  'CREATE TABLE sc_UserPreferencesArchive(id uuid)',
  'sc_2026_12_24_Backup.sql',
  'xoxb-your-token-here sk-proj-my-project-name-goes-here',
  'task-abcdefghijklmnopqrstuvwxyz disk-abcdefghijklmnopqrstuvwxyz',
  '/Volumes/scratch/worktrees/sc-secret-guard/src/secret-guard.ts',
  "SELECT id FROM tasks WHERE claimed_by = current_setting('app.token_id') AND id = ANY($1)",
  '-----BEGIN PUBLIC KEY-----',
  '-----BEGIN CERTIFICATE-----',
  'x' + 'AK' + 'IA' + 'ABCDEFGH12345678',
];

test('each credential format is recognized wherever it is embedded', async () => {
  for (const [rule, secret] of secrets) {
    for (const text of [secret, "INSERT INTO t VALUES ('" + secret + "')", 'KEY=' + secret, 'old_' + secret, "E'a\\n" + secret + "'"])
      assert.equal(findSecret(text), rule, rule);
    assert.equal(findSecret([1, null, { nested: [{ value: secret }] }]), rule);
    assert.equal(findSecret({ [secret]: true }), rule);
  }
});

test('ordinary identifiers, digests and documentation pass', async () => {
  for (const text of safe) assert.equal(findSecret(text), undefined, text);
  assert.equal(findSecret([undefined, null, 1, true, {}]), undefined);
});

test('generated hub tokens and setup codes are recognized', async () => {
  for (let i = 0; i < 200; i++)
    for (const prefix of ['sc_', 'scb_']) {
      const secret = prefix + random();
      assert.equal(findSecret('backup_' + secret + '_old.txt'), 'shared_context_token');
    }
});

test('repeated prefixes scan in linear time', async () => {
  const began = performance.now();
  for (const prefix of ['whsec_', 'sc_', 'sk-ant-', 'sk-proj-', 'xoxb-', '-----BEGIN '])
    findSecret(prefix.repeat(Math.ceil(250_000 / prefix.length)));
  assert.ok(performance.now() - began < 2000);
});

type Agent = Awaited<ReturnType<typeof open>>['f'];
async function open() {
  const { pg, database } = await openPglite();
  return { pg, f: await setupAgent(appFixture(database)) };
}
// Checks the whole wire response, so neither the text nor the structured copy can echo the secret.
async function rejected(f: Agent, rule: SecretRule, secret: string, tool: string, args: object, headers?: Record<string, string>) {
  const response = await f.rpc(f.token.token, 'tools/call', { name: tool, arguments: args }, 1, headers);
  const text = await response.text();
  assert.ok(!text.includes(secret) && !text.includes(body.slice(0, 12)), 'secret echoed for ' + rule);
  const { isError, structuredContent } = JSON.parse(text).result;
  assert.equal(isError, true);
  assert.deepEqual([structuredContent.status, structuredContent.code, structuredContent.rule], [400, 'secret_rejected', rule]);
  assert.ok(structuredContent.error.includes(rule));
}

test('commit rejects every credential format and leaves the head and database unchanged', async () => {
  const { pg, f } = await open();
  const logged: string[] = [];
  const original = { error: console.error, warn: console.warn, log: console.log };
  try {
    const initial = await f.commit('CREATE TABLE notes(id int PRIMARY KEY, body text)');
    const state = async () => [
      (await pg.query('SELECT * FROM commits ORDER BY seq')).rows,
      (await pg.query('SELECT * FROM commit_changes ORDER BY id')).rows,
      (await pg.query('SELECT id,head_commit_id FROM circles')).rows,
      (await f.run('query', { sql: 'SELECT * FROM notes' })).rows,
    ];
    const before = await state();
    console.error = console.warn = console.log = (...args: unknown[]) => void logged.push(args.join(' '));
    for (const [rule, secret] of secrets)
      await rejected(f, rule, secret, 'commit', { message: 'Add note', sql: `INSERT INTO notes VALUES (1,'${secret}')` });
    const [, secret] = secrets.find(([rule]) => rule === 'github_token')!;
    const insert = "INSERT INTO notes VALUES (1,'clean')";
    const bound = 'INSERT INTO notes VALUES (1,$1)';
    for (const args of [
      { message: 'Use ' + secret, sql: insert },
      { message: 'Bind', sql: bound, params: [secret] },
      { message: 'Bind JSON', sql: bound, params: [{ config: [{ key: secret }] }] },
      { message: 'Label', sql: insert, agent_label: secret },
      { message: 'Preview', sql: bound, params: [secret], dry_run: true },
    ]) await rejected(f, 'github_token', secret, 'commit', args);
    await rejected(f, 'github_token', secret, 'commit', { message: 'Header label', sql: insert }, { 'x-agent-label': secret });

    const rest = await f.request('/api/circles/family/commit', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + f.token.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'REST', sql: bound, params: [secret] }),
    });
    const text = await rest.text();
    assert.equal(rest.status, 400);
    assert.equal(JSON.parse(text).code, 'secret_rejected');
    assert.ok(!text.includes(secret));

    assert.deepEqual(await state(), before);
    assert.equal((await f.run('discover')).circles[0].head, initial.head);
    assert.ok(!logged.join('\n').includes(body.slice(0, 12)));
  } finally {
    Object.assign(console, original);
    await pg.close();
  }
});

test('commit accepts safe text in SQL, params and messages', async () => {
  const { pg, f } = await open();
  try {
    await f.commit('CREATE TABLE notes(id int PRIMARY KEY, body text)');
    for (const [id, text] of safe.entries())
      await f.run('commit', { message: text, sql: 'INSERT INTO notes VALUES ($1,$2)', params: [id, text] });
    await f.commit(`INSERT INTO notes VALUES (100,'${safe.slice(0, 6).join(' ')}')`);
    const { rows } = await f.run('query', { sql: 'SELECT body FROM notes WHERE id<100 ORDER BY id' });
    assert.deepEqual(rows.map((row: { body: string }) => row.body), safe);
  } finally {
    await pg.close();
  }
});

test('files rejects credentials in filenames and register fields and stays usable after a rejection', async () => {
  const { pg, f } = await open();
  try {
    await f.commit('CREATE TABLE files(file_id uuid PRIMARY KEY, title text, tags text, owned_by text, notes text)');
    const upload = { action: 'request_upload', mime_type: 'text/plain', size_bytes: 5 };
    for (const [rule, secret] of secrets)
      await rejected(f, rule, secret, 'files', { ...upload, filename: 'backup_' + secret + '.txt' });
    assert.equal((await f.run('files', { action: 'list', status: 'all' })).total, 0);

    const { file_id, upload_url } = await f.run('files', { ...upload, filename: 'sc-mcp notes.txt' });
    f.objects.set(upload_url.split('/put/')[1], 5);
    const { head } = (await f.run('discover')).circles[0];
    const finalize = { action: 'finalize_upload', file_id };
    for (const [rule, secret] of secrets)
      await rejected(f, rule, secret, 'files', { ...finalize, register: { notes: 'Key: ' + secret } });
    const [, secret] = secrets.find(([rule]) => rule === 'github_token')!;
    for (const extra of [
      { register: { title: secret } }, { register: { tags: ['ok', secret] } }, { register: { owned_by: secret } },
      { register: {}, agent_label: secret },
    ]) await rejected(f, 'github_token', secret, 'files', { ...finalize, ...extra });
    assert.equal((await f.run('files', { action: 'list', status: 'pending' })).total, 1);
    assert.equal((await f.run('discover')).circles[0].head, head);

    const done = await f.run('files', {
      ...finalize, register: { title: 'Setup for sc-mcp', tags: ['docs'], notes: 'Tokens look like sc_... at ' + safe[0] },
    });
    assert.equal(done.registered, true, JSON.stringify(done));
    // Retrying registration on a ready file takes a separate path and is guarded too.
    await rejected(f, 'github_token', secret, 'files', { ...finalize, register: { notes: secret } });
  } finally {
    await pg.close();
  }
});

test('registration rejects a credential in a filename stored before the guard existed', async () => {
  const { pg, f } = await open();
  try {
    await f.commit('CREATE TABLE files(file_id uuid PRIMARY KEY, title text)');
    const { file_id } = await f.run('files', { action: 'request_upload', filename: 'a.txt', mime_type: 'text/plain', size_bytes: 5 });
    const [rule, secret] = secrets[0];
    await pg.query('UPDATE public.files SET filename=$1 WHERE id=$2', [secret, file_id]);
    await rejected(f, rule, secret, 'files', { action: 'finalize_upload', file_id, register: { title: 'Clean' } });
  } finally {
    await pg.close();
  }
});

const hub = 'sc' + '_' + body;
const github = 'ghp' + '_' + body;

test('a hub token is rejected in labels and tags that are clipped to 40 characters', async () => {
  const { pg, f } = await open();
  try {
    await f.commit('CREATE TABLE files(file_id uuid PRIMARY KEY, title text, tags text)');
    const commit = { message: 'Label', sql: 'SELECT 1' };
    await rejected(f, 'shared_context_token', hub, 'commit', { ...commit, agent_label: hub });
    await rejected(f, 'shared_context_token', hub, 'commit', commit, { 'x-agent-label': hub });
    const { file_id } = await f.run('files', { action: 'request_upload', filename: 'a.txt', mime_type: 'text/plain', size_bytes: 5 });
    await rejected(f, 'shared_context_token', hub, 'files', { action: 'finalize_upload', file_id, register: { tags: [hub] } });
  } finally {
    await pg.close();
  }
});

test('unregistering a file rejects credentials in the label and the stored filename', async () => {
  const { pg, f } = await open();
  try {
    await f.commit('CREATE TABLE files(file_id uuid PRIMARY KEY, title text)');
    const { file_id } = await f.run('files', { action: 'request_upload', filename: 'a.txt', mime_type: 'text/plain', size_bytes: 5 });
    const { head } = await f.commit(`INSERT INTO files VALUES ('${file_id}','a')`);
    const remove = { action: 'delete', file_id, unregister: true };
    for (const [rule, secret] of [['github_token', github], ['shared_context_token', hub]] as const)
      await rejected(f, rule, secret, 'files', remove, { 'x-agent-label': secret });
    await pg.query('UPDATE public.files SET filename=$1 WHERE id=$2', [github, file_id]);
    await rejected(f, 'github_token', github, 'files', remove);
    assert.equal((await f.run('discover')).circles[0].head, head);
    assert.equal((await f.run('files', { action: 'list', status: 'all' })).total, 1);
    assert.deepEqual(f.deleted, []);

    await pg.query("UPDATE public.files SET filename='a.txt' WHERE id=$1", [file_id]);
    assert.equal((await f.run('files', remove)).unregistered, true);
  } finally {
    await pg.close();
  }
});

test('revert rejects credentials in agent_label and X-Agent-Label', async () => {
  const { pg, f } = await open();
  try {
    await f.commit('CREATE TABLE notes(id int PRIMARY KEY)');
    const { commit_id, head } = await f.commit('INSERT INTO notes VALUES (1)');
    const revert = { action: 'revert', commit_id };
    for (const [rule, secret] of [['github_token', github], ['shared_context_token', hub]] as const) {
      await rejected(f, rule, secret, 'history', { ...revert, agent_label: secret });
      await rejected(f, rule, secret, 'history', revert, { 'x-agent-label': secret });
    }
    assert.equal((await f.run('discover')).circles[0].head, head);
    assert.equal((await f.run('history', { ...revert, agent_label: 'Cleanup bot' })).head, head + 1);
  } finally {
    await pg.close();
  }
});

test('proposals reject credentials in every stored field', async () => {
  const { pg, f } = await open();
  try {
    const circle = { action: 'propose_circle', name: 'Plans', description: 'Shared plans' };
    const count = async () => (await pg.query('SELECT id FROM circle_proposals')).rows.length;
    for (const args of [
      { ...circle, name: github }, { ...circle, description: 'Use ' + github },
      { ...circle, seed_sql: `CREATE TABLE t(id text DEFAULT '${github}')` },
      { action: 'propose_description', circle: 'family', description: github },
    ]) await rejected(f, 'github_token', github, 'proposals', args);
    const rest = await f.request('/api/proposals', {
      method: 'POST',
      headers: { cookie: f.cookie, origin: 'https://hub.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...circle, description: github }),
    });
    const text = await rest.text();
    assert.equal(rest.status, 400);
    assert.equal(JSON.parse(text).code, 'secret_rejected');
    assert.ok(!text.includes(github));

    // A token label is stored with the proposal as its author.
    await pg.query('UPDATE agent_tokens SET label=$1', [github]);
    await rejected(f, 'github_token', github, 'proposals', circle);
    await pg.query("UPDATE agent_tokens SET label='Agent'");
    assert.equal(await count(), 0);
    await f.run('proposals', circle);
    assert.equal(await count(), 1);
  } finally {
    await pg.close();
  }
});

test('projections reject credentials on create and revoke', async () => {
  const { pg, f } = await open();
  try {
    const { circle } = await f.a('/circles', 'POST', { name: 'Work', slug: 'work', template: 'blank' }, 201);
    await f.a('/tokens/' + f.token.id, 'PATCH', { allowed_circle_ids: [f.circle.id, circle.id], workspace_id: null, scopes: ['read', 'write'] });
    await f.run('commit', { circle: 'family', message: 'Add notes', sql: 'CREATE TABLE notes(id int PRIMARY KEY, body text)' });
    const create = { action: 'create', source_circle: 'family', target_circle: 'work', view_name: 'shared_notes', select_sql: 'SELECT id FROM notes' };
    const select_sql = `SELECT id FROM notes WHERE body='${github}'`;
    for (const extra of [{ select_sql }, { description: github }, { agent_label: github }])
      await rejected(f, 'github_token', github, 'projections', { ...create, ...extra });
    await rejected(f, 'shared_context_token', hub, 'projections', create, { 'x-agent-label': hub });
    const { action: _, ...input } = create;
    const denied = await f.a('/projections', 'POST', { ...input, select_sql }, 400);
    assert.equal(denied.code, 'secret_rejected');
    assert.ok(!JSON.stringify(denied).includes(github));
    assert.equal((await f.run('projections', { action: 'list' })).total, 0);

    const { projection } = await f.run('projections', create);
    const revoke = { action: 'revoke', projection_id: projection.id };
    await rejected(f, 'github_token', github, 'projections', { ...revoke, agent_label: github });
    await rejected(f, 'shared_context_token', hub, 'projections', revoke, { 'x-agent-label': hub });
    assert.equal((await f.run('projections', { action: 'list' })).total, 1);
    assert.equal((await f.run('projections', revoke)).ok, true);
  } finally {
    await pg.close();
  }
});

test('validation errors redact credentials sent as field names', async () => {
  const issues = (schema: z.ZodType, value: unknown) => validationIssues(schema.safeParse(value).error!);
  const schema = z.strictObject({ nested: z.record(z.string(), z.int()).optional() });
  const redacted = '[redacted_secret_key]';
  assert.deepEqual(issues(schema, { extra: 1 }), [{ field: 'extra', message: 'extra: Unrecognized key: "extra"' }]);
  for (const [, secret] of secrets) {
    const message = `Unrecognized keys: "${redacted}", "extra"`;
    assert.deepEqual(issues(schema, { [secret]: 1, extra: 1 }), [
      { field: redacted, message: redacted + ': ' + message }, { field: 'extra', message: 'extra: ' + message },
    ]);
    const nested = issues(schema, { nested: { [secret]: 'x' } });
    assert.equal(nested[0].field, 'nested.' + redacted);
    assert.ok(!JSON.stringify(nested).includes(secret));
  }

  const { pg, f } = await open();
  try {
    const args = { message: 'Add', sql: 'SELECT 1', [github]: true };
    const mcp = await (await f.rpc(f.token.token, 'tools/call', { name: 'commit', arguments: args })).text();
    const rest = await f.request('/api/circles/family/commit', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + f.token.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    assert.equal(rest.status, 400);
    for (const text of [mcp, await rest.text()]) {
      assert.ok(text.includes(redacted), text);
      assert.ok(!text.includes(body.slice(0, 12)));
    }
  } finally {
    await pg.close();
  }
});

test('stored token label containing a credential is rejected on commit, revert, delete and projections', async () => {
  const { pg, f } = await open();
  try {
    const { circle } = await f.a('/circles', 'POST', { name: 'Work', slug: 'work', template: 'blank' }, 201);
    await f.a('/tokens/' + f.token.id, 'PATCH', { allowed_circle_ids: [f.circle.id, circle.id], workspace_id: null, scopes: ['read', 'write'] });
    await f.run('commit', { circle: 'family', message: 'Init', sql: 'CREATE TABLE notes(id int PRIMARY KEY); CREATE TABLE files(file_id uuid PRIMARY KEY, title text); INSERT INTO notes VALUES (1)' });
    const { commit_id } = await f.run('commit', { circle: 'family', message: 'Add 2', sql: 'INSERT INTO notes VALUES (2)' });
    const { file_id } = await f.run('files', { circle: 'family', action: 'request_upload', filename: 'a.txt', mime_type: 'text/plain', size_bytes: 5 });
    const { head } = await f.run('commit', { circle: 'family', message: 'Reg', sql: `INSERT INTO files VALUES ('${file_id}','a')` });
    const { projection } = await f.run('projections', {
      action: 'create', source_circle: 'family', target_circle: 'work', view_name: 'v1', select_sql: 'SELECT id FROM notes',
    });

    await pg.query('UPDATE agent_tokens SET label=$1 WHERE id=$2', [github, f.token.id]);
    await rejected(f, 'github_token', github, 'commit', { circle: 'family', message: 'Write', sql: 'INSERT INTO notes VALUES (3)' });
    await rejected(f, 'github_token', github, 'history', { circle: 'family', action: 'revert', commit_id });
    await rejected(f, 'github_token', github, 'files', { circle: 'family', action: 'delete', file_id, unregister: true });
    await rejected(f, 'github_token', github, 'projections', {
      action: 'create', source_circle: 'family', target_circle: 'work', view_name: 'v2', select_sql: 'SELECT id FROM notes',
    });
    await rejected(f, 'github_token', github, 'projections', { action: 'revoke', projection_id: projection.id });
    assert.equal((await f.run('discover', { circle: 'family' })).circles[0].head, head + 1);
    assert.equal((await f.run('files', { circle: 'family', action: 'list', status: 'all' })).total, 1);
    assert.deepEqual(f.deleted, []);

    await pg.query("UPDATE agent_tokens SET label='Agent' WHERE id=$1", [f.token.id]);
    assert.equal((await f.run('projections', { action: 'revoke', projection_id: projection.id })).ok, true);
  } finally {
    await pg.close();
  }
});
