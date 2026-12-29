-- lock-checked: Both partial indexes start empty and share the bounded workspace ALTER lock.
ALTER TABLE public.workspaces
  ADD COLUMN IF NOT EXISTS plan_source text NOT NULL DEFAULT 'default' CHECK (plan_source IN ('default', 'comp', 'stripe')),
  ADD COLUMN IF NOT EXISTS stripe_customer_id text,
  ADD COLUMN IF NOT EXISTS stripe_subscription_id text,
  ADD COLUMN IF NOT EXISTS stripe_subscription_status text,
  ADD COLUMN IF NOT EXISTS stripe_current_period_end timestamptz,
  ADD COLUMN IF NOT EXISTS stripe_cancel_at_period_end boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS workspaces_stripe_customer_id_idx
  ON public.workspaces(stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS workspaces_stripe_subscription_id_idx
  ON public.workspaces(stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  workspace_id uuid REFERENCES public.workspaces(id) ON DELETE SET NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.stripe_webhook_events FROM PUBLIC, shared_context_sql_exec;

UPDATE public.workspaces
SET plan_source = 'comp'
WHERE id = '198e3d55-06a7-4869-a0cc-511736fa5d97'
  AND plan = 'pro'
  AND plan_source = 'default';
