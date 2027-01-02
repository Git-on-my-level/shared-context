import type { Ctx, Env } from './auth.ts';
import { bytes, hmac } from './crypto.ts';
import { check, id, Problem, type Store, type User, type Workspace } from './model.ts';
import { tokenMetadataChanged } from './head-cache.ts';
import { getPlan, isPaidPlan, planByLookupKey, type PaidPlanId } from './plans.ts';

export const webhookPath = '/api/billing/webhook';
const app = 'shared-context';
const complimentary = 'This workspace already has a complimentary plan';
const TERMINAL_STATUSES = new Set(['canceled', 'incomplete_expired']);
const isLiveStatus = (status: string | null) => !TERMINAL_STATUSES.has(status ?? '');

export function hasLiveSubscription(status: string | null, hasSubscriptionId: boolean) {
  return hasSubscriptionId && isLiveStatus(status);
}

const active = (status: string | null) => status === 'active' || status === 'trialing';

export function isBillingEnabled(env: Env) {
  return (env.BILLING_ENABLED === 'true' || env.BILLING_ENABLED === '1') &&
    Boolean(env.STRIPE_SECRET_KEY) && Boolean(env.STRIPE_WEBHOOK_SECRET);
}

export async function verifyStripeSignature(
  rawBody: string, header: string | undefined, secret: string,
  nowSeconds = Math.floor(Date.now() / 1000), tolerance = 300,
) {
  let timestamp = '';
  const signatures: string[] = [];
  for (const pair of (header ?? '').split(',')) {
    const [key, ...value] = pair.trim().split('=');
    if (key === 't') timestamp = value.join('=');
    if (key === 'v1') signatures.push(value.join('='));
  }
  if (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp)) ||
      Math.abs(nowSeconds - Number(timestamp)) > tolerance || !signatures.length ||
      signatures.some(sig => !/^[0-9a-f]{64}$/i.test(sig))) return false;

  const expected = await hmac(bytes(secret), timestamp + '.' + rawBody);
  let match = false;
  for (const signature of signatures) {
    const actual = Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair, 16));
    let difference = 0;
    for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ actual[i];
    if (difference === 0) match = true;
  }
  return match;
}

async function stripe(c: Ctx, send: typeof fetch, path: string, form?: Record<string, string>, key?: string) {
  const headers = new Headers({ Authorization: 'Bearer ' + c.env.STRIPE_SECRET_KEY });
  if (form) headers.set('Content-Type', 'application/x-www-form-urlencoded');
  if (key) headers.set('Idempotency-Key', key);
  try {
    const response = await send('https://api.stripe.com/v1/' + path, {
      method: form ? 'POST' : 'GET', headers, body: form && new URLSearchParams(form),
    });
    if (response.ok) return await response.json() as { id?: string; url?: string; data?: { id: string }[] } & StripeObject;
  } catch {
    // Keep provider errors and credentials out of the browser response.
  }
  throw new Problem(502, 'Stripe request failed');
}

function checkCheckout(w: Account) {
  check(w.plan_source !== 'comp', 409, complimentary);
  check(!hasLiveSubscription(w.stripe_subscription_status, w.stripe_subscription_id !== null),
    409, 'This workspace already has a subscription. Use Manage billing instead.');
}

export async function billingAccount(db: Store, w: Workspace, checkout: boolean) {
  const [row] = await db.query<Account>(`SELECT id,plan,stripe_customer_id,plan_source,stripe_subscription_id,
    stripe_subscription_status FROM workspaces WHERE id=$1 FOR UPDATE`, [w.id]);
  if (checkout) checkCheckout(row);
  else check(row.plan_source !== 'comp', 409, complimentary);
  if (!checkout) check(row.stripe_customer_id, 400, 'No Stripe billing account for this workspace');
  return row.stripe_customer_id;
}

