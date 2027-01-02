// Circles home and circle detail: schema lock, shared views, webhooks and members.
import { CIRCLE_ROLES, CIRCLE_ROLE_HINT, bytes, current, date, enc, isAdmin, nf, num, plural, state } from './state.js';
import {
  append, avatar, btn, cardHead, copyLinkButton, emptyState, fail, h, hue, icon, initials, mount, page, pill,
  skeleton, toast, view,
} from './dom.js';
import { closeModal, confirmModal, field, footer, input, openModal, releaseModal, selectEl } from './modal.js';
import { api, fetchWsCircles, refreshMe } from './api.js';
import { go, href, linkedCircle, route, updateHashParams } from './nav.js';
import { editCircle, moreMenu, renderSideCircles } from './chrome.js';
import { FRESH, circleChildren, freshDot, pulseList, rwLegend, trendTag } from './radar.js';
import { commitModal, crossTableSearch, exportJsonButton, filesModal, relationViewer, schemaTrashPanel } from './circle-tools.js';

/* Circles home */
let showArchivedCircles = false;
export async function viewCircles(seq) {
  const actions = [h('label', { class: 'check-inline' },
    h('input', { type: 'checkbox', checked: showArchivedCircles, onchange: (e) => {
      showArchivedCircles = e.currentTarget.checked;
      route();
    } }), 'Archived')];
  if (isAdmin()) actions.push(h('button', { type: 'button', onclick: () => editCircle() }, icon('plus'), 'New circle'));
  const head = page('Circles', { actions });
  if (!view.querySelector('.circle-grid') || !state.wsCirclesFor) mount(seq, head, skeleton(3, 'cards'));
  const circles = showArchivedCircles
    ? (await api('workspaces/' + enc(state.ws.slug) + '/circles?include_archived=true')).circles
    : await fetchWsCircles(true);
  renderSideCircles();
  head.querySelector('h1').after(h('p', { class: 'page-sub' }, circles.length ? plural(circles.length, 'circle') + ' in ' + state.ws.name : 'Shared spaces for a family, team or project'));
  if (!circles.length) {
    return mount(
      seq,
      head,
      isAdmin()
        ? emptyState('circles', 'No circles yet', 'A circle holds the tables, files and history for one topic, like a trip or a household.', h('button', { type: 'button', onclick: () => editCircle() }, icon('plus'), 'New circle'))
        : emptyState('circles', 'No circles yet', 'Ask an admin of ' + state.ws.name + ' to add you to one.'),
    );
  }
  const grid = h('ul', { class: 'circle-grid' });
  for (const c of circles) {
    const meta = h('div', { class: 'card-meta' });
    meta.append(c.role ? pill(CIRCLE_ROLES[c.role], c.role === 'owner' ? 'accent' : '') : pill('Admin access', 'outline'));
    if (c.archived_at) meta.append(pill('Archived', 'outline'));
    if (c.members_count != null) meta.append(h('span', null, plural(c.members_count, 'member')));
    grid.append(
      h(
        'li',
        null,
        h(
          'a',
          { class: 'circle-card', href: href('circle', c.slug) },
          h('div', { class: 'card-top' }, h('span', { class: 'circle-badge ' + hue(c.slug), 'aria-hidden': 'true' }, initials(c.name)), h('span', { class: 'card-title' }, h('strong', { class: 'truncate' }, c.name), h('small', { class: 'mono truncate' }, c.slug))),
          h('p', { class: 'card-desc' }, c.description || (c.role ? 'No purpose yet.' : 'Join to see this circle’s data.')),
          meta,
        ),
      ),
    );
  }
  mount(seq, head, grid);
}

