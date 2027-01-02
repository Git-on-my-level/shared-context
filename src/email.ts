// Best-effort transactional emails (invites and sign-in links) via Cloudflare Workers native send_email binding.
// Never throws on delivery failure and never logs raw tokens.

export interface SendEmail {
  send(message: {
    from: { email: string; name?: string } | string;
    to: string | string[];
    subject: string;
    text: string;
    html?: string;
    replyTo?: string;
  }): Promise<unknown>;
}

export interface EmailEnv {
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
}

export interface InviteEmailInput {
  to: string;
  inviterName: string;
  inviterEmail: string;
  workspaceName: string;
  workspaceRole: string;
  circleNames: string[];
  circleRole: string;
  url: string;
  expiresAt: string | null;
}

export type EmailDelivery = { sent: true } | { sent: false; reason: 'not_configured' | 'delivery_failed' };

const escapeHtml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const cleanLine = (s: string) => s.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();

export function buildInviteEmail(input: InviteEmailInput) {
  const inviter = cleanLine(input.inviterName || input.inviterEmail);
  const workspace = cleanLine(input.workspaceName);
  const circles = input.circleNames.map(cleanLine).filter(Boolean);
  const subject = `${inviter} invited you to ${workspace} on Shared Context`;
  const scopeLine = circles.length
    ? `Circles: ${circles.join(', ')} (${input.circleRole})`
    : `Workspace role: ${input.workspaceRole}`;
  const expiryLine = input.expiresAt
    ? `This invite expires on ${new Date(input.expiresAt).toUTCString()}.`
    : 'This invite does not expire until revoked.';

  const text = [
    `${inviter} (${input.inviterEmail}) invited you to join ${workspace} on Shared Context.`,
    '',
    scopeLine,
    `Sign in with Google or an email link using ${input.to} to accept:`,
    input.url,
    '',
    expiryLine,
  ].join('\n');

  const html = [
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#111827;line-height:1.5">',
    `<h2 style="margin:0 0 12px;font-size:20px">Join ${escapeHtml(workspace)} on Shared Context</h2>`,
    `<p style="margin:0 0 16px">${escapeHtml(inviter)} (${escapeHtml(input.inviterEmail)}) invited you to collaborate.</p>`,
    `<p style="margin:0 0 20px;padding:12px 14px;background:#f3f4f6;border-radius:8px;font-size:14px">${escapeHtml(scopeLine)}</p>`,
    `<p style="margin:0 0 20px"><a href="${escapeHtml(input.url)}" style="display:inline-block;padding:10px 18px;background:#111827;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600">Accept invite</a></p>`,
    `<p style="margin:0 0 8px;font-size:13px;color:#4b5563">Sign in with Google or an email link using <strong>${escapeHtml(input.to)}</strong>, or paste this link into your browser:</p>`,
    `<p style="margin:0 0 16px;font-size:12px;color:#4b5563;word-break:break-all">${escapeHtml(input.url)}</p>`,
    `<p style="margin:0;font-size:12px;color:#6b7280">${escapeHtml(expiryLine)}</p>`,
    '</div>',
  ].join('');

  return { subject, text, html };
}

export const SIGN_IN_MINUTES = 15;

export function buildSignInEmail({ to, url }: { to: string; url: string }) {
  const lifetime = `This link works once and expires in ${SIGN_IN_MINUTES} minutes.`;
  const ignore = 'If you didn’t ask for it, ignore this email. Nobody can sign in without the link.';
  const text = [`Sign in to Shared Context as ${to}:`, url, '', lifetime, ignore].join('\n');
  const html = [
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#111827;line-height:1.5">',
    '<h2 style="margin:0 0 12px;font-size:20px">Sign in to Shared Context</h2>',
    `<p style="margin:0 0 20px">Use this link to sign in as <strong>${escapeHtml(to)}</strong>.</p>`,
    `<p style="margin:0 0 20px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;background:#111827;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600">Sign in</a></p>`,
    '<p style="margin:0 0 8px;font-size:13px;color:#4b5563">Or paste this link into your browser:</p>',
    `<p style="margin:0 0 16px;font-size:12px;color:#4b5563;word-break:break-all">${escapeHtml(url)}</p>`,
    `<p style="margin:0;font-size:12px;color:#6b7280">${lifetime} ${ignore}</p>`,
    '</div>',
  ].join('');
  return { subject: 'Your sign-in link for Shared Context', text, html };
}

export const emailConfigured = (env: EmailEnv) => !!env.EMAIL && !!env.EMAIL_FROM?.trim();

export const sendInviteEmail = (env: EmailEnv, input: InviteEmailInput) =>
  deliver(env, 'Invite', { to: [input.to], replyTo: input.inviterEmail, ...buildInviteEmail(input) });

export const sendSignInEmail = (env: EmailEnv, input: { to: string; url: string }) =>
  deliver(env, 'Sign-in', { to: [input.to], ...buildSignInEmail(input) });

async function deliver(env: EmailEnv, kind: string, message: Omit<Parameters<SendEmail['send']>[0], 'from'>): Promise<EmailDelivery> {
  const fromEmail = env.EMAIL_FROM?.trim();
  if (!env.EMAIL || !fromEmail) return { sent: false, reason: 'not_configured' };
  try {
    await env.EMAIL.send({ from: { email: fromEmail, name: 'Shared Context' }, ...message });
    return { sent: true };
  } catch (error) {
    console.warn(kind + ' email delivery failed:', error instanceof Error ? error.message : String(error));
    return { sent: false, reason: 'delivery_failed' };
  }
}
