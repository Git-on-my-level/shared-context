// Workspace members and invites.
import {
  CIRCLE_ROLES, INVITE_STATES, WS_ROLES, WS_ROLE_HINT, current, date, enc, isAdmin, isOwner, nf, plural, relFuture, relTime,
  state,
} from './state.js';
import {
  avatar, btn, cardHead, copyField, emptyState, fail, h, hue, icon, mount, page, pill, skeleton, toast, wsAvatar,
} from './dom.js';
import { closeModal, confirmModal, field, input, openModal, releaseModal, selectEl } from './modal.js';
import { api, fetchWsCircles, loadWorkspaces } from './api.js';
import { go, href, parseHash, route } from './nav.js';
import { setWorkspace } from './chrome.js';

export async function viewMembers(seq, r) {
  const tab = ['invites', 'audit'].includes(r.view) ? r.view : 'members';
  const actions = isAdmin() ? [h('button', { type: 'button', onclick: () => inviteModal() }, icon('plus'), 'Invite people')] : [];
  const head = page('Members', { actions });
  if (!isAdmin()) return viewMembersReadOnly(seq, head);
  const tabs = h('nav', { class: 'tabs', 'aria-label': 'Members and invites' });
  const panel = h('div', { class: 'tab-panel' }, skeleton(6));
  mount(seq, head, tabs, panel);
  const base = 'workspaces/' + enc(state.ws.slug);
  async function loadPages(key) {
    const rows = [];
    while (current(seq)) {
      const page = await api(base + '/' + key + '?limit=500&offset=' + rows.length);
      rows.push(...page[key]);
      if (!page[key].length || rows.length >= page.total) break;
    }
    return rows;
  }
  const [members, invites, circles] = await Promise.all([loadPages('members'), loadPages('invites'), fetchWsCircles()]);
  if (!current(seq)) return;
  const activeInvites = invites.filter((i) => i.state === 'active');
  const pendingMembers = members.filter((m) => !m.user_id).length;
  head.querySelector('h1').after(h('p', { class: 'page-sub' }, plural(members.length, 'person', 'people') + ' in ' + state.ws.name + (pendingMembers ? ' · ' + pendingMembers + ' not signed in yet' : '')));
  for (const [key, label, count] of [['members', 'People', members.length], ['invites', 'Invites', activeInvites.length]]) {
    tabs.append(h('a', { href: href(key), class: 'tab', 'aria-current': key === tab ? 'page' : null }, label, h('span', { class: 'count' }, nf.format(count))));
  }
  tabs.append(h('a', { href: href('audit'), class: 'tab', 'aria-current': tab === 'audit' ? 'page' : null }, 'Audit log'));
  panel.replaceChildren(tab === 'members' ? membersPanel(members) : tab === 'invites' ? invitesPanel(invites, circles) : auditPanel(base, circles, seq));
}