/* Circle detail (keeps the original per-circle member management) */
export async function viewCircle(seq, r) {
  const back = h('a', { href: href('circles'), class: 'back' }, icon('arrow'), 'Circles');
  if (!view.querySelector('.circle-detail')) mount(seq, back, skeleton(4));
  const circles = await fetchWsCircles();
  const entry = linkedCircle(circles, r.sub)
    ?? linkedCircle((await api('workspaces/' + enc(state.ws.slug) + '/circles?include_archived=true')).circles, r.sub);
  if (!entry) return mount(seq, back, emptyState('circles', 'Circle not found', 'It may have moved or you no longer have access.', h('a', { class: 'button secondary', href: href('circles') }, 'All circles')));
  const { circle: c } = await api('circles/' + enc(entry.id));
  const manage = c.role === 'owner' || isAdmin();
  const canWrite = c.role === 'owner' || c.role === 'editor';
  const archived = !!c.archived_at;
  const copyLinkFallback = h('div', { class: 'copy-fallback header-copy-fallback', hidden: true });
  const exportErrSlot = h('div', { class: 'export-error form-error', role: 'alert', hidden: true });
  const panelSlot = h('div', { class: 'schema-trash-slot' });
  const searchSlot = h('div', { class: 'cross-search-slot' });
  const viewer = c.role
    ? relationViewer(c, {
        onOpen: (name) => updateHashParams({ t: name }),
        onClose: () => updateHashParams({ t: null }),
      })
    : null;
  const actions = [];
  if (c.role) actions.push(copyLinkButton({ cls: 'header-copy', fallbackSlot: copyLinkFallback }));
  if (manage && !archived) actions.push(h('button', { type: 'button', class: 'secondary', onclick: () => editCircle(c) }, icon('edit'), 'Settings'));
  let panelOpen = c.role && r.params?.get('panel') === 'ddl';
  const setPanel = (open) => {
    panelOpen = open;
    updateHashParams({ panel: panelOpen ? 'ddl' : null });
    renderPanel();
  };
  // Everything beyond Copy link and Settings lives in one More menu.
  const menuItem = (label, iconName, onclick, ...extra) => h('button', { type: 'button', role: 'menuitem', class: 'menu-item', onclick }, icon(iconName), h('span', null, label), extra);
  const lock = schemaLock(c, manage && !archived);
  const items = [];
  const renderPanel = () => {
    if (!c.role) return;
    if (panelOpen) {
      const stp = schemaTrashPanel(c, {
        canWrite,
        archived,
        onClose: () => {
          setPanel(false);
          more.button.focus();
        },
        onReloaded: async () => {
          await refreshMe();
          await fetchWsCircles(true).catch(() => {});
        },
      });
      panelSlot.replaceChildren(stp.panel);
    } else {
      panelSlot.replaceChildren();
    }
  };
  if (c.role) {
    const count = h('span', { class: 'count schema-trash-badge', hidden: true });
    items.push(menuItem('Schema & Trash', 'trash', () => {
      setPanel(true);
      panelSlot.querySelector('button').focus();
      panelSlot.scrollIntoView({ block: 'nearest' });
    }, count));
    api('circles/' + enc(c.id || c.slug) + '/ddl')
      .then((data) => {
        const n = Array.isArray(data?.trash) ? data.trash.length : 0;
        if (!n) return;
        count.hidden = false;
        count.textContent = nf.format(n);
        more.button.classList.add('has-trash');
        more.button.title = 'More actions · ' + plural(n, 'item') + ' in trash';
        more.button.setAttribute('aria-label', more.button.title);
      })
      .catch(() => {});
    items.push(exportJsonButton(c, { errorSlot: exportErrSlot }));
  }
  if (lock.item) items.push(lock.item);
  if (manage) {
    const label = archived ? 'Unarchive circle' : 'Archive circle';
    if (items.length) items.push(null);
    items.push(menuItem(label, 'archive', () => openModal({
      title: label,
      body: [h('p', null, archived ? 'Restore writes and show this circle in default listings.' : 'Keep this circle readable and pause writes.')],
      footer: footer('Cancel', label),
      onSubmit: async () => {
        await api('circles/' + enc(c.id) + (archived ? '/unarchive' : '/archive'), 'POST');
        await refreshMe();
        releaseModal();
        closeModal();
        route();
      },
    })));
    if (archived) items.push(menuItem('Delete permanently', 'trash', () => deleteCircleModal(c)));
  }
  const more = moreMenu('More actions', items);
  actions.push(more.root);
  const head = page(c.name, {
    eyebrow: back,
    subtitle: h('span', { class: 'meta-line' }, h('span', { class: 'mono' }, c.slug), c.archived_at ? pill('Archived', 'outline') : null, c.role ? pill(CIRCLE_ROLES[c.role], c.role === 'owner' ? 'accent' : '') : pill('Workspace admin', 'outline'), lock.badge),
    actions,
  });
  // The purpose is one or two sentences, so it reads as the page's lede rather than a card.
  head.querySelector('.page-titles').append(
    c.description
      ? h('p', { class: 'page-desc' }, c.description)
      : manage && !c.archived_at
        ? h('p', { class: 'page-desc muted' }, 'No purpose yet. ', btn('Add one', () => editCircle(c), 'link'), ' so agents know what belongs here.')
        : h('p', { class: 'page-desc muted' }, 'No purpose yet.'),
  );
  const body = h('div', { class: 'circle-detail' });
  if (c.role) body.append(copyLinkFallback, exportErrSlot, panelSlot, searchSlot);
  if (!c.role) {
    body.append(
      h(
        'div',
        { class: 'banner' },
        icon('lock'),
        h('div', null, h('strong', null, 'You manage this circle as a workspace admin.'), h('span', null, ' Join it to see its data and connect agents.')),
        archived ? null : btn('Join circle', async (e) => {
          e.currentTarget.disabled = true;
          try {
            await api('circles/' + enc(c.id) + '/members', 'POST', { email: state.user.email, role: 'owner' });
            await refreshMe();
            toast('You joined ' + c.name);
            route();
          } catch (err) {
            fail(err);
            e.currentTarget.disabled = false;
          }
        }, 'secondary sm'),
      ),
    );
  }
  if (c.role) {
    const search = crossTableSearch(c, { viewer });
    searchSlot.replaceChildren(search.node);
    renderPanel();
    body.append(circleShapeCard(c, viewer, { openOnLoad: r.params?.get('t') || null }));
  }
  const projectionsSlot = h('div', { class: 'projections-slot' });
  body.append(projectionsSlot);
  loadCircleProjections(c, projectionsSlot, seq);
  const webhooksSlot = h('div', { class: 'webhooks-slot' });
  body.append(webhooksSlot);
  loadCircleWebhooks(c, webhooksSlot, seq);
  const add = manage && !c.archived_at ? [h('button', { type: 'button', class: 'secondary sm', onclick: () => addCircleMember(c) }, icon('plus'), 'Add member')] : [];
  const membersCard = h('section', { class: 'card flush' }, cardHead('Members', { pad: true, count: c.members_count, actions: c.role ? add : [] }), skeleton(2, 'flat'));
  body.append(membersCard);
  mount(seq, head, body);
  if (!c.role) {
    membersCard.querySelector('.skeleton').replaceWith(h('p', { class: 'muted pad-block' }, 'Join the circle to see its members.'));
    return;
  }
  const path = 'circles/' + enc(c.id) + '/members';
  const { members } = await api(path);
  if (!current(seq)) return;
  const list = h('ul', { class: 'rows' });
  for (const m of members) list.append(circleMemberRow(m, path, manage && !c.archived_at, c));
  membersCard.querySelector('.skeleton').replaceWith(list);
}

