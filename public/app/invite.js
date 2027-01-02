// Invite landing page (/invite/:token).
import { STORE_JOIN, STORE_WS, WS_ROLES, enc, safeSet } from './state.js';
import { $, btn, h, icon, showOnly, skeleton, svg, toast, wsAvatar } from './dom.js';
import { api } from './api.js';
import { emailSignin } from './signin.js';

// An invite to one circle is about that circle; otherwise it is about the workspace.
const inviteTarget = (preview) => (preview.circle_names.length === 1 ? preview.circle_names[0] : preview.workspace_name);
export function inviteHero(preview) {
  const single = preview.circle_names.length === 1;
  return h('div', { class: 'invite-hero' },
    wsAvatar({ slug: preview.workspace_slug, name: preview.workspace_name }, 'xl'),
    h('p', { class: 'eyebrow' }, preview.invited_by + (single ? ' invited you to' : ' invited you to join')),
    h('h1', null, inviteTarget(preview)),
    single ? h('p', { class: 'lede' }, 'in ' + preview.workspace_name) : null);
}
export async function renderInvite(token) {
  const root = $('#invite');
  showOnly('invite');
  document.title = 'Invitation · Shared Context';
  const card = h('div', { class: 'gate-card invite-card' }, skeleton(4));
  root.replaceChildren(h('a', { href: '/', class: 'gate-brand' }, h('span', { class: 'mark', 'aria-hidden': 'true' }), 'Shared Context'), card);
  let preview, me = null;
  try {
    [preview, me] = await Promise.all([
      api('invites/' + enc(token), 'GET', undefined, { quiet401: true }),
      api('me', 'GET', undefined, { quiet401: true }).catch((e) => (e.status === 401 ? null : Promise.reject(e))),
    ]);
  } catch (e) {
    if (e.status === 404 || e.status === 400) return inviteState(card, 'unknown');
    return inviteState(card, 'error', { message: e.message, retry: () => renderInvite(token) });
  }
  if (preview.state !== 'active') return inviteState(card, preview.state, { preview, me });
  document.title = 'Join ' + inviteTarget(preview) + ' · Shared Context';
  const parts = [
    inviteHero(preview),
    h('ul', { class: 'invite-facts' }, h('li', null, h('span', null, 'Role'), h('strong', null, WS_ROLES[preview.workspace_role])), preview.circle_names.length > 1 ? h('li', null, h('span', null, 'Circles'), h('span', { class: 'chips' }, preview.circle_names.map((n) => h('span', { class: 'chip', title: n }, n)))) : null),
  ];
  if (preview.email_bound) parts.push(h('p', { class: 'note center' }, icon('lock'), 'This invite only works for the email address it was sent to.'));
  const actions = h('div', { class: 'invite-actions' });
  if (!me) {
    const go = h('a', { class: 'button google lg', href: '/auth/google?invite=' + enc(token) }, googleMark(), 'Continue with Google');
    go.onclick = () => rememberJoin(preview);
    actions.append(go, h('p', { class: 'gate-or' }, 'or'),
      emailSignin({ returnTo: '/invite/' + token, onSent: () => rememberJoin(preview) }));
  } else {
    const accept = h('button', { type: 'button', class: 'lg' }, 'Accept invite');
    accept.onclick = () => acceptInvite(token, preview, me, card, accept);
    actions.append(accept, h('p', { class: 'signed-as' }, 'Signed in as ', h('strong', { class: 'truncate', title: me.user.email }, me.user.email), btn('Switch account', () => switchAccount(token, preview), 'link')));
  }
  parts.push(actions);
  card.replaceChildren(...parts);
}

function googleMark() {
  const s = svg('svg', { class: 'g', viewBox: '0 0 18 18', 'aria-hidden': 'true' });
  const paths = [
    ['#4285F4', 'M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z'],
    ['#34A853', 'M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z'],
    ['#FBBC05', 'M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33z'],
    ['#EA4335', 'M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z'],
  ];
  for (const [fill, d] of paths) s.append(svg('path', { fill, d }));
  return s;
}

// Remember the invited workspace by slug so the app opens exactly that one after sign-in.
function rememberJoin(preview) {
  if (preview?.workspace_slug) safeSet(STORE_JOIN, JSON.stringify({ slug: preview.workspace_slug, at: Date.now() }));
}

// Signing out brings back both ways to sign in on this same invite.
async function switchAccount(token, preview) {
  rememberJoin(preview);
  await fetch('/auth/logout', { method: 'POST' }).catch(() => null);
  return renderInvite(token);
}

async function acceptInvite(token, preview, me, card, button) {
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Joining…';
  try {
    const res = await api('invites/' + enc(token) + '/accept', 'POST', {}, { quiet401: true });
    const joined = res.workspace_slug ? { slug: res.workspace_slug } : null;
    card.replaceChildren(h('div', { class: 'invite-hero' }, h('div', { class: 'success-mark' }, icon('check')), h('h1', null, 'You’re in'), h('p', { class: 'lede' }, 'Opening ' + preview.workspace_name + '…')));
    if (joined) safeSet(STORE_WS, joined.slug);
    setTimeout(() => location.assign('/' + (joined ? '#/' + enc(joined.slug) + '/circles' : '')), 700);
  } catch (e) {
    if (e.status === 401) return renderInvite(token);
    if (e.status === 403) return inviteState(card, 'mismatch', { preview, me, token });
    if (e.status === 410) return inviteState(card, 'gone', { preview, me });
    if (e.status === 404) return inviteState(card, 'unknown');
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = 'Accept invite';
    toast(e.message, 'error');
  }
}

function inviteState(card, kind, { preview, me, message, retry, token } = {}) {
  const ws = preview?.workspace_name;
  const copy = {
    expired: ['clock', 'This invite has expired', 'Ask ' + (ws ? 'an admin of ' + ws : 'the sender') + ' for a fresh link.'],
    revoked: ['x', 'This invite was revoked', 'Ask ' + (ws ? 'an admin of ' + ws : 'the sender') + ' for a new one.'],
    used_up: ['users', 'This invite is fully used', 'It reached its limit. Ask ' + (ws ? 'an admin of ' + ws : 'the sender') + ' for another.'],
    gone: ['clock', 'This invite is no longer active', 'Ask ' + (ws ? 'an admin of ' + ws : 'the sender') + ' for a new link.'],
    unknown: ['link', 'Invite not found', 'Check that you copied the whole link, or ask for a new one.'],
    mismatch: ['lock', 'Wrong account', 'This invite is for a different email address than ' + (me?.user.email || 'yours') + '.'],
    error: ['alert', 'Could not load the invite', message || 'Try again in a moment.'],
  }[kind];
  const [ic, title, text] = copy;
  const actions = h('div', { class: 'invite-actions' });
  if (kind === 'mismatch') actions.append(btn('Switch account', () => switchAccount(token, preview), 'lg'), h('a', { class: 'button secondary lg', href: '/' }, 'Go to my workspaces'));
  else if (kind === 'error') actions.append(btn('Try again', retry, 'lg'));
  else actions.append(h('a', { class: 'button secondary lg', href: '/' }, me ? 'Go to my workspaces' : 'Go to Shared Context'));
  const hero = h('div', { class: 'invite-hero' }, h('div', { class: 'state-mark ' + kind }, icon(ic)), ws && kind !== 'mismatch' ? h('p', { class: 'eyebrow truncate', title: ws }, ws) : null, h('h1', null, title), h('p', { class: 'lede' }, text));
  card.replaceChildren(hero, actions);
  actions.querySelector('a,button').focus();
}