/* Audit log: who changed access, settings and circles. Read-only, newest first. */
const AUDIT_PAGE = 50;
const AUDIT_LABELS = { 'circle.ddl_changed': 'Schema lock changed', 'bootstrap.created': 'Setup code created', 'workspace.slug_changed': 'Workspace URL changed' };
function auditLabel(action) {
  const text = AUDIT_LABELS[action] || action.replace(/[._]/g, ' ');
  return text[0].toUpperCase() + text.slice(1);
}
function auditRow(e, names) {
  const details = Object.entries(e.details || {}).filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => k.replaceAll('_', ' ') + ' ' + (typeof v === 'object' ? JSON.stringify(v) : v));
  const about = [e.circle_id && (names.get(e.circle_id) || 'Circle ' + e.circle_id.slice(0, 8)), e.target, ...details].filter(Boolean).join(' · ');
  return h('li', { class: 'row' },
    h('div', { class: 'who-text' },
      h('span', null, auditLabel(e.action)),
      about ? h('small', { class: 'truncate-2', title: about }, about) : null,
      h('small', null, 'By ' + e.actor_email + (e.actor_token_id ? ' through an agent' : ''))),
    h('small', { class: 'pulse-time', title: new Date(e.created_at).toLocaleString() }, relTime(e.created_at)));
}
function auditPanel(base, circles, seq) {
  const names = new Map(circles.map((c) => [c.id, c.name]));
  const list = h('ul', { class: 'rows' });
  const more = btn('Load more', null, 'secondary', { hidden: true });
  const wrap = h('div', null, skeleton(6));
  let offset = 0;
  const load = async () => {
    more.disabled = true;
    try {
      const { events } = await api(base + '/audit-log?limit=' + AUDIT_PAGE + '&offset=' + offset);
      if (!current(seq)) return;
      offset += events.length;
      list.append(...events.map((e) => auditRow(e, names)));
      more.hidden = events.length < AUDIT_PAGE;
      if (offset) wrap.replaceChildren(h('section', { class: 'card flush' }, list), h('div', { class: 'load-more' }, more));
      else wrap.replaceChildren(emptyState('clock', 'Nothing logged yet', 'Changes to members, tokens and circles show up here.'));
    } catch (e) {
      if (!current(seq)) return;
      if (offset) fail(e);
      else wrap.replaceChildren(h('p', { class: 'muted pad-block' }, e.message + ' ', btn('Try again', load, 'link')));
    } finally {
      more.disabled = false;
    }
  };
  more.onclick = load;
  load();
  return wrap;
}

function membersPanel(members) {
  const rank = { owner: 0, admin: 1, member: 2 };
  members = [...members].sort((a, b) => rank[a.role] - rank[b.role] || a.email.localeCompare(b.email));
  const wrap = h('div');
  const owners = members.filter((m) => m.role === 'owner' && m.user_id).length;
  const list = h('ul', { class: 'rows' });
  const search = input('q', { type: 'search', placeholder: 'Filter by email', 'aria-label': 'Filter members', class: 'search' });
  const counter = h('span', { class: 'muted small', 'aria-live': 'polite' });
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = members.filter((m) => m.email.includes(q) || WS_ROLES[m.role].toLowerCase() === q);
    list.replaceChildren(...shown.map((m) => wsMemberRow(m, owners)));
    if (!shown.length) list.append(h('li', { class: 'row empty-row' }, 'No one matches “' + search.value + '”'));
    counter.textContent = q ? shown.length + ' of ' + members.length : '';
  };
  search.oninput = draw;
  if (members.length > 6) wrap.append(h('div', { class: 'toolbar' }, h('div', { class: 'search-wrap' }, icon('search'), search), counter));
  draw();
  wrap.append(h('section', { class: 'card flush' }, list));
  return wrap;
}

