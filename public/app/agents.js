// Agents: MCP endpoint, quick start and bearer tokens.
import { CIRCLE_ROLES, current, enc, isAdmin, nf, plural, relFuture, relTime, state, timeFmt } from './state.js';
import {
  btn, cardHead, choiceField, copyButton, copyField, copyPending, emptyState, fail, h, hue, icon, mount, page,
  skeleton, toast,
} from './dom.js';
import { closeModal, confirmModal, dialog, field, footer, input, openModal, releaseModal, selectEl } from './modal.js';
import { ApiError, api } from './api.js';
import { route } from './nav.js';
import { buildPrompt, buildReconnectPrompt, workspaceHandle } from './prompts.js';

const ACCESS = { write: 'Read & write', read: 'Read only', admin: 'Admin' };
const scopesFor = (level) => (level === 'admin' ? ['read', 'write', 'admin'] : level === 'write' ? ['read', 'write'] : ['read']);
const levelOf = (s) => (s.includes('admin') ? 'admin' : s.includes('write') ? 'write' : 'read');
// The quick start is the one primary action on the Agents page: pick what the agent may touch,
// copy one prompt, paste it into the agent. The button itself confirms the copy; a single quiet
// line says when the code inside stops working. Nothing else repeats it.
export function quickStartCard() {
  const ws = state.ws;
  const circles = state.circles.filter((c) => c.workspace_slug === ws.slug && c.role).sort((a, b) => a.name.localeCompare(b.name));
  const options = { '': 'Entire workspace (includes new circles)' };
  for (const c of circles) options[c.id] = c.name + ' only';
  const scope = selectEl('prompt-scope', options, '');
  const wsAdmin = isAdmin();
  const accessOptions = wsAdmin || circles.some((c) => c.role === 'owner')
    ? { write: ACCESS.write, read: ACCESS.read, admin: ACCESS.admin }
    : { write: ACCESS.write, read: ACCESS.read };
  const access = choiceField('Permission', 'prompt-access', accessOptions, 'write');
  const chosen = () => circles.find((c) => c.id === scope.value) || null;
  const syncAdminOption = () => {
    const adminInput = access.querySelector('input[value="admin"]');
    if (!adminInput) return;
    const c = chosen();
    const ok = c ? (wsAdmin || c.role === 'owner') : wsAdmin;
    adminInput.disabled = !ok;
    if (!ok && adminInput.checked) {
      const writeInput = access.querySelector('input[value="write"]');
      if (writeInput) writeInput.checked = true;
    }
  };
  syncAdminOption();
  const handle = workspaceHandle(ws.slug, state.workspaces.map((w) => w.slug));
  const promptText = (bootstrap, circle) => buildPrompt({ origin: location.origin, workspaceName: ws.name, workspaceSlug: handle, circle, bootstrap });
  const preview = h('pre', { class: 'prompt-preview', tabindex: '0', 'aria-label': 'Setup prompt preview' });
  const render = () => (preview.textContent = promptText({ code: '<SETUP_CODE>', expires_at: null }, chosen()));
  render();
  const note = h('p', { class: 'quick-note', role: 'status', 'aria-live': 'polite' });
  const idleNote = () => {
    note.className = 'quick-note';
    note.replaceChildren('Paste it into Claude Code, Codex or any MCP agent. The code inside works once, for 10 minutes.');
  };
  idleNote();
  const fallback = h('div', { class: 'copy-fallback', hidden: true });
  // A code belongs to the selection it was minted for. Any change or new mint retires earlier replies and hides the last code.
  let generation = 0;
  let uncopy = () => {};
  const retire = () => {
    uncopy();
    fallback.hidden = true;
    fallback.replaceChildren();
    idleNote();
    return ++generation;
  };
  scope.onchange = access.onchange = () => {
    syncAdminOption();
    retire();
    render();
  };
  const promptFallback = (text) => {
    const area = h('textarea', { class: 'mono prompt-fallback', rows: 6, readOnly: true, 'aria-label': 'Setup prompt', spellcheck: 'false' });
    area.value = text;
    return area;
  };
  // Both buttons mint the same single-use code. One copies the whole prompt, the other only the code.
  const mintButton = ({ label, cls, text, done, manual, field }) => {
    const idle = [icon('copy'), h('span', null, label)];
    const b = h('button', { type: 'button', class: cls }, idle);
    b.onclick = async () => {
      const mine = retire();
      // Read the selection once. The request and the prompt both use this snapshot.
      const circle = chosen();
      const level = access.querySelector('input:checked').value;
      const scopes = level === 'admin' ? ['read', 'write', 'admin'] : level === 'write' ? ['read', 'write'] : ['read'];
      const controls = [scope, access, ...buttons];
      controls.forEach((x) => (x.disabled = true));
      b.setAttribute('aria-busy', 'true');
      // A whole-workspace grant has no circle list, so it also reaches circles created later.
      const pending = api('bootstrap-tokens', 'POST', {
        label: 'Quick start · ' + (circle?.name || ws.name),
        scopes,
        allowed_circle_ids: circle ? [circle.id] : [],
        workspace_id: circle ? null : ws.id,
        expires_at: null,
      }).then((minted) => ({ minted, text: text(minted, circle) }));
      const fresh = pending.then((r) => {
        if (mine !== generation) throw new Error('Selection changed');
        return r.text;
      });
      fresh.catch(() => {});
      const copied = await copyPending(fresh);
      let result;
      try {
        result = await pending;
      } catch (e) {
        fail(e);
        return;
      } finally {
        controls.forEach((x) => (x.disabled = false));
        b.removeAttribute('aria-busy');
      }
      if (mine !== generation) return;
      const until = timeFmt.format(new Date(result.minted.expires_at));
      note.className = 'quick-note done';
      if (!copied) {
        note.replaceChildren(icon('alert'), h('span', null, manual(until)));
        fallback.replaceChildren(field(result.text));
        fallback.hidden = false;
        const box = fallback.querySelector('input, textarea');
        box.focus();
        // On touch the Cut/Copy/Paste bar would cover the controls, so only select with a mouse.
        if (matchMedia('(pointer: fine)').matches) box.select();
        return;
      }
      b.classList.add('copied');
      b.replaceChildren(icon('check'), h('span', null, 'Copied'));
      note.replaceChildren(icon('check'), h('span', null, done(until)));
      const timer = setTimeout(() => uncopy(), 4000);
      uncopy = () => {
        clearTimeout(timer);
        b.classList.remove('copied');
        b.replaceChildren(...idle);
        uncopy = () => {};
      };
    };
    return b;
  };
  const buttons = [
    mintButton({
      label: 'Copy setup prompt',
      cls: 'prompt-copy',
      text: (minted, circle) => promptText({ code: minted.bootstrap_token, expires_at: minted.expires_at }, circle),
      done: (until) => 'Copied. Paste it into your agent before ' + until + '.',
      manual: (until) => 'Copy the prompt below and paste it before ' + until + '.',
      field: promptFallback,
    }),
    mintButton({
      label: 'Copy setup code',
      cls: 'secondary prompt-copy',
      text: (minted) => minted.bootstrap_token,
      done: () => 'Copied setup code · valid 10 min',
      manual: (until) => 'Copy the setup code below and use it before ' + until + '.',
      field: (code) => copyField(code, 'Setup code'),
    }),
  ];
  const disclosure = h('details', { class: 'disclosure' }, h('summary', null, 'View prompt'), preview);
  return h(
    'section',
    { class: 'card quick-start' },
    cardHead('Connect an agent', { sub: 'One prompt lets your agent choose how to connect and learn the workspace rules.' }),
    h('div', { class: 'quick-row' }, field('Access to', scope), access, h('div', { class: 'quick-action' }, buttons)),
    note,
    fallback,
    disclosure,
  );
}

