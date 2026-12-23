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

-- Scope revocation is permanent for a subscription: removing and later re-adding
-- membership/grants must not silently resurrect an old callback.
CREATE OR REPLACE FUNCTION public.sc_prune_event_circle_member() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public.mcp_event_subscriptions WHERE circle_id=OLD.circle_id AND user_id=OLD.user_id;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS sc_event_circle_member_deleted ON circle_members;
CREATE TRIGGER sc_event_circle_member_deleted AFTER DELETE ON circle_members FOR EACH ROW
EXECUTE FUNCTION public.sc_prune_event_circle_member();

CREATE OR REPLACE FUNCTION public.sc_prune_event_workspace_member() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public.mcp_event_subscriptions s USING public.circles c
    WHERE s.circle_id=c.id AND c.workspace_id=OLD.workspace_id AND s.user_id=OLD.user_id;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS sc_event_workspace_member_deleted ON workspace_members;
CREATE TRIGGER sc_event_workspace_member_deleted AFTER DELETE ON workspace_members FOR EACH ROW
EXECUTE FUNCTION public.sc_prune_event_workspace_member();

CREATE OR REPLACE FUNCTION public.sc_prune_event_token() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public.mcp_event_subscriptions s USING public.circles c
    WHERE s.token_id=NEW.id AND s.circle_id=c.id AND
      (NEW.revoked_at IS NOT NULL OR NOT ('read'=ANY(NEW.scopes))
       OR NOT (s.circle_id=ANY(NEW.allowed_circle_ids) OR
         (cardinality(NEW.allowed_circle_ids)=0 AND c.workspace_id=NEW.workspace_id)));
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sc_event_token_grant_changed ON agent_tokens;
CREATE TRIGGER sc_event_token_grant_changed AFTER UPDATE OF revoked_at,scopes,allowed_circle_ids,workspace_id ON agent_tokens
FOR EACH ROW EXECUTE FUNCTION public.sc_prune_event_token();

CREATE OR REPLACE FUNCTION public.sc_prune_event_archived_circle() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.archived_at IS NOT NULL THEN
    DELETE FROM public.mcp_event_subscriptions WHERE circle_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sc_event_circle_archived ON circles;
CREATE TRIGGER sc_event_circle_archived AFTER UPDATE OF archived_at ON circles FOR EACH ROW
EXECUTE FUNCTION public.sc_prune_event_archived_circle();

REVOKE EXECUTE ON FUNCTION public.sc_prune_event_circle_member(),public.sc_prune_event_workspace_member(),
 public.sc_prune_event_token(),public.sc_prune_event_archived_circle() FROM PUBLIC,shared_context_sql_exec;
