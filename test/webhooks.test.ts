import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { test } from './runner.ts';
import { appFixture, fixture, json, origin, setup, setupAgent } from './fixture.ts';
import { local, migrateWebhooks } from './local.ts';
import { migrations, openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { devStorage } from '../dev/storage.ts';
import { createApp } from '../src/app.ts';
import { issue } from '../src/auth.ts';
import { containsNul, nulInput } from '../src/http.ts';
import { isWebhookTable, Problem, tokenInput } from '../src/model.ts';
import { nodeWebhookDeliver } from '../dev/webhooks.ts';
import { blockedWebhookIp, createWebhook, deliverWebhooks, formatWebhookWarnings, webhookUrl, openSecret, sealSecret, WEBHOOK_CAP } from '../src/webhooks.ts';

type Fixture = Awaited<ReturnType<typeof setup>>;
type Delivery = Fixture['deliveries'][number];

// A second person in the circle with a read-only agent token.
async function withBob(f: Fixture, role = 'reader') {
  await f.a('/circles/family/members', 'POST', { email: 'bob@example.test', role }, 201);
  const cookie = await f.login('bob@example.test');
  const bob = f.api(cookie);
  const token = await bob('/tokens', 'POST', { label: 'Bob bot', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  return { bob, cookie, token: token.token as string, run: (name: string, args: unknown = {}, status = 200) => f.call(token.token, name, args, status) };
}
const verify = (secret: string, d: Delivery) =>
  d.headers['x-shared-context-signature'] === 'sha256=' + createHmac('sha256', secret).update(d.body).digest('hex');

test('webhook URLs must be public https without credentials (SSRF guard)', async () => {
  for (const ok of [
    'https://hooks.example.com/sc?token=abc',
    'https://8.8.8.8/hook',
    'https://[2606:4700:4700::1111]/hook',
    'https://hooks.example.com:1024/x',
    'https://hooks.example.com:8443/x',
  ])
    assert.equal(webhookUrl(ok), new URL(ok).toString(), ok);
  assert.equal(webhookUrl('HTTPS://Hooks.Example.com.:443/a#frag'), 'https://hooks.example.com/a');
  for (const bad of [
    'http://hooks.example.com/x',
    'file:///etc/passwd',
    'ftp://hooks.example.com/',
    'javascript:alert(1)',
    'not a url',
    'https://user:pass@hooks.example.com/',
    'https://token@hooks.example.com/',
    'https://localhost/x',
    'https://localhost./x',
    'https://api.localhost/x',
    'https://printer.local/x',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://metadata/x',
    'https://127.0.0.1/x',
    'https://127.1/x',
    'https://2130706433/x',
    'https://0x7f000001/x',
    'https://0177.0.0.1/x',
    'https://0.0.0.0/x',
    'https://10.1.2.3/x',
    'https://172.16.0.1/x',
    'https://172.31.255.255/x',
    'https://192.168.1.1/x',
    'https://100.100.100.200/x',
    'https://169.254.169.254/latest/meta-data/',
    'https://224.0.0.1/x',
    'https://255.255.255.255/x',
    'https://[::1]/x',
    'https://[::]/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://[::ffff:169.254.169.254]/x',
    'https://[fe80::1]/x',
    'https://[fc00::1]/x',
    'https://[fd00:ec2::254]/x',
    'https://[64:ff9b::a9fe:a9fe]/x',
    'https://[2002:7f00:1::]/x',
    'https://[2001:db8::1]/x',
    'https://hooks.example.com:22/x',
    'https://hooks.example.com:80/x',
    'https://hooks.example.com:1023/x',
    ...[6379, 5432, 3306, 27017, 11211, 2375, 2379, 9200].map((port) => `https://hooks.example.com:${port}/x`),
    'https://hooks.example.com/' + 'x'.repeat(2048),
  ])
    assert.throws(() => webhookUrl(bad), /Invalid webhook url/, bad);
});

test('webhook IP guard blocks private and reserved IPv4 and IPv6 addresses', async () => {
  for (const ip of [
    '127.255.0.1', '10.1.2.3', '172.31.255.255', '192.168.1.2', '169.254.169.254',
    '100.127.255.255', '0.1.2.3', '::1', 'fc00::1', 'fd00:ec2::254', 'fe80::1',
    '::ffff:127.0.0.1', '::ffff:808:808', '2001:db8::1', '192.168.0.256', 'not-an-ip',
  ]) assert.equal(blockedWebhookIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '100.128.0.1', '172.32.0.1', '2606:4700:4700::1111'])
    assert.equal(blockedWebhookIp(ip), false, ip);
});

test('Node delivery rejects hostnames with any non-public DNS result', async () => {
  const seen: string[] = [];
  const deliver = nodeWebhookDeliver(async (host) => {
    seen.push(host);
    switch (host) {
      case '127.0.0.1.nip.io': return [{ address: '127.0.0.1', family: 4 }];
      case 'localtest.me': return [{ address: '8.8.8.8', family: 4 }, { address: '::1', family: 6 }];
      case 'mapped.example.com': return [{ address: '::ffff:8.8.8.8', family: 6 }];
      default: return [];
    }
  });
  const hosts = ['127.0.0.1.nip.io', 'localtest.me', 'mapped.example.com', 'empty.example.com'];
  for (const host of hosts)
    await assert.rejects(deliver(`https://${host}./hook`, { method: 'POST' }), /DNS must resolve only to public IP/);
  assert.deepEqual(seen, hosts);
});

test('signing secrets are sealed per webhook and unreadable under another key or id', async () => {
  const key = 'k'.repeat(40);
  const sealed = await sealSecret(key, 'a', 'whsec_x');
  assert.doesNotMatch(sealed, /whsec_x/);
  assert.equal(await openSecret(key, 'a', sealed), 'whsec_x');
  assert.equal(await openSecret(key, 'b', sealed), null);
  assert.equal(await openSecret('z'.repeat(40), 'a', sealed), null);
  assert.equal(await openSecret('z'.repeat(40), 'a', sealed, key), 'whsec_x');
  assert.equal(await openSecret('z'.repeat(40), 'b', sealed, key), null);
});

test('webhooks sealed before a SESSION_SECRET rotation still sign and send their auth header', async () => {
  const f = await setup();
  const created = await f.run('webhooks', {
    action: 'create', url: 'https://receiver.example.com/hook', ignore_self: false,
    auth_header: { name: 'Authorization', value: 'Bearer receiver-key' },
  });
  const verify = () => {
    const { headers, body } = f.deliveries.at(-1)!;
    assert.equal(headers.authorization, 'Bearer receiver-key');
    assert.equal(headers['x-shared-context-signature'],
      'sha256=' + createHmac('sha256', created.secret).update(body).digest('hex'));
  };
  await f.commit('CREATE TABLE rotation(id int PRIMARY KEY)');
  verify();
  const previous = f.env.SESSION_SECRET;
  f.env.SESSION_SECRET = crypto.randomUUID();
  f.env.PREVIOUS_SESSION_SECRET = previous;
  await f.commit('INSERT INTO rotation VALUES (1)');
  assert.equal(f.deliveries.length, 2);
  verify();
  // New registrations seal under the current key.
  const next = await f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/next', ignore_self: false });
  const row = f.sql.prepare('SELECT signing_secret FROM circle_webhooks WHERE id=?').get(next.webhook.id)!;
  assert.equal(await openSecret(f.env.SESSION_SECRET, next.webhook.id, String(row.signing_secret)), next.secret);
  // Without the previous key the old registration fails closed.
  delete f.env.PREVIOUS_SESSION_SECRET;
  await f.commit('INSERT INTO rotation VALUES (2)');
  assert.deepEqual(f.deliveries.slice(2).map(d => d.url), ['https://receiver.example.com/next']);
});

test('webhook auth header validation returns safe 400 errors for reserved names and invalid input', async () => {
  const f = await setup();
  const url = 'https://receiver.example.com/hook';
  const marker = 'receiver-secret-marker';
  const invalid = [
    ...['Host', 'Content-Length', 'Content-Type', 'CoNtEnT-EnCoDiNg', 'eXpEcT', 'Transfer-Encoding', 'Connection', 'Keep-Alive',
      'Upgrade', 'TE', 'Trailer', 'Proxy-Authorization', 'SEC-Fetch-Site', 'Cf-Connecting-IP',
      'X-Shared-Context-Signature', 'X-Shared-Context-Custom', '', 'Bad Header', 'Bad:Header',
      'é', 'Line\n', 'X'.repeat(65)].map((name) => ({ name, value: marker })),
    ...['', marker.repeat(100), marker + '\r\nX-Injected: bad', marker + '\n', marker + '\0',
      marker + '\t', marker + '\x7f', marker + '\x85', marker + '€', ' ' + marker, marker + ' ', '\xa0' + marker]
      .map((value) => ({ name: 'Authorization', value })),
    { name: 'Authorization', value: { [marker]: true } },
    { name: 'Authorization', value: marker, [marker]: true },
    marker,
  ];
  for (const auth_header of invalid) {
    const input = { url, auth_header };
    const rest = await json(await f.request('/api/circles/family/webhooks', {
      method: 'POST', headers: { authorization: 'Bearer ' + f.token.token, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }), 400);
    const mcp = await f.run('webhooks', { action: 'create', ...input }, 400);
    if (containsNul(auth_header)) assert.equal(rest.error, nulInput);
    else assert.match(rest.error, /auth_header/);
    assert.match(mcp.error, /auth_header/);
    for (const result of [rest, mcp]) {
      assert.ok(!JSON.stringify(result).includes(marker));
    }
  }
  const human = await f.a('/circles/family/webhooks', 'POST', { url, auth_header: { name: 'Authorization', value: marker + '\r\nbad' } }, 400);
  assert.deepEqual(human.fields, ['auth_header.value']);
  assert.ok(!JSON.stringify(human).includes(marker));
  assert.deepEqual((await f.run('webhooks', { action: 'list' })).webhooks, []);
});

test('webhook auth values are sealed and write-only across create, keep, replace and clear', async () => {
  const f = await setup();
  const url = 'https://receiver.example.com/hook';
  const path = '/circles/family/webhooks';
  const original = 'Bearer receiver-key-é';
  const replacement = 'receiver=new-cookie';
  const contents = (id: string) => f.sql.prepare(
    'SELECT auth_header_name,auth_header_sealed,signing_secret FROM circle_webhooks WHERE id=?',
  ).get(id)!;
  const responses = [];
  const created = await f.run('webhooks', {
    action: 'create', url, ignore_self: false, auth_header: { name: 'Authorization', value: original },
  });
  responses.push(created, await f.run('webhooks', { action: 'list' }), await f.a(path));
  const id = created.webhook.id;
  const sealed = contents(id).auth_header_sealed as string;
  const binding = id + ':auth-header';
  assert.match(sealed, /^v1\./);
  assert.equal(await openSecret(f.env.SESSION_SECRET, binding, sealed), original);
  assert.equal(await openSecret(f.env.SESSION_SECRET, id, sealed), null);
  assert.equal(await openSecret(f.env.SESSION_SECRET, crypto.randomUUID() + ':auth-header', sealed), null);
  assert.equal(await openSecret(f.env.SESSION_SECRET, binding, contents(id).signing_secret as string), null);
  assert.deepEqual([created.webhook.has_auth_header, created.webhook.auth_header_name], [true, 'Authorization']);
  await f.commit('CREATE TABLE auth_delivery(id int PRIMARY KEY)');
  assert.equal(f.deliveries.at(-1)!.headers.authorization, original);

  const kept = await f.a(path, 'POST', { url: 'https://RECEIVER.example.com.:443/hook', ignore_self: false }, 201);
  responses.push(kept);
  assert.equal(kept.webhook.id, id);
  assert.notEqual(kept.secret, created.secret);
  assert.equal(contents(id).auth_header_sealed, sealed);
  assert.deepEqual([kept.webhook.has_auth_header, kept.webhook.auth_header_name], [true, 'Authorization']);
  await f.commit('INSERT INTO auth_delivery VALUES (1)');
  assert.equal(f.deliveries.at(-1)!.headers.authorization, original);
  assert.ok(verify(kept.secret, f.deliveries.at(-1)!));

  const replaced = await f.a(path, 'POST', { url, ignore_self: false, auth_header: { name: 'Cookie', value: replacement } }, 201);
  responses.push(replaced, await f.a(path));
  assert.equal(replaced.webhook.id, id);
  assert.deepEqual([replaced.webhook.has_auth_header, replaced.webhook.auth_header_name], [true, 'Cookie']);
  assert.equal(await openSecret(f.env.SESSION_SECRET, binding, contents(id).auth_header_sealed as string), replacement);
  await f.commit('INSERT INTO auth_delivery VALUES (2)');
  assert.equal(f.deliveries.at(-1)!.headers.cookie, replacement);
  assert.equal(f.deliveries.at(-1)!.headers.authorization, undefined);

  const cleared = await f.run('webhooks', { action: 'create', url, ignore_self: false, auth_header: null });
  responses.push(cleared, await f.run('webhooks', { action: 'list' }));
  assert.equal(cleared.webhook.id, id);
  assert.deepEqual([cleared.webhook.has_auth_header, cleared.webhook.auth_header_name], [false, null]);
  assert.deepEqual([contents(id).auth_header_name, contents(id).auth_header_sealed], [null, null]);
  await f.commit('INSERT INTO auth_delivery VALUES (3)');
  assert.equal(f.deliveries.length, 4);
  assert.equal(f.deliveries.at(-1)!.headers.cookie, undefined);
  responses.push(await f.run('history', { action: 'log' }));
  for (const response of [...responses, f.deliveries.map((delivery) => delivery.body)]) {
    for (const privateValue of [original, replacement, sealed, 'auth_header_sealed'])
      assert.ok(!JSON.stringify(response).includes(privateValue));
  }
});

test('an unreadable auth header skips delivery and records one failure', async () => {
  const f = await setup();
  const hook = await f.run('webhooks', {
    action: 'create', url: 'https://receiver.example.com/hook', ignore_self: false,
    auth_header: { name: 'Authorization', value: 'Bearer receiver-key' },
  });
  f.sql.prepare('UPDATE circle_webhooks SET auth_header_sealed=signing_secret WHERE id=?').run(hook.webhook.id);
  const committed = await f.commit('CREATE TABLE auth_delivery(id int PRIMARY KEY)');
  assert.ok(committed.commit_id);
  assert.deepEqual(f.deliveries, []);
  const [state] = (await f.run('webhooks', { action: 'list' })).webhooks;
  assert.match(state.last_error, /^Auth header unreadable/);
  assert.deepEqual([state.has_auth_header, state.last_status, state.failure_count], [true, null, 1]);
});

test('an auth header rejected by Headers records a safe failure alongside other webhook outcomes', async () => {
  const f = await setup();
  const bad = await f.run('webhooks', {
    action: 'create', url: 'https://receiver.example.com/bad', ignore_self: false,
    auth_header: { name: 'Authorization', value: 'Bearer original-key' },
  });
  const good = await f.run('webhooks', {
    action: 'create', url: 'https://receiver.example.com/good', ignore_self: false,
  });
  const stored = await sealSecret(f.env.SESSION_SECRET, bad.webhook.id + ':auth-header', 'Bearer private-marker\ninvalid');
  f.sql.prepare('UPDATE circle_webhooks SET auth_header_sealed=? WHERE id=?').run(stored, bad.webhook.id);

  await f.commit('CREATE TABLE auth_header_failure(id int PRIMARY KEY)');
  assert.deepEqual(f.deliveries.map((d) => d.url), ['https://receiver.example.com/good']);
  const { webhooks } = await f.run('webhooks', { action: 'list' });
  const failed = webhooks.find((w: { id: string }) => w.id === bad.webhook.id);
  const succeeded = webhooks.find((w: { id: string }) => w.id === good.webhook.id);
  assert.deepEqual([failed.last_status, failed.last_error, failed.failure_count],
    [null, 'Invalid webhook auth header. Re-register with a valid auth_header or null', 1]);
  assert.deepEqual([succeeded.last_status, succeeded.last_error, succeeded.failure_count], [204, null, 0]);
  assert.ok(!JSON.stringify(webhooks).includes('private-marker'));
});

test('webhooks: read tokens subscribe, the secret is shown once, and only the creator or an admin deletes', async () => {
  const f = await setup();
  const b = await withBob(f);
  const created = await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/hook?k=1' });
  assert.match(created.secret, /^whsec_[\w-]{43}$/);
  assert.equal(created.webhook.url, 'https://bob.example.com/hook?k=1');
  assert.deepEqual(
    { ignore_self: created.webhook.ignore_self, enabled: created.webhook.enabled, tables_filter: created.webhook.tables_filter },
    { ignore_self: true, enabled: true, tables_filter: [] },
  );
  assert.doesNotMatch(f.sql.prepare('SELECT signing_secret s FROM circle_webhooks').get()!.s as string, /whsec_/);

  // Never listed again, and other readers only see the origin.
  const mine = await b.run('webhooks', { action: 'list', circle: 'family' });
  assert.equal(JSON.stringify(mine).includes('whsec_'), false);
  assert.equal(mine.webhooks[0].url, 'https://bob.example.com/hook?k=1');
  const theirs = await f.run('webhooks', { action: 'list' });
  assert.equal(JSON.stringify(theirs).includes('whsec_'), false);
  assert.equal(theirs.webhooks[0].url, 'https://bob.example.com/…');
  assert.equal(theirs.webhooks[0].url_redacted, true);
  assert.equal(theirs.webhooks[0].can_delete, true, 'circle owner with write scope may delete');
  assert.equal(theirs.webhooks[0].created_by_email, 'bob@example.test');

  // Another of Bob's tokens is not the creator, and Bob is not an admin.
  const other = await b.bob('/tokens', 'POST', { label: 'Bob 2', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const del = { action: 'delete', webhook_id: created.webhook.id };
  await f.call(other.token, 'webhooks', del, 403);
  // An owner's read-only token is not enough to administer.
  const aliceRead = await f.a('/tokens', 'POST', { label: 'Read', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  await f.call(aliceRead.token, 'webhooks', del, 403);
  assert.equal((await b.run('webhooks', del)).deleted, true);
  await b.run('webhooks', del, 404);

  // The owner's write token can delete someone else's webhook.
  const again = await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/again' });
  await f.run('webhooks', { action: 'delete', webhook_id: again.webhook.id });

  // Validation and scoping surface as tool errors.
  await b.run('webhooks', { action: 'create', url: 'http://bob.example.com/' }, 400);
  await b.run('webhooks', { action: 'create', url: 'https://169.254.169.254/' }, 400);
  await b.run('webhooks', { action: 'create', circle: 'nope', url: 'https://bob.example.com/' }, 404);
  const err = await json(await f.rpc(b.token, 'tools/call', { name: 'webhooks', arguments: { action: 'create' } }));
  assert.match(err.error.message, /url is required/);

  // Per-circle cap.
  const atCap = await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/0' });
  for (let i = 1; i < WEBHOOK_CAP; i++) await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/' + i });
  const capped = await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/more' }, 409);
  assert.equal(capped.code, 'webhook_limit');
  const renewed = await b.run('webhooks', { action: 'create', url: 'HTTPS://BOB.example.com.:443/0' });
  assert.equal(renewed.webhook.id, atCap.webhook.id);
  assert.notEqual(renewed.secret, atCap.secret);
  assert.equal((await b.run('webhooks', { action: 'list' })).webhooks.length, WEBHOOK_CAP);
});

test('webhook re-registration updates the same row and re-anchors expired and revoked tokens', async () => {
  const f = await setup();
  const url = 'https://receiver.example.com/hook';
  const hooks = '/circles/family/webhooks';
  const one = await f.run('webhooks', { action: 'create', url, tables_filter: ['future'], ignore_self: false });
  await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
  const mint = async () => f.a('/tokens', 'POST', { label: 'Receiver', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const writer = await f.a('/tokens', 'POST', {
    label: 'Writer', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id],
  }, 201);
  const commit = (id: number) => f.call(writer.token, 'commit', { sql: `INSERT INTO items VALUES (${id})`, message: 'Add item' });
  const expired = await f.run('webhooks', { action: 'create', url, ignore_self: false });
  assert.equal(expired.webhook.id, one.webhook.id);
  // Simulate both a pre-normalization stored URL and natural token expiry.
  f.sql.prepare('UPDATE circle_webhooks SET url=? WHERE id=?').run('https://RECEIVER.example.com.:443/hook', one.webhook.id);
  f.sql.prepare('UPDATE agent_tokens SET expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', f.token.id);
  assert.equal((await f.a(hooks)).webhooks[0].paused, 'creator token expired');
  assert.equal((await f.call(writer.token, 'webhooks', { action: 'list' })).webhooks[0].paused, 'creator token expired');
  await commit(1);
  assert.equal(f.deliveries.length, 0);

  f.sql.prepare('UPDATE circle_webhooks SET enabled=false,failure_count=50 WHERE id=?').run(one.webhook.id);
  const replacement = await mint();
  const two = await f.call(replacement.token, 'webhooks', { action: 'create', url, tables_filter: ['items'] });
  assert.equal(two.webhook.id, one.webhook.id);
  assert.equal(two.webhook.url, url);
  assert.equal(two.webhook.created_by_token_id, replacement.id);
  assert.equal(two.webhook.enabled, true);
  assert.equal(two.webhook.failure_count, 0);
  assert.deepEqual(two.webhook.tables_filter, ['items']);
  assert.deepEqual(two.warnings, []);
  assert.equal((await f.a(hooks)).webhooks[0].paused, undefined);
  await commit(2);
  assert.equal(f.deliveries.length, 1);
  assert.ok(verify(two.secret, f.deliveries[0]));
  assert.ok(!verify(expired.secret, f.deliveries[0]));

  await f.a('/tokens/' + replacement.id, 'DELETE');
  assert.deepEqual((await f.a(hooks)).webhooks, []);
  await commit(3);
  assert.equal(f.deliveries.length, 1);
  const next = await mint();
  const three = await f.call(next.token, 'webhooks', { action: 'create', url });
  assert.notEqual(three.webhook.id, one.webhook.id);
  assert.equal(three.webhook.created_by_token_id, next.id);
  await commit(4);
  assert.equal(f.deliveries.length, 2);
  assert.ok(verify(three.secret, f.deliveries[1]));
});

test('webhook filters report invalid entries and warn about missing tables', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE items(id int PRIMARY KEY)');
  const url = 'https://receiver.example.com/hooks';
  const path = '/circles/family/webhooks';
  const invalid = { url, tables_filter: ['items', 'other.table'] };
  const bad = await f.a(path, 'POST', invalid, 400);
  assert.match(bad.error, /tables_filter\.1:.*other\.table/);
  assert.deepEqual(bad.fields, ['tables_filter.1']);
  const rpc = await json(await f.rpc(f.token.token, 'tools/call', {
    name: 'webhooks', arguments: { action: 'create', ...invalid },
  }));
  assert.equal(rpc.error.code, -32602);
  assert.match(rpc.error.message, /tables_filter\.1:.*other\.table/);
  const result = await f.a(path, 'POST', { url, tables_filter: ['items', 'future', 'future'] }, 201);
  assert.deepEqual(result.webhook.tables_filter, ['items', 'future']);
  assert.deepEqual(result.warnings, ['Table "future" does not exist in this circle yet']);
});

test('webhooks REST: session and bearer access, secret once, creator or admin deletes', async () => {
  const f = await setup();
  const b = await withBob(f);
  const made = await f.a('/circles/family/webhooks', 'POST', { url: 'https://alice.example.com/h', tables_filter: ['notes'] }, 201);
  assert.match(made.secret, /^whsec_/);
  const listed = await f.a('/circles/' + f.circle.id + '/webhooks');
  assert.equal(listed.webhooks.length, 1);
  assert.equal(JSON.stringify(listed).includes('whsec_'), false);
  assert.deepEqual(listed.webhooks[0].tables_filter, ['notes']);
  // Bob (reader) can subscribe but cannot remove Alice's.
  const bobs = await b.bob('/circles/family/webhooks', 'POST', { url: 'https://bob.example.com/h' }, 201);
  await b.bob('/circles/family/webhooks/' + made.webhook.id, 'DELETE', undefined, 403);
  await b.bob('/circles/family/webhooks', 'POST', { url: 'https://localhost/h' }, 400);
  // The owner may remove anyone's.
  await f.a('/circles/family/webhooks/' + bobs.webhook.id, 'DELETE');

  // Agents can use the same routes with a bearer token and no Origin (curl).
  const bearer = (path: string, init: RequestInit = {}) =>
    f.request('/api/circles/family/' + path, {
      ...init,
      headers: { authorization: 'Bearer ' + b.token, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
  const viaToken = await json(await bearer('webhooks', { method: 'POST', body: JSON.stringify({ url: 'https://bob.example.com/t' }) }), 201);
  assert.match(viaToken.secret, /^whsec_/);
  assert.equal((await json(await bearer('webhooks'))).webhooks.length, 2);
  await json(await bearer('webhooks/' + made.webhook.id, { method: 'DELETE' }), 403);
  await json(await bearer('webhooks/' + viaToken.webhook.id, { method: 'DELETE' }));
  // A cross-site browser request is still refused.
  await json(await f.request('/api/circles/family/webhooks', {
    method: 'POST',
    headers: { cookie: f.cookie, origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://evil.example/h' }),
  }), 403);
  // Unauthenticated is refused.
  await json(await f.request('/api/circles/family/webhooks'), 401);
});

test('commits and reverts deliver signed payloads after the commit, honoring tables_filter and ignore_self', async () => {
  const f = await setup();
  const b = await withBob(f);
  const all = await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/all' });
  const notes = await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/notes', tables_filter: ['notes'] });
  const self = await f.run('webhooks', { action: 'create', url: 'https://alice.example.com/self' });
  const echo = await f.run('webhooks', { action: 'create', url: 'https://alice.example.com/echo', ignore_self: false });

  const first = await f.commit('CREATE TABLE tasks(id int PRIMARY KEY, title text); INSERT INTO tasks VALUES(1,\'a\')', 'Add tasks');
  assert.equal(first.head, 2);
  const urls = () => f.deliveries.map((d) => d.url).sort();
  assert.deepEqual(urls(), ['https://alice.example.com/echo', 'https://bob.example.com/all']);
  const d = f.deliveries.find((x) => x.url.endsWith('/all'))!;
  assert.ok(verify(all.secret, d), 'HMAC-SHA256 signature verifies with the secret');
  assert.ok(!verify(notes.secret, d));
  assert.equal(d.headers['content-type'], 'application/json');
  assert.equal(d.headers['x-shared-context-event'], 'circle.commit');
  assert.match(d.headers['x-shared-context-delivery'], /^[0-9a-f-]{36}$/);
  const body = JSON.parse(d.body);
  assert.deepEqual(Object.keys(body), ['event', 'circle', 'circle_id', 'head', 'commit_id', 'agent', 'summary', 'tables_touched', 'at']);
  assert.deepEqual(
    { ...body, at: undefined },
    { event: 'circle.commit', circle: 'family', circle_id: f.circle.id, head: 2, commit_id: first.commit_id, agent: 'Agent', summary: 'Add tasks', tables_touched: ['tasks'], at: undefined },
  );
  assert.ok(verify(echo.secret, f.deliveries.find((x) => x.url.endsWith('/echo'))!));
  assert.equal(self.webhook.ignore_self, true);

  // Only matching tables fire a filtered webhook.
  f.deliveries.length = 0;
  const second = await f.commit("CREATE TABLE notes(id int PRIMARY KEY, body text); INSERT INTO notes VALUES(1,'n')", 'Add notes');
  assert.deepEqual(urls(), ['https://alice.example.com/echo', 'https://bob.example.com/all', 'https://bob.example.com/notes']);
  assert.ok(verify(notes.secret, f.deliveries.find((x) => x.url.endsWith('/notes'))!));

  // A revert is delivered as circle.revert with the next head.
  f.deliveries.length = 0;
  const reverted = await f.run('history', { action: 'revert', commit_id: second.commit_id });
  const r = f.deliveries.find((x) => x.url.endsWith('/notes'))!;
  assert.equal(r.headers['x-shared-context-event'], 'circle.revert');
  assert.deepEqual(
    (({ event, head, commit_id, tables_touched }) => ({ event, head, commit_id, tables_touched }))(JSON.parse(r.body)),
    { event: 'circle.revert', head: 4, commit_id: reverted.commit_id, tables_touched: ['notes'] },
  );

  // Bob's own commits are skipped for his ignore_self webhooks (he has a write token here).
  f.deliveries.length = 0;
  await f.a('/circles/family/members/bob@example.test', 'PATCH', { role: 'editor' });
  const writer = await b.bob('/tokens', 'POST', { label: 'Bob writer', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] }, 201);
  const mineHook = await f.call(writer.token, 'webhooks', { action: 'create', url: 'https://bob.example.com/mine' });
  await f.call(writer.token, 'commit', { message: 'Bob edits', sql: "INSERT INTO tasks VALUES(2,'b')" });
  assert.deepEqual(urls(), ['https://alice.example.com/echo', 'https://alice.example.com/self', 'https://bob.example.com/all']);
  assert.equal(JSON.parse(f.deliveries[0].body).head, 5);
  assert.ok(mineHook.webhook.id);

  // A failed commit delivers nothing.
  f.deliveries.length = 0;
  await f.commit('INSERT INTO tasks VALUES(1,\'dup\')', 'Duplicate', 409);
  assert.deepEqual(f.deliveries, []);

  // Revoking the creating token or removing the creator from the circle stops deliveries.
  await b.bob('/tokens/' + (await b.bob('/tokens')).tokens.find((t: { label: string }) => t.label === 'Bob bot').id, 'DELETE');
  await f.commit("INSERT INTO tasks VALUES(3,'c')");
  assert.deepEqual(urls(), ['https://alice.example.com/echo', 'https://bob.example.com/mine']);
  f.deliveries.length = 0;
  await f.a('/circles/family/members/bob@example.test', 'DELETE');
  await f.commit("INSERT INTO tasks VALUES(4,'d')");
  assert.deepEqual(urls(), ['https://alice.example.com/echo']);
});

test('webhook retries only transient outcomes and preserve request identity and credentials', { timeout: 15_000 }, async () => {
  const f = await setup();
  const value = 'Bearer retry-test-key';
  const hook = await f.run('webhooks', {
    action: 'create', url: 'https://receiver.example.com/hook', ignore_self: false,
    auth_header: { name: 'Authorization', value },
  });
  await f.commit('CREATE TABLE retry_delivery(id int PRIMARY KEY)');

  for (const status of [500, 408, 425, 429, 400, 302]) {
    f.deliveries.length = 0;
    const signals: (AbortSignal | null | undefined)[] = [];
    f.webhook.reply = async (_url, init) => {
      assert.equal(init.redirect, 'manual');
      signals.push(init.signal);
      return signals.length === 1
        ? new Response(null, { status, headers: { location: 'http://169.254.169.254/' } })
        : new Response(null, { status: 204 });
    };
    await f.commit(`INSERT INTO retry_delivery VALUES (${status})`);
    const [state] = (await f.run('webhooks', { action: 'list' })).webhooks;
    const [first, second] = f.deliveries;
    assert.equal(first.headers.authorization, value);
    assert.ok(verify(hook.secret, first));
    if (status === 400 || status === 302) {
      assert.equal(f.deliveries.length, 1);
      assert.equal(state.last_status, status);
    } else {
      assert.equal(f.deliveries.length, 2);
      assert.deepEqual(second, first);
      assert.ok(signals.every(Boolean));
      assert.notEqual(signals[0], signals[1]);
      assert.deepEqual([state.last_status, state.last_error, state.failure_count], [204, null, 0]);
    }
  }
});

test('webhook delivery retries after the per-attempt timeout even if the transport ignores abort', { timeout: 20_000 }, async () => {
  const f = await setup();
  await f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/hook', ignore_self: false });
  let original: AbortSignal | null | undefined;
  f.webhook.reply = async (_url, init) => {
    if (f.deliveries.length > 1) return new Response(null, { status: 204 });
    original = init.signal;
    return new Promise<Response>(() => {});
  };
  await f.commit('CREATE TABLE timeout_delivery(id int PRIMARY KEY)');
  assert.ok(original?.aborted);
  assert.equal(f.deliveries.length, 2);
  assert.deepEqual(f.deliveries[0], f.deliveries[1]);
  const [state] = (await f.run('webhooks', { action: 'list' })).webhooks;
  assert.deepEqual([state.last_status, state.failure_count], [204, 0]);
});

test('webhook deadlines skip retries and remaining events that cannot fit, and persist the outcomes', async () => {
  const f = await setup();
  const commits = [await f.commit('CREATE TABLE delivery_budget(id int PRIMARY KEY)')];
  for (const n of [1, 2, 3, 4]) commits.push(await f.commit(`INSERT INTO delivery_budget VALUES (${n})`));
  await f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/budget', ignore_self: false });
  const events = commits.map(({ commit_id }) => ({
    circle_id: f.circle.id, commit_id, token_id: f.token.id, user_id: f.user.id,
  }));

  const start = Date.now();
  let elapsed = 0;
  const heads: number[] = [];
  const outcomes = await deliverWebhooks(f.db, f.env.SESSION_SECRET, async (_url, init) => {
    const { head } = JSON.parse(String(init.body));
    heads.push(head);
    elapsed = [9_000, 14_700, 15_300][heads.length - 1] ?? elapsed;
    return new Response(null, { status: head === 3 ? 503 : 204 });
  }, events, () => start + elapsed);

  // At 14.7 s a new attempt fits, but the 503 retry also needs at least 400 ms of backoff.
  // At 15.3 s even a first attempt no longer fits. Record one skip for the remaining events.
  assert.deepEqual(heads, [2, 3, 4]);
  assert.deepEqual(outcomes.map(({ status, error }) => [status, error]), [
    [204, null], [503, 'HTTP 503'], [204, null], [null, 'Webhook delivery deadline reached'],
  ]);
  const [state] = (await f.run('webhooks', { action: 'list' })).webhooks;
  assert.deepEqual([state.last_status, state.last_error, state.failure_count],
    [null, 'Webhook delivery deadline reached', 1]);
  assert.ok(state.last_delivered_at);
});

test('webhook failures never fail the commit; outcomes are recorded and persistent failures disable', { timeout: 20_000 }, async () => {
  const f = await setup();
  const b = await withBob(f);
  const value = 'Bearer retry-error-test-key';
  const hook = await b.run('webhooks', {
    action: 'create', url: 'https://bob.example.com/flaky', auth_header: { name: 'Authorization', value },
  });
  const state = async () => (await b.run('webhooks', { action: 'list' })).webhooks[0];

  f.webhook.reply = async () => {
    throw new TypeError('connection refused for Authorization: ' + value);
  };
  const c1 = await f.commit('CREATE TABLE t(id int PRIMARY KEY)', 'Create t');
  assert.ok(c1.commit_id, 'commit succeeds while the receiver is down');
  let s = await state();
  assert.deepEqual([s.last_status, s.failure_count, s.enabled], [null, 1, true]);
  assert.equal(s.last_error, 'Network error');
  assert.ok(!JSON.stringify(s).includes(value));
  assert.equal(f.deliveries.length, 3);
  assert.ok(s.last_delivered_at);

  f.webhook.reply = async () => new Response('nope', { status: 500 });
  await f.commit('INSERT INTO t VALUES(1)');
  s = await state();
  assert.deepEqual([s.last_status, s.last_error, s.failure_count], [500, 'HTTP 500', 2]);

  // Redirects are never followed (they could point inside a private network).
  let redirect: RequestRedirect | undefined;
  f.webhook.reply = async (_url, init) => {
    redirect = init.redirect;
    return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
  };
  await f.commit('INSERT INTO t VALUES(2)');
  assert.equal(redirect, 'manual');
  assert.equal((await state()).failure_count, 3);

  f.webhook.reply = async () => new Response('ok');
  await f.commit('INSERT INTO t VALUES(3)');
  s = await state();
  assert.deepEqual([s.last_status, s.last_error, s.failure_count], [200, null, 0]);

  // Persistent failure switches the webhook off.
  f.sql.prepare('UPDATE circle_webhooks SET failure_count=49').run();
  f.webhook.reply = async () => new Response(null, { status: 503 });
  f.deliveries.length = 0;
  await f.commit('INSERT INTO t VALUES(4)');
  assert.equal(f.deliveries.length, 3);
  s = await state();
  assert.deepEqual([s.failure_count, s.enabled], [50, false]);
  f.deliveries.length = 0;
  await f.commit('INSERT INTO t VALUES(5)');
  assert.deepEqual(f.deliveries, [], 'a disabled webhook receives nothing');
  assert.equal(hook.webhook.id, s.id);

  // Even an unreadable secret (server key rotated) only marks the webhook, never the commit.
  const fresh = await b.run('webhooks', { action: 'create', url: 'https://bob.example.com/rotated' });
  f.sql.prepare('UPDATE circle_webhooks SET signing_secret=? WHERE id=?').run('v1.AAAA.AAAA', fresh.webhook.id);
  await f.commit('INSERT INTO t VALUES(6)');
  const rotated = (await b.run('webhooks', { action: 'list' })).webhooks.find((w: { id: string }) => w.id === fresh.webhook.id);
  assert.match(rotated.last_error, /Signing secret unreadable/);
});

test('changes feed pages by head with has_more, tables filter and read permission', async () => {
  const f = await setup();
  const empty = await f.run('changes', { since_head: 1 });
  assert.deepEqual(
    { ...empty, untrusted_content: undefined },
    { circle: 'family', circle_id: f.circle.id, current_head: 1, since_head: 1, has_more: false, next_since_head: 1, commits: [], head: 1, changes: [], untrusted_content: undefined },
  );
  const initial = (await f.run('discover')).circles[0];
  assert.deepEqual([initial.head, initial.head_commit_id], [1, f.circle.head_commit_id]);
  await f.commit('CREATE TABLE a(id int PRIMARY KEY, note text); CREATE TABLE b(id int PRIMARY KEY)', 'Tables');
  await f.commit("INSERT INTO a VALUES(1,'; CREATE TABLE ignored')", 'One a');
  const oneB = await f.commit('INSERT INTO b VALUES(1)', 'One b');
  const skipped = await f.commit('DELETE FROM b WHERE id=99', 'Empty delete');
  assert.deepEqual([skipped.skipped, skipped.commit_id, skipped.head, skipped.head_commit_id, skipped.returning],
    [true, null, oneB.head, oneB.commit_id, []]);
  const last = await f.commit('/* mixed batch */ CREATE TABLE c(id int PRIMARY KEY); INSERT INTO a (id) VALUES(2)', 'Two a');
  await f.run('history', { action: 'revert', commit_id: last.commit_id });

  const page1 = await f.run('changes', { since_head: 1, limit: 2 });
  assert.deepEqual(page1.commits.map((c: { head: number }) => c.head), [2, 3]);
  assert.deepEqual([page1.current_head, page1.has_more, page1.next_since_head], [6, true, 3]);
  assert.deepEqual([page1.commits[0].row_changes_count, page1.commits[0].schema], [0, true]);
  assert.deepEqual(page1.commits[1], {
    head: 3, commit_id: page1.commits[1].commit_id, event: 'circle.commit', agent: 'Agent',
    author_token_id: f.token.id, summary: 'One a', tables_touched: ['a'], at: page1.commits[1].at, row_changes_count: 1, schema: false,
  });
  const page2 = await f.run('changes', { since_head: page1.next_since_head, limit: 2 });
  assert.deepEqual(page2.commits.map((c: { head: number }) => c.head), [4, 5]);
  assert.deepEqual([page2.commits[1].row_changes_count, page2.commits[1].schema], [1, true]);
  const page3 = await f.run('changes', { since_head: page2.next_since_head, limit: 2 });
  assert.deepEqual(page3.commits.map((c: { head: number; event: string }) => [c.head, c.event]), [[6, 'circle.revert']]);
  assert.deepEqual([page3.has_more, page3.next_since_head], [false, 6]);
  assert.deepEqual([page3.commits[0].row_changes_count, page3.commits[0].schema], [1, false]);
  assert.deepEqual((await f.run('changes', { since_head: 6 })).commits, []);
  const future = await f.run('changes', { since_head: 7 }, 400);
  assert.deepEqual([future.current_head, future.since_head], [6, 7]);

  const onlyB = await f.run('changes', { tables: ['b'] });
  assert.deepEqual(onlyB.commits.map((c: { summary: string }) => c.summary), ['Tables', 'One b']);
  assert.equal(onlyB.next_since_head, 6, 'a filtered feed still advances to the current head');
  const filteredPage = await f.run('changes', { tables: ['a', 'zzz'], limit: 1, since_head: 2 });
  assert.deepEqual([filteredPage.commits[0].head, filteredPage.has_more, filteredPage.next_since_head], [3, true, 3]);

  for (const bad of [{ limit: 101 }, { limit: 0 }, { since_head: -1 }]) {
    const r = await json(await f.rpc(f.token.token, 'tools/call', { name: 'changes', arguments: bad }));
    assert.equal(r.error.code, -32602, JSON.stringify(bad));
  }
  await f.run('changes', { circle: 'elsewhere' }, 404);

  // REST, for a signed-in member and for a bearer token (curl poller).
  const rest = await f.a('/circles/family/changes?since_head=4&limit=1');
  assert.deepEqual([rest.commits[0].head, rest.has_more, rest.current_head], [5, true, 6]);
  const restTables = await f.a('/circles/' + f.circle.id + '/changes?tables=b');
  assert.equal(restTables.commits.length, 2);
  const polled = await json(await f.request('/api/circles/family/changes?since_head=5', { headers: { authorization: 'Bearer ' + f.token.token } }));
  assert.deepEqual(polled.commits.map((c: { head: number }) => c.head), [6]);
  await f.a('/circles/family/changes?limit=500', 'GET', undefined, 400);
  await f.a('/circles/family/changes?since_head=7', 'GET', undefined, 400);

  // Read access is required: non-members, tokens without the circle and anonymous callers are refused.
  const other = (await f.a('/circles', 'POST', { name: 'Private', slug: 'private', template: 'starter' }, 201)).circle;
  await f.commit('CREATE TABLE secret(id int PRIMARY KEY)', 'Family only');
  const b = await withBob(f);
  await b.run('changes', { circle: 'private' }, 404);
  await b.bob('/circles/private/changes', 'GET', undefined, 404);
  assert.equal((await b.run('changes', {})).current_head, 7, 'a reader sees the family feed');
  await json(await f.request('/api/circles/private/changes', { headers: { authorization: 'Bearer ' + b.token } }), 404);
  await json(await f.request('/api/circles/family/changes'), 401);
  assert.ok(other.id);
});

test('007 migrates on Postgres: seq backfill, trigger, idempotent re-run and circle-delete cascade', async () => {
  const pg = await PGlite.create();
  const files = ['001_init.sql', '002_workspaces_invites_usage.sql', '003_templates_radar_bootstrap.sql', '004_workspace_tokens.sql', '005_token_seen.sql', '006_projections.sql'];
  const apply = (file: string) => pg.exec('BEGIN;\n' + readFileSync('migrations/' + file, 'utf8') + '\nCOMMIT;');
  for (const file of files) await apply(file);
  // Legacy history from before 007: two circles, commits with no seq.
  await pg.exec(`
    INSERT INTO users(id,email,display_name) VALUES('00000000-0000-4000-8000-0000000000aa','o@example.test','O');
    INSERT INTO workspaces(id,slug,name) VALUES('00000000-0000-4000-8000-0000000000bb','w','W');
    INSERT INTO circles(id,slug,name,schema_name,role_name,workspace_id) VALUES
      ('00000000-0000-4000-8000-000000000001','one','One','c_111111111111','role_c_111111111111','00000000-0000-4000-8000-0000000000bb'),
      ('00000000-0000-4000-8000-000000000002','two','Two','c_222222222222','role_c_222222222222','00000000-0000-4000-8000-0000000000bb');
    INSERT INTO commits(circle_id,author_email,message,sql_text,created_at) VALUES
      ('00000000-0000-4000-8000-000000000001','o@example.test','third','',now()+interval '2 s'),
      ('00000000-0000-4000-8000-000000000001','o@example.test','first','',now()),
      ('00000000-0000-4000-8000-000000000002','o@example.test','only','',now()),
      ('00000000-0000-4000-8000-000000000001','o@example.test','second','',now()+interval '1 s');`);
  await apply('007_webhooks.sql');
  const seqs = async () =>
    (await pg.query<{ slug: string; message: string; seq: string }>(
      'SELECT c.slug,m.message,m.seq::text FROM commits m JOIN circles c ON c.id=m.circle_id ORDER BY c.slug,m.seq',
    )).rows.map((r) => r.slug + ':' + r.message + ':' + r.seq);
  assert.deepEqual(await seqs(), ['one:first:1', 'one:second:2', 'one:third:3', 'two:only:1']);

  // An older Worker that does not set seq still gets the next number; reapplying renumbers nothing.
  await pg.exec(`INSERT INTO commits(circle_id,author_email,message,sql_text) VALUES('00000000-0000-4000-8000-000000000001','o@example.test','legacy','')`);
  await apply('007_webhooks.sql');
  await apply('007_webhooks.sql');
  assert.deepEqual(await seqs(), ['one:first:1', 'one:second:2', 'one:third:3', 'one:legacy:4', 'two:only:1']);
  await assert.rejects(
    pg.exec(`INSERT INTO commits(circle_id,author_email,message,sql_text,seq) VALUES('00000000-0000-4000-8000-000000000001','o@example.test','dup','',4)`),
    /commits_circle_seq/,
  );
  await assert.rejects(
    pg.exec(`INSERT INTO circle_webhooks(circle_id,workspace_id,url,signing_secret,created_by_user_id)
      VALUES('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-0000000000bb','http://x.example/','s','00000000-0000-4000-8000-0000000000aa')`),
    /check constraint/,
  );

  // Webhooks go away with their circle.
  await pg.exec(`INSERT INTO circle_webhooks(circle_id,workspace_id,url,signing_secret,created_by_user_id) VALUES
    ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-0000000000bb','https://a.example/','s','00000000-0000-4000-8000-0000000000aa'),
    ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-0000000000bb','https://b.example/','s','00000000-0000-4000-8000-0000000000aa')`);
  const defaults = (await pg.query<{ tables_filter: string[]; ignore_self: boolean; enabled: boolean; failure_count: number }>(
    'SELECT tables_filter,ignore_self,enabled,failure_count FROM circle_webhooks LIMIT 1')).rows[0];
  assert.deepEqual(defaults, { tables_filter: [], ignore_self: true, enabled: true, failure_count: 0 });
  await pg.exec("DELETE FROM circles WHERE slug='one'");
  assert.deepEqual((await pg.query<{ url: string }>('SELECT url FROM circle_webhooks')).rows.map((r) => r.url), ['https://b.example/']);
  await pg.close();

  // The offline SQLite fixture applies the same file and can repeat it.
  const { sql } = local();
  migrateWebhooks(sql);
  migrateWebhooks(sql);
  const cols = sql.prepare("SELECT name FROM pragma_table_info('circle_webhooks') ORDER BY cid").all().map((c) => c.name);
  assert.deepEqual(cols, ['id', 'circle_id', 'workspace_id', 'url', 'signing_secret', 'tables_filter', 'ignore_self',
    'created_by_token_id', 'created_by_user_id', 'enabled', 'last_delivered_at', 'last_status', 'last_error', 'failure_count', 'created_at',
    'auth_header_name', 'auth_header_sealed', 'row_match']);
  const ddl = readFileSync('migrations/007_webhooks.sql', 'utf8');
  for (const line of ddl.split('\n').filter((l) => /^(CREATE (TABLE|INDEX|UNIQUE)|ALTER TABLE \w+ ADD)/.test(l)))
    assert.match(line, /IF NOT EXISTS/, line);
  assert.doesNotMatch(ddl, /\b(DROP TABLE|TRUNCATE|DROP COLUMN)\b/);
  assert.match(ddl, /REVOKE ALL ON circle_webhooks FROM PUBLIC, shared_context_sql_exec/);
});

test('016 applies twice after 001–014 and keeps existing webhooks private', { timeout: 30_000 }, async () => {
  const pg = await PGlite.create();
  try {
    const apply = (file: string) => pg.exec('BEGIN;\n' + readFileSync('migrations/' + file, 'utf8') + '\nCOMMIT;');
    for (const file of migrations.filter((name) => name < '015')) await apply(file);
    await pg.exec(`
      INSERT INTO users(id,email,display_name) VALUES('00000000-0000-4000-8000-000000000001','owner@example.test','Owner');
      INSERT INTO workspaces(id,slug,name) VALUES('00000000-0000-4000-8000-000000000002','test','Test');
      INSERT INTO circles(id,slug,name,schema_name,role_name,workspace_id) VALUES
        ('00000000-0000-4000-8000-000000000003','one','One','c_111111111111','role_c_111111111111','00000000-0000-4000-8000-000000000002');
      INSERT INTO circle_webhooks(circle_id,workspace_id,url,signing_secret,created_by_user_id) VALUES
        ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000002','https://receiver.example.com/','sealed','00000000-0000-4000-8000-000000000001');`);
    await pg.exec('CREATE SCHEMA shadow; CREATE TABLE shadow.circle_webhooks(id int); SET search_path = shadow, public;');
    await apply('016_webhook_auth_header.sql');
    await apply('016_webhook_auth_header.sql');
    const { rows } = await pg.query('SELECT signing_secret,auth_header_name,auth_header_sealed FROM public.circle_webhooks');
    assert.deepEqual(rows, [{ signing_secret: 'sealed', auth_header_name: null, auth_header_sealed: null }]);
    const [privileges] = (await pg.query(`
      SELECT has_table_privilege('shared_context_sql_exec', 'public.circle_webhooks', 'SELECT') AS can_read,
             to_regclass('public.mcp_event_subscriptions') AS native_subscriptions`)).rows;
    assert.deepEqual(privileges, { can_read: false, native_subscriptions: null });
  } finally {
    await pg.close();
  }
});

test('cascade cleanup in the offline fixture: deleting a circle drops its webhooks', async () => {
  const f = await setup();
  await f.run('webhooks', { action: 'create', url: 'https://alice.example.com/x' });
  assert.equal(f.sql.prepare('SELECT count(*) n FROM circle_webhooks').get()?.n, 1);
  f.sql.exec('UPDATE circles SET head_commit_id=NULL');
  f.sql.prepare('DELETE FROM circles WHERE id=?').run(f.circle.id);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM circle_webhooks').get()?.n, 0);
});

test('on real Postgres (PGlite): commit heads, changes with a tables filter and a signed delivery', async () => {
  const sent: Delivery[] = [];
  const { pg, database } = await openPglite();
  const { env } = fixture();
  const storage = devStorage(origin, env.SESSION_SECRET).storage;
  const app = createApp(() => database, () => storage, fetch, async (url, init) => {
    sent.push({ url, headers: Object.fromEntries(new Headers(init.headers)), body: String(init.body) });
    return new Response(null, { status: 202 });
  });
  try {
    await seed(database, origin);
    const tok = await database.transaction(async (db) => {
      const [circle] = await db.query<{ id: string; created_by: string }>(
        "SELECT id,created_by FROM circles WHERE slug='family'",
      );
      const user = (await db.user(circle.created_by))!;
      return issue(db, { user }, tokenInput.parse({
        label: 'Feeder', scopes: ['read', 'write'], allowed_circle_ids: [circle.id],
      }));
    });
    const request = async (path: string, method = 'GET', body?: unknown, status = 200) => {
      const pending: Promise<unknown>[] = [];
      const response = await app.request(origin + path, {
        method,
        headers: { authorization: 'Bearer ' + tok.token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }, env, { waitUntil: (task) => pending.push(task), passThroughOnException() {}, props: {} });
      await Promise.all(pending);
      return json(response, status);
    };
    const call = async (name: string, args: unknown) => {
      const r = await request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      assert.equal(r.result.isError, false, JSON.stringify(r));
      return r.result.structuredContent;
    };
    const hook = await call('webhooks', {
      action: 'create', url: 'https://receiver.example.com/sc', tables_filter: ['b'], ignore_self: false,
      auth_header: { name: 'Authorization', value: 'Bearer initial-test-key' },
    });
    assert.deepEqual(hook.warnings, ['Table "b" does not exist in this circle yet']);
    const one = await call('commit', { message: 'Tables', sql: 'CREATE TABLE a(id int PRIMARY KEY); CREATE TABLE b(id int PRIMARY KEY)' });
    const renewed = await request('/api/circles/family/webhooks', 'POST', {
      url: 'https://Receiver.example.com.:443/sc', tables_filter: ['b'], ignore_self: false,
      auth_header: { name: 'Authorization', value: 'Bearer renewed-test-key' },
    }, 201);
    assert.equal(renewed.webhook.id, hook.webhook.id);
    assert.deepEqual(renewed.warnings, []);
    assert.equal(renewed.webhook.has_auth_header, true);
    assert.equal(renewed.webhook.auth_header_name, 'Authorization');
    assert.ok(!JSON.stringify(renewed).includes('renewed-test-key'));
    const two = await call('commit', { message: 'Only a', sql: 'INSERT INTO a VALUES (1)' });
    const three = await call('commit', { message: 'Only b', sql: 'INSERT INTO b VALUES (1)' });
    assert.deepEqual([one.head, two.head, three.head], [1, 2, 3]);
    const feed = await call('changes', { circle: 'family', tables: ['b'] });
    assert.deepEqual(feed.commits.map((c: { head: number }) => c.head), [1, 3]);
    assert.deepEqual([feed.current_head, feed.has_more, feed.next_since_head], [3, false, 3]);
    const paged = await call('changes', { circle: 'family', since_head: 1, limit: 1 });
    assert.deepEqual([paged.commits[0].summary, paged.has_more], ['Only a', true]);

    assert.deepEqual(sent.map((d) => JSON.parse(d.body).head), [1, 3]);
    assert.deepEqual(sent.map((d) => d.headers.authorization), ['Bearer initial-test-key', 'Bearer renewed-test-key']);
    assert.ok(verify(hook.secret, sent[0]));
    assert.ok(verify(renewed.secret, sent[1]));
    const [listed] = (await request('/api/circles/family/webhooks')).webhooks;
    assert.deepEqual([listed.last_status, listed.failure_count, listed.enabled], [202, 0, true]);
    assert.equal((await request('/api/circles/family/changes?since_head=2')).commits[0].commit_id, three.commit_id);
  } finally {
    await pg.close();
  }
});

test('webhook IPv6 guard blocks benchmarking/ORCHID/RFC9637 ranges, delivery enforces read scope, and errors redact secrets/tolerate bad stored URLs', async () => {
  for (const ip of ['2001:2::1', '2001:10::1', '2001:20::1', '3fff::1', '3fff:fff::1'])
    assert.equal(blockedWebhookIp(ip), true, ip);
  assert.equal(blockedWebhookIp('3fff:1000::1'), false);

  const f = await setup();
  // Every tables_filter entry must be scanned for credentials regardless of isWebhookTable(name):
  // valid SQL identifiers (ghp_..., hyphen-less sc_...) and invalid identifiers alike reject with 400 secret_rejected.
  const ghpSecret = 'ghp_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5';
  const scSecret = 'sc_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9r';
  assert.equal(isWebhookTable(ghpSecret), true);
  assert.equal(isWebhookTable(scSecret), true);
  assert.equal(isWebhookTable('bad ' + ghpSecret), false);
  for (const [entry, rule, secret] of [
    [ghpSecret, 'github_token', ghpSecret],
    [scSecret, 'shared_context_token', scSecret],
    ['bad ' + ghpSecret, 'github_token', ghpSecret],
  ] as const) {
    const payload = { url: 'https://hooks.example.com/ok', tables_filter: [entry] };
    const restErr = await f.a('/circles/family/webhooks', 'POST', payload, 400);
    assert.equal(restErr.code, 'secret_rejected', entry);
    assert.ok(restErr.error.includes(rule), restErr.error);
    assert.ok(!JSON.stringify(restErr).includes(secret), JSON.stringify(restErr));
    const mcpErr = await json(await f.rpc(f.token.token, 'tools/call', { name: 'webhooks', arguments: { action: 'create', ...payload } }));
    assert.equal(mcpErr.result.isError, true, entry);
    assert.deepEqual(
      [mcpErr.result.structuredContent.status, mcpErr.result.structuredContent.code, mcpErr.result.structuredContent.rule],
      [400, 'secret_rejected', rule],
      entry,
    );
    assert.ok(!JSON.stringify(mcpErr).includes(secret), JSON.stringify(mcpErr));
    await assert.rejects(
      () => f.db.transaction((db) => createWebhook(
        db.query,
        f.env.SESSION_SECRET,
        f.circle,
        { user_id: f.user.id, token_id: f.token.id },
        payload,
      )),
      (err: unknown) => err instanceof Problem && err.status === 400 && err.details.code === 'secret_rejected' && err.details.rule === rule,
    );
  }
  assert.equal(f.sql.prepare('SELECT count(*) n FROM circle_webhooks').get()?.n, 0);

  // Ordinary sc_* identifiers remain valid, and legacy stored credential-shaped tables_filter values are redacted in list & warnings.
  const okIdent = await f.run('webhooks', { action: 'create', url: 'https://hooks.example.com/safe', tables_filter: ['sc_UserPreferencesArchive'] });
  assert.deepEqual(okIdent.webhook.tables_filter, ['sc_UserPreferencesArchive']);
  f.sql.prepare('UPDATE circle_webhooks SET tables_filter=? WHERE id=?').run(JSON.stringify([ghpSecret, scSecret, 'notes']), okIdent.webhook.id);
  const listedRest = await f.a('/circles/family/webhooks');
  const listedMcp = await f.run('webhooks', { action: 'list' });
  for (const listed of [listedRest, listedMcp]) {
    const foundHook = listed.webhooks.find((w: { id: string }) => w.id === okIdent.webhook.id);
    assert.deepEqual(foundHook.tables_filter, ['[redacted]', '[redacted]', 'notes']);
    assert.ok(!JSON.stringify(listed).includes(ghpSecret));
    assert.ok(!JSON.stringify(listed).includes(scSecret));
  }
  const legacyWarnings = formatWebhookWarnings([ghpSecret, scSecret, 'notes', 'existing'], new Set(['existing']));
  assert.deepEqual(legacyWarnings, [
    'Table "[redacted]" does not exist in this circle yet',
    'Table "[redacted]" does not exist in this circle yet',
    'Table "notes" does not exist in this circle yet',
  ]);
  assert.ok(!JSON.stringify(legacyWarnings).includes(ghpSecret) && !JSON.stringify(legacyWarnings).includes(scSecret));
  await f.run('webhooks', { action: 'delete', webhook_id: okIdent.webhook.id });

  // multiChanges redacts credential-shaped since_heads keys in 400 errors.
  const badSince = await f.run('changes', { circles: ['family'], since_heads: { [ghpSecret]: 0 } }, 400);
  assert.ok(!JSON.stringify(badSince).includes(ghpSecret), JSON.stringify(badSince));
  assert.match(badSince.error, /\[redacted\]/);

  // A malformed stored URL row does not break webhooks list (for another user) or create.
  const created = await f.run('webhooks', { action: 'create', url: 'https://hooks.example.com/live', ignore_self: false });
  f.sql.prepare('UPDATE circle_webhooks SET url=? WHERE id=?').run('https://bad host/hook', created.webhook.id);
  const bob = await f.login('bob@example.com');
  await f.a('/circles/family/members', 'POST', { email: 'bob@example.com', role: 'reader' }, 201);
  const bobList = await f.api(bob)('/circles/family/webhooks');
  assert.equal(bobList.webhooks[0].url, '[redacted]');
  const another = await f.run('webhooks', { action: 'create', url: 'https://hooks.example.com/fresh', ignore_self: false });
  assert.equal(another.webhook.enabled, true);

  // Delivery must skip webhooks whose creating token no longer has the read scope.
  const watcher = await f.a('/tokens', 'POST', { label: 'Watcher', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  await f.call(watcher.token, 'webhooks', { action: 'create', url: 'https://hooks.example.com/watcher', ignore_self: false });
  f.deliveries.length = 0;
  await f.commit('CREATE TABLE read_scope_before(id int PRIMARY KEY)');
  assert.ok(f.deliveries.some((d) => d.url === 'https://hooks.example.com/watcher'));
  f.deliveries.length = 0;
  f.sql.prepare('UPDATE agent_tokens SET scopes=? WHERE id=?').run(JSON.stringify(['write']), watcher.id);
  await f.commit('CREATE TABLE read_scope_after(id int PRIMARY KEY)');
  assert.ok(!f.deliveries.some((d) => d.url === 'https://hooks.example.com/watcher'));
});

test('row_match validates both APIs and replaces or clears the normalized registration', async () => {
  const f = await setup();
  const url = 'https://receiver.example.com/filtered';
  const create = (row_match: unknown, status = 200) =>
    f.run('webhooks', { action: 'create', url, row_match }, status);
  for (const row_match of [
    null, [], {}, 'plain', { 'bad.name': 1 }, { '1bad': 1 }, { ['a'.repeat(64)]: 1 },
    { id: null }, { id: {} }, { id: [] }, { id: [1, null] }, { id: [[1]] }, { id: Array(21).fill(1) },
    { k: 'a'.repeat(257) }, { k: Array(5).fill('é'.repeat(256)) },
    Object.fromEntries(Array.from({ length: 11 }, (_, i) => ['key' + i, i])),
    JSON.parse('{"__proto__":1,"id":2}'),
  ]) {
    assert.match((await create(row_match, 400)).error, /row_match/);
    assert.match((await f.a('/circles/family/webhooks', 'POST', { url, row_match }, 400)).error, /row_match/);
  }
  for (const row_match of [{ key: [f.token.token] }, { [f.token.token]: 1 }]) {
    const error = await create(row_match, 400);
    assert.equal(error.code, 'secret_rejected');
    assert.ok(!JSON.stringify(error).includes(f.token.token));
  }
  const filter = { id: Array.from({ length: 20 }, (_, i) => i), active: true, code: 'x'.repeat(256) };
  const { webhook } = await create(filter);
  assert.deepEqual(webhook.row_match, filter);
  const changed = await f.a('/circles/family/webhooks', 'POST', {
    url: 'https://Receiver.example.com.:443/filtered#ignored', row_match: { id: 3 },
  }, 201);
  assert.equal(changed.webhook.id, webhook.id);
  assert.deepEqual((await f.run('webhooks', { action: 'list' })).webhooks[0].row_match, { id: 3 });
  assert.equal((await create(undefined)).webhook.row_match, null);
  assert.deepEqual((await f.a('/circles/family/webhooks')).webhooks.map((w: any) => w.row_match), [null]);
});

test('row_match checks a single audited row in scope, sends only metadata and bypasses truncated images', async () => {
  const { pg, database } = await openPglite();
  try {
    let loads = 0;
    const f = await setupAgent(appFixture({
      transaction: (fn, options) => database.transaction(store => fn({
        ...store, query: (sql, params, count) => {
          // Skip the commit's own overwrite check. This counts webhook loads.
          if (sql.includes('FROM commit_changes') && !sql.startsWith('WITH mine')) loads++;
          return store.query(sql, params, count);
        },
      }), options),
    }));
    const register = (name: string, row_match?: object, tables_filter?: string[], ignore_self = false) =>
      f.run('webhooks', { action: 'create', url: 'https://receiver.example.com/' + name, row_match, tables_filter, ignore_self });
    const delivered = () => f.deliveries.splice(0).map(({ body, url }) => {
      assert.deepEqual(Object.keys(JSON.parse(body)).sort(),
        ['agent', 'at', 'circle', 'circle_id', 'commit_id', 'event', 'head', 'summary', 'tables_touched']);
      assert.doesNotMatch(body, /private-value|row_match|after_diff|before_diff/);
      return new URL(url).pathname.slice(1);
    }).sort();
    await register('all');
    await register('self', { id: 1 }, [], true);
    await register('other', { id: 1 }, ['second_table']);
    await f.commit('CREATE TABLE items (id integer PRIMARY KEY, label text, active boolean)');
    assert.deepEqual(delivered(), ['all']);
    assert.equal(loads, 0);
    await register('either', { label: ['private-value', 'changed'], id: 1 }, ['items']);
    await register('pk', { id: 1 });
    await register('typed', { id: '1' });
    await register('both', { active: true, label: 'private-value' });
    await f.commit("INSERT INTO items VALUES (1,'private-value',true)");
    assert.deepEqual(delivered(), ['all', 'both', 'either', 'pk']);
    assert.equal(loads, 1);
    await f.commit("UPDATE items SET label='changed' WHERE id=1");
    assert.deepEqual(delivered(), ['all', 'either', 'pk']);
    await f.commit("UPDATE items SET label='private-value' WHERE id=1");
    assert.deepEqual(delivered(), ['all', 'both', 'either', 'pk']); // active stayed true
    await f.commit('UPDATE items SET active=false WHERE id=1');
    assert.deepEqual(delivered(), ['all', 'either', 'pk']); // label stayed private-value
    await f.commit("UPDATE items SET label='changed' WHERE id=1");
    assert.deepEqual(delivered(), ['all', 'either', 'pk']);
    await f.commit("UPDATE items SET label='private-value' WHERE id=1");
    assert.deepEqual(delivered(), ['all', 'either', 'pk']); // unchanged active=false excludes both
    await f.commit("UPDATE items SET label='outside' WHERE id=1");
    assert.deepEqual(delivered(), ['all', 'pk']);
    await f.commit("INSERT INTO items VALUES (2,'private-value',false),(3,'outside',true)");
    assert.deepEqual(delivered(), ['all']); // no combining fields across rows
    await f.commit("CREATE TABLE second_table (id integer PRIMARY KEY, label text); INSERT INTO second_table VALUES (1,'changed'); UPDATE items SET label='changed' WHERE id=2");
    assert.deepEqual(delivered(), ['all', 'other', 'pk']); // matching id and label only on second_table
    await f.commit("UPDATE items SET label='changed' WHERE id=1");
    delivered();
    await f.commit('DELETE FROM items WHERE id=1');
    assert.deepEqual(delivered(), ['all', 'either', 'pk']);
    const before = loads;
    const large = await f.commit("INSERT INTO items SELECT i,'outside',false FROM generate_series(4,504) i");
    assert.equal(large.truncated, true);
    assert.deepEqual(delivered(), ['all', 'both', 'either', 'pk', 'typed']);
    assert.equal(loads, before);
  } finally {
    await pg.close();
  }
});
