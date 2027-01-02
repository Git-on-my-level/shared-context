import assert from 'node:assert/strict';
import { openPglite } from '../dev/pglite.ts';
import { appFixture, googleEmail, json, origin } from './fixture.ts';
import { clientNetwork } from '../src/auth.ts';
import { test } from './runner.ts';

type Mail = { to: string[]; subject: string; text: string; html: string };
const answer = { ok: true, message: 'Check your email for a sign-in link.' };

async function setup() {
  const { pg, database } = await openPglite();
  const f = appFixture(database);
  const sent: Mail[] = [];
  f.env.EMAIL = { send: async message => { sent.push(message as Mail); return { messageId: 'm' }; } };
  f.env.EMAIL_FROM = 'noreply@hub.test';
  const start = (body: unknown, headers: Record<string, string> = {}) => f.request('/auth/magic/start', {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const verify = (token: string, headers: Record<string, string> = {}) => f.request('/auth/magic/verify', {
    method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ token }).toString(),
  });
  const open = (token: string) => f.request('/auth/magic/verify?token=' + token);
  // The raw token exists only in the email.
  const link = async (email: string, return_to?: string) => {
    assert.deepEqual(await json(await start({ email, return_to })), answer);
    return /\/auth\/magic\/verify\?token=([\w-]{43})/.exec(sent.at(-1)!.text)![1];
  };
  const session = (response: Response) => response.headers.getSetCookie().find(v => v.startsWith('__Host-sc='))!.split(';')[0];
  return { ...f, pg, sent, start, verify, open, link, session };
}

test('a magic link is emailed once, stored only as a hash, and signs in with one POST', async () => {
  const f = await setup();
  try {
    const token = await f.link(' New.Person@Example.test ');
    assert.deepEqual(f.sent[0].to, ['new.person@example.test']);
    assert.ok(f.sent[0].html.includes(token));
    const { rows } = await f.pg.query<Record<string, unknown>>('SELECT * FROM magic_links');
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(token));
    assert.match(String(rows[0].token_hash), /^[0-9a-f]{64}$/);
    assert.equal(Math.round((+new Date(rows[0].expires_at as string) - +new Date(rows[0].created_at as string)) / 60_000), 15);

    // Link scanners open it any number of times without using it up.
    for (let i = 0; i < 3; i++) {
      const page = await f.open(token);
      assert.equal(page.status, 200);
      assert.equal(page.headers.getSetCookie().length, 0);
      assert.equal(page.headers.get('cache-control'), 'no-store');
      const policy = page.headers.get('content-security-policy')!;
      assert.match(policy, /form-action 'self'/);
      assert.doesNotMatch(policy, /unsafe-inline/);
      const html = await page.text();
      assert.match(html, /<form[^>]*method="post"/i);
      assert.match(html, /new\.person@example\.test/);
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|<style|\sstyle=|\son\w+=/i);
    }
    assert.equal((await f.pg.query('SELECT 1 FROM users')).rows.length, 0);

    const done = await f.verify(token);
    assert.equal(done.status, 303);
    assert.equal(done.headers.get('location'), '/');
    const cookie = done.headers.getSetCookie().find(v => v.startsWith('__Host-sc='))!;
    for (const flag of [/HttpOnly/, /Secure/, /SameSite=Lax/]) assert.match(cookie, flag);
    const me = await f.api(f.session(done))('/me');
    assert.equal(me.user.email, 'new.person@example.test');
    assert.equal((await f.api(f.session(done))('/workspaces')).workspaces.length, 1);

    for (const replay of [await f.verify(token), await f.open(token)]) {
      assert.equal(replay.status, 410);
      assert.equal(replay.headers.getSetCookie().length, 0);
    }
  } finally { await f.pg.close(); }
});

test('two simultaneous uses of one link create one session', async () => {
  const f = await setup();
  try {
    const token = await f.link('race@example.test');
    const statuses = (await Promise.all([f.verify(token), f.verify(token)])).map(r => r.status).sort();
    assert.deepEqual(statuses, [303, 410]);
  } finally { await f.pg.close(); }
});

test('expired, malformed, unknown and cross-origin links are refused', async () => {
  const f = await setup();
  try {
    const token = await f.link('late@example.test');
    assert.equal((await f.verify(token, { origin: 'https://evil.test' })).status, 403);
    assert.equal((await f.start({ email: 'late@example.test' }, { origin: 'https://evil.test' })).status, 403);
    await f.pg.query("UPDATE magic_links SET expires_at=now()-interval '1 second'");
    assert.equal((await f.open(token)).status, 410);
    assert.equal((await f.verify(token)).status, 410);
    assert.equal((await f.verify('x'.repeat(43))).status, 410);
    assert.equal((await f.verify('short')).status, 400);
    assert.equal((await f.open('short')).status, 400);
    assert.equal((await f.pg.query('SELECT 1 FROM users')).rows.length, 0);
  } finally { await f.pg.close(); }
});

