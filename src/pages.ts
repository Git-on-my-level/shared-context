// Every HTML page the Worker renders itself: OAuth consent, the hand-off back to the client, and
// browser errors on sign-in and OAuth routes. They share one shell and use public/app.css for tokens
// and controls, plus public/pages.css for layout. html`` escapes every interpolated value.
import type { Context } from 'hono';
import { html } from 'hono/html';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { Problem, type Circle } from './model.ts';

type Html = ReturnType<typeof html>;
// `brand: false` is for a page whose own heading already carries the mark and name.
type Page = { title: string; body: Html; script?: string; form?: boolean; brand?: boolean };

const icons = {
  alert: html`<path d="M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1"/>`,
  check: html`<path d="M3.5 8.5 6.5 11.5 12.5 5"/>`,
  clock: html`<circle cx="8" cy="8" r="5.75"/><path d="M8 5v3.2l2 1.3"/>`,
  edit: html`<path d="M3.5 12.5h2l7-7-2-2-7 7zM9.5 4.5l2 2"/>`,
  eye: html`<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/>`,
};
const icon = (name: keyof typeof icons) =>
  html`<svg class="ic" viewBox="0 0 16 16" aria-hidden="true">${icons[name]}</svg>`;

const document = ({ title, body, script, brand = true }: Page) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f6f6f3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#111312" media="(prefers-color-scheme: dark)">
<meta name="color-scheme" content="light dark">
<title>${title} · Shared Context</title>
<link rel="stylesheet" href="/app.css">
<link rel="stylesheet" href="/pages.css">
</head>
<body>
<main class="gate page">
${brand ? html`<div class="page-brand"><span class="mark" aria-hidden="true"></span>Shared Context</div>` : ''}
<div class="gate-card page-card">${body}</div>
</main>${script ? html`<script src="${script}"></script>` : ''}
</body>
</html>`;

const policy = ({ script, form }: Page) =>
  `default-src 'none'; ${script ? "script-src 'self'; " : ''}style-src 'self'; frame-ancestors 'none'; ` +
  `base-uri 'none'; form-action ${form ? "'self'" : "'none'"}`;

function render(c: Context, page: Page) {
  c.header('Content-Security-Policy', policy(page));
  return c.html(document(page));
}

/** The registered destination, short enough to check at a glance. URL.host shows lookalike names as punycode. */
function destination(uri: string) {
  const { host, hostname } = new URL(uri);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  return html`<strong>${host}</strong>${local ? ' on this device' : ''}`;
}

type Named = { name: string; slug: string };
/** Names are not unique. Add the slug only where two would read the same. */
const distinct = (item: Named, all: Named[]) =>
  all.filter(other => other.name === item.name).length > 1 ? `${item.name} (${item.slug})` : item.name;

function grantOptions(spaces: (Named & { id: string })[], circles: Circle[], write: boolean) {
  return spaces.map(space => {
    const name = distinct(space, spaces);
    const own = circles.filter(circle => circle.workspace_id === space.id);
    return html`<optgroup label="${name}"><option value="workspace:${space.id}">All of ${name}</option>${own.map(circle =>
      html`<option value="circle:${circle.id}">Only ${distinct(circle, own)}${spaces.length > 1 ? ` in ${name}` : ''}${
        write && circle.role === 'reader' ? ' (view only)' : ''}</option>`)}</optgroup>`;
  });
}

export function consentPage(c: Context, { client, email, redirectUri, scopes, spaces, circles }: {
  client: string;
  email: string;
  redirectUri: string;
  scopes: string[];
  spaces: (Named & { id: string })[];
  circles: Circle[];
}) {
  const { pathname, search } = new URL(c.req.url);
  const next = pathname + search;
  const write = scopes.includes('write');
  // Sign-in rejects a longer return path (startGoogle in auth.ts).
  const account = html`<p class="page-account"><span>Signed in as <strong>${email}</strong></span>${next.length <= 4600
    ? html`<a href="/signin?next=${encodeURIComponent(next)}&amp;switch=1">Switch account</a>` : ''}</p>`;
  if (!spaces.length)
    return render(c, {
      title: 'No workspace',
      body: html`<div class="page-hero"><div class="state-mark error">${icon('alert')}</div>
