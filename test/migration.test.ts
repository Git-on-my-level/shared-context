import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { local, migrateWorkspaces } from './local.ts';

test('002 attaches legacy circles, preserves owners and does not re-grant on reapply', async () => {
  const { sql } = local(true);
  sql.exec(`INSERT INTO users(email,display_name) VALUES('a@example.test','A'),('b@example.test','B');
    INSERT INTO circles(slug,name,schema_name,role_name,created_by)
    SELECT display_name,display_name,'c_'||display_name,'role_c_'||display_name,id FROM users;
    INSERT INTO circles(slug,name,schema_name,role_name,created_by)
    VALUES('more','More','c_more','role_c_more',(SELECT id FROM users WHERE display_name='A')),
          ('old','Old','c_old','role_c_old',NULL);`);
  migrateWorkspaces(sql);
  const snapshot = () => sql.prepare('SELECT slug,workspace_id FROM circles ORDER BY slug').all();
  const rows = snapshot();
  assert.ok(rows.every(r => r.workspace_id));
  assert.equal(rows[0].workspace_id, rows[2].workspace_id);
  assert.equal(new Set(rows.map(r => r.workspace_id)).size, 3);
  assert.equal(sql.prepare(`SELECT count(*) n FROM circles c JOIN workspace_members m
    ON m.workspace_id=c.workspace_id AND m.user_id=c.created_by WHERE m.role='owner'`).get()?.n, 3);
  sql.exec("UPDATE workspace_members SET role='admin' WHERE email='a@example.test'");
  migrateWorkspaces(sql);
  assert.deepEqual(snapshot(), rows);
  assert.equal(sql.prepare('SELECT count(*) n FROM workspaces').get()?.n, 3);
  assert.equal(sql.prepare("SELECT count(*) n FROM workspace_members WHERE role='owner'").get()?.n, 1);
  assert.throws(() => sql.exec("UPDATE circles SET workspace_id='missing'"), /FOREIGN KEY/);
});
