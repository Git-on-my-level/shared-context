import type { Ctx, Env } from './auth.ts';
import { bytes, hmac } from './crypto.ts';
import { check, id, Problem, type Store, type User, type Workspace } from './model.ts';
import { getPlan } from './plans.ts';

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
    if (response.ok) return await response.json() as { id?: string; url?: string; data?: { id: string }[] };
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
  const [row] = await db.query<Account>(`SELECT id,stripe_customer_id,plan_source,stripe_subscription_id,
    stripe_subscription_status FROM workspaces WHERE id=$1 FOR UPDATE`, [w.id]);
  if (checkout) checkCheckout(row);
  else check(row.plan_source !== 'comp', 409, complimentary);
  if (!checkout) check(row.stripe_customer_id, 400, 'No Stripe billing account for this workspace');
  return row.stripe_customer_id;
}

export async function billingSession(
  c: Ctx, send: typeof fetch, w: Workspace, user: User, customer: string | null, checkout: boolean,
) {
  const returnUrl = c.env.APP_ORIGIN + '/#/' + encodeURIComponent(w.slug) + '/usage';
  if (!checkout) {
    const form: Record<string, string> = { customer: customer!, return_url: returnUrl };
    if (c.env.STRIPE_PORTAL_CONFIGURATION_ID) form.configuration = c.env.STRIPE_PORTAL_CONFIGURATION_ID;
    const session = await stripe(c, send, 'billing_portal/sessions', form);
    check(session?.url, 502, 'Stripe portal unavailable');
    return { url: session.url };
  }

  const lookup = c.env.STRIPE_PRO_PRICE_LOOKUP_KEY || getPlan('pro').stripe_lookup_key;
  const params = new URLSearchParams({ 'lookup_keys[]': lookup, active: 'true', limit: '1' });
  const prices = await stripe(c, send, 'prices?' + params);
  const price = prices?.data?.[0]?.id;
  check(price, 502, 'No active Pro price found');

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
      const [linked] = await db.query<Account>(`SELECT id,stripe_customer_id,plan_source,stripe_subscription_id,stripe_subscription_status
        FROM workspaces WHERE id=$1`, [w.id]);
      check(linked, 409, 'Workspace billing account changed');
      checkCheckout(linked);
      check(linked.stripe_customer_id, 409, 'Workspace billing account changed');
      return linked.stripe_customer_id;
    });
  }
  const session = await stripe(c, send, 'checkout/sessions', {
    mode: 'subscription', customer, 'line_items[0][price]': price, 'line_items[0][quantity]': '1',
    client_reference_id: w.id, ...metadata,
    'subscription_data[metadata][app]': app, 'subscription_data[metadata][workspace_id]': w.id,
    allow_promotion_codes: 'true', success_url: returnUrl + '?billing=success',
    cancel_url: returnUrl + '?billing=canceled',
  });
  check(session?.url, 502, 'Stripe checkout unavailable');
  return { url: session.url };
}

type Metadata = { app?: string; workspace_id?: string };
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
  items?: { data?: { current_period_end?: number }[] };
  parent?: { subscription_details?: { metadata?: Metadata; subscription?: Reference } };
  subscription_details?: { metadata?: Metadata };
  lines?: { data?: { metadata?: Metadata }[] };
};
type Account = Pick<Workspace, 'id' | 'plan_source' | 'stripe_subscription_status'> & {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
};
function reference(ref?: Reference) {
  const value = typeof ref === 'string' ? ref : ref?.id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}
const ignored = { received: true, ignored: true };

