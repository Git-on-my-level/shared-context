import { audit, auditToken } from './audit.ts';
import { circleChanged } from './head-cache.ts';
import { renameCircle } from './circles.ts';
import { hash, random } from './crypto.ts';
import { exchangePath } from './bootstrap.ts';
import {
  canWriteCircle,
  check,
  found,
  lockActiveCircle,
  reaches,
  resolveCircle,
  type AdminAction,
  type Circle,
  type Principal,
  type Store,
  type Token,
} from './model.ts';
import { lockMembership } from './offboard.ts';
import { decideProposal } from './proposals.ts';
import { assertNoSecrets } from './secret-guard.ts';
import type { Activity } from './usage.ts';
import { updateWorkspace, workspaces } from './workspaces.ts';

const BOOTSTRAP_TTL_SECONDS = 600;

async function adminWorkspaceIds(db: Store, userId: string): Promise<Set<string>> {
  const rows = await db.query<{ workspace_id: string }>(
    "SELECT workspace_id FROM workspace_members WHERE user_id=$1 AND role IN ('owner','admin')",
    [userId],
  );
  return new Set(rows.map((r) => r.workspace_id));
}

function tokenWithinReach(caller: Token, target: Token, workspaceCircles: Map<string, string>): boolean {
  if (caller.workspace_id) {
    if (target.workspace_id) return target.workspace_id === caller.workspace_id;
    return target.allowed_circle_ids.length > 0 &&
      target.allowed_circle_ids.every((cid) => workspaceCircles.get(cid) === caller.workspace_id);
  }
  if (target.workspace_id) return false;
  const allowed = new Set(caller.allowed_circle_ids);
  return target.allowed_circle_ids.length > 0 && target.allowed_circle_ids.every((cid) => allowed.has(cid));
}

function summarizeToken(t: Token) {
  return {
    id: t.id,
    label: t.label,
    token_prefix: t.token_prefix,
    scopes: t.scopes,
    workspace_id: t.workspace_id,
    allowed_circle_ids: t.allowed_circle_ids,
    write_circle_ids: t.write_circle_ids ?? null,
    last_used_at: t.last_used_at,
    last_host: t.last_host,
    last_client: t.last_client,
    expires_at: t.expires_at,
    created_at: t.created_at,
  };
}

async function requireCircleAdmin(db: Store, p: Principal, circleId: string) {
  const [access] = await db.query<{ allowed: boolean }>(
    `SELECT (m.role='owner' OR w.role IN ('owner','admin')) AS allowed FROM circles c
     JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=$2
     LEFT JOIN circle_members m ON m.circle_id=c.id AND m.user_id=w.user_id WHERE c.id=$1`,
    [circleId, p.user.id],
  );
  check(access?.allowed, 403, 'Circle owner or workspace admin required');
}

