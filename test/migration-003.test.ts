import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { local, migrateTemplates, migrateWorkspaces } from './local.ts';

test('003 keeps agent DDL on existing circles, adds bootstrap_tokens and reapplies cleanly', async () => {
  const { sql } = local(true);
  sql.exec(`INSERT INTO users(email,display_name) VALUES('a@example.test','A');
    INSERT INTO circles(slug,name,schema_name,role_name,created_by)
    SELECT 'legacy','Legacy','c_legacy','role_c_legacy',id FROM users;`);
  migrateWorkspaces(sql);
  migrateTemplates(sql);
  const snapshot = () => ({
    circles: sql.prepare('SELECT slug,allow_agent_ddl FROM circles').all().map((r) => ({ ...r })),
    columns: sql.prepare("SELECT name FROM pragma_table_info('bootstrap_tokens') ORDER BY cid").all().map((c) => c.name),
    indexes: sql.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name IN ('bootstrap_tokens_user','commit_changes_by_table') ORDER BY name").all().map((i) => i.name),
  });
  const first = snapshot();
  assert.deepEqual(first.circles, [{ slug: 'legacy', allow_agent_ddl: 1 }]);
  assert.deepEqual(first.columns, ['id', 'token_hash', 'user_id', 'workspace_id', 'label', 'allowed_circle_ids',
    'scopes', 'token_expires_at', 'expires_at', 'used_at', 'agent_token_id', 'created_at']);
  assert.deepEqual(first.indexes, ['bootstrap_tokens_user', 'commit_changes_by_table']);
  sql.exec("UPDATE circles SET allow_agent_ddl=0");
  migrateTemplates(sql);
  migrateTemplates(sql);
  assert.deepEqual(snapshot(), { ...first, circles: [{ slug: 'legacy', allow_agent_ddl: 0 }] });

  // The PostgreSQL file itself only uses re-runnable forms.
  const ddl = readFileSync('migrations/003_templates_radar_bootstrap.sql', 'utf8');
  for (const line of ddl.split('\n').filter((l) => /^(CREATE|ALTER)/.test(l)))
    assert.match(line, /IF NOT EXISTS/, line);
  assert.match(ddl, /DEFAULT now\(\) \+ interval '10 minutes'/);
  assert.match(ddl, /REVOKE ALL ON bootstrap_tokens FROM PUBLIC, shared_context_sql_exec/);
});