function wsMemberRow(m, owners) {
  const you = m.email === state.user.email;
  const who = h(
    'div',
    { class: 'who' },
    avatar(m.email),
    h('div', { class: 'who-text' }, h('span', { class: 'who-line' }, h('span', { class: 'truncate', title: m.email }, m.email), you ? pill('You', 'outline') : null, !m.user_id ? pill('Pending', 'warn') : null), h('small', null, m.user_id ? 'Joined ' + date(m.created_at) : 'Added ' + date(m.created_at) + ' · not signed in yet')),
  );
  const row = h('li', { class: 'row' }, who);
  const canTouch = isOwner() || m.role !== 'owner';
  if (!canTouch) {
    row.append(h('div', { class: 'row-actions' }, h('span', { class: 'role-text', title: 'Only owners can change an owner' }, icon('lock'), 'Owner')));
    return row;
  }
  const options = isOwner() ? WS_ROLES : { admin: 'Admin', member: 'Member' };
  const url = 'workspaces/' + enc(state.ws.slug) + '/members/' + enc(m.email);
  const sel = selectEl('role', options, m.role, { 'aria-label': 'Workspace role for ' + m.email, class: 'compact' });
  const lastOwner = m.role === 'owner' && m.user_id && owners <= 1;
  sel.onchange = async () => {
    if (lastOwner) {
      sel.value = m.role;
      return toast('Make someone else an owner first.', 'error');
    }
    sel.disabled = true;
    try {
      await api(url, 'PATCH', { role: sel.value });
      toast(m.email + ' is now ' + WS_ROLES[sel.value].toLowerCase());
      if (you) {
        await loadWorkspaces();
        state.ws = state.workspaces.find((w) => w.id === state.ws.id) || state.ws;
      }
      route();
    } catch (e) {
      sel.value = m.role;
      fail(e);
    } finally {
      sel.disabled = false;
    }
  };
  const remove = h('button', { type: 'button', class: 'icon-button danger-hover', 'aria-label': (you ? 'Leave ' + state.ws.name : 'Remove ' + m.email), title: you ? 'Leave workspace' : 'Remove' }, icon('trash'));
  remove.onclick = () => {
    if (lastOwner) return toast('A workspace needs a signed-in owner. Promote someone first.', 'error');
    confirmModal({
      title: you ? 'Leave ' + state.ws.name + '?' : 'Remove from ' + state.ws.name + '?',
      text: (you ? 'You lose' : m.email + ' loses') + ' access to every circle in ' + state.ws.name + ' right away. ' + (you ? 'Your' : 'Their') +
        ' agent tokens and pending invites for this workspace are revoked, and ' + (you ? 'your' : 'their') + ' webhooks are deleted.',
      action: you ? 'Leave' : 'Remove',
      work: async () => {
        await api(url, 'DELETE');
        toast(you ? 'You left ' + state.ws.name : m.email + ' removed');
        if (you) {
          await loadWorkspaces();
          setWorkspace(state.workspaces[0] || null);
        } else route();
      },
    });
  };
  if (lastOwner) lockLastOwner(who, sel, remove);
  row.classList.add('stack');
  row.append(h('div', { class: 'row-actions' }, sel, remove));
  return row;
}
// The API keeps one signed-in owner per workspace; say so up front instead of failing on change.
function lockLastOwner(who, sel, remove) {
  const why = 'A workspace needs a signed-in owner. Make someone else an owner first.';
  sel.disabled = true;
  remove.disabled = true;
  sel.title = remove.title = why;
  who.querySelector('.who-text small')?.append(' · Only owner');
}

function invitesPanel(invites, circles) {
  const wrap = h('div');
  const names = new Map(circles.map((c) => [c.id, c.name]));
  const active = invites.filter((i) => i.state === 'active');
  const inactive = invites.filter((i) => i.state !== 'active');
  if (!invites.length) {
    wrap.append(emptyState('link', 'No invites yet', 'Create a link and share it anywhere. People join in two clicks.'));
    return wrap;
  }
  const list = h('ul', { class: 'rows' });
  for (const i of active) list.append(inviteRow(i, names));
  if (!active.length) list.append(h('li', { class: 'row empty-row' }, 'No active invites.'));
  wrap.append(h('section', { class: 'card flush' }, list));
  if (inactive.length) {
    const details = h('details', { class: 'inactive' }, h('summary', null, 'Inactive invites', h('span', { class: 'count' }, nf.format(inactive.length))));
    const old = h('ul', { class: 'rows' });
    for (const i of inactive) old.append(inviteRow(i, names));
    details.append(h('section', { class: 'card flush' }, old));
    wrap.append(details);
  }
  return wrap;
}

