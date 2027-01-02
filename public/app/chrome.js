// App chrome: sidebar, workspace switcher, menus, and the workspace and circle dialogs they open.
import { STORE_WS, enc, isAdmin, safeSet, state } from './state.js';
import { $, avatar, h, hue, icon, initials, toast, wsAvatar, wsLine } from './dom.js';
import { closeModal, field, footer, input, openModal, releaseModal, selectEl, slugField, slugInput, slugPair } from './modal.js';
import { api, loadWorkspaces, refreshMe } from './api.js';
import { go, href, parseHash, route } from './nav.js';

export function setWorkspace(ws, navigate = true) {
  const changed = state.ws?.id !== ws?.id;
  state.ws = ws;
  if (changed) {
    state.wsCircles = [];
    state.wsCirclesFor = null;
  }
  if (ws) safeSet(STORE_WS, ws.slug);
  renderChrome();
  if (navigate) go('circles');
}

/* ---------- switcher, nav, sidebar circles ---------- */

const NAV = [
  { view: 'overview', label: 'Overview', icon: 'radar' },
  { view: 'circles', label: 'Circles', icon: 'circles' },
  { view: 'members', label: 'Members', icon: 'users', match: ['members', 'invites', 'audit'] },
  { view: 'usage', label: 'Usage', icon: 'chart' },
  { view: 'agents', label: 'Agents', icon: 'plug' },
];

export function renderChrome() {
  const ws = state.ws;
  const badge = $('#ws-avatar');
  badge.className = 'ws-avatar ' + hue(ws?.slug || '');
  badge.textContent = initials(ws?.name || '+');
  $('#ws-name').textContent = ws?.name || 'No workspace';
  $('#ws-role').textContent = ws ? wsLine(ws) : 'Create one to start';
  $('#ws-button').title = ws?.name || '';
  const nav = $('#nav');
  const { view } = parseHash();
  nav.replaceChildren(
    ...NAV.map((n) => {
      const active = (n.match || [n.view]).includes(view === 'circle' ? 'circles' : view);
      return h(
        'a',
        { href: ws ? href(n.view) : '#', class: 'nav-link', 'aria-current': active ? 'page' : null },
        icon(n.icon),
        h('span', null, n.label),
        n.view === 'overview' ? proposalBadge() : null,
      );
    }),
  );
  nav.hidden = !ws;
  renderSideCircles();
}

// A quiet count beside Overview, where proposals are reviewed.
function proposalBadge() {
  const n = isAdmin() && state.pendingProposalsFor === state.ws.id ? state.pendingProposals : 0;
  if (!n) return null;
  const shown = n + (state.pendingProposalsMore ? '+' : '');
  const label = shown + ' pending proposal' + (shown === '1' ? '' : 's');
  return h('span', { class: 'count nav-count', title: label }, h('span', { 'aria-hidden': 'true' }, shown), h('span', { class: 'sr-only' }, label));
}
export function setPendingProposals(workspaceId, count, more = false) {
  state.pendingProposals = count;
  state.pendingProposalsMore = more;
  state.pendingProposalsFor = workspaceId;
  renderChrome();
}
// Once per workspace. Overview loads the list itself and keeps the count current after that.
export async function loadPendingProposals() {
  const ws = state.ws;
  if (!isAdmin() || state.pendingProposalsFor === ws.id || parseHash().view === 'overview') return;
  state.pendingProposals = 0;
  state.pendingProposalsFor = ws.id;
  try {
    const { proposals, next_offset } = await api('workspaces/' + enc(ws.slug) + '/proposals?limit=100');
    if (state.ws?.id === ws.id) setPendingProposals(ws.id, proposals.length, next_offset !== undefined);
  } catch {
    if (state.pendingProposalsFor === ws.id) state.pendingProposalsFor = null;
  }
}