// Only archived circles can be deleted. Typing the slug keeps a stray click from destroying data.
function deleteCircleModal(circle) {
  const typed = input('confirm', { required: true, maxlength: 63, class: 'mono', spellcheck: 'false', autocapitalize: 'none', autofocus: true });
  openModal({
    title: 'Delete ' + circle.name + '?',
    size: 'sm',
    body: [
      h('p', { class: 'modal-text' }, 'This permanently deletes its tables, files and history, and frees their storage. It can’t be undone.'),
      field('Type ' + circle.slug + ' to confirm', typed),
    ],
    footer: footer('Cancel', 'Delete permanently', { danger: true }),
    onSubmit: async () => {
      if (typed.value.trim() !== circle.slug) throw new Error('Type ' + circle.slug + ' to confirm.');
      await api('circles/' + enc(circle.id), 'DELETE');
      await refreshMe();
      releaseModal();
      closeModal();
      toast(circle.name + ' deleted');
      go('circles');
    },
  });
}

// Agents can add tables by default, so the header says something only when the schema is locked.
// People who manage the circle get a menu item, and the badge itself offers to unlock.
export function schemaLock(circle, canToggle) {
  const badge = h('span', { class: 'schema-lock' });
  const label = h('span');
  const save = async (open) => {
    const { circle: saved } = await api('circles/' + enc(circle.id), 'PATCH', { allow_agent_ddl: open });
    circle.allow_agent_ddl = saved.allow_agent_ddl;
    paint();
    toast(saved.allow_agent_ddl ? 'Schema unlocked. Agents can add tables.' : 'Schema locked');
  };
  const unlock = () =>
    confirmModal({
      title: 'Unlock schema?',
      text: 'Agents with write access can add and change tables in ' + circle.name + '.',
      action: 'Unlock schema',
      danger: false,
      work: () => save(true),
    });
  const item = canToggle
    ? h('button', { type: 'button', role: 'menuitem', class: 'menu-item', onclick: () => (circle.allow_agent_ddl ? save(false).catch(fail) : unlock()) }, icon('lock'), label)
    : null;
  const paint = () => {
    label.textContent = circle.allow_agent_ddl ? 'Lock schema' : 'Unlock schema';
    if (circle.allow_agent_ddl) badge.replaceChildren();
    else if (canToggle) badge.replaceChildren(h('button', { type: 'button', class: 'pill outline', title: 'Unlock schema', onclick: unlock }, icon('lock'), 'Schema locked'));
    else badge.replaceChildren(h('span', { class: 'pill outline', title: 'Agents can’t change tables here' }, icon('lock'), 'Schema locked'));
  };
  paint();
  return { badge, item };
}