<h1>You need a workspace first</h1>
<p class="lede">Create one or accept an invite, then connect ${client} again.</p></div>
<a class="button lg" href="/">Open Shared Context</a>
${account}`,
    });
  const initial = client.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? '?';
  return render(c, {
    title: 'Connect ' + client,
    form: true,
    brand: false,
    body: html`<div class="page-hero">
<div class="page-link" aria-hidden="true"><span class="page-client">${initial}</span><span class="page-dots"></span><span class="mark mark-lg"></span></div>
<h1>Connect ${client} to Shared Context?</h1>
<p class="lede">You’ll return to ${destination(redirectUri)}</p></div>
<ul class="page-scopes" aria-label="What this allows">
<li>${icon('eye')}<span>${write ? 'Read data and files' : 'Read data and files, no changes'}</span></li>
${write ? html`<li>${icon('edit')}<span>Add, edit and delete data and files</span></li>` : ''}
<li>${icon('clock')}<span>Expires after 30 days without use</span></li>
</ul>
<form method="post">
<input type="hidden" name="continuation" value="html">
<div class="field"><label for="grant">Give access to</label>
<div class="page-select"><select id="grant" name="grant" required aria-describedby="grant-hint">${grantOptions(spaces, circles, write)}</select></div>
<p class="hint small" id="grant-hint">A workspace includes circles you join later.</p></div>
<div class="page-actions"><a class="button secondary lg" href="/">Cancel</a><button class="lg" name="approve" value="yes">Allow access</button></div>
</form>
${account}`,
  });
}

/** The button behind an emailed sign-in link. Only submitting it uses the link. */
export function signInPage(c: Context, email: string, token: string) {
  return render(c, {
    title: 'Sign in',
    form: true,
    body: html`<div class="page-hero">
<h1>Sign in to Shared Context?</h1>
<p class="lede">You’ll be signed in as <strong>${email}</strong></p></div>
<form method="post" action="/auth/magic/verify">
<input type="hidden" name="token" value="${token}">
<button class="lg">Sign in</button>
</form>
<p class="hint small">If you didn’t ask for this link, close this page.</p>`,
  });
}

/** public/oauth-continue.js follows #callback; the button covers a blocked script. */
export function continuePage(c: Context, client: string, to: URL) {
  return render(c, {
    title: 'Returning to ' + client,
    script: '/oauth-continue.js',
    body: html`<div class="page-hero"><div class="success-mark">${icon('check')}</div>