export async function billingSession(
  c: Ctx, send: typeof fetch, w: Workspace, user: User, customer: string | null, checkout: boolean, tier: PaidPlanId = 'pro',
) {
  const returnUrl = c.env.APP_ORIGIN + '/#/' + encodeURIComponent(w.slug) + '/usage';
  if (!checkout) {
    const form: Record<string, string> = { customer: customer!, return_url: returnUrl };
    if (c.env.STRIPE_PORTAL_CONFIGURATION_ID) form.configuration = c.env.STRIPE_PORTAL_CONFIGURATION_ID;
    const session = await stripe(c, send, 'billing_portal/sessions', form);
    check(session?.url, 502, 'Stripe portal unavailable');
    return { url: session.url };
  }

  const plan = getPlan(tier);
  const params = new URLSearchParams({ 'lookup_keys[]': plan.stripe_lookup_key, active: 'true', limit: '1' });
  const prices = await stripe(c, send, 'prices?' + params);
  const price = prices?.data?.[0]?.id;
  check(price, 502, 'No active ' + plan.name + ' price found');

  const metadata = { 'metadata[app]': app, 'metadata[workspace_id]': w.id };
  if (!customer) {
    const created = await stripe(c, send, 'customers', {
      email: user.email, name: w.name, ...metadata, 'metadata[workspace_slug]': w.slug,
    }, app + ':customer:' + w.id);
    check(created?.id, 502, 'Stripe customer unavailable');
    // A concurrent checkout or webhook may already have linked a customer.
    customer = await c.var.db.transaction(async db => {
      await db.query(`UPDATE workspaces SET stripe_customer_id=$2
        WHERE id=$1 AND stripe_customer_id IS NULL AND plan_source<>'comp'`, [w.id, created.id]);
      const [linked] = await db.query<Account>(`SELECT id,plan,stripe_customer_id,plan_source,stripe_subscription_id,stripe_subscription_status
        FROM workspaces WHERE id=$1`, [w.id]);
      check(linked, 409, 'Workspace billing account changed');
      checkCheckout(linked);
      check(linked.stripe_customer_id, 409, 'Workspace billing account changed');
      return linked.stripe_customer_id;
    });
  }
  const session = await stripe(c, send, 'checkout/sessions', {
    mode: 'subscription', customer, 'line_items[0][price]': price, 'line_items[0][quantity]': '1',
    client_reference_id: w.id, ...metadata, 'metadata[plan]': tier, 'subscription_data[metadata][plan]': tier,
    'subscription_data[metadata][app]': app, 'subscription_data[metadata][workspace_id]': w.id,
    allow_promotion_codes: 'true', success_url: returnUrl + '?billing=success',
    cancel_url: returnUrl + '?billing=canceled',
  });
  check(session?.url, 502, 'Stripe checkout unavailable');
  return { url: session.url };
}

type Metadata = { plan?: string; app?: string; workspace_id?: string };
type Reference = string | { id?: string } | null;
type StripeObject = {
  id?: string;
  metadata?: Metadata;
  customer?: Reference;
  subscription?: Reference;
  mode?: string;
  payment_status?: string;
  status?: string;
  cancel_at_period_end?: boolean;
  current_period_end?: number;
  items?: { data?: { current_period_end?: number; price?: { lookup_key?: string | null } }[] };
  parent?: { subscription_details?: { metadata?: Metadata; subscription?: Reference } };
  subscription_details?: { metadata?: Metadata };
  lines?: { data?: { metadata?: Metadata }[] };
};
type Account = Pick<Workspace, 'id' | 'plan' | 'plan_source' | 'stripe_subscription_status'> & {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
};
function reference(ref?: Reference) {
  const value = typeof ref === 'string' ? ref : ref?.id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}
const ignored = { received: true, ignored: true };

function eligible(ws: Account, type: string, sub: string) {
  const stale = ws.stripe_subscription_id !== null && ws.stripe_subscription_id !== sub;
  if (stale && (isLiveStatus(ws.stripe_subscription_status) || type.startsWith('invoice.') ||
    type === 'customer.subscription.deleted')) return false;
  return type !== 'invoice.payment_failed' || ws.plan_source === 'stripe';
}

function unpaidCheckout(type: string, obj: StripeObject) {
  return type === 'checkout.session.completed' && obj.payment_status !== 'paid' && obj.payment_status !== 'no_payment_required';
}

async function applyEvent(db: Store, ws: Account, type: string, obj: StripeObject,
  subscription: StripeObject, customer: string | null, sub: string) {
  const deleted = type === 'customer.subscription.deleted';
  const status = deleted ? 'canceled' : type.startsWith('customer.subscription.')
    ? obj.status ?? subscription.status ?? null : subscription.status ?? null;
  if (ws.stripe_subscription_id === sub && !isLiveStatus(ws.stripe_subscription_status) && !deleted && isLiveStatus(status)) return;
  if (unpaidCheckout(type, obj)) {
    await db.query(`UPDATE workspaces SET stripe_customer_id=coalesce($2,stripe_customer_id),
      stripe_subscription_id=$3 WHERE id=$1`, [ws.id, customer, sub]);
    return;
  }
  const owner = reference(subscription.customer);
  if (owner && (customer ?? ws.stripe_customer_id) && owner !== (customer ?? ws.stripe_customer_id)) return;
  const downgrade = ['canceled', 'unpaid', 'incomplete_expired', 'paused', 'past_due'].includes(status ?? '');
  const key = subscription.items?.data?.[0]?.price?.lookup_key;
  const hint = subscription.metadata?.plan ?? obj.metadata?.plan;
  const paid = key ? planByLookupKey(key) : hint && isPaidPlan(hint) ? getPlan(hint) : undefined;
  if (active(status) && !paid) console.warn('Unrecognized Stripe subscription price, preserving workspace limits');
  const plan = downgrade ? getPlan('free') : active(status) ? paid : undefined;
  const end = obj.current_period_end ?? obj.items?.data?.[0]?.current_period_end ??
    subscription.current_period_end ?? subscription.items?.data?.[0]?.current_period_end;
  const date = new Date(Number(end) * 1000);
  const period = Number.isFinite(date.getTime()) ? date.toISOString() : null;
  await db.query(`UPDATE workspaces SET stripe_customer_id=coalesce($2,stripe_customer_id),
    stripe_subscription_id=$3,stripe_subscription_status=$4,stripe_current_period_end=coalesce($5,stripe_current_period_end),
    stripe_cancel_at_period_end=$6,plan=coalesce($7,plan),plan_source=coalesce($8,plan_source),
    monthly_ops_limit=coalesce($9,monthly_ops_limit),storage_limit_bytes=coalesce($10,storage_limit_bytes)
    WHERE id=$1`, [ws.id, customer, sub, status, period,
    !downgrade && Boolean(obj.cancel_at_period_end ?? subscription.cancel_at_period_end),
    plan?.id ?? null, plan ? (downgrade ? 'default' : 'stripe') : null,
    plan?.monthly_ops_limit ?? null, plan?.storage_limit_bytes ?? null]);
  if (!plan || plan.id === ws.plan) return;
  // Cached rate routes carry the plan, so drop them for every token that reaches this workspace.
  const circles = await db.query<{ id: string }>('SELECT id FROM circles WHERE workspace_id=$1', [ws.id]);
  const tokens = await db.query<{ token_hash: string }>(
    'SELECT token_hash FROM agent_tokens WHERE revoked_at IS NULL AND (workspace_id=$1 OR allowed_circle_ids && $2::uuid[])',
    [ws.id, circles.map(circle => circle.id)]);
  for (const { token_hash } of tokens) tokenMetadataChanged(db.query, token_hash);
}

