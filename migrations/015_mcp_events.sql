-- Additive, safe before deploying a Worker that supports opt-in MCP event delivery.
SET LOCAL search_path = public;
CREATE TABLE IF NOT EXISTS mcp_event_subscriptions (
  id text PRIMARY KEY,
  circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  token_id uuid NOT NULL REFERENCES agent_tokens ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  profile text NOT NULL CHECK (profile IN ('dot-draft','sep-3415')),
  event_name text NOT NULL CHECK (event_name IN ('circle.commit','circle.revert')),
  url text NOT NULL CHECK (url LIKE 'https://%' AND length(url)<=2048),
  signing_secret text NOT NULL,
  ignore_self boolean NOT NULL,
  delivered_head bigint NOT NULL CHECK (delivered_head>=0),
  expires_at timestamptz NOT NULL,
  last_error text,
  lease_id uuid,
  lease_until timestamptz,
  CHECK ((lease_id IS NULL)=(lease_until IS NULL))
);
CREATE INDEX IF NOT EXISTS mcp_event_subscriptions_circle ON mcp_event_subscriptions(circle_id,expires_at);
REVOKE ALL ON mcp_event_subscriptions FROM PUBLIC, shared_context_sql_exec;
