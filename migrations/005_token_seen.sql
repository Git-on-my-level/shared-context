-- Apply after 004 as the Worker login, in one transaction (psql -1). Additive and safe to re-run.
SET LOCAL search_path = public;

-- Where a token was last seen: the machine (X-Agent-Host header, sent by sc-mcp) and the MCP client
-- (clientInfo from initialize). Plain display text so a human can tell which machine holds a token.
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS last_host text;
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS last_client text;
