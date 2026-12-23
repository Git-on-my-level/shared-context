-- Additive and re-runnable. The Worker seals optional outbound webhook credentials with AES-GCM.
SET LOCAL search_path = public;
ALTER TABLE circle_webhooks ADD COLUMN IF NOT EXISTS auth_header_name text;
ALTER TABLE circle_webhooks ADD COLUMN IF NOT EXISTS auth_header_sealed text;

REVOKE ALL ON circle_webhooks FROM PUBLIC, shared_context_sql_exec;