export async function billingWebhook(c: Ctx, send: typeof fetch) {
  const raw = await c.req.text();
  check(await verifyStripeSignature(raw, c.req.header('Stripe-Signature'), c.env.STRIPE_WEBHOOK_SECRET!),
    400, 'Invalid Stripe signature');
  const event = JSON.parse(raw);
  check(typeof event?.id === 'string' && typeof event.type === 'string', 400, 'Invalid Stripe event');
  const type: string = event.type;
  const checkout = type === 'checkout.session.completed';
  const invoice = type === 'invoice.payment_failed' || type === 'invoice.paid';
  if (!checkout && !invoice && !['customer.subscription.created', 'customer.subscription.updated',
    'customer.subscription.deleted'].includes(type)) return c.json(ignored);

  const obj: StripeObject = event.data?.object ?? {};
  const sources = invoice ? [obj.parent?.subscription_details?.metadata, obj.subscription_details?.metadata,
    obj.lines?.data?.[0]?.metadata] : [obj.metadata];
  if (sources.some(m => m?.app !== undefined && m.app !== app)) return c.json(ignored);
  const workspaceId = sources.find(m => m?.app === app && id.safeParse(m.workspace_id).success)?.workspace_id;
  if (checkout && (!workspaceId || obj.mode !== 'subscription')) return c.json(ignored);
  const customer = reference(obj.customer);
  const sub = invoice ? reference(obj.subscription ?? obj.parent?.subscription_details?.subscription)
    : reference(checkout ? obj.subscription : obj.id);
  if (!sub) return c.json(ignored);

  const account = async (db: Store, lock: boolean) => {
    const [ws] = await db.query<Account>(`SELECT id,plan,plan_source,stripe_customer_id,
      stripe_subscription_id,stripe_subscription_status FROM workspaces
      WHERE ${workspaceId ? 'id' : 'stripe_subscription_id'}=$1${lock ? ' FOR UPDATE' : ''}`, [workspaceId ?? sub]);
    if (ws?.stripe_customer_id && (workspaceId || customer) && ws.stripe_customer_id !== customer) return;
    return ws;
  };
  let subscription: StripeObject | undefined;
  const needsFetch = invoice || (checkout && !unpaidCheckout(type, obj)) ||
    (type !== 'customer.subscription.deleted' && !checkout && active(obj.status ?? null) && !obj.items?.data?.[0]?.price?.lookup_key);
  if (!needsFetch) {
    subscription = checkout ? {} : obj;
  } else {
    const shouldFetch = await c.var.db.transaction(async db => {
      const ws = await account(db, false);
      if (!ws || ws.plan_source === 'comp' || !eligible(ws, type, sub)) return false;
      const [duplicate] = await db.query('SELECT event_id FROM stripe_webhook_events WHERE event_id=$1', [event.id]);
      return !duplicate;
    }, true);
    if (shouldFetch) {
      subscription = await stripe(c, send, 'subscriptions/' + encodeURIComponent(sub) + '?expand[]=items.data.price');
    }
  }

  const result = await c.var.db.transaction(async db => {
    const ws = await account(db, true);
    if (!ws) return ignored;
    const inserted = await db.query(`INSERT INTO stripe_webhook_events(event_id,event_type,workspace_id)
      VALUES ($1,$2,$3) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`, [event.id, type, ws.id]);
    if (!inserted.length) return { received: true, duplicate: true };
    if (ws.plan_source === 'comp') return { received: true, skipped: 'comp' };
    if (!eligible(ws, type, sub)) return { received: true };
    if (!subscription) {
      throw new Problem(409, 'Billing state changed, retry the webhook');
    }
    await applyEvent(db, ws, type, obj, subscription, customer, sub);
    return { received: true };
  });
  return c.json(result);
}