// Two kinds of agent connect in two different ways. Say which is which before anything else.
function connectGuide() {
  const line = (who, ...how) => h('li', null, h('strong', null, who), h('span', null, how));
  return h('ul', { class: 'card connect-guide', 'aria-label': 'How to connect' },
    line('Claude.ai or ChatGPT', 'In Settings → Connectors, add ', h('code', null, location.origin + '/mcp'), ' and sign in.'),
    line('Claude Code, Codex, Cursor or a terminal', 'Copy the setup prompt below and paste it into your agent.'));
}

export async function viewAgents(seq) {
  const head = page('Agents', { subtitle: 'AI tools that read and write in ' + state.ws.name });
  const newBtn = h('button', { type: 'button', class: 'secondary sm', onclick: () => mintToken() }, icon('plus'), 'New token');
  const tokensCard = h('section', { class: 'card flush' }, cardHead('Tokens', { pad: true, actions: [newBtn] }), skeleton(3, 'flat'));
  const endpoint = h(
    'section',
    { class: 'card' },
    cardHead('MCP endpoint', { sub: 'Use native MCP OAuth or a host-managed connector for access across sessions' }),
    copyField(location.origin + '/mcp', 'MCP endpoint URL'),
  );
  mount(seq, head, connectGuide(), quickStartCard(), tokensCard, endpoint);
  const { tokens } = await api('workspaces/' + enc(state.ws.slug) + '/tokens');
  if (!current(seq)) return;
  const live = tokens.filter((t) => !t.revoked_at);
  const list = h('ul', { class: 'rows' });
  for (const t of live) list.append(tokenRow(t));
  tokensCard
    .querySelector('.skeleton')
    .replaceWith(live.length ? list : emptyState('plug', 'No agents connected yet', 'Copy a setup prompt above. Each agent you connect shows up here.'));
  tokensCard.querySelector('.card-head h2').after(h('span', { class: 'count' }, nf.format(live.length)));
}
// What a token can reach, in this workspace's terms.
export function tokenScope(t) {
  if (t.workspace_id) return 'Entire workspace (includes new circles)';
  const here = [];
  let elsewhere = 0;
  for (const id of t.allowed_circle_ids) {
    const c = state.circles.find((x) => x.id === id) || state.wsCircles.find((x) => x.id === id);
    if (c && (c.workspace_slug || state.ws.slug) === state.ws.slug) here.push(c.name);
    else elsewhere++;
  }
  if (!here.length) return elsewhere ? 'Only ' + plural(elsewhere, 'circle') + ' (not new circles)' : 'No circles';
  const shown = here.length <= 2 ? here.join(', ') : here[0] + ' and ' + (here.length - 1) + ' more';
  return 'Only ' + shown + (elsewhere ? ' +' + elsewhere + ' elsewhere' : '') + ' (not new circles)';
}
function tokenRow(t) {
  const expired = t.expires_at && Date.parse(t.expires_at) < Date.now();
  const meta = [tokenScope(t), ACCESS[levelOf(t.scopes)]];
  meta.push(t.last_used_at ? 'Used ' + relTime(t.last_used_at) : 'Not used yet');
  const seen = [t.last_host && 'on ' + t.last_host, t.last_client && 'via ' + t.last_client].filter(Boolean).join(' ');
  if (seen) meta.push(seen);
  if (t.expires_at) meta.push(expired ? 'Expired' : 'Expires ' + relFuture(t.expires_at));
  const row = h(
    'li',
    { class: 'row stack token-row' + (expired ? ' dim' : '') },
    h(
      'div',
      { class: 'who' },
      h('span', { class: 'avatar icon-avatar', 'aria-hidden': 'true' }, icon('plug')),
      h('div', { class: 'who-text' }, h('span', { class: 'who-line' }, h('span', { class: 'truncate', title: t.label }, t.label)), h('small', { class: 'truncate-2' }, meta.join(' · '), ' · ', h('code', { class: 'prefix', title: 'Token prefix' }, t.token_prefix + '…'))),
    ),
  );
  const revoke = btn('Revoke', () =>
    confirmModal({
      title: 'Revoke ' + t.label + '?',
      text: 'The agent loses access right away. This can’t be undone.',
      action: 'Revoke',
      work: async () => {
        await api('tokens/' + enc(t.id), 'DELETE');
        toast('Token revoked');
        route();
      },
    }), 'secondary sm');
  revoke.setAttribute('aria-label', 'Revoke token ' + t.label);
  const rename = btn('Rename', () => renameToken(t), 'secondary sm');
  rename.setAttribute('aria-label', 'Rename token ' + t.label);
  const rotate = btn('Rotate', () => rotateToken(t), 'secondary sm');
  rotate.setAttribute('aria-label', 'Rotate token ' + t.label);
  const access = btn('Edit access', () => editAccess(t), 'secondary sm');
  access.setAttribute('aria-label', 'Edit access for token ' + t.label);
  row.append(h('div', { class: 'row-actions' }, access, rename, expired ? null : rotate, revoke));
  return row;
}
// Rename in a modal, like Rename workspace: a real form with Cancel and Save inside it, a 16px field so
// iOS never zooms, and no pre-selected text (that pops the Cut/Copy/Paste bar over the buttons).
function renameToken(t) {
  const label = input('label', { required: true, maxlength: 120, value: t.label, autofocus: true, autocomplete: 'off' });
  openModal({
    title: 'Rename agent',
    size: 'sm',
    body: field('Name', label),
    footer: footer('Cancel', 'Save'),
    onSubmit: async (data) => {
      const next = data.get('label').trim();
      if (next && next !== t.label) {
        await api('tokens/' + enc(t.id), 'PATCH', { label: next });
        toast('Renamed to ' + next);
        route();
      }
      releaseModal();
      closeModal();
    },
  });
}
// Rotate: give an agent that lost its token a new one without losing its name, access or history. The
// reconnect prompt carries a single-use code that replaces the old secret on exchange.
function rotateToken(t) {
  const ws = state.ws;
  openModal({
    title: 'Rotate ' + t.label + '?',
    size: 'sm',
    body: [
      h('p', { class: 'modal-text' }, 'The current secret works until the agent exchanges the reconnect code. To disable a leaked secret immediately, revoke the token and connect again.'),
      h('p', { class: 'modal-text' }, 'Its name, access and expiry stay the same.'),
    ],
    footer: footer('Cancel', 'Rotate token', { danger: true }),
    onSubmit: async () => {
      const rotated = await api('tokens/' + enc(t.id) + '/rotate', 'POST', {});
      releaseModal();
      // The code lives only in this closure and the modal DOM; both are dropped on close.
      let code = rotated.bootstrap_token;
      const promptText = () =>
        code ? buildReconnectPrompt({ origin: location.origin, workspaceName: ws.name, workspaceSlug: workspaceHandle(ws.slug, state.workspaces.map((w) => w.slug)), bootstrap: { code, expires_at: rotated.expires_at } }) : '';
      const fallback = h('textarea', { class: 'mono prompt-fallback', rows: 6, readOnly: true, hidden: true, 'aria-label': 'Reconnect prompt', spellcheck: 'false' });
      const [copyBtn, live] = copyButton('Copy reconnect prompt', promptText, {
        primary: true,
        announce: 'Reconnect prompt copied to clipboard',
        onFail: () => {
          fallback.value = promptText();
          fallback.hidden = false;
          fallback.focus();
          fallback.select();
        },
      });
      openModal({
        title: 'New token for ' + t.label,
        size: 'md',
        body: [
          h('p', { class: 'modal-text' }, 'Paste this prompt into the agent before ' + timeFmt.format(new Date(rotated.expires_at)) + '. It works once.'),
          h('div', { class: 'token-prompt' }, copyBtn, live, fallback),
        ],
        footer: [h('button', { type: 'submit' }, 'Done')],
        onSubmit: async () => {
          releaseModal();
          closeModal();
        },
        onClose: () => {
          code = null;
          route();
        },
      });
      dialog.querySelector('.copy-btn').focus();
    },
  });
}
// Change what a token can reach or do without minting a new secret: the agent keeps its file.
function syncGrantAdmin(perm, kind, picker, circles) {
  const adminInput = perm.querySelector('input[value="admin"]');
  if (!adminInput) return;
  const whole = kind.querySelector('input:checked')?.value === 'workspace';
  let ok = false;
  if (whole) ok = isAdmin();
  else {
    const selected = [...picker.querySelectorAll('input[name="circles"]:checked')].map((x) => x.value);
    const byId = new Map(circles.map((c) => [c.id, c]));
    ok = selected.length > 0 && selected.every((id) => isAdmin() || byId.get(id)?.role === 'owner');
  }
  adminInput.disabled = !ok;
  if (!ok && adminInput.checked) {
    const fallback = perm.querySelector('input[value="write"]');
    if (fallback) fallback.checked = true;
  }
}

