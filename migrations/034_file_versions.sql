-- The files row stays the live head. file_versions keeps every version, including uploads
-- that have not been finalized and therefore do not affect the head.
ALTER TABLE files ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1 CHECK (version > 0);
CREATE TABLE IF NOT EXISTS file_versions (
  file_id uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  circle_id uuid NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  version int NOT NULL CHECK (version > 0),
  s3_key text UNIQUE NOT NULL,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'deleted')),
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finalized_at timestamptz,
  PRIMARY KEY (file_id, version)
);
CREATE INDEX IF NOT EXISTS file_versions_circle_pending ON file_versions(circle_id, status, created_at);
-- files.size_bytes is nullable, although the Worker always sets it.
INSERT INTO file_versions(file_id, circle_id, version, s3_key, filename, mime_type, size_bytes, sha256, status, uploaded_by, created_at, finalized_at)
  SELECT id, circle_id, version, s3_key, filename, mime_type, size_bytes, sha256, status, uploaded_by, created_at, finalized_at
  FROM files WHERE size_bytes IS NOT NULL
  ON CONFLICT (file_id, version) DO NOTHING;
REVOKE ALL ON file_versions FROM PUBLIC, shared_context_sql_exec;
-- The Worker login (sc_worker_runtime) inherits shared_context_app, see 024.
GRANT SELECT, INSERT, UPDATE, DELETE ON file_versions TO shared_context_app;