function loadCircleProjections(circle, slot, seq) {
  api('circles/' + enc(circle.id) + '/projections')
    .then(({ projections }) => {
      if (!current(seq) || !slot.isConnected || !projections.length) return;
      const list = h('ul', { class: 'rows' });
      for (const proj of projections) {
        const outgoing = proj.direction === 'outgoing';
        const peer = outgoing ? proj.target_circle : proj.source_circle;
        const knownPeer = [...state.wsCircles, ...state.circles].find((c) => c.id === peer?.id);
        const peerEl = knownPeer
          ? h('a', { href: '#/' + enc(knownPeer.workspace_slug) + '/circle/' + enc(knownPeer.slug) }, peer.name)
          : h('span', null, peer?.name || 'Another circle');
        const info = h(
          'div',
          { class: 'who-text' },
          h(
            'span',
            { class: 'who-line' },
            pill(outgoing ? 'Shared to' : 'Shared from', outgoing ? 'accent' : 'outline'),
            h('span', { class: 'mono truncate', title: proj.view_name }, proj.view_name),
          ),
          h('small', null, outgoing ? 'To ' : 'From ', peerEl, ' · Shared ', date(proj.created_at)),
        );
        const row = h('li', { class: 'row' }, info);
        if (proj.can_revoke && !circle.archived_at) {
          row.append(
            btn(
              'Revoke',
              () =>
                confirmModal({
                  title: 'Revoke shared view?',
                  text: 'This drops the read-only view "' + proj.view_name + '" immediately. No source data is deleted.',
                  action: 'Revoke view',
                  danger: true,
                  work: async () => {
                    await api('projections/' + enc(proj.id), 'DELETE');
                    toast('Shared view revoked');
                    route();
                  },
                }),
              'secondary sm',
            ),
          );
        }
        list.append(row);
      }
      slot.replaceChildren(h('section', { class: 'card flush' }, cardHead('Shared views', { pad: true, count: projections.length }), list));
    })
    .catch(() => {});
}

// Agents create webhooks; people only see them and can revoke one. Shown only when the circle has any.
function loadCircleWebhooks(circle, slot, seq) {
  api('circles/' + enc(circle.id) + '/webhooks')
    .then(({ webhooks }) => {
      if (!current(seq) || !slot.isConnected || !webhooks.length) return;
      const list = h('ul', { class: 'rows' });
      for (const w of webhooks) {
        const status = w.paused ? pill('Paused: ' + w.paused, 'warn')
          : !w.enabled ? pill('Disabled', 'warn') : w.failure_count ? pill('Failing', 'warn') : null;
        const scope = w.tables_filter.length ? 'Tables ' + w.tables_filter.join(', ') : 'Every commit';
        const last = w.last_delivered_at ? ' · Last sent ' + date(w.last_delivered_at) + (w.last_error ? ' (' + w.last_error + ')' : '') : ' · Not sent yet';
        const info = h(
          'div',
          { class: 'who-text' },
          h('span', { class: 'who-line' }, h('span', { class: 'mono truncate', title: w.url }, w.url), status),
          h('small', null, scope + ' · By ' + (w.created_by_email || 'unknown') + last),
        );
        const row = h('li', { class: 'row' }, info);
        if (w.can_delete && !circle.archived_at)
          row.append(
            btn(
              'Revoke',
              () =>
                confirmModal({
                  title: 'Revoke webhook?',
                  text: 'Commits in this circle stop being sent to ' + w.url + '. No circle data is deleted.',
                  action: 'Revoke webhook',
                  danger: true,
                  work: async () => {
                    await api('circles/' + enc(circle.id) + '/webhooks/' + enc(w.id), 'DELETE');
                    toast('Webhook revoked');
                    route();
                  },
                }),
              'secondary sm',
            ),
          );
        list.append(row);
      }
      slot.replaceChildren(h('section', { class: 'card flush' }, cardHead('Webhooks', { pad: true, count: webhooks.length }), list));
    })
    .catch(() => {});
}

