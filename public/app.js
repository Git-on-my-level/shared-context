const $ = (selector) => document.querySelector(selector);
const dialog = $('dialog'),
  form = $('#form'),
  notice = $('#notice');
let circles = [],
  selected,
  timer,
  submit,
  sequence = 0;
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function notify(text) {
  clearTimeout(timer);
  (dialog.open ? dialog : document.body).append(notice);
  notice.hidden = false;
  notice.textContent = text;
  timer = setTimeout(() => (notice.hidden = true), 4000);
}
async function api(path, method = 'GET', data) {
  const r = await fetch('/api/' + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (r.status === 401) {
    dialog.close();
    $('#signin').hidden = false;
    $('#account').hidden = true;
    throw Error('Sign in to continue');
  }
  const result = await r.json();
  if (!r.ok) throw Error([result.error, ...(result.fields || [])].join(' · '));
  return result;
}
function button(text, action, cls) {
  const b = el('button', text, cls);
  b.type = 'button';
  b.onclick = action;
  return b;
}
function copy(value) {
  const box = el('div', null, 'copy');
  box.append(
    el('code', value),
    button(
      'Copy',
      async () => {
        try {
          await navigator.clipboard.writeText(value);
          notify('Copied');
        } catch {
          notify('Select the text to copy it manually');
        }
      },
      'secondary',
    ),
  );
  return box;
}
function field(title, name, value = '', type = 'text', required = true) {
  const label = el('label', title);
  const input = el(type === 'textarea' ? 'textarea' : 'input');
  if (type !== 'textarea') input.type = type;
  input.name = name;
  input.required = required;
  input.maxLength = type === 'textarea' ? 4000 : type === 'email' ? 254 : 80;
  input.value = value;
  label.append(input);
  return label;
}
function select(name, options, value) {
  const node = el('select');
  node.name = name;
  for (const [key, text] of Object.entries(options)) node.add(new Option(text, key));
  node.value = value;
  return node;
}
const roles = { reader: 'Reader', editor: 'Editor', owner: 'Owner' };
function modal(title, fields, action, save, danger = false) {
  $('#title').textContent = title;
  $('#fields').replaceChildren(...fields);
  $('#submit').textContent = action;
  $('#submit').className = danger ? 'danger' : '';
  $('#cancel').hidden = !save;
  submit = save;
  if (!dialog.open) dialog.showModal();
}
$('#cancel').onclick = () => dialog.close();
dialog.onclose = () => {
  $('#fields').replaceChildren();
  submit = null;
  if (notice.parentNode === dialog) notice.hidden = true;
};
form.onsubmit = async (event) => {
  event.preventDefault();
  if (!submit) {
    dialog.close();
    return;
  }
  $('#submit').disabled = true;
  $('#cancel').disabled = true;
  try {
    const secret = await submit(new FormData(form));
    if (secret) {
      modal(
        'Copy your token',
        [
          el('p', 'Save this in your agent’s secret settings. You can only see it once.'),
          copy(secret),
        ],
        'Done',
      );
    } else dialog.close();
    await load();
  } catch (e) {
    notify(e.message);
  } finally {
    $('#submit').disabled = false;
    $('#cancel').disabled = false;
  }
};
dialog.oncancel = (e) => {
  if ($('#submit').disabled) e.preventDefault();
};
function confirmAction(title, text, action, work) {
  modal(
    title,
    [el('p', text)],
    action,
    async () => {
      await work();
    },
    true,
  );
}
function edit(circle) {
  const fields = [field('Circle name', 'name', circle?.name)];
  if (!circle) {
    const slug = field('Slug (optional)', 'slug', '', 'text', false);
    Object.assign(slug.firstElementChild, {
      placeholder: 'japan-trip',
      pattern: '[a-z][a-z0-9]*(?:-[a-z0-9]+)*',
      maxLength: 63,
    });
    fields.push(slug);
  }
  fields.push(
    field('Conventions for agents', 'description', circle?.description, 'textarea', false),
  );
  modal(
    circle ? 'Edit circle' : 'New circle',
    fields,
    circle ? 'Save changes' : 'Create circle',
    async (data) => {
      if (!data.get('slug')) data.delete('slug');
      const response = await api(
        circle ? 'circles/' + circle.slug : 'circles',
        circle ? 'PATCH' : 'POST',
        Object.fromEntries(data),
      );
      selected = response.circle.id;
    },
  );
}
$('#create').onclick = () => edit();
function invite(path) {
  const access = el('label', 'Role');
  access.append(select('role', roles, 'reader'));
  modal(
    'Invite a member',
    [
      field('Google account email', 'email', '', 'email'),
      access,
      el(
        'p',
        'Access starts when they sign in with this address. Share the site link with them directly.',
      ),
    ],
    'Invite',
    async (data) => {
      await api(path, 'POST', Object.fromEntries(data));
    },
  );
}
function memberLine(m, path, owner) {
  const row = el('div', null, 'member');
  const who = el('div', m.email);
  if (!m.user_id) who.append(el('small', 'Pending sign-in'));
  row.append(who);
  if (!owner) {
    row.append(el('small', roles[m.role]));
    return row;
  }
  const url = path + '/' + encodeURIComponent(m.email);
  const access = select('role', roles, m.role);
  access.setAttribute('aria-label', 'Role for ' + m.email);
  access.onchange = async () => {
    access.disabled = true;
    try {
      await api(url, 'PATCH', { role: access.value });
      await load();
    } catch (e) {
      access.value = m.role;
      notify(e.message);
    } finally {
      access.disabled = false;
    }
  };
  row.append(
    access,
    button(
      'Remove',
      () =>
        confirmAction(
          'Remove member?',
          m.email + ' will lose access to this circle.',
          'Remove',
          () => api(url, 'DELETE'),
        ),
      'quiet danger',
    ),
  );
  return row;
}
async function showCircle() {
  const seq = ++sequence;
  const list = $('#list'),
    detail = $('#detail');
  const active = circles.find((c) => c.id === selected) || circles[0];
  list.replaceChildren();
  detail.replaceChildren();
  if (!active) {
    detail.append(
      el('h2', 'Create your first circle'),
      el('p', 'A circle gives people and their agents a private space to work together.'),
    );
    return;
  }
  selected = active.id;
  for (const c of circles) {
    const item = button(c.name, () => {
      selected = c.id;
      showCircle().catch((e) => notify(e.message));
    });
    item.setAttribute('aria-pressed', String(c.id === selected));
    list.append(item);
  }
  const owner = active.role === 'owner';
  const path = 'circles/' + active.slug + '/members';
  const top = el('div', null, 'row');
  const title = el('div');
  title.append(el('h2', active.name), el('small', active.slug + ' · ' + roles[active.role]));
  top.append(title);
  if (owner) top.append(button('Edit', () => edit(active), 'secondary'));
  const members = el('div', null, 'row members');
  members.append(el('h3', 'Members · ' + active.members_count));
  if (owner) members.append(button('Invite member', () => invite(path), 'secondary'));
  detail.append(
    top,
    el('span', 'Agent conventions', 'eyebrow'),
    el('p', active.description || 'No conventions set.'),
    members,
  );
  const data = await api(path);
  if (seq === sequence) detail.append(...data.members.map((m) => memberLine(m, path, owner)));
}
$('#endpoint').append(...copy(location.origin + '/mcp').childNodes);
$('#mint').onclick = () => {
  if (!circles.length) {
    notify('Create a circle first');
    return;
  }
  const access = el('label', 'Access');
  access.append(select('scope', { read: 'Read only', write: 'Read and write' }, 'read'));
  const choices = el('fieldset');
  choices.append(el('legend', 'Allowed circles'));
  for (const c of circles) {
    const label = el('label', c.name + ' · ' + roles[c.role]);
    label.prepend(
      Object.assign(el('input'), {
        type: 'checkbox',
        name: 'circles',
        value: c.id,
        checked: circles.length === 1,
      }),
    );
    choices.append(label);
  }
  modal(
    'Mint token',
    [
      field('Agent label', 'label'),
      choices,
      access,
      field('Expires (optional, local time)', 'expires', '', 'datetime-local', false),
    ],
    'Mint token',
    async (data) => {
      const allowed_circle_ids = data.getAll('circles');
      if (!allowed_circle_ids.length) throw Error('Select at least one circle');
      const { token } = await api('tokens', 'POST', {
        label: data.get('label'),
        allowed_circle_ids,
        scopes: data.get('scope') === 'read' ? ['read'] : ['read', 'write'],
        expires_at: data.get('expires') ? new Date(data.get('expires')).toISOString() : null,
      });
      return token;
    },
  );
};
async function showTokens() {
  const box = $('#tokens');
  const { tokens } = await api('tokens');
  box.replaceChildren();
  for (const t of tokens.filter((t) => !t.revoked_at)) {
    const row = el('div', null, 'member'),
      label = el('div', t.label);
    const names = t.allowed_circle_ids.map(
      (id) => circles.find((c) => c.id === id)?.name || 'Access removed',
    );
    const expires = t.expires_at
      ? Date.parse(t.expires_at) < Date.now()
        ? 'Expired'
        : 'Expires ' + new Date(t.expires_at).toLocaleString()
      : 'No expiry';
    label.append(
      el(
        'small',
        t.token_prefix + '… · ' + t.scopes.join(' + ') + ' · ' + names.join(', ') + ' · ' + expires,
      ),
    );
    row.append(
      label,
      button(
        'Revoke',
        () =>
          confirmAction(
            'Revoke token?',
            t.label + ' will lose access through this token immediately.',
            'Revoke',
            () => api('tokens/' + t.id, 'DELETE'),
          ),
        'quiet danger',
      ),
    );
    box.append(row);
  }
  if (!box.childElementCount)
    box.append(
      el('p', 'For agents that use a bearer token, mint one with access to selected circles.'),
    );
}
async function load() {
  const data = await api('me');
  circles = data.circles;
  $('#email').textContent = data.user.email;
  $('#account').hidden = false;
  $('#signin').hidden = true;
  await ($('#agent').hidden ? showCircle() : showTokens());
}
for (const tab of ['circles', 'agent'])
  $('#' + tab + '-tab').onclick = () => {
    for (const section of ['circles', 'agent']) {
      $('#' + section).hidden = tab !== section;
      $('#' + section + '-tab').setAttribute('aria-pressed', String(section === tab));
    }
    load().catch((e) => notify(e.message));
  };
$('#logout').onclick = async () => {
  const result = await fetch('/auth/logout', { method: 'POST' });
  if (result.ok) location.reload();
  else notify('Could not sign out');
};
load().catch((e) => {
  if (!$('#signin').hidden) return;
  if ($('#account').hidden) $('#signin').hidden = false;
  notify(e.message);
});
