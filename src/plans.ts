export type PlanId = 'free' | 'pro' | 'scale' | 'swarm';
export type PaidPlanId = Exclude<PlanId, 'free'>;
export type PlanSource = 'default' | 'comp' | 'stripe';

export const MAX_UPLOAD_BYTES = 262_144_000;

const plans = {
  free: {
    id: 'free', name: 'Free', monthly_price_usd: 0, monthly_ops_limit: 100_000,
    storage_limit_bytes: 104_857_600, max_upload_bytes: 10_485_760,
  },
  pro: {
    id: 'pro', name: 'Pro', monthly_price_usd: 20, monthly_ops_limit: 2_000_000,
    storage_limit_bytes: 2_147_483_648, max_upload_bytes: 52_428_800,
    stripe_lookup_key: 'ctx_pro_monthly',
  },
  scale: {
    id: 'scale', name: 'Scale', monthly_price_usd: 50, monthly_ops_limit: 5_000_000,
    storage_limit_bytes: 10_737_418_240, max_upload_bytes: 104_857_600,
    stripe_lookup_key: 'ctx_scale_monthly',
  },
  swarm: {
    id: 'swarm', name: 'Swarm', monthly_price_usd: 200, monthly_ops_limit: 20_000_000,
    storage_limit_bytes: 21_474_836_480, max_upload_bytes: MAX_UPLOAD_BYTES,
    stripe_lookup_key: 'ctx_swarm_monthly',
  },
} as const;

export const historyRetentionDays: Record<PlanId, number | null> = {
  free: 30, pro: 90, scale: null, swarm: null,
};

export const PAID_PLANS = [plans.pro, plans.scale, plans.swarm] as const;

export function isPaidPlan(id: string): id is PaidPlanId {
  return PAID_PLANS.some(plan => plan.id === id);
}

export function planByLookupKey(lookupKey: string) {
  return PAID_PLANS.find(plan => plan.stripe_lookup_key === lookupKey);
}

type Plan<T extends PlanId> = typeof plans[T] & { history_retention_days: number | null };
export function getPlan<T extends PlanId>(id: T): Plan<T>;
export function getPlan(id: string): Plan<PlanId>;
export function getPlan(id: string) {
  const plan = isPaidPlan(id) ? plans[id] : plans.free;
  return { ...plan, history_retention_days: historyRetentionDays[plan.id] };
}

// All data requests share one bucket per workspace.
export type RateLimit = { rpm: number; burst: number };
export const rateLimits: Record<PlanId, RateLimit> = {
  free: { rpm: 60, burst: 20 },
  pro: { rpm: 600, burst: 100 },
  scale: { rpm: 12_000, burst: 2_000 },
  swarm: { rpm: 60_000, burst: 10_000 },
};