export function renderSideCircles() {
  const box = $('#side-circles');
  if (!state.ws) {
    box.replaceChildren();
    return;
  }
  const { view, sub } = parseHash();
  const head = h('div', { class: 'side-head' }, h('span', null, 'Circles'));
  if (isAdmin()) {
    head.append(
      h('button', { type: 'button', class: 'icon-button sm', 'aria-label': 'New circle', title: 'New circle', onclick: () => editCircle() }, icon('plus')),
    );
  }
  const list = h('ul', { class: 'side-list' });
  const circles = state.wsCirclesFor === state.ws.id ? state.wsCircles : [];
  for (const c of circles.slice(0, 50)) {
    list.append(
      h(
        'li',
        null,
        h(
          'a',
          { href: href('circle', c.slug), class: 'side-item', 'aria-current': view === 'circle' && sub === c.slug ? 'page' : null, title: c.name },
          h('span', { class: 'dot ' + hue(c.slug), 'aria-hidden': 'true' }),
          h('span', { class: 'truncate' }, c.name),
        ),
      ),
    );
  }
  if (circles.length > 50) list.append(h('li', null, h('a', { href: href('circles'), class: 'side-item muted' }, 'All ' + circles.length + ' circles')));
  box.replaceChildren(head, list);
}

// Arrow keys for a menu. Each row is [item, ...extras]: Up and Down move between rows, Left and Right
// between an item and its extras. Esc and Tab close the menu and return focus to its button.
function menuKeys(rows, close) {
  return (e) => {
    const i = Math.max(0, rows.findIndex((row) => row.includes(document.activeElement)));
    const at = Math.max(0, rows[i].indexOf(document.activeElement));
    if (e.key === 'ArrowDown') rows[(i + 1) % rows.length][0].focus();
    else if (e.key === 'ArrowUp') rows[(i - 1 + rows.length) % rows.length][0].focus();
    else if (e.key === 'ArrowRight') rows[i][Math.min(at + 1, rows[i].length - 1)].focus();
    else if (e.key === 'ArrowLeft') rows[i][Math.max(at - 1, 0)].focus();
    else if (e.key === 'Home') rows[0][0].focus();
    else if (e.key === 'End') rows.at(-1)[0].focus();
    else if (e.key === 'Escape' || e.key === 'Tab') close(true);
    else return;
    e.preventDefault();
  };
}
// Secondary actions behind one quiet button. Items are menu-item buttons, or null for a divider.
export function moreMenu(label, items) {
  const button = h('button', { type: 'button', class: 'secondary more-button', 'aria-label': label, title: label, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('more'));
  const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': label, hidden: true }, items.map((item) => item || h('hr')));
  const root = h('div', { class: 'more' }, button, menu);
  const outside = (e) => !root.contains(e.target) && close(false);
  function close(refocus) {
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside);
    if (refocus) button.focus();
  }
  const rows = items.filter(Boolean).map((item) => [item]);
  const open = () => {
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside);
    rows[0][0].focus();
  };
  button.onclick = () => (menu.hidden ? open() : close(true));
  button.onkeydown = (e) => {
    if (e.key !== 'ArrowDown' || !menu.hidden) return;
    e.preventDefault();
    open();
  };
  menu.onkeydown = menuKeys(rows, close);
  // Close first, so an item that opens a dialog returns focus to the button afterwards.
  menu.addEventListener('click', (e) => e.target.closest('.menu-item') && close(true), true);
  return { root, button };
}

