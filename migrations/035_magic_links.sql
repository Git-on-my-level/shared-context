-- Single-use email sign-in links. Only the SHA-256 of a token is stored.
CREATE TABLE IF NOT EXISTS public.magic_links (
  token_hash text PRIMARY KEY,
  email text NOT NULL,
  redirect_to text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  -- Keyed hash of the requesting network, to limit how many links one network can send.
  ip_hash text
);
CREATE INDEX IF NOT EXISTS magic_links_email_created ON public.magic_links (email, created_at DESC);
CREATE INDEX IF NOT EXISTS magic_links_ip_created ON public.magic_links (ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS magic_links_expires_at ON public.magic_links (expires_at);
REVOKE ALL ON public.magic_links FROM PUBLIC, shared_context_sql_exec;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.magic_links TO shared_context_app;