function circleMemberRow(m, path, manage, circle) {
  const you = m.email === state.user.email;
  const who = h('div', { class: 'who' }, avatar(m.email), h('div', { class: 'who-text' }, h('span', { class: 'who-line' }, h('span', { class: 'truncate', title: m.email }, m.email), you ? pill('You', 'outline') : null, !m.user_id ? pill('Pending', 'warn') : null), h('small', null, m.user_id ? 'Added ' + date(m.created_at) : 'Gets access on first sign-in')));
  const row = h('li', { class: 'row' }, who);
  if (!manage) {
    row.append(h('span', { class: 'role-text' }, CIRCLE_ROLES[m.role]));
    return row;
  }
  const url = path + '/' + enc(m.email);
  const sel = selectEl('role', CIRCLE_ROLES, m.role, { 'aria-label': 'Role for ' + m.email, class: 'compact' });
  sel.onchange = async () => {
    sel.disabled = true;
    try {
      await api(url, 'PATCH', { role: sel.value });
      m.role = sel.value;
      toast(m.email + ' is now ' + CIRCLE_ROLES[sel.value].toLowerCase());
    } catch (e) {
      sel.value = m.role;
      fail(e);
    } finally {
      sel.disabled = false;
    }
  };
  const remove = h('button', { type: 'button', class: 'icon-button danger-hover', 'aria-label': 'Remove ' + m.email, title: 'Remove' }, icon('trash'));
  remove.onclick = () =>
    confirmModal({
      title: 'Remove from ' + circle.name + '?',
      text: m.email + ' loses access to this circle and its agents lose it on their next request.',
      action: 'Remove',
      work: async () => {
        await api(url, 'DELETE');
        await refreshMe();
        toast(m.email + ' removed');
        route();
      },
    });
  row.classList.add('stack');
  row.append(h('div', { class: 'row-actions' }, sel, remove));
  return row;
}

function addCircleMember(circle) {
  const email = input('email', { type: 'email', required: true, maxlength: 254, placeholder: 'name@example.com', autocomplete: 'email', autofocus: true });
  const role = selectEl('role', CIRCLE_ROLES, 'editor');
  const hint = h('small', { class: 'hint' }, CIRCLE_ROLE_HINT.editor);
  role.onchange = () => (hint.textContent = CIRCLE_ROLE_HINT[role.value]);
  openModal({
    title: 'Add to ' + circle.name,
    body: [field('Email', email, 'They get access the next time they sign in, with Google or an email link.'), field('Role', role, hint), h('p', { class: 'note' }, 'They also join ' + state.ws.name + ', but see only circles they’re added to.')],
    footer: footer('Cancel', 'Add member'),
    onSubmit: async (data) => {
      await api('circles/' + enc(circle.id) + '/members', 'POST', Object.fromEntries(data));
      releaseModal();
      closeModal();
      toast(data.get('email') + ' added');
      route();
    },
  });
}

/* Circle drill-down: the same abstract shapes for one circle. */
function stat(label, value, tone = '') {
  return h('div', { class: 'stat ' + tone }, h('dt', null, label), h('dd', null, value));
}
function circleShapeCard(c, viewer, { openOnLoad } = {}) {
  const status = h('span', { class: 'card-status' });
  const card = h('section', { class: 'card flush shape-card' }, cardHead('Tables & files', { pad: true, actions: [status] }), skeleton(3, 'flat'));
  const sharedViewer = viewer || relationViewer(c);
  api('circles/' + enc(c.id) + '/summary')
    .then(({ circle: s, pulse }) => {
      if (!card.isConnected) return;
      append(status, [freshDot(s.freshness), h('span', null, FRESH[s.freshness].label), trendTag(s.trend)]);
      status.title = FRESH[s.freshness].hint;
      const overdue = s.review?.stale || 0;
      const stats = h(
        'dl',
        { class: 'stat-strip' },
        stat('Size', bytes(s.bytes)),
        stat('Rows', num(s.rows)),
        stat('Commits this week', num(s.commits_7d)),
        stat('Overdue for review', num(overdue), overdue ? 'warn' : ''),
      );
      card.querySelector('.skeleton').replaceWith(h('div', { class: 'shape-body' }, stats, s.activity ? h('div', { class: 'rw-head' }, rwLegend(s.activity)) : null, circleChildren(s, sharedViewer.toggle, () => filesModal(c)), sharedViewer.slot, h('h3', { class: 'section-label' }, 'Recent commits'), pulseList(pulse, false, (p) => commitModal(c, p.id))));
      if (openOnLoad && sharedViewer.current?.() !== openOnLoad) sharedViewer.open(openOnLoad);
    })
    .catch((e) => card.isConnected && card.querySelector('.skeleton')?.replaceWith(h('p', { class: 'muted pad-block' }, e.message)));
  return card;
}