// Workspace switcher menu (Linear-style): roving focus with arrow keys, Esc returns focus.
const wsButton = $('#ws-button');
const wsMenu = $('#ws-menu');
export function openMenu() {
  const rows = [];
  wsMenu.replaceChildren();
  wsMenu.append(h('div', { class: 'menu-label' }, 'Workspaces'));
  for (const w of state.workspaces) {
    const active = w.id === state.ws?.id;
    const item = h(
      'button',
      { type: 'button', role: 'menuitemradio', 'aria-checked': String(active), class: 'menu-item', title: w.name },
      wsAvatar(w, 'xs'),
      h('span', { class: 'menu-text' }, h('span', { class: 'truncate' }, w.name), h('small', { class: 'truncate', title: wsLine(w) }, wsLine(w))),
      active ? icon('check', 'ic check') : h('span', { class: 'ic' }),
    );
    item.onclick = () => {
      closeMenu(false);
      setWorkspace(w);
    };
    const row = [item];
    if (w.role !== 'member') {
      row.push(h('button', { type: 'button', role: 'menuitem', class: 'icon-button sm', 'aria-label': 'Edit ' + w.name, title: 'Workspace settings', onclick: () => {
        closeMenu(true);
        renameWorkspace(w);
      } }, icon('edit')));
    }
    rows.push(row);
    wsMenu.append(h('div', { class: 'menu-row', role: 'none' }, row));
  }
  wsMenu.append(h('hr'));
  const create = h('button', { type: 'button', role: 'menuitem', class: 'menu-item' }, icon('plus'), h('span', null, 'New workspace'));
  create.onclick = () => {
    closeMenu(false);
    newWorkspace();
  };
  rows.push([create]);
  wsMenu.append(create);
  wsMenu.append(h('hr'));
  const out = h('button', { type: 'button', role: 'menuitem', class: 'menu-item' }, avatar(state.user.email, 'xs'), h('span', { class: 'menu-text' }, h('span', null, 'Sign out'), h('small', { class: 'truncate' }, state.user.email)));
  out.onclick = () => signOut();
  rows.push([out]);
  wsMenu.append(out);
  wsMenu.hidden = false;
  wsButton.setAttribute('aria-expanded', 'true');
  (rows.find(([item]) => item.getAttribute('aria-checked') === 'true') || rows[0])[0].focus();
  wsMenu.onkeydown = menuKeys(rows, closeMenu);
}
export function closeMenu(refocus) {
  if (wsMenu.hidden) return;
  wsMenu.hidden = true;
  wsButton.setAttribute('aria-expanded', 'false');
  if (refocus) wsButton.focus();
}
wsButton.onclick = () => (wsMenu.hidden ? openMenu() : closeMenu(true));
wsButton.onkeydown = (e) => {
  if (e.key === 'ArrowDown' && wsMenu.hidden) {
    e.preventDefault();
    openMenu();
  }
};
document.addEventListener('pointerdown', (e) => {
  if (!wsMenu.hidden && !e.target.closest('.switcher')) closeMenu(false);
});

async function signOut() {
  const r = await fetch('/auth/logout', { method: 'POST' }).catch(() => null);
  if (r?.ok) location.assign('/');
  else toast('Could not sign out', 'error');
}
$('#logout').onclick = signOut;

/* ---------- workspace modals ---------- */

export function newWorkspace() {
  const { nameField, slugField } = slugPair('Workspace name', 'Acme Research', 'ctx/');
  openModal({
    title: 'New workspace',
    body: [nameField, slugField],
    footer: footer('Cancel', 'Create workspace'),
    onSubmit: async (data) => {
      const payload = { name: data.get('name').trim() };
      if (data.get('slug')) payload.slug = data.get('slug');
      const { workspace } = await api('workspaces', 'POST', payload);
      await loadWorkspaces();
      releaseModal();
      closeModal();
      setWorkspace(state.workspaces.find((w) => w.id === workspace.id) || workspace);
      toast(workspace.name + ' created');
    },
  });
}