async function applyEvent(db: Store, ws: Account, type: string, obj: StripeObject, customer: string | null, sub: string) {
  const stale = ws.stripe_subscription_id !== null && ws.stripe_subscription_id !== sub;
  const terminal = ws.stripe_subscription_id === sub && !isLiveStatus(ws.stripe_subscription_status);
  if (stale && isLiveStatus(ws.stripe_subscription_status)) return;
  const pro = getPlan('pro');
  const free = getPlan('free');
  if (type === 'checkout.session.completed') {
    if (terminal) return;
    if (obj.payment_status === 'paid') {
      await db.query(`UPDATE workspaces SET stripe_customer_id=coalesce($2,stripe_customer_id),
        stripe_subscription_id=$3,plan='pro',plan_source='stripe',
        monthly_ops_limit=$4,storage_limit_bytes=$5,
        stripe_subscription_status='active' WHERE id=$1`,
        [ws.id, customer, sub, pro.monthly_ops_limit, pro.storage_limit_bytes]);
    } else {
      await db.query(`UPDATE workspaces SET stripe_customer_id=coalesce($2,stripe_customer_id),
        stripe_subscription_id=$3 WHERE id=$1`, [ws.id, customer, sub]);
    }
  } else if (type === 'invoice.payment_failed') {
    if (ws.plan_source === 'stripe' && !stale && !terminal)
      await db.query("UPDATE workspaces SET stripe_subscription_status='past_due' WHERE id=$1", [ws.id]);
  } else if (type === 'customer.subscription.deleted') {
    if (!stale) await db.query(`UPDATE workspaces SET plan='free',plan_source='default',
      monthly_ops_limit=$2,storage_limit_bytes=$3,stripe_subscription_status='canceled',
      stripe_cancel_at_period_end=false,stripe_subscription_id=$4 WHERE id=$1`,
      [ws.id, free.monthly_ops_limit, free.storage_limit_bytes, sub]);
  } else {
    const status = obj.status ?? null;
    if (terminal && isLiveStatus(status)) return;
    const end = obj.current_period_end ?? obj.items?.data?.[0]?.current_period_end;
    const date = new Date(Number(end) * 1000);
    const period = Number.isFinite(date.getTime()) ? date.toISOString() : null;
    const downgrade = ['canceled', 'unpaid', 'incomplete_expired', 'paused'].includes(status ?? '');
    const plan = downgrade ? free : active(status) || status === 'past_due' ? pro : null;
    await db.query(`UPDATE workspaces SET stripe_customer_id=coalesce($2,stripe_customer_id),
      stripe_subscription_id=$3,stripe_subscription_status=$4,stripe_current_period_end=$5,
      stripe_cancel_at_period_end=$6,plan=coalesce($7,plan),plan_source=coalesce($8,plan_source),
      monthly_ops_limit=coalesce($9,monthly_ops_limit),storage_limit_bytes=coalesce($10,storage_limit_bytes)
      WHERE id=$1`, [ws.id, customer, sub, status, period, !downgrade && Boolean(obj.cancel_at_period_end),
      plan?.id ?? null, plan ? (downgrade ? 'default' : 'stripe') : null,
      plan?.monthly_ops_limit ?? null, plan?.storage_limit_bytes ?? null]);
  }
}

export async function billingWebhook(c: Ctx) {
  const raw = await c.req.text();
  check(await verifyStripeSignature(raw, c.req.header('Stripe-Signature'), c.env.STRIPE_WEBHOOK_SECRET!),
    400, 'Invalid Stripe signature');
  const event = JSON.parse(raw);
  check(typeof event?.id === 'string' && typeof event.type === 'string', 400, 'Invalid Stripe event');
  const type: string = event.type;
  const checkout = type === 'checkout.session.completed';
  const invoice = type === 'invoice.payment_failed';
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

  const result = await c.var.db.transaction(async db => {
    const [ws] = await db.query<Account>(`SELECT id,plan_source,stripe_customer_id,
      stripe_subscription_id,stripe_subscription_status FROM workspaces
      WHERE ${workspaceId ? 'id' : 'stripe_subscription_id'}=$1 FOR UPDATE`, [workspaceId ?? sub]);
    if (!ws) return ignored;
    if (ws.stripe_customer_id && (workspaceId || customer) && ws.stripe_customer_id !== customer) return ignored;
    const inserted = await db.query(`INSERT INTO stripe_webhook_events(event_id,event_type,workspace_id)
      VALUES ($1,$2,$3) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`, [event.id, type, ws.id]);
    if (!inserted.length) return { received: true, duplicate: true };
    if (ws.plan_source === 'comp') return { received: true, skipped: 'comp' };
    await applyEvent(db, ws, type, obj, customer, sub);
    return { received: true };
  });
  return c.json(result);
}