export async function runAdmin(
  db: Store,
  p: Principal,
  input: AdminAction,
  usage: Activity,
  opts: { origin: string; memberships: Circle[] },
) {
  const { agent } = p;
  check(agent && agent.scopes.includes('admin'), 403, 'Admin scope required');
  const q = db.query;
  const reachableCircles = opts.memberships.filter((c) => reaches(agent, c));

  if (input.action === 'set_workspace_guidance') {
    const w = await updateWorkspace(db, p, input.workspace!, { guidance: input.guidance! });
    usage.workspace_id = w.id;
    return { workspace: w.slug, guidance: w.guidance };
  }

  if (input.action === 'rename_workspace') {
    const w = await updateWorkspace(db, p, input.workspace!, { slug: input.new_slug! });
    usage.workspace_id = w.id;
    return { ok: true, workspace: w.slug };
  }

  if (input.action === 'mint_setup_code') {
    assertNoSecrets(input.label);
    check(
      !input.expires_at || Date.parse(input.expires_at) > Date.now(),
      400,
      'Expiration must be in the future',
    );
    await lockMembership(db, p.user.email);
    const adminWs = await adminWorkspaceIds(db, p.user.id);
    const liveMemberships = await db.memberships(p, false);
    const liveReachable = liveMemberships.filter((c) => reaches(agent, c));

    let workspaceId: string | null = null;
    let allowedCircleIds: string[] = [];
    let grantedWorkspaceSlug: string | undefined;
    let grantedCircleSlugs: string[] | undefined;

    if (input.workspace !== undefined) {
      check(agent.workspace_id !== null, 403, 'Workspace-scoped admin token required to mint workspace tokens');
      const [ws] = await workspaces(db, p.user, input.workspace);
      check(ws && ws.id === agent.workspace_id && adminWs.has(ws.id), 403, 'Workspace owner or admin required');
      workspaceId = ws.id;
      grantedWorkspaceSlug = ws.slug;
      usage.workspace_id = ws.id;
    } else {
      const resolved = input.circles!.map((key) =>
        resolveCircle(liveReachable, key, { agent, memberships: liveMemberships }),
      );
      const unique = [...new Map(resolved.map((c) => [c.id, c])).values()];
      for (const c of unique) {
        check(
          c.role === 'owner' || adminWs.has(c.workspace_id),
          403,
          'Circle owner or workspace admin required for ' + c.slug,
        );
      }
      allowedCircleIds = unique.map((c) => c.id);
      grantedCircleSlugs = unique.map((c) => c.workspace_slug + '/' + c.slug);
      if (unique.length === 1) {
        usage.workspace_id = unique[0].workspace_id;
        usage.circle_id = unique[0].id;
      }
    }

    const now = Date.now();
    await q('DELETE FROM bootstrap_tokens WHERE user_id=$1 AND expires_at<$2', [
      p.user.id,
      new Date(now - 86400000).toISOString(),
    ]);
    const code = 'scb_' + random();
    const expiresAt = new Date(now + BOOTSTRAP_TTL_SECONDS * 1000).toISOString();
    const id = crypto.randomUUID();
    // Admin agents may only mint read or read+write tokens—never another admin token.
    const grantedScopes = input.scopes ?? ['read', 'write'];
    // Delegation can narrow the parent's write set, never reset it to unrestricted.
    const writes = grantedScopes.includes('write') && agent.write_circle_ids != null
      ? liveReachable.filter(c => (workspaceId === c.workspace_id || allowedCircleIds.includes(c.id)) && canWriteCircle(agent, c)).map(c => c.id)
      : null;
    await q(
      `INSERT INTO bootstrap_tokens(id,token_hash,user_id,workspace_id,label,allowed_circle_ids,scopes,
        token_expires_at,expires_at,write_circle_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, await hash(code), p.user.id, workspaceId, input.label, allowedCircleIds, grantedScopes, input.expires_at ?? null, expiresAt, writes],
    );
    await auditToken(q, p, 'bootstrap.created', { id, workspace_id: workspaceId, allowed_circle_ids: allowedCircleIds });
    return {
      id,
      label: input.label,
      scopes: grantedScopes,
      write_circle_ids: writes,
      ...(grantedWorkspaceSlug ? { workspace: grantedWorkspaceSlug } : {}),
      ...(grantedCircleSlugs ? { circles: grantedCircleSlugs } : {}),
      bootstrap_token: code,
      expires_at: expiresAt,
      expires_in: BOOTSTRAP_TTL_SECONDS,
      single_use: true,
      exchange_url: opts.origin + exchangePath,
    };
  }

  if (input.action === 'list_tokens') {
    const adminWs = await adminWorkspaceIds(db, p.user.id);
    if (input.workspace !== undefined) {
      check(agent.workspace_id !== null, 403, 'Workspace-scoped admin token required');
      const [ws] = await workspaces(db, p.user, input.workspace);
      check(ws && ws.id === agent.workspace_id && adminWs.has(ws.id), 403, 'Workspace owner or admin required');
      usage.workspace_id = ws.id;
    } else if (agent.workspace_id) {
      check(adminWs.has(agent.workspace_id), 403, 'Workspace owner or admin required');
      usage.workspace_id = agent.workspace_id;
    } else {
      check(
        reachableCircles.some((c) => c.role === 'owner' || adminWs.has(c.workspace_id)),
        403,
        'Circle owner or workspace admin required',
      );
    }
    const allCircles = await q<{ id: string; workspace_id: string }>('SELECT id,workspace_id FROM circles');
    const circleWs = new Map(allCircles.map((c) => [c.id, c.workspace_id]));
    const tokens = (await db.tokens(p.user.id))
      .filter((t) => !t.revoked_at && tokenWithinReach(agent, t, circleWs))
      .map(summarizeToken);
    return { tokens, untrusted_content: true };
  }

  if (input.action === 'revoke_token') {
    check(input.token_id !== agent.id, 403, 'An admin agent cannot revoke its own token');
    await lockMembership(db, p.user.email);
    const adminWs = await adminWorkspaceIds(db, p.user.id);
    await q('SELECT id FROM agent_tokens WHERE id=$1 AND user_id=$2 FOR UPDATE', [input.token_id, p.user.id]);
    const target = (await db.tokens(p.user.id)).find((t) => t.id === input.token_id && !t.revoked_at);
    check(target, 404, 'Token not found');
    check(!target.scopes.includes('admin'), 403, 'Admin tokens must be revoked by a human');
    const allCircles = await q<{ id: string; workspace_id: string }>('SELECT id,workspace_id FROM circles');
    const circleWs = new Map(allCircles.map((c) => [c.id, c.workspace_id]));
    check(tokenWithinReach(agent, target, circleWs), 403, 'Target token is outside this admin token’s reach');
    if (target.workspace_id) {
      check(adminWs.has(target.workspace_id), 403, 'Workspace owner or admin required');
      usage.workspace_id = target.workspace_id;
    } else {
      const owned = new Set(
        (await db.memberships(p, true))
          .filter((c) => c.role === 'owner' || adminWs.has(c.workspace_id))
          .map((c) => c.id),
      );
      check(
        target.allowed_circle_ids.every((cid) => owned.has(cid)),
        403,
        'Circle owner or workspace admin required',
      );
    }
    await auditToken(q, p, 'token.revoked', found(await db.revoke(p.user.id, input.token_id!)));
    await q(
      'DELETE FROM circle_webhooks WHERE created_by_token_id=$1 AND created_by_user_id=$2',
      [input.token_id, p.user.id],
    );
    return { ok: true, revoked_token_id: input.token_id, label: target.label };
  }

  if (input.action === 'rename_circle') {
    assertNoSecrets(input.name);
    const c = resolveCircle(reachableCircles, input.circle!, { agent, memberships: opts.memberships });
    check(canWriteCircle(agent, c), 403, 'Write access required');
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_roster:' + c.id]);
    await lockActiveCircle(q, c.id);
    await requireCircleAdmin(db, p, c.id);
    await renameCircle(db, p, c.id, { name: input.name, slug: input.new_slug });
    usage.workspace_id = c.workspace_id;
    usage.circle_id = c.id;
    const { name, slug, aliases } = found((await db.memberships(p)).find(m => m.id === c.id));
    return { ok: true, circle: c.workspace_slug + '/' + slug, circle_id: c.id, name, slug, aliases };
  }

  if (input.action === 'set_circle_ddl') {
    const c = resolveCircle(reachableCircles, input.circle!, { agent, memberships: opts.memberships });
    check(canWriteCircle(agent, c), 403, 'Write access required');
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_roster:' + c.id]);
    await lockActiveCircle(q, c.id);
    await requireCircleAdmin(db, p, c.id);
    await q('UPDATE circles SET allow_agent_ddl=$1 WHERE id=$2', [input.allow_agent_ddl, c.id]);
    await audit(q, p, c.workspace_id, 'circle.ddl_changed', { circle: c.id, details: { allow_agent_ddl: input.allow_agent_ddl } });
    usage.workspace_id = c.workspace_id;
    usage.circle_id = c.id;
    return { ok: true, circle: c.workspace_slug + '/' + c.slug, circle_id: c.id, allow_agent_ddl: input.allow_agent_ddl };
  }

  if (input.action === 'archive_circle' || input.action === 'unarchive_circle') {
    const c = resolveCircle(reachableCircles, input.circle!, { agent, memberships: opts.memberships });
    check(canWriteCircle(agent, c), 403, 'Write access required');
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_roster:' + c.id]);
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', ['circle_archive:' + c.id]);
    await requireCircleAdmin(db, p, c.id);
    circleChanged(q, c.workspace_id, c.id);
    const archiving = input.action === 'archive_circle';
    await q(
      'UPDATE circles SET archived_at=CASE WHEN $2 THEN coalesce(archived_at,now()) ELSE NULL END WHERE id=$1',
      [c.id, archiving],
    );
    await audit(q, p, c.workspace_id, archiving ? 'circle.archived' : 'circle.unarchived', { circle: c.id });
    usage.workspace_id = c.workspace_id;
    usage.circle_id = c.id;
    return { ok: true, circle: c.workspace_slug + '/' + c.slug, circle_id: c.id, archived: archiving };
  }

  // decide_proposal
  check(agent.workspace_id !== null, 403, 'Workspace-scoped admin token required to decide proposals');
  const [prop] = await q<{ workspace_id: string }>('SELECT workspace_id FROM circle_proposals WHERE id=$1', [input.proposal_id]);
  check(prop && prop.workspace_id === agent.workspace_id, 404, 'Not found');
  return decideProposal(db, p, input.proposal_id!, input.decision!, usage);
}