export function renameWorkspace(ws) {
  const name = input('name', { required: true, maxlength: 80, value: ws.name, autofocus: true });
  const slug = slugInput(ws.slug, true);
  openModal({
    title: 'Workspace settings',
    body: [
      field('Workspace name', name, 'Links and connected agents keep working.'),
      field('Workspace guidance', h('textarea', {
        name: 'guidance', maxlength: 4096, rows: 5, value: ws.guidance,
      }), 'Agents see this note in discover.'),
      ws.role === 'owner' ? slugField('ctx/', slug, SLUG_HINT) : null,
    ],
    footer: footer('Cancel', 'Save'),
    size: 'sm',
    onSubmit: async (data) => {
      const next = data.get('name').trim();
      const guidance = data.get('guidance');
      const patch = {};
      if (next !== ws.name) patch.name = next;
      if (guidance !== ws.guidance) patch.guidance = guidance;
      const handle = data.get('slug');
      if (handle && handle !== ws.slug) patch.slug = handle;
      const changed = Object.keys(patch).length > 0;
      if (changed) {
        await api('workspaces/' + enc(ws.slug), 'PATCH', patch);
        await loadWorkspaces();
        state.ws = state.workspaces.find((w) => w.id === state.ws.id) || state.ws;
        // Circles carry their workspace's slug.
        if (patch.slug) await refreshMe();
      }
      releaseModal();
      closeModal();
      if (!changed) return;
      toast(patch.name ? 'Renamed to ' + next : patch.slug ? 'URL changed to ' + handle : 'Workspace guidance saved');
      route();
    },
  });
}

/* ---------- circle create / edit ---------- */

const SLUG_HINT = 'The old URL keeps working in links and agent prompts.';

export async function editCircle(circle) {
  const body = [];
  if (circle) {
    body.push(field('Circle name', input('name', { required: true, maxlength: 80, value: circle.name, autofocus: true })),
      slugField(state.ws.slug + '/', slugInput(circle.slug, true), SLUG_HINT));
  } else {
    const pair = slugPair('Circle name', 'Japan trip', '/');
    body.push(pair.nameField, pair.slugField);
  }
  const desc = h('textarea', { name: 'description', maxlength: 4000, rows: 3, placeholder: 'e.g. Recipes, the weekly meal plan and the shopping list.' });
  desc.value = circle?.description || '';
  body.push(field('Purpose (optional)', desc, 'A sentence or two. Agents read it to decide what belongs here.'));
  if (!circle) {
    const { templates } = await api('circle-templates').catch(() => ({ templates: [] }));
    if (templates?.length) {
      const hint = h('small', { class: 'hint' });
      const pick = selectEl('template', Object.fromEntries(templates.map((t) => [t.name, t.label])), 'starter');
      pick.onchange = () => (hint.textContent = templates.find((t) => t.name === pick.value)?.description || '');
      pick.onchange();
      body.push(field('Template (optional)', pick, hint));
    }
  }
  if (!circle) body.unshift(h('div', { class: 'context-chip' }, wsAvatar(state.ws, 'xs'), h('span', { class: 'truncate' }, 'In ' + state.ws.name)));
  openModal({
    title: circle ? 'Circle settings' : 'New circle',
    size: circle ? '' : 'md',
    body,
    footer: footer('Cancel', circle ? 'Save changes' : 'Create circle'),
    onSubmit: async (data) => {
      const payload = { name: data.get('name').trim(), description: data.get('description') };
      if (circle) {
        payload.slug = data.get('slug') || circle.slug;
        for (const key of Object.keys(payload)) if (payload[key] === (circle[key] ?? '')) delete payload[key];
        if (Object.keys(payload).length) ({ circle } = await api('circles/' + enc(circle.id), 'PATCH', payload));
      } else {
        if (data.get('template')) payload.template = data.get('template');
        if (data.get('slug')) payload.slug = data.get('slug');
        const res = await api('workspaces/' + enc(state.ws.slug) + '/circles', 'POST', payload);
        state.ws.circles_count++;
        circle = res.circle;
        toast(circle.name + ' created');
      }
      await refreshMe();
      releaseModal();
      closeModal();
      if (location.hash === href('circle', circle.slug)) route();
      else go('circle', circle.slug);
    },
  });
}
