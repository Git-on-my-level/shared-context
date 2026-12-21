import type { Hono } from 'hono';
import { authorizeGrant, human, issue, type Bindings } from './auth.ts';
import { hash, random } from './crypto.ts';
import { scheduleUsage } from './usage.ts';
import { Problem, check, cleanText, labelMax, reaches, tokenInput, type Token } from './model.ts';

// Single-use setup codes. A human mints a 10-minute scb_ code; an agent's
// machine exchanges it once for a real sc_ bearer token, so the long-lived
// secret never appears in a copied prompt or chat transcript.
export const BOOTSTRAP_TTL_SECONDS = 600;
export const exchangePath = '/api/tokens/exchange';
const pattern = /^scb_[\w-]{43}$/;

type Row = Pick<Token, 'label' | 'scopes' | 'allowed_circle_ids' | 'workspace_id'> & {
  id: string;
  user_id: string;
  token_expires_at: string | null;
};

function presented(header: string | undefined, body: unknown) {
  const bearer = header?.match(/^Bearer (\S+)$/i)?.[1];
  const field =
    body && typeof body === 'object' && 'bootstrap_token' in body ? body.bootstrap_token : undefined;
  const value = bearer ?? field;
  check(typeof value === 'string' && pattern.test(value), 401, 'Invalid bootstrap token');
  return value;
}

// The sample prompt ships a placeholder for the agent to replace; never keep it as a name.
const placeholder = /^(your[\s_-]*agent[\s_-]*name|agent[\s_-]*name)$/i;

// Optional self-description sent by the agent's machine with the exchange. Components drop
// parentheses so the combined "name · client (host)" label stays unambiguous.
function field(body: unknown, ...keys: string[]) {
  if (!body || typeof body !== 'object') return '';
  for (const key of keys) {
    const value = cleanText((body as Record<string, unknown>)[key], 60).replace(/[()]/g, '').trim();
    if (value && !placeholder.test(value)) return value;
  }
  return '';
}

// label wins; else name (· client) (host); else client (host); else the grant's own label,
// with the host appended when that is all the agent said about itself.
export function selfLabel(body: unknown, fallback: string) {
  const own =
    body && typeof body === 'object' ? cleanText((body as Record<string, unknown>).label, labelMax) : '';
  if (own && !placeholder.test(own)) return own;
  const name = field(body, 'agent_name', 'name');
  const client = field(body, 'client');
  const host = field(body, 'host');
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  let label = fallback;
  if (name || client) {
    label = name && client && !same(name, client) ? name + ' · ' + client : name || client;
    if (host && !same(host, name) && !same(host, client)) label += ' (' + host + ')';
  } else if (host) label = fallback + ' (' + host + ')';
  return cleanText(label, labelMax) || fallback;
}

export function bootstrap(app: Hono<Bindings>) {
  app.post('/api/bootstrap-tokens', async (c) => {
    const input = tokenInput.parse(await c.req.json());
    const { result, p } = await c.var.db.transaction(async (db) => {
      const p = await human(c, db);
      const circles = await authorizeGrant(db, p, input);
      const now = Date.now();
      // Keep the table small: drop this user's codes that expired over a day ago.
      await db.query('DELETE FROM bootstrap_tokens WHERE user_id=$1 AND expires_at<$2', [
        p.user.id,
        new Date(now - 86400000).toISOString(),
      ]);
      const code = 'scb_' + random();
      const expires_at = new Date(now + BOOTSTRAP_TTL_SECONDS * 1000).toISOString();
      const id = crypto.randomUUID();
      await db.query(
        `INSERT INTO bootstrap_tokens(id,token_hash,user_id,workspace_id,label,allowed_circle_ids,scopes,
          token_expires_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          await hash(code),
          p.user.id,
          input.workspace_id ?? circles[0]?.workspace_id ?? null,
          input.label,
          input.allowed_circle_ids,
          input.scopes,
          input.expires_at,
          expires_at,
        ],
      );
      c.var.usage.tokenCircles = input.allowed_circle_ids;
      c.var.usage.workspace_id = input.workspace_id ?? undefined;
      return {
        p,
        result: {
          id,
          bootstrap_token: code,
          expires_at,
          expires_in: BOOTSTRAP_TTL_SECONDS,
          single_use: true,
          exchange_url: c.env.APP_ORIGIN + exchangePath,
        },
      };
    });
    scheduleUsage(c, p);
    return c.json(result, 201);
  });

  // Public: authenticated only by the scb_ code (header or JSON body). Exempt from
  // the browser origin check in app.ts because no cookie is ever consulted.
  app.post(exchangePath, async (c) => {
    const text = await c.req.text();
    const body: unknown = text.trim() ? JSON.parse(text) : {};
    const digest = await hash(presented(c.req.header('authorization'), body));
    const { result, p } = await c.var.db.transaction(async (db) => {
      // Conditional UPDATE is the single-use gate: a concurrent exchange blocks on
      // the row lock, re-checks used_at and matches nothing.
      const [row] = await db.query<Row>(
        `UPDATE bootstrap_tokens SET used_at=now()
         WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()
         RETURNING id,user_id,label,allowed_circle_ids,workspace_id,scopes,token_expires_at`,
        [digest],
      );
      if (!row) {
        const [prior] = await db.query<{ used_at: string | null }>(
          'SELECT used_at FROM bootstrap_tokens WHERE token_hash=$1',
          [digest],
        );
        if (!prior) throw new Problem(401, 'Invalid bootstrap token');
        if (prior.used_at)
          throw new Problem(409, 'Bootstrap token already used. Copy a fresh setup prompt.');
        throw new Problem(410, 'Bootstrap token expired. Copy a fresh setup prompt.');
      }
      const user = await db.user(row.user_id);
      check(user, 401, 'User unavailable');
      const p = { user };
      const token = await issue(db, p, {
        label: selfLabel(body, row.label),
        scopes: row.scopes,
        allowed_circle_ids: row.allowed_circle_ids,
        workspace_id: row.workspace_id,
        expires_at:
          row.token_expires_at == null ? null : new Date(row.token_expires_at).toISOString(),
      });
      await db.query('UPDATE bootstrap_tokens SET agent_token_id=$1 WHERE id=$2', [token.id, row.id]);
      // Show the machine in the Agents list right away, before the token's first request.
      const host = field(body, 'host');
      if (host) {
        await db.query('UPDATE agent_tokens SET last_host=$1 WHERE id=$2', [host, token.id]);
        token.last_host = host;
      }
      const circles = (await db.memberships(p))
        .filter((x) => reaches(token, x))
        .map(({ id, slug, name, workspace_slug }) => ({ id, slug, name, workspace_slug }));
      c.var.usage.tokenCircles = token.allowed_circle_ids;
      c.var.usage.workspace_id = token.workspace_id ?? undefined;
      return {
        p,
        result: {
          token: token.token,
          token_id: token.id,
          token_prefix: token.token_prefix,
          label: token.label,
          scopes: token.scopes,
          expires_at: token.expires_at,
          circles,
          mcp_url: c.env.APP_ORIGIN + '/mcp',
        },
      };
    });
    scheduleUsage(c, p);
    // `Accept: text/plain` lets a one-line curl write only the secret to a file.
    if (c.req.header('accept')?.split(',')[0].trim().toLowerCase() === 'text/plain')
      return c.text(result.token + '\n');
    return c.json(result);
  });
}
