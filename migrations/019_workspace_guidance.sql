SET LOCAL search_path = public;

ALTER TABLE workspaces ADD COLUMN guidance TEXT NOT NULL DEFAULT '';