function editAccess(t) {
  const { circles, kind, picker, sync, grant } = grantFields(t);
  const canAdmin = isAdmin() || circles.some((c) => c.role === 'owner') || t.scopes.includes('admin');
  const scopeOptions = canAdmin
    ? { read: 'Read only', write: 'Read & write', admin: 'Admin' }
    : { read: 'Read only', write: 'Read & write' };
  const perm = choiceField('Permission', 'scope', scopeOptions, levelOf(t.scopes));
  if (canAdmin) perm.append(h('small', { class: 'hint' }, 'Admin agents can mint read/write setup codes, manage DDL locks, archive circles, and decide proposals.'));
  const syncAll = () => {
    sync();
    syncGrantAdmin(perm, kind, picker, circles);
  };
  kind.onchange = syncAll;
  picker.onchange = syncAll;
  openModal({
    title: 'Edit access for ' + t.label,
    size: 'md',
    body: [
      h('p', { class: 'modal-text' }, 'The token and its expiry stay the same. The change applies to the agent’s next request.'),
      kind,
      picker,
      perm,
    ],
    footer: footer('Cancel', 'Save access'),
    onSubmit: async (data) => {
      await api('tokens/' + enc(t.id), 'PATCH', {
        ...grant(data).body,
        scopes: scopesFor(data.get('scope')),
      });
      releaseModal();
      closeModal();
      toast('Access updated');
      route();
    },
  });
  syncAll();
}

