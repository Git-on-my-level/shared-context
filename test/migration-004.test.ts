import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { local, migrateWorkspaceTokens } from './local.ts';

test('004 adds agent_tokens.workspace_id additively, keeps existing tokens and reapplies cleanly', async () => {
  const { sql } = local();
  sql.exec(`INSERT INTO users(email,display_name) VALUES('a@example.test','A');
    INSERT INTO agent_tokens(user_id,label,token_prefix,token_hash,allowed_circle_ids,scopes)
    SELECT id,'Old','sc_old','h','[]','["read"]' FROM users;`);
  migrateWorkspaceTokens(sql);
  migrateWorkspaceTokens(sql);
  const row = sql.prepare('SELECT label,workspace_id FROM agent_tokens').get();
  assert.deepEqual({ ...row }, { label: 'Old', workspace_id: null });
  const ddl = readFileSync('migrations/004_workspace_tokens.sql', 'utf8');
  for (const line of ddl.split('\n').filter((l) => /^(CREATE|ALTER)/.test(l))) assert.match(line, /IF NOT EXISTS/, line);
  assert.doesNotMatch(ddl, /\b(DROP|TRUNCATE)\b|^\s*(DELETE|UPDATE)\b/im);
});
