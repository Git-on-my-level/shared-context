export type PlanId = 'free' | 'pro';
export type PlanSource = 'default' | 'comp' | 'stripe';

export const DEFAULT_PRO_LOOKUP_KEY = 'ctx_pro_monthly';

const plans = {
  free: { id: 'free', name: 'Free', monthly_ops_limit: 100_000, storage_limit_bytes: 536_870_912 },
  pro: {
    id: 'pro', name: 'Pro', monthly_ops_limit: 5_000_000, storage_limit_bytes: 10_737_418_240,
    stripe_lookup_key: DEFAULT_PRO_LOOKUP_KEY,
  },
} as const;

export function getPlan<T extends PlanId>(id: T) {
  return plans[id];
}