// Manual tokens for agents that take a bearer token by hand. Same grant model as the quick start:
// the whole workspace, or a hand-picked set of its circles.
// The reach controls shared by New token and Edit access: the whole workspace, or hand-picked circles.
function grantFields(preset) {
  const ws = state.ws;
  const circles = state.circles.filter((c) => c.workspace_slug === ws.slug && c.role).sort((a, b) => a.name.localeCompare(b.name));
  const kind = choiceField('Access to', 'kind', { workspace: 'Entire workspace', circles: 'Specific circles' }, preset && !preset.workspace_id ? 'circles' : 'workspace');
  const hint = h('small', { class: 'hint', id: 'token-workspace-scope-hint' }, 'Entire workspace covers every circle you can access here, including circles created later. Specific circles never include new ones.');
  kind.querySelector('input[value="workspace"]').setAttribute('aria-describedby', hint.id);
  kind.append(hint);
  const list = h('div', { class: 'check-list' });
  for (const c of circles) {
    const id = 'tc-' + c.id;
    const box = h('input', { type: 'checkbox', name: 'circles', value: c.id, id });
    if (preset && preset.allowed_circle_ids.includes(c.id)) box.checked = true;
    list.append(h('div', { class: 'check' }, box, h('label', { for: id }, h('span', { class: 'dot ' + hue(c.slug), 'aria-hidden': 'true' }), h('span', { class: 'truncate' }, c.name), h('small', null, CIRCLE_ROLES[c.role]))));
  }
  const picker = circles.length ? h('fieldset', { class: 'field group' }, h('legend', { class: 'sr-only' }, 'Circles'), list) : h('p', { class: 'note' }, 'You are not in any circle here yet.');
  const sync = () => (picker.hidden = kind.querySelector('input:checked').value !== 'circles');
  kind.onchange = sync;
  // Reads the form back into the grant the API takes: whole workspace or the checked circles.
  const grant = (data) => {
    const whole = data.get('kind') === 'workspace';
    const allowed = whole ? [] : data.getAll('circles');
    if (!whole && !allowed.length) throw new ApiError(400, 'Pick at least one circle');
    return { whole, allowed, body: { allowed_circle_ids: allowed, workspace_id: whole ? ws.id : null } };
  };
  return { circles, kind, picker, sync, grant };
}