test('an address gets five links per 15 minutes and the answer never says so', async () => {
  const f = await setup();
  try {
    for (const email of ['Busy@example.test', 'busy@example.test', ' busy@example.test', 'BUSY@example.test', 'busy@example.test', 'busy@example.test', 'busy@example.test'])
      assert.deepEqual(await json(await f.start({ email })), answer);
    assert.equal(f.sent.length, 5);
    await f.start({ email: 'other@example.test' });
    assert.equal(f.sent.length, 6);
    await f.pg.query("UPDATE magic_links SET created_at=created_at-interval '16 minutes'");
    await f.start({ email: 'busy@example.test' });
    assert.equal(f.sent.length, 7);
    // Spent rows are cleared a day after they expire.
    await f.pg.query("UPDATE magic_links SET expires_at=now()-interval '2 days'");
    await f.start({ email: 'busy@example.test' });
    assert.equal((await f.pg.query('SELECT 1 FROM magic_links')).rows.length, 1);
  } finally { await f.pg.close(); }
});

test('one network cannot send links to unlimited addresses', async () => {
  const f = await setup();
  try {
    const from = (ip: string, n: number | string) => f.start({ email: `victim${n}@example.test` }, { 'cf-connecting-ip': ip });
    const statuses = (await Promise.all(Array.from({ length: 25 }, (_, n) => from('203.0.113.9', n)))).map(r => r.status);
    assert.deepEqual([statuses.filter(s => s === 200).length, statuses.filter(s => s === 429).length], [20, 5]);
    assert.equal(f.sent.length, 20);
    const refused = await from('203.0.113.9', 'x');
    assert.equal(refused.headers.get('retry-after'), '900');
    assert.equal((await json(refused, 429)).code, 'rate_limited');
    assert.ok(!JSON.stringify((await f.pg.query('SELECT * FROM magic_links')).rows).includes('203.0.113.9'));
    // Other networks are unaffected, and the limit lifts once the window passes.
    assert.equal((await from('203.0.113.10', 'x')).status, 200);
    await f.pg.query("UPDATE magic_links SET created_at=created_at-interval '16 minutes'");
    assert.equal((await from('203.0.113.9', 'x')).status, 200);
    // Rotating addresses inside one IPv6 /64 does not reset the count.
    for (let n = 0; n < 20; n++) assert.equal((await from(`2001:db8:0:1::${n + 1}`, 'v6-' + n)).status, 200);
    assert.equal((await from('2001:0db8:0000:0001:ffff:1:2:3', 'v6-x')).status, 429);
    assert.equal((await from('2001:db8:0:2::1', 'v6-x')).status, 200);
  } finally { await f.pg.close(); }
});

