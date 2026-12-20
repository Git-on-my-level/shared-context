// Seeds a fresh dev:local database with one workspace and four role personas.
import { createInvite } from '../src/invites.ts';
import { inviteInput, type Database } from '../src/model.ts';
import { createWorkspace } from '../src/workspaces.ts';
import type { DevAccount } from './google.ts';

export const accounts: DevAccount[] = [
  { email: 'owner@dev.local', label: 'Owner', hint: 'Workspace owner, owns both circles (bootstrap allowlist)' },
  { email: 'admin@dev.local', label: 'Admin', hint: 'Workspace admin, not in any circle' },
  { email: 'member@dev.local', label: 'Member', hint: 'Plain workspace member, editor in Family' },
  { email: 'invitee@dev.local', label: 'Invitee', hint: 'No access yet. Use the seeded invite link first' },
];
export const bootstrapEmails = accounts[0].email;

export async function seed(db: Database, origin: string) {
  return db.transaction(async (s) => {
    const [{ n }] = await s.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
    if (n) return undefined;
    const users = [];
    for (const a of accounts.slice(0, 3))
      users.push(await s.login({ email: a.email, display_name: a.label, avatar_url: null }, true));
    const w = await createWorkspace(s, users[0], 'Dev Workspace', 'dev');
    for (const [u, role] of [[users[1], 'admin'], [users[2], 'member']] as const)
      await s.query(
        'INSERT INTO workspace_members(workspace_id,email,user_id,role,invited_by) VALUES($1,$2,$3,$4,$5)',
        [w.id, u.email, u.id, role, users[0].id],
      );
    const circles: Record<string, string> = {};
    for (const [slug, name, description] of [
      ['family', 'Family', 'One row per person. Dates in ISO 8601.'],
      ['japan-trip', 'Japan trip', ''],
    ]) {
      const id = crypto.randomUUID();
      const schema = 'c_' + id.replaceAll('-', '').slice(0, 12);
      await s.query(
        `INSERT INTO circles(id,slug,name,description,schema_name,role_name,created_by,workspace_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, slug, name, description, schema, 'role_' + schema, users[0].id, w.id],
      );
      await s.query(
        "INSERT INTO circle_members(circle_id,email,user_id,role,invited_by) VALUES($1,$2,$3,'owner',$3)",
        [id, users[0].email, users[0].id],
      );
      await s.query('SELECT public.sc_provision_circle($1,$2,$3)', [id, schema, 'role_' + schema]);
      circles[slug] = id;
    }
    await s.query(
      "INSERT INTO circle_members(circle_id,email,user_id,role,invited_by) VALUES($1,$2,$3,'editor',$4)",
      [circles.family, users[2].email, users[2].id, users[0].id],
    );
    const { url } = await createInvite(
      s,
      { ...w, role: 'owner' },
      users[0],
      inviteInput.parse({ email: accounts[3].email, circle_ids: [circles.family], circle_role: 'reader' }),
      origin,
    );
    return { workspace: w.slug, invite_url: url };
  });
}