function mintToken() {
  const { circles, kind, picker, sync, grant: readGrant } = grantFields(null);
  const expires = selectEl('expires', { '': 'Never', 7: 'In 7 days', 30: 'In 30 days', 90: 'In 90 days' }, '');
  const scopeOptions = isAdmin() || circles.some((c) => c.role === 'owner')
    ? { read: 'Read only', write: 'Read & write', admin: 'Admin' }
    : { read: 'Read only', write: 'Read & write' };
  const perm = choiceField('Permission', 'scope', scopeOptions, 'read');
  const syncAll = () => {
    sync();
    syncGrantAdmin(perm, kind, picker, circles);
  };
  kind.onchange = syncAll;
  picker.onchange = syncAll;
  openModal({
    title: 'New token',
    size: 'md',
    body: [
      field('Name', input('label', { required: true, maxlength: 80, placeholder: 'Claude on my laptop', autofocus: true })),
      kind,
      picker,
      h('div', { class: 'grid-2 stack' }, perm, field('Expires', expires)),
    ],
    footer: footer('Cancel', 'Create token'),
    onSubmit: async (data) => {
      const { body: reach } = readGrant(data);
      const days = Number(data.get('expires')) || 0;
      const { token } = await api('tokens', 'POST', {
        label: data.get('label').trim(),
        ...reach,
        scopes: scopesFor(data.get('scope')),
        expires_at: days ? new Date(Date.now() + days * 86400000).toISOString() : null,
      });
      releaseModal();
      openModal({
        title: 'Token created',
        size: 'md',
        body: [
          h('p', { class: 'modal-text' }, 'Copy it now. You won’t be able to see it again.'),
          copyField(token, 'Token secret', { primary: true }),
        ],
        footer: [h('button', { type: 'submit' }, 'Done')],
        onSubmit: async () => {
          releaseModal();
          closeModal();
        },
        onClose: route,
      });
      dialog.querySelector('.copy-btn').focus();
    },
  });
  syncAll();
}
