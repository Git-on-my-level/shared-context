-- Apply after 003 as the Worker login, in one transaction (psql -1). Additive and safe to re-run.
SET LOCAL search_path = public;

-- A token with workspace_id set reaches every circle its user belongs to in that workspace,
-- including circles created later. allowed_circle_ids stays empty for those tokens.
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS workspace_id uuid REFERENCES workspaces ON DELETE CASCADE;