function inviteRow(i, names) {
  const circleNames = i.circle_ids.map((id) => names.get(id) || 'Removed circle');
  const meta = [WS_ROLES[i.workspace_role]];
  if (circleNames.length) meta.push(circleNames.length <= 2 ? circleNames.join(', ') + ' (' + CIRCLE_ROLES[i.circle_role].toLowerCase() + ')' : circleNames.length + ' circles (' + CIRCLE_ROLES[i.circle_role].toLowerCase() + ')');
  meta.push(i.max_uses ? nf.format(i.uses_count) + ' of ' + nf.format(i.max_uses) + ' used' : plural(i.uses_count, 'join'));
  if (i.state === 'active') meta.push(i.expires_at ? 'expires ' + relFuture(i.expires_at) : 'no expiry');
  else if (i.state === 'expired') meta.push('expired ' + date(i.expires_at));
  const title = i.email || 'Shareable link';
  const who = h(
    'div',
    { class: 'who' },
    h('span', { class: 'avatar icon-avatar', 'aria-hidden': 'true' }, icon(i.email ? 'mail' : 'link')),
    h('div', { class: 'who-text' }, h('span', { class: 'who-line' }, h('span', { class: 'truncate', title }, title), i.state !== 'active' ? pill(INVITE_STATES[i.state]) : null), h('small', { class: 'truncate-2', title: circleNames.join(', ') }, meta.join(' · ')), h('small', null, 'Created ' + date(i.created_at))),
  );
  const row = h('li', { class: 'row' + (i.state !== 'active' ? ' dim' : '') }, who);
  if (i.state === 'active') {
    const revoke = btn('Revoke', () =>
      confirmModal({
        title: 'Revoke invite?',
        text: (i.email ? 'The link for ' + i.email : 'This link') + ' stops working immediately. People who already joined keep access.',
        action: 'Revoke',
        work: async () => {
          await api('workspaces/' + enc(state.ws.slug) + '/invites/' + enc(i.id), 'DELETE');
          toast('Invite revoked');
          route();
        },
      }), 'secondary sm');
    revoke.setAttribute('aria-label', 'Revoke invite ' + title);
    row.append(h('div', { class: 'row-actions' }, revoke));
  }
  return row;
}

async function viewMembersReadOnly(seq, head) {
  mount(seq, head, skeleton(5));
  const mine = state.circles.filter((c) => c.role && c.workspace_slug === state.ws.slug).slice(0, 20);
  const results = await Promise.all(mine.map((c) => api('circles/' + enc(c.id) + '/members').then((r) => [c, r.members]).catch(() => [c, []])));
  const people = new Map();
  for (const [c, members] of results)
    for (const m of members) {
      const p = people.get(m.email) || { email: m.email, user_id: m.user_id, circles: [] };
      p.circles.push(c.name + ' (' + CIRCLE_ROLES[m.role].toLowerCase() + ')');
      people.set(m.email, p);
    }
  const banner = h('div', { class: 'banner' }, icon('lock'), h('div', null, h('span', null, 'Owners and admins of ' + state.ws.name + ' manage people and invites.')));
  const list = h('ul', { class: 'rows' });
  for (const p of [...people.values()].sort((a, b) => a.email.localeCompare(b.email)))
    list.append(h('li', { class: 'row' }, h('div', { class: 'who' }, avatar(p.email), h('div', { class: 'who-text' }, h('span', { class: 'who-line' }, h('span', { class: 'truncate', title: p.email }, p.email), p.email === state.user.email ? pill('You', 'outline') : null, !p.user_id ? pill('Pending', 'warn') : null), h('small', { class: 'truncate-2' }, p.circles.join(', '))))));
  mount(
    seq,
    head,
    banner,
    people.size ? h('section', { class: 'card flush' }, cardHead('People in your circles', { pad: true, count: people.size }), list) : emptyState('users', 'No shared circles yet', 'People appear here once you share a circle.'),
  );
}