<h1>Access allowed</h1>
<p class="lede">Taking you back to ${destination(to.href)}</p></div>
<a class="button lg" id="callback" href="${to.href}" rel="noreferrer">Continue to ${client}</a>`,
  });
}

/** A person navigating to a sign-in or OAuth page. API clients, and the token and registration endpoints, keep JSON. */
export function isPageVisit(c: Context) {
  const { method, path } = c.req;
  if (!/^\/(auth|oauth)(\/|$)/.test(path) || !(method === 'GET' || (method === 'POST' && ['/oauth/authorize', '/auth/magic/verify'].includes(path))))
    return false;
  const mode = c.req.header('sec-fetch-mode');
  return mode ? mode === 'navigate' : /\btext\/html\b/i.test(c.req.header('accept') ?? '');
}

type Failure = { title: string; text: string; action?: { label: string; href: string } };

// Fixed copy only: an error's own message never reaches the page.
function explain(c: Context, status: number): Failure {
  const { path } = c.req;
  const reason = c.error instanceof Problem ? c.error.message : '';
  const consent = path === '/oauth/authorize';
  const magic = path === '/auth/magic/verify';
  const signIn = path === '/auth/google' || path === '/auth/google/callback';
  const { pathname, search } = new URL(c.req.url);
  const retry = consent ? { label: 'Try again', href: pathname + search }
    : signIn ? { label: 'Sign in again', href: '/auth/google' }
    : magic ? { label: 'Get a new link', href: '/signin' } : undefined;
  if (status === 404 && signIn)
    return { title: 'Invite not found', text: 'Check that you copied the whole link, or ask for a new one.' };
  if (status === 404) return { title: 'Page not found', text: 'Check the link, or start again from Shared Context.' };
  if (status === 429) return { title: 'Too many requests', text: 'Wait a minute, then try again.', action: retry };
  if (status === 503) return { title: 'Back in a moment', text: 'Shared Context is briefly unavailable. Try again shortly.', action: retry };
  if (status >= 500) return { title: 'Something went wrong', text: 'This one is on us. Try again in a moment.', action: retry };
  if (consent) {
    if (status === 401) return { title: 'Your session ended', text: 'Sign in again to finish connecting.', action: { label: 'Sign in', href: pathname + search } };
    if (/access required$/.test(reason))
      return { title: 'You no longer have access', text: 'Choose another workspace or circle to connect.', action: { label: 'Choose again', href: pathname + search } };
    if (status === 403) return { title: 'We couldn’t confirm that', text: 'Nothing was shared. Review the request and try again.', action: retry };
    if (reason === 'Unregistered redirect')
      return { title: 'Connection blocked', text: 'The return address doesn’t match the one this app registered. Nothing was shared.' };
    return { title: 'This connection link won’t work', text: 'It’s incomplete or out of date. Go back to your app and connect again.' };
  }
  if (magic) {
    if (status === 403) return { title: 'We couldn’t confirm that', text: 'Open the link from your email again, or ask for a new one.', action: retry };
    return { title: 'This sign-in link won’t work', text: 'Links work once and expire after 15 minutes.', action: retry };
  }
  if (path === '/auth/google/callback') {
    if (c.req.query('error') === 'access_denied')
      return { title: 'Sign-in canceled', text: 'If you were connecting an app, start again from there.', action: retry };
    if (reason === 'Verified email required')
      return { title: 'Verify your Google email', text: 'Google hasn’t verified this address yet. Verify it, then sign in again.', action: retry };
    if (reason === 'Invite is for a different account')
      return { title: 'Wrong Google account', text: 'Open the invite again and choose the account it was sent to.' };
    if (status === 410) return { title: 'This invite didn’t go through', text: 'Open the invite link again, or ask for a new one.' };
    if (status === 401) return { title: 'Google sign-in failed', text: 'If you were connecting an app, start again from there.', action: retry };
    return { title: 'This sign-in expired', text: 'If you were connecting an app, start again from there.', action: retry };
  }
  if (status === 410) return { title: 'This invite is no longer active', text: 'Ask the sender for a new link.' };
  return { title: 'This sign-in link won’t work', text: 'It’s incomplete or out of date.', action: retry };
}

/** Replaces a JSON error with a page, keeping its status and headers. */
export async function errorPage(c: Context, failed: Response) {
  const { title, text, action } = explain(c, failed.status);
  const page: Page = {
    title,
    body: html`<div class="page-hero"><div class="state-mark error">${icon('alert')}</div>
<h1>${title}</h1>
<p class="lede">${text}</p></div>
<div class="page-stack">${action ? html`<a class="button lg" href="${action.href}">${action.label}</a>` : ''}
<a class="button secondary lg" href="/">Go to Shared Context</a></div>`,
  };
  const headers = new Headers(failed.headers);
  headers.delete('content-length');
  headers.set('Content-Type', 'text/html; charset=UTF-8');
  headers.set('Content-Security-Policy', policy(page));
  headers.append('Vary', 'Accept, Sec-Fetch-Mode');
  void failed.body?.cancel().catch(() => {});
  return new Response(String(await document(page)), { status: failed.status as ContentfulStatusCode, headers });
}