test('IPv6 addresses count by their /64', async () => {
  for (const [ip, network] of [['203.0.113.9', '203.0.113.9'], ['2001:db8::1', '2001:db8:0:0::/64'], ['2001:0DB8:0:0:1:2:3:4', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'], ['2001:db8:1:2::', '2001:db8:1:2::/64'], [undefined, undefined]] as const)
    assert.equal(clientNetwork(ip), network);
});

test('expired links are cleared in bounded batches', async () => {
  const f = await setup();
  try {
    await f.pg.query("INSERT INTO magic_links(token_hash,email,expires_at) SELECT 'old'||n,'old@example.test',now()-interval '2 days' FROM generate_series(1,70) n");
    await f.start({ email: 'a@example.test' });
    assert.equal((await f.pg.query('SELECT 1 FROM magic_links')).rows.length, 21);
    await f.start({ email: 'a@example.test' });
    assert.equal((await f.pg.query('SELECT 1 FROM magic_links')).rows.length, 2);
  } finally { await f.pg.close(); }
});

test('start validates its input and says when email is not configured', async () => {
  const f = await setup();
  try {
    assert.equal((await f.start({ email: 'nope' })).status, 400);
    assert.equal((await f.start({ email: 'a@example.test', extra: 1 })).status, 400);
    assert.equal((await f.start({ email: 'a@example.test' }, { 'content-type': 'text/plain' })).status, 415);
    for (const return_to of ['https://evil.test', '//evil.test', '/\\evil.test', '/invite/short', '/api/me', '/oauth/authorize?\r\nx'])
      assert.equal((await f.start({ email: 'a@example.test', return_to })).status, 400, return_to);
    // A failed delivery looks the same from outside.
    f.env.EMAIL = { send: async () => { throw new Error('bounced'); } };
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (...args) => logged.push(args.join(' '));
    try { assert.deepEqual(await json(await f.start({ email: 'a@example.test' })), answer); }
    finally { console.warn = warn; }
    assert.match(logged.join(), /Sign-in email delivery failed/);
    assert.doesNotMatch(logged.join(), /token=/);
    f.env.EMAIL = undefined;
    const before = (await f.pg.query('SELECT 1 FROM magic_links')).rows.length;
    assert.equal((await json(await f.start({ email: 'a@example.test' }), 503)).code, 'email_not_configured');
    assert.equal((await f.pg.query('SELECT 1 FROM magic_links')).rows.length, before);
  } finally { await f.pg.close(); }
});

test('a magic link signs in to the existing Google account and keeps its profile', async () => {
  const f = await setup();
  try {
    const google = f.api(await f.login());
    const before = (await google('/me')).user;
    await f.pg.query("UPDATE users SET display_name='Alice Example',avatar_url='https://img.test/a.png' WHERE id=$1", [before.id]);
    await google('/workspaces', 'POST', { name: 'Acme', slug: 'acme' }, 201);
    const done = await f.verify(await f.link(googleEmail.toUpperCase()));
    const me = await f.api(f.session(done))('/me');
    assert.equal(me.user.id, before.id);
    assert.deepEqual([me.user.display_name, me.user.avatar_url], ['Alice Example', 'https://img.test/a.png']);
    assert.ok((await f.api(f.session(done))('/workspaces')).workspaces.some((w: { slug: string }) => w.slug === 'acme'));
    assert.equal((await f.pg.query('SELECT 1 FROM users')).rows.length, 1);
  } finally { await f.pg.close(); }
});

test('an invited person signs in by email, returns to the invite and joins', async () => {
  const f = await setup();
  try {
    const owner = f.api(await f.login());
    await owner('/workspaces', 'POST', { name: 'Acme', slug: 'acme' }, 201);
    const { url } = await owner('/workspaces/acme/invites', 'POST', { email: 'guest@example.test' }, 201);
    assert.match(f.sent.at(-1)!.text, /Google or an email link/);
    const path = new URL(url).pathname;
    const token = await f.link('guest@example.test', path);
    // The stored return path must not reveal the invite it carries.
    const { rows } = await f.pg.query('SELECT redirect_to FROM magic_links');
    assert.ok(!JSON.stringify(rows).includes(path.split('/').pop()!));
    const done = await f.verify(token);
    assert.equal(done.headers.get('location'), path);
    const guest = f.api(f.session(done));
    assert.deepEqual((await guest('/workspaces')).workspaces, []);
    await guest('/invites/' + path.split('/').pop() + '/accept', 'POST', {});
    assert.deepEqual((await guest('/workspaces')).workspaces.map((w: { slug: string }) => w.slug), ['acme']);

    // Someone else holding the link signs in as themselves, gets their own workspace and cannot use it.
    const other = await owner('/workspaces/acme/invites', 'POST', { email: 'second@example.test' }, 201);
    const otherPath = new URL(other.url).pathname;
    const stranger = f.api(f.session(await f.verify(await f.link('stranger@example.test', otherPath))));
    await stranger('/invites/' + otherPath.split('/').pop() + '/accept', 'POST', {}, 403);
    assert.equal((await stranger('/workspaces')).workspaces.length, 1);
  } finally { await f.pg.close(); }
});

test('a magic link continues a pending OAuth connection', async () => {
  const f = await setup();
  try {
    const redirect_uri = 'https://client.test/back';
    const { client_id } = await json(await f.request('/oauth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Client', redirect_uris: [redirect_uri] }),
    }), 201);
    const path = '/oauth/authorize?' + new URLSearchParams({
      client_id, redirect_uri, response_type: 'code', scope: 'read', code_challenge_method: 'S256', code_challenge: 'x'.repeat(43),
    });
    const signin = (await f.request(path)).headers.get('location')!;
    const next = new URL(signin, origin);
    assert.equal(next.pathname, '/signin');
    assert.equal(next.searchParams.get('next'), path);
    const done = await f.verify(await f.link('new@example.test', path));
    assert.equal(done.headers.get('location'), path);
    const consent = await f.request(path, { headers: { cookie: f.session(done) } });
    assert.equal(consent.status, 200);
    const html = await consent.text();
    assert.match(html, /new@example\.test/);
    // Switching accounts offers both ways in, and the page does not bounce a signed-in person back here.
    const link = new URL(/href="([^"]+)">Switch account/.exec(html)![1].replaceAll('&amp;', '&'), origin);
    assert.deepEqual([link.pathname, link.searchParams.get('next'), link.searchParams.get('switch')], ['/signin', path, '1']);
  } finally { await f.pg.close(); }
});
