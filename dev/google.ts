// Local-only stand-in for Google sign-in, used only by `npm run dev:local`.
// The Worker's real OAuth code runs unchanged: /auth/google redirects to Google, the dev
// server rewrites that redirect to a local account picker, and the injected `send`
// answers the token and userinfo calls. Nothing here is reachable from src/index.ts.
import { email as emailSchema } from '../src/model.ts';

export const googlePrefix = '/__dev/google';
const authorize = 'https://accounts.google.com/o/oauth2/v2/auth';
const codePrefix = 'dev_';

export type DevAccount = { email: string; label: string; hint: string };

const encode = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const decode = (s: string) => Buffer.from(s, 'base64url').toString('utf8');
const escape = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Replaces the `fetch` the Worker uses for Google token and userinfo calls. Fails closed. */
export function fakeGoogleFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://oauth2.googleapis.com/token') {
      const code = new URLSearchParams(String(init?.body ?? '')).get('code') ?? '';
      if (!code.startsWith(codePrefix)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: code, token_type: 'Bearer', expires_in: 60 });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const code = auth.replace(/^Bearer /, '');
      if (!code.startsWith(codePrefix)) return new Response('Unauthorized', { status: 401 });
      const email = decode(code.slice(codePrefix.length));
      return Response.json({ email, email_verified: true, name: email.split('@')[0] });
    }
    return new Response('Blocked by dev:local: ' + url, { status: 502 });
  }) as typeof fetch;
}

/** Points the Worker's Google redirect at the local picker. */
export function rewriteGoogleRedirect(response: Response) {
  const location = response.headers.get('location');
  if (!location?.startsWith(authorize + '?')) return response;
  const headers = new Headers(response.headers);
  headers.set('location', googlePrefix + location.slice(authorize.length));
  return new Response(response.body, { status: response.status, headers });
}

function page(title: string, body: string) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escape(title)}</title><link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/__dev/dev.css"></head><body><main class="gate"><div class="gate-card dev-card">${body}</div></main></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  );
}

export function handleGoogle(request: Request, origin: string, accounts: DevAccount[], notes: string[]) {
  const u = new URL(request.url);
  if (u.pathname !== googlePrefix && u.pathname !== googlePrefix + '/pick') return;
  const state = u.searchParams.get('state') ?? '';
  const redirect = u.searchParams.get('redirect_uri') ?? origin + '/auth/google/callback';
  if (redirect !== origin + '/auth/google/callback' || !/^[\w-]{1,128}$/.test(state))
    return page('Dev sign-in', '<h1>Start sign-in from the app</h1><p class="lede"><a href="/auth/google">Sign in</a></p>');
  if (u.pathname.endsWith('/pick')) {
    const parsed = emailSchema.safeParse(u.searchParams.get('email') ?? '');
    if (!parsed.success) return new Response('Enter a valid email', { status: 400 });
    const target = new URL(redirect);
    target.searchParams.set('code', codePrefix + encode(parsed.data));
    target.searchParams.set('state', state);
    return Response.redirect(target.toString(), 302);
  }
  const hidden = `<input type="hidden" name="state" value="${escape(state)}"><input type="hidden" name="redirect_uri" value="${escape(redirect)}">`;
  const buttons = accounts
    .map(
      (a) =>
        `<li><form method="get" action="${googlePrefix}/pick">${hidden}<input type="hidden" name="email" value="${escape(a.email)}"><button type="submit" class="secondary dev-account"><strong>${escape(a.label)}</strong> <span class="mono">${escape(a.email)}</span><small>${escape(a.hint)}</small></button></form></li>`,
    )
    .join('');
  return page(
    'Dev sign-in · Shared Context',
    `<p class="eyebrow">Local development only</p><h1>Choose a dev account</h1>
    <p class="lede">This replaces Google sign-in for <span class="mono">npm run dev:local</span>. The Worker still runs its real callback, allowlist and invite checks.</p>
    <ul class="dev-accounts">${buttons}</ul>
    <form method="get" action="${googlePrefix}/pick" class="dev-custom">${hidden}<label for="dev-email">Other email</label><input id="dev-email" name="email" type="email" required placeholder="someone@example.com" autocomplete="off"><button type="submit">Continue</button></form>
    ${notes.map((n) => `<p class="note">${escape(n)}</p>`).join('')}`,
  );
}
