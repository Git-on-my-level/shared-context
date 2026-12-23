-- Apply after 010 as the Worker login, in one transaction (psql -1).
SET LOCAL search_path = public;

-- Migration 002 backfills legacy workspace IDs before enforcing NOT NULL.
ALTER TABLE circles ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE circles DROP CONSTRAINT IF EXISTS circles_slug_key;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='circles'::regclass AND conname='circles_workspace_id_slug_key'
  ) THEN
    ALTER TABLE circles ADD CONSTRAINT circles_workspace_id_slug_key UNIQUE (workspace_id, slug);
  END IF;
END $$;
ALTER TABLE circles ADD COLUMN IF NOT EXISTS archived_at timestamptz;
