import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyStripeSignature } from '../src/billing.ts';
import { getPlan } from '../src/plans.ts';
import { json, origin, setup } from './fixture.ts';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { namespace } from './cache-fixture.ts';
import { hash } from '../src/crypto.ts';
import { authCache } from '../src/head-cache.ts';

const secret = 'test-webhook-secret';
const enabled = { BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: 'test-key', STRIPE_WEBHOOK_SECRET: secret };
const endpoint = '/api/billing/webhook';
const now = () => Math.floor(Date.now() / 1000);
function sign(body: string, t = now()) {
  const mac = createHmac('sha256', secret).update(t + '.' + body).digest('hex');
  return 't=' + t + ',v1=' + mac;
}

test('Stripe signatures cover the exact body, support rotation and enforce timestamp tolerance', async () => {
  const body = '{ "a": 1 }\n';
  const t = now();
  const valid = sign(body, t);
  const wrong = sign('other', t).split(',')[1];
  const verify = (header?: string, raw = body) => verifyStripeSignature(raw, header, secret, t);
  assert.ok(await verify(valid));
  assert.ok(await verify(valid + ',' + wrong));
  assert.ok(await verify('t=' + t + ',' + wrong + ',' + valid.split(',')[1]));
  assert.equal(await verify(valid, body.trim()), false);
  for (const header of [undefined, wrong, 't=' + t, valid + ',v1=bad', 't=' + t + ',' + wrong,
    sign(body, t - 301), sign(body, t + 301), sign(body, t + 0.5)])
    assert.equal(await verify(header), false);
  assert.ok(await verify(sign(body, t - 300)));
  assert.ok(await verifyStripeSignature(body, sign(body, t - 301), secret, t, 301));
});

async function billing() {
  const f = await setup();
  Object.assign(f.env, enabled);
  const [ws] = (await f.a('/workspaces')).workspaces;
  const base = '/workspaces/' + ws.slug;
  const account = () => f.sql.prepare('SELECT * FROM workspaces WHERE id=?').get(ws.id)!;
  const usage = () => f.a(base + '/usage');
  const post = (action: string, status = 200) => f.a(base + '/billing/' + action, 'POST', {}, status);
  const statements = f.calls;
  const calls: { path: string; form: URLSearchParams; lookup: string | null }[] = [];
  f.stripe.reply = async (url, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-key');
    const form = new URLSearchParams(String(init?.body ?? ''));
    calls.push({ path: url.pathname, form, lookup: url.searchParams.get('lookup_keys[]') });
    if (url.pathname === '/v1/prices') {
      assert.equal(init?.method, 'GET');
      assert.equal(url.searchParams.get('active'), 'true');
      assert.equal(url.searchParams.get('limit'), '1');
      return Response.json({ data: [{ id: 'price_from_lookup' }] });
    }
    if (url.pathname.startsWith('/v1/subscriptions/')) {
      assert.equal(url.searchParams.get('expand[]'), 'items.data.price');
      assert.equal(statements.at(-1), 'COMMIT', 'Stripe lookup must run outside a transaction');
      return Response.json(sub);
    }
    assert.equal(init?.method, 'POST');
    if (url.pathname === '/v1/customers') return Response.json({ id: 'cus_test' });
    assert.equal(account().stripe_customer_id, 'cus_test');
    return Response.json({ url: 'https://stripe.test' + url.pathname });
  };
  const metadata = { app: 'shared-context', workspace_id: ws.id };
  const sub = { metadata, id: 'sub_test', customer: 'cus_test', status: 'active',
    items: { data: [{ price: { lookup_key: 'ctx_pro_monthly' } }] } };
  const checkout = { metadata, mode: 'subscription', status: 'complete', payment_status: 'paid',
    subscription: { id: sub.id }, customer: { id: sub.customer } };
  async function event(type: string, object: object, id: string = crypto.randomUUID()) {
    const body = JSON.stringify({ type, id, data: { object } }, null, 2) + '\n';
    return json(await f.request(endpoint, { method: 'POST', body,
      headers: { 'Stripe-Signature': sign(body), 'Content-Type': 'application/json' } }));
  }
  return { ...f, ws, base, account, usage, post, calls, metadata, sub, checkout, event };
}