/* Invite modal (Notion/Dropbox-style): email or shareable link, then a one-time link reveal. */
async function inviteModal(preset = {}) {
  const circles = await fetchWsCircles().catch(() => []);
  const ws = state.ws;
  const modeLink = h('input', { type: 'radio', name: 'mode', value: 'link', checked: preset.mode !== 'email', id: 'mode-link' });
  const modeEmail = h('input', { type: 'radio', name: 'mode', value: 'email', checked: preset.mode === 'email', id: 'mode-email' });
  const seg = h('fieldset', { class: 'segmented' }, h('legend', { class: 'sr-only' }, 'Invite type'), modeLink, h('label', { for: 'mode-link' }, icon('link'), 'Share link'), modeEmail, h('label', { for: 'mode-email' }, icon('mail'), 'By email'));
  const email = input('email', { type: 'email', maxlength: 254, placeholder: 'name@example.com', autocomplete: 'email' });
  const emailField = field('Email', email, 'Only this address can use the link. They can sign in with Google or an email link.');
  const wsRole = selectEl('workspace_role', isOwner() ? WS_ROLES : { admin: 'Admin', member: 'Member' }, 'member');
  const wsHint = h('small', { class: 'hint' }, WS_ROLE_HINT.member);
  wsRole.onchange = () => (wsHint.textContent = WS_ROLE_HINT[wsRole.value]);

  const circleList = h('div', { class: 'check-list' });
  for (const c of circles) {
    const id = 'ic-' + c.id;
    circleList.append(h('div', { class: 'check' }, h('input', { type: 'checkbox', name: 'circle_ids', value: c.id, id, checked: preset.circle === c.id }), h('label', { for: id }, h('span', { class: 'dot ' + hue(c.slug), 'aria-hidden': 'true' }), h('span', { class: 'truncate' }, c.name))));
  }
  const circleRole = selectEl('circle_role', CIRCLE_ROLES, 'editor', { 'aria-label': 'Role in selected circles', class: 'compact' });
  const circleRoleWrap = h('div', { class: 'inline-field' }, h('span', { class: 'muted small' }, 'as'), circleRole);
  const circleCount = h('span', { class: 'muted small' });
  const syncCircles = () => {
    const n = circleList.querySelectorAll('input:checked').length;
    circleRoleWrap.hidden = !n;
    circleCount.textContent = n ? n + ' selected' : 'Optional';
  };
  circleList.onchange = syncCircles;
  const circleBlock = circles.length
    ? h('fieldset', { class: 'field group' }, h('legend', null, h('span', null, 'Add to circles'), circleCount), circleList, circleRoleWrap)
    : h('p', { class: 'note' }, 'No circles yet. They join the workspace only.');

  const expires = selectEl('expires_in_days', { '': 'Never', 1: '1 day', 7: '7 days', 30: '30 days' }, '7');
  const maxUses = selectEl('max_uses', { '': 'Unlimited', 1: '1 use', 5: '5 uses', 25: '25 uses' }, '');
  let maxUsesEdited = false;
  maxUses.onchange = () => { maxUsesEdited = true; };
  circleRole.onchange = () => {
    if (!maxUsesEdited) maxUses.value = circleRole.value === 'owner' ? '1' : '';
  };
  const limits = h('div', { class: 'grid-2' }, field('Expires', expires), field('Max uses', maxUses));

  const sync = () => {
    const emailMode = modeEmail.checked;
    emailField.hidden = !emailMode;
    email.required = emailMode;
    maxUses.closest('.field').hidden = emailMode;
    submit.textContent = emailMode ? 'Send invite' : 'Create link';
  };
  seg.onchange = sync;
  const submit = h('button', { type: 'submit' }, 'Create link');
  openModal({
    title: 'Invite people',
    size: 'md',
    body: [h('div', { class: 'context-chip' }, wsAvatar(ws, 'xs'), h('span', { class: 'truncate' }, ws.name)), seg, emailField, field('Workspace role', wsRole, wsHint), circleBlock, limits],
    footer: [btn('Cancel', () => closeModal(), 'secondary'), submit],
    onSubmit: async (data) => {
      const emailMode = data.get('mode') === 'email';
      const payload = {
        email: emailMode ? data.get('email').trim().toLowerCase() : null,
        workspace_role: data.get('workspace_role'),
        circle_ids: data.getAll('circle_ids'),
        circle_role: data.get('circle_role'),
        ...(emailMode || !maxUsesEdited ? {} : { max_uses: data.get('max_uses') ? Number(data.get('max_uses')) : null }),
        expires_in_days: data.get('expires_in_days') ? Number(data.get('expires_in_days')) : null,
      };
      const res = await api('workspaces/' + enc(ws.slug) + '/invites', 'POST', payload);
      releaseModal();
      const names = new Map(circles.map((c) => [c.id, c.name]));
      inviteCreated(res, payload, payload.circle_ids.map((id) => names.get(id)));
    },
  });
  syncCircles();
  sync();
  setTimeout(() => (modeEmail.checked ? email : modeLink).focus());
}

