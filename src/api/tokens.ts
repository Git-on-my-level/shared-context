import { auditToken } from '../audit.ts';
import type { Hono } from 'hono';
import { authorizeGrant, issue, type Bindings } from '../auth.ts';
import { lockMembership } from '../offboard.ts';
import * as z from 'zod';
import { check, cleanText, tokenLabel, found, id, tokenInput, scopes } from '../model.ts';
import { route } from './routes.ts';

export function tokenRoutes(app: Hono<Bindings>) {
  app.get(
    '/api/tokens',
    route(async (_, db, p) => ({ tokens: await db.tokens(p.user.id) })),
  );
  app.post(
    '/api/tokens',
    route(async (c, db, p) => {
      const token = await issue(db, p, tokenInput.parse(await c.req.json()));
      c.var.usage.tokenCircles = token.allowed_circle_ids;
      c.var.usage.workspace_id = token.workspace_id ?? undefined;
      return token;
    }, 201),
  );
  // Humans may rename a token or change its access in place (read vs write, whole workspace vs chosen
  // circles) without minting a new secret. The secret and its expiry never change. To change reach, send
  // workspace_id (whole workspace) or allowed_circle_ids (specific circles); the other side is cleared.
  app.patch(
    '/api/tokens/:id',
    route(async (c, db, p) => {
      const input = z
        .strictObject({
          label: tokenLabel.optional(),
          scopes: scopes.optional(),
          workspace_id: id.nullable().optional(),
          allowed_circle_ids: z.array(id).max(100).optional(),
          write_circle_ids: tokenInput.shape.write_circle_ids,
        })
        .refine((v) => Object.keys(v).length > 0, 'Nothing to change')
        .parse(await c.req.json());
      const tokenId = id.parse(c.req.param('id'));
      await lockMembership(db, p.user.email);
      // Resolve scopes-only edits against the grant after any concurrent edit completes.
      await db.query('SELECT id FROM agent_tokens WHERE id=$1 AND user_id=$2 FOR UPDATE', [tokenId, p.user.id]);
      let token = (await db.tokens(p.user.id)).find((t) => t.id === tokenId && !t.revoked_at);
      check(token, 404, 'Token not found');
      if (input.label !== undefined) {
        const label = cleanText(input.label);
        check(label, 400, 'label: Required');
        token = await db.rename(p.user.id, tokenId, label);
        check(token, 404, 'Token not found');
      }
      const reach = input.workspace_id !== undefined || input.allowed_circle_ids !== undefined;
      if (input.scopes || reach || input.write_circle_ids !== undefined) {
        const previous = token;
        const grant = {
          scopes: input.scopes ?? token.scopes,
          write_circle_ids: input.write_circle_ids,
          workspace_id: reach ? (input.workspace_id ?? null) : token.allowed_circle_ids.length ? null : token.workspace_id,
          allowed_circle_ids: reach ? (input.allowed_circle_ids ?? []) : token.allowed_circle_ids,
        };
        const circles = await authorizeGrant(db, p, { ...grant, label: token.label, expires_at: null });
        // Older clients edit reach without sending the write list. Intersect the
        // previous restriction with the new reach, including an empty intersection.
        if (grant.write_circle_ids === undefined && grant.scopes.includes('write') && token.write_circle_ids)
          grant.write_circle_ids = token.write_circle_ids.filter(id => circles.some(c => c.id === id));
        token = await db.regrant(p.user.id, tokenId, grant);
        check(token, 404, 'Token not found');
        await auditToken(db.query, p, 'token.regranted', token, previous);
        if (reach) await db.query(
          'DELETE FROM circle_webhooks WHERE created_by_token_id=$1 AND NOT (circle_id=ANY($2::uuid[]))',
          [tokenId, circles.map(c => c.id)],
        );
      }
      c.var.usage.tokenCircles = token.allowed_circle_ids;
      c.var.usage.workspace_id = token.workspace_id ?? undefined;
      return { token };
    }),
  );
  app.delete(
    '/api/tokens/:id',
    route(async (c, db, p) => {
      const tokenId = id.parse(c.req.param('id'));
      const revoked = found(await db.revoke(p.user.id, tokenId));
      await auditToken(db.query, p, 'token.revoked', revoked);
      c.var.usage.tokenCircles = revoked.allowed_circle_ids;
      await db.query(
        'DELETE FROM circle_webhooks WHERE created_by_token_id=$1 AND created_by_user_id=$2',
        [tokenId, p.user.id],
      );
      return { ok: true };
    }),
  );
}