test('billing requires the flag and both secrets before any route is available', async () => {
  const f = await billing();
  for (const key of ['BILLING_ENABLED', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'] as const) {
    delete f.env[key];
    assert.equal((await f.usage()).billing.enabled, false);
    const error = { error: 'Billing is not enabled' };
    for (const action of ['checkout', 'portal']) assert.deepEqual(await f.post(action, 404), error);
    assert.deepEqual(await json(await f.request(endpoint, { method: 'POST' }), 404), error);
    Object.assign(f.env, enabled);
  }
  f.env.BILLING_ENABLED = '1';
  assert.equal((await f.usage()).billing.enabled, true);
  assert.equal(f.calls.length, 0);
});

test('only human workspace owners and admins can start either billing session', async () => {
  const f = await billing();
  const path = f.base + '/billing/';
  const request = (action: string, headers: Record<string, string>) => f.request('/api' + path + action,
    { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  f.sql.exec("UPDATE workspace_members SET role='member'");
  assert.equal((await f.usage()).billing.can_manage, false);
  for (const action of ['checkout', 'portal']) {
    await f.post(action, 403);
    await json(await request(action, { authorization: 'Bearer ' + f.token.token }), 403);
    await json(await request(action, { cookie: f.cookie }), 403);
  }
  assert.equal(f.calls.length, 0);
  f.sql.exec("UPDATE workspace_members SET role='admin'");
  assert.equal((await f.usage()).billing.can_manage, true);
  await f.post('checkout');
  await f.post('portal');
});

test('checkout resolves the price each time and persists a reusable customer before opening Stripe', async () => {
  const f = await billing();
  assert.deepEqual(await f.post('portal', 400), { error: 'No Stripe billing account for this workspace' });
  assert.deepEqual(await f.post('checkout'), { url: 'https://stripe.test/v1/checkout/sessions' });
  const [price, customer, session] = f.calls;
  assert.equal(price.lookup, 'ctx_pro_monthly');
  assert.deepEqual(Object.fromEntries(customer.form), {
    email: f.user.email, name: f.ws.name, 'metadata[app]': 'shared-context',
    'metadata[workspace_id]': f.ws.id, 'metadata[workspace_slug]': f.ws.slug,
  });
  const url = origin + '/#/' + encodeURIComponent(f.ws.slug) + '/usage';
  assert.deepEqual(Object.fromEntries(session.form), {
    mode: 'subscription', customer: 'cus_test', 'line_items[0][price]': 'price_from_lookup',
    'line_items[0][quantity]': '1', client_reference_id: f.ws.id, 'metadata[app]': 'shared-context',
    'metadata[workspace_id]': f.ws.id, 'subscription_data[metadata][app]': 'shared-context',
    'metadata[plan]': 'pro', 'subscription_data[metadata][plan]': 'pro',
    'subscription_data[metadata][workspace_id]': f.ws.id, allow_promotion_codes: 'true',
    success_url: url + '?billing=success', cancel_url: url + '?billing=canceled',
  });
  await f.post('checkout');
  assert.equal(f.calls.filter(c => c.path === '/v1/customers').length, 1);
  f.env.STRIPE_PORTAL_CONFIGURATION_ID = 'portal_config';
  assert.deepEqual(await f.post('portal'), { url: 'https://stripe.test/v1/billing_portal/sessions' });
  assert.deepEqual(Object.fromEntries(f.calls.at(-1)!.form), {
    customer: 'cus_test', configuration: 'portal_config', return_url: url,
  });
  assert.equal((await f.usage()).billing.has_customer, true);
  f.stripe.reply = async () => Response.json({ data: [] });
  await f.post('checkout', 502);
  for (const status of ['active', 'trialing', 'past_due', 'incomplete']) {
    await f.event('customer.subscription.updated', { ...f.sub, status });
    assert.deepEqual(await f.post('checkout', 409), {
      error: 'This workspace already has a subscription. Use Manage billing instead.',
    });
  }
});

test('webhook rejects invalid signatures and malformed events and retains the body limit', async () => {
  const f = await billing();
  const send = (body: string, signature?: string) => f.request(endpoint, {
    method: 'POST', body, headers: signature ? { 'Stripe-Signature': signature } : {},
  });
  await json(await send('{}'), 400);
  await json(await send('{}', sign('{} ')), 400);
  await json(await send('{}', sign('{}')), 400);
  await json(await send('{', sign('{')), 400);
  await json(await send('x'.repeat(1024 * 1024 + 1)), 413);
});

test('other products, unknown workspaces and unrelated events are ignored', async () => {
  const f = await billing();
  const ignored = { received: true, ignored: true };
  const other = { ...f.metadata, app: 'other' };
  await f.post('checkout');
  const before = f.account();
  for (const metadata of [other, {}, { ...f.metadata, workspace_id: crypto.randomUUID() }])
    assert.deepEqual(await f.event('checkout.session.completed', { ...f.checkout, metadata }), ignored);
  assert.deepEqual(await f.event('checkout.session.completed', { ...f.checkout, mode: 'payment' }), ignored);
  assert.deepEqual(await f.event('customer.subscription.created', { ...f.sub, metadata: other }), ignored);
  assert.deepEqual(await f.event('customer.subscription.updated', { ...f.sub, customer: 'unknown', metadata: {} }), ignored);
  assert.deepEqual(await f.event('invoice.payment_failed', { customer: f.sub.customer,
    lines: { data: [{ metadata: other }] } }), ignored);
  assert.deepEqual(await f.event('invoice.paid', f.sub), ignored);
  assert.deepEqual(f.account(), before);
});

test('checkout requires a subscription ID before recording any billing changes', async () => {
  const f = await billing();
  const before = f.account();
  for (const subscription of [undefined, '', { id: 123 }]) {
    const result = await f.event('checkout.session.completed', { ...f.checkout, subscription });
    assert.deepEqual(result, { received: true, ignored: true });
    assert.deepEqual(f.account(), before);
  }
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM stripe_webhook_events').get()!.n, 0);
});

test('customer mismatches and unrelated subscriptions and invoices leave no billing changes or event records', async () => {
  const f = await billing();
  await f.event('customer.subscription.created', f.sub);
  const before = f.account();
  const ignored = { received: true, ignored: true };
  const customer = f.sub.customer;
  const invoice = { customer, subscription: f.sub.id };
  for (const [type, obj] of [
    ['customer.subscription.updated', { ...f.sub, customer: 'cus_other' }],
    ['customer.subscription.updated', { ...f.sub, customer: undefined }],
    ['checkout.session.completed', { ...f.checkout, customer: undefined }],
    ['checkout.session.completed', { ...f.checkout, customer: { id: 'cus_other' } }],
    ['customer.subscription.created', { id: 'sub_other', customer, status: 'active' }],
    ['invoice.payment_failed', { customer, subscription: 'sub_other' }],
    ['invoice.payment_failed', { ...invoice, customer: 'cus_other', subscription_details: { metadata: f.metadata } }],
    ['invoice.payment_failed', { customer, subscription_details: { metadata: f.metadata } }],
    ['invoice.payment_failed', { customer }],
  ] as const) {
    assert.deepEqual(await f.event(type, obj), ignored);
    assert.deepEqual(f.account(), before);
  }
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM stripe_webhook_events').get()!.n, 1);
});

test('deleted subscriptions stay canceled until a different paid checkout activates Pro', async () => {
  const f = await billing();
  await f.event('customer.subscription.deleted', f.sub);
  const canceled = f.account();
  assert.equal(canceled.stripe_subscription_id, f.sub.id);
  assert.equal(canceled.stripe_subscription_status, 'canceled');
  await f.event('customer.subscription.updated', f.sub);
  assert.deepEqual(f.account(), canceled);
  await f.event('checkout.session.completed', f.checkout);
  assert.deepEqual(f.account(), canceled);
  await f.post('checkout');
  await f.event('checkout.session.completed', { ...f.checkout, subscription: 'sub_new' });
  assert.equal(f.account().stripe_subscription_id, 'sub_new');
  assert.equal(f.account().stripe_subscription_status, 'active');
  assert.equal(f.account().plan, 'pro');
});

test('checkout stores references, upgrades only after payment and deduplicates across later changes', async () => {
  const f = await billing();
  const type = 'checkout.session.completed';
  await f.event(type, { ...f.checkout, payment_status: 'unpaid' });
  assert.equal(f.account().plan, 'free');
  assert.equal(f.account().stripe_subscription_id, f.sub.id);
  assert.equal(f.account().stripe_customer_id, f.sub.customer);
  await f.event(type, f.checkout, 'evt_paid');
  assert.equal(f.account().stripe_subscription_status, 'active');
  assert.equal(f.account().plan, 'pro');
  await f.event('customer.subscription.deleted', f.sub);
  assert.deepEqual(await f.event(type, f.checkout, 'evt_paid'), { received: true, duplicate: true });
  assert.equal(f.account().plan, 'free');
});

test('invoice status follows the current subscription even when a failed payment arrives late', async () => {
  const f = await billing();
  f.sub.items.data[0].price.lookup_key = 'ctx_scale_monthly';
  await f.event('checkout.session.completed', f.checkout);
  assert.equal(f.account().plan, 'scale');
  assert.equal(f.account().stripe_subscription_status, 'active');
  await f.event('invoice.payment_failed', { subscription: f.sub.id, status: 'open' });
  assert.equal(f.account().plan, 'scale');
  assert.equal(f.account().stripe_subscription_status, 'active');
});

test('a fresh incomplete subscription stays on Free with a live billing account', async () => {
  const f = await billing();
  assert.equal((await f.usage()).billing.has_live_subscription, false);
  await f.event('customer.subscription.created', { ...f.sub, status: 'incomplete' });
  const report = await f.usage();
  assert.equal(report.plan, 'free');
  assert.equal(report.billing.has_live_subscription, true);
  assert.equal(report.billing.has_customer, true);
  await f.post('checkout', 409);
  await f.post('portal');
});

test('delayed events cannot replace a live subscription on Free', async () => {
  const f = await billing();
  const stale = { ...f.sub, id: 'sub_old' };
  for (const status of ['incomplete', 'unpaid', 'paused']) {
    await f.event('customer.subscription.updated', { ...f.sub, status });
    const before = f.account();
    assert.equal(before.plan, 'free');
    assert.equal(before.stripe_subscription_status, status);
    for (const type of ['customer.subscription.created', 'customer.subscription.updated']) {
      await f.event(type, stale);
      assert.deepEqual(f.account(), before);
    }
    await f.event('checkout.session.completed', { ...f.checkout, subscription: stale.id });
    assert.deepEqual(f.account(), before);
  }
});

test('subscription transitions update advisory limits and preserve stored data', async () => {
  const f = await billing();
  await f.commit('CREATE TABLE records(id int primary key); INSERT INTO records VALUES(42)');
  const end = 1800000000;
  for (const status of ['active', 'trialing', 'past_due', 'incomplete', 'unpaid', 'paused', 'canceled', 'incomplete_expired']) {
    const pro = ['active', 'trialing'].includes(status);
    const plan = getPlan(pro ? 'pro' : 'free');
    await f.event(status === 'active' ? 'customer.subscription.created' : 'customer.subscription.updated', {
      ...f.sub, status, cancel_at_period_end: true, items: { data: [{ current_period_end: end }] },
    });
    const report = await f.usage();
    assert.equal(report.plan, plan.id);
    assert.equal(report.plan_source, pro ? 'stripe' : 'default');
    assert.equal(report.monthly_ops_limit, plan.monthly_ops_limit);
    assert.equal(report.storage_limit_bytes, plan.storage_limit_bytes);
    assert.deepEqual(report.billing.plans.map((p: { id: string }) => p.id), ['pro', 'scale', 'swarm']);
    assert.deepEqual(report.billing, { plans: report.billing.plans, enabled: true, can_manage: true, status, has_customer: true,
      has_live_subscription: !['canceled', 'incomplete_expired'].includes(status),
      current_period_end: new Date(end * 1000).toISOString(), cancel_at_period_end: pro || status === 'incomplete' });
  }
  const result = await f.run('query', { sql: 'SELECT id FROM records' });
  assert.deepEqual(result.rows, [{ id: 42 }]);
});

test('stale subscriptions cannot downgrade active Pro and invoices match by metadata or stored references', async () => {
  const f = await billing();
  await f.event('customer.subscription.created', { ...f.sub, current_period_end: 1800000000 });
  const before = f.account();
  const stale = { ...f.sub, id: 'sub_old', status: 'canceled' };
  await f.event('customer.subscription.updated', { ...stale, status: 'active' });
  assert.deepEqual(f.account(), before);
  await f.event('checkout.session.completed', { ...f.checkout, subscription: stale.id });
  assert.deepEqual(f.account(), before);
  await f.event('customer.subscription.updated', stale);
  await f.event('customer.subscription.deleted', stale);
  await f.event('invoice.payment_failed', { metadata: f.metadata, customer: f.sub.customer, subscription: stale.id });
  assert.deepEqual(f.account(), before);
  for (const invoice of [
    { customer: f.sub.customer, parent: { subscription_details: { metadata: f.metadata, subscription: f.sub.id } } },
    { customer: f.sub.customer, subscription: f.sub.id, subscription_details: { metadata: f.metadata } },
    { customer: f.sub.customer, subscription: f.sub.id, lines: { data: [{ metadata: f.metadata }] } },
    { subscription: f.sub.id },
  ]) {
    await f.event('customer.subscription.updated', f.sub);
    f.sub.status = 'past_due';
    await f.event('invoice.payment_failed', { ...invoice, status: 'open' });
    f.sub.status = 'active';
    assert.equal(f.account().stripe_subscription_status, 'past_due');
    assert.equal(f.account().plan, 'free');
  }
  await f.event('customer.subscription.deleted', { id: f.sub.id });
  assert.equal(f.account().stripe_subscription_id, f.sub.id);
  assert.equal(f.account().plan, 'free');
  assert.equal(f.account().stripe_subscription_status, 'canceled');
  await f.event('customer.subscription.updated', f.sub);
  assert.equal(f.account().plan, 'free');
});

test('complimentary workspaces reject both sessions and skip every Stripe event', async () => {
  const f = await billing();
  f.sql.exec("UPDATE workspaces SET plan='pro',plan_source='comp'");
  const before = f.account();
  for (const action of ['checkout', 'portal'])
    assert.deepEqual(await f.post(action, 409), { error: 'This workspace already has a complimentary plan' });
  for (const type of ['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated',
    'customer.subscription.deleted', 'invoice.payment_failed']) {
    const obj = type.startsWith('checkout') ? f.checkout : type.startsWith('invoice')
      ? { subscription: f.sub.id, subscription_details: { metadata: f.metadata } } : f.sub;
    assert.deepEqual(await f.event(type, obj), { received: true, skipped: 'comp' });
    assert.deepEqual(f.account(), before);
  }
  assert.equal(f.calls.length, 0);
});

test('migration 021 backfills only the designated Pro workspace and preserves later changes', async () => {
  const pg = new PGlite();
  try {
    await pg.exec('CREATE ROLE shared_context_sql_exec; CREATE TABLE public.workspaces (id uuid PRIMARY KEY, plan text NOT NULL)');
    const id = '198e3d55-06a7-4869-a0cc-511736fa5d97';
    const other = crypto.randomUUID();
    await pg.query("INSERT INTO workspaces(id,plan) VALUES ($1,'pro'),($2,'pro')", [id, other]);
    const migration = readFileSync('migrations/021_subscriptions_billing.sql', 'utf8');
    await pg.exec(migration);
    await pg.exec('GRANT ALL ON public.stripe_webhook_events TO PUBLIC, shared_context_sql_exec');
    await pg.exec(migration);
    const { rows } = await pg.query(`SELECT has_table_privilege('shared_context_sql_exec',
      'public.stripe_webhook_events', 'SELECT,INSERT,UPDATE,DELETE') AS allowed`);
    assert.deepEqual(rows, [{ allowed: false }]);
    const source = async (workspace: string) =>
      (await pg.query<{ plan_source: string }>('SELECT plan_source FROM workspaces WHERE id=$1', [workspace])).rows[0].plan_source;
    assert.equal(await source(id), 'comp');
    assert.equal(await source(other), 'default');
    await pg.query("UPDATE workspaces SET plan_source='stripe' WHERE id=$1", [id]);
    await pg.exec(migration);
    assert.equal(await source(id), 'stripe');
  } finally {
    await pg.close();
  }
});

test('checkout selects paid tiers and rejects invalid plans before calling Stripe', async () => {
  const f = await billing();
  const path = f.base + '/billing/checkout';
  for (const plan of ['free', 'unknown', null, 1]) await f.a(path, 'POST', { plan }, 400);
  assert.equal(f.calls.length, 0);
  for (const plan of ['scale', 'swarm']) {
    await f.a(path, 'POST', { plan });
    assert.equal(f.calls.filter(c => c.path === '/v1/prices').at(-1)!.lookup, 'ctx_' + plan + '_monthly');
    const form = f.calls.at(-1)!.form;
    assert.equal(form.get('metadata[plan]'), plan);
    assert.equal(form.get('subscription_data[metadata][plan]'), plan);
  }
});

test('subscription prices override metadata and unknown prices preserve paid limits', async () => {
  const f = await billing();
  const update = (key: string) => f.event('customer.subscription.updated', {
    ...f.sub, metadata: { ...f.metadata, plan: 'pro' }, items: { data: [{ price: { lookup_key: key } }] },
  });
  for (const tier of ['swarm', 'scale', 'pro', 'scale']) {
    const plan = getPlan(tier);
    await update('ctx_' + tier + '_monthly');
    const report = await f.usage();
    assert.equal(report.plan, tier);
    assert.equal(report.monthly_ops_limit, plan.monthly_ops_limit);
    assert.equal(report.storage_limit_bytes, plan.storage_limit_bytes);
    assert.equal(report.max_upload_bytes, plan.max_upload_bytes);
  }
  const paid = f.account();
  await update('unknown_price');
  assert.deepEqual(f.account(), paid);
  f.sub.status = 'past_due';
  await f.event('invoice.payment_failed', { subscription: f.sub.id, status: 'open' });
  assert.equal(f.account().plan, 'free');
  f.sub.status = 'active';
  await f.event('invoice.paid', { subscription: f.sub.id, status: 'paid' });
  assert.equal(f.account().stripe_subscription_status, 'active');
  assert.equal(f.account().plan, 'pro');
  assert.equal(f.calls.at(-1)!.path, '/v1/subscriptions/' + f.sub.id);
});

test('a plan change drops cached rate routes for workspace and circle tokens', async () => {
  const f = await billing();
  const ns = namespace();
  Object.assign(f.env, { HEAD_CACHE: ns, ENFORCE_RATE_LIMITS: '1' });
  const workspace = await f.a('/tokens', 'POST', { label: 'Workspace', scopes: ['read'], workspace_id: f.ws.id }, 201);
  const circle = await f.a('/tokens', 'POST', { label: 'Circle', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  const plans = async () => Promise.all([workspace, circle].map(async ({ token }) =>
    (await authCache(ns, await hash(token)).getAuthAndRateRoutes()).routes.map(route => route.plan)));
  assert.deepEqual(await plans(), [['free'], ['free']]);
  await f.event('customer.subscription.updated', f.sub);
  assert.deepEqual(await plans(), [[], []]);
  for (const { token } of [workspace, circle]) await f.call(token, 'query', { circle: 'family', sql: 'SELECT 1' });
  assert.deepEqual(await plans(), [['pro'], ['pro']]);
  await f.event('customer.subscription.updated', f.sub);
  assert.deepEqual(await plans(), [['pro'], ['pro']]);
});