function inviteCreated({ url, invite, email_sent, email_status }, payload, circleNames) {
  const ws = state.ws;
  let copied = false;
  const sent = !!(payload.email && email_sent);
  const warn = sent
    ? h('div', { class: 'callout ok', role: 'status' }, icon('check'), h('span', null, h('strong', null, 'Invite email sent'), ' to ' + payload.email + '. You can also copy the link below as a backup (shown once).'))
    : h('div', { class: 'callout warn', role: 'note' }, icon('alert'), h('span', null, h('strong', null, 'Shown once.'), payload.email && email_status === 'delivery_failed' ? ' Email delivery failed — copy the link below and share it manually.' : ' Copy it now — only a hash is stored.'));
  const linkField = copyField(url, 'Invite link', {
    primary: !sent,
    onCopied: () => {
      copied = true;
      warn.className = 'callout ok';
      warn.replaceChildren(icon('check'), h('span', null, h('strong', null, 'Copied.'), ' Paste it in a message to ' + (payload.email || 'anyone you want in') + '.'));
    },
  });
  const summary = [WS_ROLES[payload.workspace_role]];
  if (circleNames.length) summary.push(circleNames.join(', ') + ' as ' + CIRCLE_ROLES[payload.circle_role].toLowerCase());
  const limits = [];
  if (payload.expires_in_days) limits.push('expires in ' + plural(payload.expires_in_days, 'day'));
  if (invite.max_uses) limits.push(plural(invite.max_uses, 'use'));
  const shareRow = h('div', { class: 'share-row' });
  if (payload.email && !sent) {
    const subject = 'Join ' + ws.name + ' on Shared Context';
    const bodyText = 'You are invited to ' + ws.name + '.\n\n' + url + '\n';
    shareRow.append(h('a', { class: 'button secondary', href: 'mailto:' + enc(payload.email) + '?subject=' + enc(subject) + '&body=' + enc(bodyText) }, icon('mail'), 'Open email draft'));
  }
  if (navigator.share) {
    shareRow.append(btn([icon('share'), 'Share…'], () => navigator.share({ title: 'Join ' + ws.name, url }).catch(() => {}), 'secondary'));
  }
  openModal({
    title: sent ? 'Invite sent' : 'Invite link ready',
    size: 'md',
    body: [
      h('div', { class: 'reveal' }, h('div', { class: 'reveal-icon' }, icon(payload.email ? 'mail' : 'link')), h('div', null, h('strong', { class: 'truncate', title: payload.email || '' }, payload.email ? 'For ' + payload.email : 'Anyone with the link can join'), h('small', null, summary.join(' · ') + (limits.length ? ' · ' + limits.join(', ') : '')))),
      linkField,
      warn,
      shareRow.childElementCount ? shareRow : null,
    ],
    footer: [btn('Invite another', () => inviteModal({ mode: payload.email ? 'email' : 'link' }), 'secondary'), h('button', { type: 'submit' }, 'Done')],
    onSubmit: async () => {
      releaseModal(); // the submit itself marks the modal busy; release it so Done closes
      closeModal();
    },
    onClose: () => {
      if (!copied) toast('Invite created. The link is no longer viewable.');
      if (/^(members|invites)$/.test(parseHash().view)) {
        if (parseHash().view === 'invites') route();
        else go('invites');
      }
    },
  });
  linkField.querySelector('button').focus();
}
