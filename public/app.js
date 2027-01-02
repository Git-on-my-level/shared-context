// Shared Context control plane. Vanilla ES module, no build step, strict-CSP safe:
// every node is created through h()/svg() and all user text goes through textContent.

const $ = (selector, root = document) => root.querySelector(selector);
const SVGNS = 'http://www.w3.org/2000/svg';
const STORE_WS = 'ctx.workspace';
const STORE_JOIN = 'ctx.joining';

const WS_ROLES = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const WS_ROLE_HINT = {
  owner: 'Full control, including ownership',
  admin: 'Manages circles, people and invites',
  member: 'Works in the circles they are added to',
};
const CIRCLE_ROLES = { owner: 'Owner', editor: 'Editor', reader: 'Reader' };
const CIRCLE_ROLE_HINT = {
  owner: 'Manages members and settings',
  editor: 'Reads and commits changes',
  reader: 'Reads data and history',
};
const INVITE_STATES = { active: 'Active', expired: 'Expired', revoked: 'Revoked', used_up: 'Used up' };

const state = {
  user: null,
  circles: [], // every circle visible to the user (from /api/me)
  workspaces: [],
  ws: null,
  wsCircles: [],
  wsCirclesFor: null,
};
let renderSeq = 0;

/* ---------- DOM helpers ---------- */

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) setProps(node, props);
  append(node, children);
  return node;
}
function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, String(v));
  append(node, children);
  return node;
}
function setProps(node, props) {
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node[key] = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (['value', 'checked', 'disabled', 'hidden', 'required', 'selected', 'readOnly', 'open'].includes(key))
      node[key] = value;
    else if (key === 'style') throw Error('Inline styles are blocked by CSP');
    else node.setAttribute(key, value === true ? '' : String(value));
  }
}
function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}
function icon(name, cls = 'ic') {
  const paths = {
    plus: 'M8 3.5v9M3.5 8h9',
    archive: 'M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9h3',
    check: 'm3.5 8.5 3 3 6-7',
    copy: 'M5.5 5.5V3.5h7v7h-2M3.5 5.5h7v7h-7z',
    link: 'M7 9a2.5 2.5 0 0 0 3.5 0l2-2A2.5 2.5 0 0 0 9 3.5l-.7.7M9 7a2.5 2.5 0 0 0-3.5 0l-2 2A2.5 2.5 0 0 0 7 12.5l.7-.7',
    mail: 'M2.5 4.5h11v7h-11zM2.5 4.5 8 9l5.5-4.5',
    trash: 'M3.5 4.5h9M6.5 4.5V3h3v1.5M4.5 4.5l.5 8h6l.5-8',
    x: 'm4.5 4.5 7 7M11.5 4.5l-7 7',
    circles: 'M6 8.5a3 3 0 1 0 0-.01M10 8.5a3 3 0 1 0 0-.01',
    users: 'M6 7.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM2.5 12.5c0-2 1.6-3.3 3.5-3.3s3.5 1.3 3.5 3.3M10.5 7.3a1.8 1.8 0 1 0 0-3.6M11.2 9.3c1.4.3 2.3 1.4 2.3 3.2',
    chart: 'M3 12.5h10M4.5 10.5v-3M7 10.5v-6M9.5 10.5v-4M12 10.5v-7',
    plug: 'M6 2.5v3M10 2.5v3M4.5 5.5h7v2a3.5 3.5 0 0 1-7 0zM8 11v2.5',
    arrow: 'M9.5 4 5.5 8l4 4',
    search: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5l3 3',
    clock: 'M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8 5v3l2 1.5',
    lock: 'M4.5 7.5h7v6h-7zM5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2',
    share: 'M8 2.5v8M5 5.5l3-3 3 3M3.5 9v4.5h9V9',
    edit: 'M3.5 12.5h2l7-7-2-2-7 7zM9.5 4.5l2 2',
    alert: 'M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1',
    grid: 'M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z',
    more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
    radar: 'M2.5 2.5h11v11h-11zM2.5 8.5h6v5M8.5 2.5v11M8.5 6h5',
  };
  return svg('svg', { class: cls, viewBox: '0 0 16 16', 'aria-hidden': 'true' }, svg('path', { d: paths[name] }));
}
function btn(text, onclick, cls = '', extra = {}) {
  return h('button', { type: 'button', class: cls, onclick, ...extra }, text);
}
function initials(text) {
  const base = String(text || '?').split('@')[0].replace(/[^\p{L}\p{N} ._-]/gu, '');
  const parts = base.split(/[ ._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}
function hue(text) {
  let n = 0;
  for (const ch of String(text)) n = (n * 31 + ch.codePointAt(0)) >>> 0;
  return 'tone-' + (n % 6);
}
function avatar(text, cls = '') {
  return h('span', { class: 'avatar ' + hue(text) + ' ' + cls, 'aria-hidden': 'true' }, initials(text));
}
// Colored by slug, which never changes, so a rename keeps the color and same-named workspaces differ.
function wsAvatar(ws, cls = '') {
  return h('span', { class: 'ws-avatar ' + cls + ' ' + hue(ws.slug), 'aria-hidden': 'true' }, initials(ws.name));
}
function wsLine(ws) {
  return (ws.owner_name === null ? 'Yours' : 'Shared by ' + ws.owner_name) + ' · ' + plural(ws.circles_count, 'circle');
}
function pill(text, tone = '') {
  return h('span', { class: 'pill ' + tone }, text);
}

/* ---------- formatting ---------- */

const nf = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
function num(n) {
  n = Number(n) || 0;
  return n >= 100000 ? compact.format(n) : nf.format(n);
}
function bytes(n) {
  n = Number(n) || 0;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (i === 0 ? String(Math.round(n)) : n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)) + ' ' + units[i];
}
// Plan limits are round numbers, so "2.00 GiB" reads better as "2 GiB".
function limitBytes(n) {
  return bytes(n).replace(/\.0+ /, ' ');
}
const dateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
function date(value) {
  return value ? dateFmt.format(new Date(value)) : '';
}
function relDay(day) {
  if (!day) return '—';
  const today = new Date().toISOString().slice(0, 10);
  const diff = Math.round((Date.parse(today) - Date.parse(day)) / 86400000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 30) return diff + ' days ago';
  return date(day);
}
function relFuture(value) {
  const ms = Date.parse(value) - Date.now();
  if (ms <= 0) return 'expired';
  const days = Math.round(ms / 86400000);
  if (days >= 1) return 'in ' + days + (days === 1 ? ' day' : ' days');
  const hours = Math.max(1, Math.round(ms / 3600000));
  return 'in ' + hours + (hours === 1 ? ' hour' : ' hours');
}
function plural(n, one, many = one + 's') {
  return nf.format(n) + ' ' + (n === 1 ? one : many);
}

/* ---------- API ---------- */

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const FRIENDLY = {
  'Keep at least one signed-in owner': 'Make someone else a signed-in owner first.',
  'Only owners can grant ownership': 'Only owners can make someone an owner.',
  'Only owners can manage ownership': 'Only owners can change an owner.',
  'Workspace owner or admin required': 'Owners and admins only.',
  'Circle owner or workspace admin required': 'Circle owners and workspace admins only.',
  'Already exists': 'That name or URL is taken.',
  'Invite is for a different account': 'This invite is for a different Google account.',
};
async function api(path, method = 'GET', data, { quiet401 = false } = {}) {
  let r;
  try {
    r = await fetch('/api/' + path, {
      method,
      headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'Network error. Check your connection.');
  }
  let body = {};
  try {
    body = await r.json();
  } catch {
    // Non-JSON error bodies fall through to the generic message.
  }
  if (r.status === 401 && !quiet401) {
    showSignin();
    throw new ApiError(401, 'Sign in to continue');
  }
  if (!r.ok) {
    let message = body.error || 'Something went wrong (' + r.status + ')';
    if (message === 'Invalid input' && body.fields?.length) message = 'Check ' + body.fields.join(', ');
    throw new ApiError(r.status, FRIENDLY[message] || message);
  }
  return body;
}
const enc = encodeURIComponent;

/* ---------- toast ---------- */

const toastEl = $('#toast');
let toastTimer;
function toast(text, tone = '') {
  clearTimeout(toastTimer);
  const dialog = $('#modal');
  (dialog.open ? dialog : document.body).append(toastEl);
  toastEl.className = 'toast ' + tone;
  toastEl.replaceChildren(tone === 'error' ? icon('alert') : icon('check'), h('span', null, text));
  toastEl.hidden = false;
  toastTimer = setTimeout(() => (toastEl.hidden = true), tone === 'error' ? 6000 : 3200);
}
function fail(e) {
  if (e?.status === 401) return;
  console.warn(e);
  toast(e?.message || 'Something went wrong', 'error');
}

/* ---------- clipboard ---------- */

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
function copyField(value, label, { primary = false, onCopied } = {}) {
  const input = h('input', { class: 'mono', value, readOnly: true, 'aria-label': label, spellcheck: 'false' });
  // A tap on iOS would pop the Cut/Copy/Paste bar over the Copy button, so only select on focus with a mouse.
  input.onfocus = () => matchMedia('(pointer: fine)').matches && input.select();
  const text = h('span', null, 'Copy');
  const b = h('button', { type: 'button', class: primary ? 'copy-btn' : 'secondary copy-btn' }, icon('copy'), text);
  b.onclick = async () => {
    const ok = await copyText(value);
    if (!ok) {
      input.focus();
      input.select();
      toast('Press Ctrl+C or ⌘C to copy', 'error');
      return;
    }
    b.replaceChildren(icon('check'), h('span', null, 'Copied'));
    b.classList.add('copied');
    onCopied?.();
    setTimeout(() => {
      b.replaceChildren(icon('copy'), h('span', null, 'Copy'));
      b.classList.remove('copied');
    }, 2200);
  };
  return h('div', { class: 'copy-field' }, input, b);
}
// A copy button with the same Copied confirmation as copyField, plus a polite live announcement.
// getValue is read on click so callers can change what gets copied.
function copyButton(label, getValue, { primary = false, cls = '', announce = 'Copied to clipboard', onFail } = {}) {
  const b = h('button', { type: 'button', class: [primary ? '' : 'secondary', 'copy-btn', cls].filter(Boolean).join(' ') });
  const live = h('span', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
  const idle = () => b.replaceChildren(icon('copy'), h('span', null, label));
  idle();
  let timer;
  b.onclick = async () => {
    const ok = await copyText(getValue());
    if (!ok) {
      onFail?.();
      toast('Press Ctrl+C or ⌘C to copy', 'error');
      return;
    }
    clearTimeout(timer);
    b.replaceChildren(icon('check'), h('span', null, 'Copied'));
    b.classList.add('copied');
    live.textContent = announce;
    timer = setTimeout(() => {
      idle();
      b.classList.remove('copied');
      live.textContent = '';
    }, 2200);
  };
  return [b, live];
}

/* ---------- shareable links, export, cross-table search, schema & trash ---------- */

// A compact "Copy link" button that copies location.href. On a clipboard-blocked environment the
// caller's fallbackSlot is filled with a selectable copy field; the live region announces either
// outcome to assistive tech.
function copyLinkButton({ cls = 'sm', label = 'Copy link', fallbackSlot } = {}) {
  const live = h('span', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
  const b = h(
    'button',
    { type: 'button', class: 'secondary copy-link-btn ' + cls },
    icon('link'),
    h('span', null, label),
    live,
  );
  let timer;
  b.onclick = async () => {
    const value = location.href;
    const ok = await copyText(value);
    clearTimeout(timer);
    if (!ok) {
      if (fallbackSlot) {
        fallbackSlot.replaceChildren(copyField(value, 'Shareable link'));
        fallbackSlot.hidden = false;
        const input = fallbackSlot.querySelector('input');
        if (input) {
          input.focus();
          if (matchMedia('(pointer: fine)').matches) input.select();
        }
      }
      live.textContent = 'Press Ctrl+C or ⌘C to copy the link';
      return;
    }
    if (fallbackSlot) {
      fallbackSlot.hidden = true;
      fallbackSlot.replaceChildren();
    }
    b.replaceChildren(icon('check'), h('span', null, 'Copied'), live);
    b.classList.add('copied');
    live.textContent = 'Link copied to clipboard';
    timer = setTimeout(() => {
      b.replaceChildren(icon('link'), h('span', null, label), live);
      b.classList.remove('copied');
      live.textContent = '';
    }, 2200);
  };
  return b;
}
// Strip filename from a Content-Disposition response header. Accepts filename*= (RFC 5987) and
// the plain filename= form; returns null when neither is present.
function parseAttachmentFilename(disposition) {
  if (!disposition) return null;
  const starred = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition);
  if (starred) {
    const raw = starred[1].trim().replace(/^"|"$/g, '');
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  const simple = /filename="?([^";]+)"?/i.exec(disposition);
  return simple ? simple[1].trim() : null;
}
// Menu item that downloads the current circle as a JSON attachment. Uses the authenticated fetch so redirects to
// sign-in do not navigate the app away: on an error the message goes to the caller's errorSlot or
// a toast, and the button re-enables.
function exportJsonButton(circle, { errorSlot, fetchImpl = fetch, createObjectUrl, revokeObjectUrl } = {}) {
  const b = h('button', { type: 'button', role: 'menuitem', class: 'menu-item export-json-btn' }, icon('share'), h('span', null, 'Export JSON'));
  const make = createObjectUrl || ((blob) => URL.createObjectURL(blob));
  const revoke = revokeObjectUrl || ((url) => URL.revokeObjectURL(url));
  b.onclick = async () => {
    if (b.disabled) return;
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    if (errorSlot) {
      errorSlot.hidden = true;
      errorSlot.replaceChildren();
    }
    let objectUrl = null;
    try {
      const response = await fetchImpl('/api/circles/' + enc(circle.id || circle.slug) + '/export', {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new ApiError(response.status, 'Export failed (' + response.status + ')');
      const disposition = response.headers?.get?.('content-disposition') || '';
      const filename = parseAttachmentFilename(disposition) || ((state.ws?.slug || 'workspace') + '-' + circle.slug + '.json');
      const blob = await response.blob();
      objectUrl = make(blob);
      const anchor = h('a', { href: objectUrl, download: filename, rel: 'noopener' });
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      toast('Downloaded ' + filename);
    } catch (e) {
      const message = e?.message || 'Could not export this circle';
      if (errorSlot) {
        errorSlot.replaceChildren(icon('alert'), h('span', null, message));
        errorSlot.hidden = false;
      } else {
        toast(message, 'error');
      }
    } finally {
      b.disabled = false;
      b.removeAttribute('aria-busy');
      if (objectUrl) setTimeout(() => revoke(objectUrl), 0);
    }
  };
  return b;
}
// Schema & trash panel for a circle: lists restorable trash items (table/column drops kept for
// 30 days) and recent DDL commits. The 1-click Restore button appears only for owners/editors on
// an unarchived circle; a successful restore refreshes the panel and notifies the parent view.
function schemaTrashPanel(circle, { canWrite, archived = false, onReloaded, onClose, api: apiFn = api, preloaded = null } = {}) {
  const body = h('div', { class: 'schema-trash-body' }, skeleton(3, 'flat'));
  const panel = h('section', { class: 'card flush schema-trash' },
    cardHead('Schema & trash', { pad: true, sub: 'Recent schema changes and items you can restore within 30 days.', actions: onClose ? [h('button', { type: 'button', class: 'icon-button sm', 'aria-label': 'Close Schema & Trash', onclick: onClose }, icon('x'))] : null }),
    body,
  );
  async function load(preloadedPromise) {
    body.setAttribute('aria-busy', 'true');
    try {
      const data = await (preloadedPromise || apiFn('circles/' + enc(circle.id || circle.slug) + '/ddl'));
      renderSchemaTrash(body, data, circle, { canWrite, archived, reload: () => load(null), onReloaded, api: apiFn });
    } catch (e) {
      body.replaceChildren(h('p', { class: 'muted pad-block' }, (e?.message || 'Could not load schema & trash.') + ' ', btn('Try again', () => load(null), 'link')));
    } finally {
      body.removeAttribute('aria-busy');
    }
  }
  load(preloaded);
  return { panel, reload: () => load(null) };
}
function renderSchemaTrash(body, data, circle, { canWrite, archived, reload, onReloaded, api: apiFn }) {
  const trash = Array.isArray(data?.trash) ? data.trash : [];
  const commits = Array.isArray(data?.ddl_commits) ? data.ddl_commits : [];
  const trashHeading = h('h3', { class: 'schema-trash-heading' }, h('span', null, 'Restorable'));
  if (trash.length) trashHeading.append(' ', h('span', { class: 'count' }, nf.format(trash.length)));
  const trashSection = h('section', { class: 'schema-trash-section' }, trashHeading);
  if (!trash.length) {
    trashSection.append(h('p', { class: 'muted' }, 'Nothing to restore. Dropped tables and columns appear here for 30 days.'));
  } else {
    const list = h('ul', { class: 'rows' });
    for (const item of trash) list.append(trashRow(item, circle, { canWrite, archived, reload, onReloaded, api: apiFn }));
    trashSection.append(list);
  }
  const ddlHeading = h('h3', { class: 'schema-trash-heading' }, h('span', null, 'Recent schema changes'));
  if (commits.length) ddlHeading.append(' ', h('span', { class: 'count' }, nf.format(commits.length)));
  const ddlSection = h('section', { class: 'schema-trash-section' }, ddlHeading);
  if (!commits.length) {
    ddlSection.append(h('p', { class: 'muted' }, 'No schema changes yet.'));
  } else {
    const list = h('ul', { class: 'rows schema-trash-ddl' });
    for (const commit of commits) list.append(ddlCommitRow(commit));
    ddlSection.append(list);
  }
  body.replaceChildren(trashSection, ddlSection);
}
function trashRow(item, circle, { canWrite, archived, reload, onReloaded, api: apiFn }) {
  const name = item.kind === 'column'
    ? item.original_table + '.' + item.original_column
    : item.original_table;
  const errSlot = h('div', { class: 'trash-error form-error', role: 'alert', hidden: true });
  const row = h('li', { class: 'row trash-row stack' },
    h('div', { class: 'who-text' },
      h('span', { class: 'who-line' },
        pill(item.kind === 'column' ? 'Column' : 'Table', 'outline'),
        h('span', { class: 'mono truncate', title: name }, name),
      ),
      h('small', null, (item.created_at ? 'Deleted ' + date(item.created_at) : 'Deleted') + ' · expires ' + relFuture(item.expires_at)),
      errSlot,
    ),
  );
  if (canWrite && !archived) {
    const restore = btn('Restore', null, 'secondary sm restore-btn');
    restore.setAttribute('aria-label', 'Restore ' + (item.kind === 'column' ? 'column ' : 'table ') + name);
    restore.onclick = async () => {
      if (restore.disabled) return;
      restore.disabled = true;
      restore.setAttribute('aria-busy', 'true');
      errSlot.hidden = true;
      errSlot.replaceChildren();
      try {
        await apiFn('circles/' + enc(circle.id || circle.slug) + '/trash/' + enc(item.id) + '/restore', 'POST', {});
        toast(name + ' restored');
        onReloaded?.();
        await reload();
      } catch (e) {
        errSlot.replaceChildren(icon('alert'), h('span', null, e?.message || 'Could not restore'));
        errSlot.hidden = false;
        restore.disabled = false;
        restore.removeAttribute('aria-busy');
      }
    };
    row.append(h('div', { class: 'row-actions' }, restore));
  }
  return row;
}
function ddlCommitRow(commit) {
  const statements = Array.isArray(commit.statements) ? commit.statements : [];
  const summary = statements.slice(0, 3).join(' · ');
  return h('li', { class: 'row ddl-row stack' },
    h('div', { class: 'who-text' },
      h('span', { class: 'who-line' },
        h('span', { class: 'mono', title: 'Head #' + commit.head }, '#' + commit.head),
        h('span', { class: 'truncate', title: commit.message || '' }, commit.message || ''),
      ),
      h('small', null, 'By ' + (commit.author || 'unknown') + ' · ' + relTime(commit.created_at)),
      summary ? h('small', { class: 'mono truncate schema-trash-statements', title: statements.join('\n') }, summary) : null,
    ),
  );
}
// Cross-table search bar inside a circle. Submits on Enter and on the Search button, guards
// stale replies with a sequence counter, and clicking a result opens that table in the shared
// relation viewer (and updates the deep-link hash through the viewer's onOpen hook).
function crossTableSearch(circle, { viewer, api: apiFn = api } = {}) {
  const inputEl = h('input', { type: 'search', name: 'q', placeholder: 'Search rows across every table', 'aria-label': 'Search rows across every table in ' + circle.name, class: 'search cross-search-input' });
  const submit = h('button', { type: 'button', class: 'cross-search-submit' }, icon('search'), h('span', null, 'Search'));
  const clear = h('button', { type: 'button', class: 'icon-button sm cross-search-clear', 'aria-label': 'Clear search', hidden: true }, icon('x'));
  const toolbar = h('div', { class: 'toolbar cross-search-bar' },
    h('div', { class: 'search-wrap cross-search-wrap' }, icon('search'), inputEl),
    submit,
    clear,
  );
  const results = h('div', { class: 'cross-search-results', hidden: true });
  const node = h('section', { class: 'card flush cross-search' }, toolbar, results);
  let seq = 0;
  async function run() {
    const q = inputEl.value.trim();
    clear.hidden = !q;
    if (!q) {
      ++seq;
      results.hidden = true;
      results.replaceChildren();
      return;
    }
    const mine = ++seq;
    results.hidden = false;
    results.replaceChildren(h('p', { class: 'muted pad-block' }, 'Searching…'));
    submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    try {
      const data = await apiFn('circles/' + enc(circle.id || circle.slug) + '/search?q=' + enc(q) + '&limit=25');
      if (mine !== seq) return;
      renderSearchResults(results, data, { viewer });
    } catch (e) {
      if (mine !== seq) return;
      results.replaceChildren(h('div', { class: 'form-error', role: 'alert' }, icon('alert'), h('span', null, e?.message || 'Search failed')));
    } finally {
      if (mine === seq) {
        submit.disabled = false;
        submit.removeAttribute('aria-busy');
      }
    }
  }
  submit.onclick = run;
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run();
    }
  });
  inputEl.addEventListener('input', () => {
    clear.hidden = !inputEl.value;
  });
  // Reset the Submit state too: any in-flight run's `finally` short-circuits on seq mismatch,
  // so clearing while a request is pending would otherwise leave Submit stuck disabled.
  const resetSubmit = () => {
    submit.disabled = false;
    submit.removeAttribute('aria-busy');
  };
  clear.onclick = () => {
    inputEl.value = '';
    ++seq;
    clear.hidden = true;
    results.hidden = true;
    results.replaceChildren();
    resetSubmit();
    inputEl.focus();
  };
  const cancel = () => {
    ++seq;
    results.hidden = true;
    results.replaceChildren();
    inputEl.value = '';
    clear.hidden = true;
    resetSubmit();
  };
  return { node, cancel, inputEl, submit, results, run };
}
function renderSearchResults(results, data, { viewer } = {}) {
  const matches = Array.isArray(data?.matches) ? data.matches : [];
  const query = data?.query || '';
  if (!matches.length) {
    results.replaceChildren(h('p', { class: 'muted pad-block cross-search-empty' }, 'No matches for “' + query + '”.'));
    return;
  }
  const list = h('ul', { class: 'rows cross-search-list' });
  for (const m of matches) {
    const openBtn = h(
      'button',
      { type: 'button', class: 'row-open cross-search-open', dataset: { table: m.table || '' } },
      h('span', { class: 'mono', title: m.table || '' }, m.table || ''),
      icon('arrow', 'ic flip'),
    );
    openBtn.onclick = () => {
      if (viewer && viewer.open && m.table) viewer.open(m.table);
    };
    list.append(
      h('li', { class: 'row cross-search-row' },
        h('div', { class: 'who-text' },
          h('span', { class: 'who-line' }, openBtn, h('span', { class: 'mono truncate', title: m.matched_column || '' }, m.matched_column || '')),
          h('small', { class: 'truncate-2 cross-search-snippet' }, m.snippet || ''),
        ),
      ),
    );
  }
  const summary = data?.truncated
    ? 'Showing first ' + nf.format(matches.length) + ' matches. More are available — refine the query.'
    : nf.format(matches.length) + (matches.length === 1 ? ' match' : ' matches');
  results.replaceChildren(h('p', { class: 'muted cross-search-head' }, summary), list);
}

/* ---------- modal ---------- */

const dialog = $('#modal');
let modalReturn = null;
let modalBusy = false;
let modalOnClose = null;
function openModal({ title, body, footer, onSubmit, size = '', onClose }) {
  if (!dialog.open) modalReturn = document.activeElement;
  modalOnClose = onClose || null;
  const titleEl = h('h2', { id: 'modal-title' }, title);
  const close = h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Close' }, icon('x'));
  close.onclick = () => closeModal();
  const form = h('form', { class: 'modal-form', novalidate: true });
  form.append(h('div', { class: 'modal-head' }, titleEl, close), h('div', { class: 'modal-body' }, body));
  if (footer) form.append(h('div', { class: 'modal-foot' }, footer));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!onSubmit || modalBusy) return;
    if (!form.checkValidity()) {
      const bad = form.querySelector(':invalid');
      bad?.focus();
      markInvalid(form);
      return;
    }
    const submitter = event.submitter || form.querySelector('button[type=submit]');
    setBusy(form, submitter, true);
    try {
      await onSubmit(new FormData(form), form);
    } catch (e) {
      showFormError(form, e);
    } finally {
      if (form.isConnected) setBusy(form, submitter, false);
    }
  };
  dialog.className = 'modal ' + size;
  dialog.replaceChildren(form);
  if (!dialog.open) dialog.showModal();
  const first = form.querySelector('[autofocus], .modal-body input:not([type=hidden]):not([readonly]), .modal-body select, .modal-body textarea');
  (first || close).focus();
  return form;
}
function markInvalid(form) {
  for (const input of form.querySelectorAll('input,select,textarea'))
    input.toggleAttribute('aria-invalid', !input.checkValidity());
}
function setBusy(form, submitter, busy) {
  modalBusy = busy;
  form.classList.toggle('busy', busy);
  for (const b of form.querySelectorAll('button')) b.disabled = busy;
  if (submitter) submitter.setAttribute('aria-busy', String(busy));
}
function showFormError(form, e) {
  if (e?.status === 401) return;
  let box = form.querySelector('.form-error');
  if (!box) {
    box = h('div', { class: 'form-error', role: 'alert' });
    form.querySelector('.modal-body').prepend(box);
  }
  box.replaceChildren(icon('alert'), h('span', null, e?.message || 'Something went wrong'));
}
function closeModal() {
  if (modalBusy) return;
  dialog.close();
}
dialog.addEventListener('cancel', (e) => {
  if (modalBusy) e.preventDefault();
});
dialog.addEventListener('close', () => {
  // Rescue a toast shown from inside the dialog before clearing it, or it is discarded.
  if (toastEl.parentNode === dialog) document.body.append(toastEl);
  dialog.replaceChildren();
  const cb = modalOnClose;
  modalOnClose = null;
  cb?.();
  if (modalReturn?.isConnected) modalReturn.focus();
  modalReturn = null;
});
dialog.addEventListener('click', (e) => {
  if (e.target === dialog) closeModal(); // backdrop click
});
function footer(cancelText, submitText, { danger = false, cancel = true } = {}) {
  return [
    cancel ? btn(cancelText, () => closeModal(), 'secondary') : null,
    h('button', { type: 'submit', class: danger ? 'danger' : '' }, submitText),
  ];
}
function confirmModal({ title, text, action, danger = true, work }) {
  openModal({
    title,
    body: h('p', { class: 'modal-text' }, text),
    footer: footer('Cancel', action, { danger }),
    size: 'sm',
    onSubmit: async () => {
      await work();
      modalBusy = false;
      closeModal();
    },
  });
}
function field(labelText, input, hint) {
  const id = 'f' + Math.random().toString(36).slice(2, 9);
  input.id = id;
  const wrap = h('div', { class: 'field' }, h('label', { for: id }, labelText), input);
  if (hint) {
    const hintEl = hint instanceof Node ? hint : h('small', { class: 'hint' }, hint);
    hintEl.id = id + '-hint';
    input.setAttribute('aria-describedby', hintEl.id);
    wrap.append(hintEl);
  }
  return wrap;
}
function input(name, props = {}) {
  return h('input', { name, type: 'text', autocomplete: 'off', ...props });
}
function selectEl(name, options, value, props = {}) {
  const node = h('select', { name, ...props });
  for (const [k, v] of Object.entries(options)) node.add(new Option(v, k));
  node.value = value;
  return node;
}
function slugify(text) {
  return String(text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/^(?=[0-9])/, 'c-')
    .slice(0, 63)
    .replace(/-$/, '');
}
const SLUG_PATTERN = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*';

/* ---------- routing ---------- */

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const qIndex = raw.indexOf('?');
  const path = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const query = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { ws: parts[0] || null, view: parts[1] || 'circles', sub: parts[2] || null, params: new URLSearchParams(query) };
}
const findWorkspace = (slug) => state.workspaces.find((w) => w.slug === slug || (w.aliases || []).includes(slug));
// The workspace a link names. A former slug in the hash becomes the current one, keeping the rest of the link.
function linkedWorkspace(slug) {
  const ws = findWorkspace(slug);
  if (ws && ws.slug !== slug) history.replaceState(null, '', location.hash.replace(/^#\/*[^/?]+/, '#/' + enc(ws.slug)));
  return ws;
}
// Rewrite the query-string portion of the hash in place without triggering hashchange or
// re-routing. Keys set to null, undefined or '' are removed; every other value is URL-encoded.
function updateHashParams(patch) {
  const r = parseHash();
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '') r.params.delete(k);
    else r.params.set(k, String(v));
  }
  const pathPart = '#/' + enc(r.ws || '') + '/' + r.view + (r.sub ? '/' + enc(r.sub) : '');
  const queryPart = r.params.toString();
  const target = pathPart + (queryPart ? '?' + queryPart : '');
  if (location.hash === target) return;
  history.replaceState(null, '', target);
}
function href(view, sub) {
  return '#/' + enc(state.ws?.slug || '') + '/' + view + (sub ? '/' + enc(sub) : '');
}
function go(view, sub) {
  const target = href(view, sub);
  if (location.hash === target) route();
  else location.hash = target;
}
const isAdmin = () => state.ws && state.ws.role !== 'member';
const isOwner = () => state.ws?.role === 'owner';

/* ---------- boot ---------- */

function showOnly(id) {
  for (const s of ['boot', 'signin', 'invite', 'app']) $('#' + s).hidden = s !== id;
}
function showSignin() {
  if (location.pathname.startsWith('/invite/')) return;
  if (dialog.open) {
    modalBusy = false;
    dialog.close();
  }
  showOnly('signin');
  document.title = 'Sign in · Shared Context';
}

async function boot() {
  const invite = location.pathname.match(/^\/invite\/([^/]+)\/?$/);
  if (invite) return renderInvite(decodeURIComponent(invite[1]));
  try {
    const me = await api('me', 'GET', undefined, { quiet401: true });
    state.user = me.user;
    state.circles = me.circles;
    await loadWorkspaces();
  } catch (e) {
    if (e.status === 401) return showSignin();
    showOnly('signin');
    fail(e);
    return;
  }
  showOnly('app');
  $('#me-email').textContent = state.user.email;
  $('#me-email').title = state.user.email;
  $('#me-avatar').replaceWith(avatar(state.user.email, 'sm'));
  pickInitialWorkspace();
  window.addEventListener('hashchange', () => {
    route();
    window.scrollTo(0, 0);
    view.focus({ preventScroll: true });
  });
  route();
}

async function loadWorkspaces() {
  const { workspaces } = await api('workspaces');
  state.workspaces = workspaces;
}

function pickInitialWorkspace() {
  const linked = linkedWorkspace(parseHash().ws);
  let joining = null;
  try {
    joining = JSON.parse(localStorage.getItem(STORE_JOIN) || 'null');
    localStorage.removeItem(STORE_JOIN);
  } catch {
    // Storage may be unavailable in private browsing.
  }
  const fresh = joining && Date.now() - joining.at < 30 * 60000;
  const joined = fresh && joining.slug && findWorkspace(joining.slug);
  const stored = safeGet(STORE_WS);
  const pick =
    linked ||
    joined ||
    findWorkspace(stored) ||
    state.workspaces[0] ||
    null;
  setWorkspace(pick, false);
  if (joined) setTimeout(() => toast('Welcome to ' + joined.name), 300);
  if (pick && (linked !== pick || location.pathname !== '/')) history.replaceState(null, '', '/' + href('circles'));
}
function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function safeSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore unavailable storage.
  }
}

function setWorkspace(ws, navigate = true) {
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

/* ---------- chrome: switcher, nav, sidebar circles ---------- */

const NAV = [
  { view: 'overview', label: 'Overview', icon: 'radar' },
  { view: 'circles', label: 'Circles', icon: 'circles' },
  { view: 'members', label: 'Members', icon: 'users', match: ['members', 'invites'] },
  { view: 'usage', label: 'Usage', icon: 'chart' },
  { view: 'agents', label: 'Agents', icon: 'plug' },
];

function renderChrome() {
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
      );
    }),
  );
  nav.hidden = !ws;
  renderSideCircles();
}

function renderSideCircles() {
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
function moreMenu(label, items) {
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
function openMenu() {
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
function closeMenu(refocus) {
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

function slugPair(nameLabel, namePlaceholder, slugPrefix, initialName = '') {
  const name = input('name', { required: true, maxlength: 80, placeholder: namePlaceholder, value: initialName, autofocus: true });
  const slug = input('slug', { maxlength: 63, pattern: SLUG_PATTERN, placeholder: 'auto', spellcheck: 'false', class: 'mono' });
  let touched = false;
  name.oninput = () => {
    if (!touched) slug.value = slugify(name.value);
  };
  slug.oninput = () => (touched = slug.value !== '');
  const slugField = h('div', { class: 'field' }, h('label', { for: 'slug-input' }, 'URL'), h('div', { class: 'affix' }, h('span', { class: 'affix-pre', 'aria-hidden': 'true' }, slugPrefix), slug));
  slug.id = 'slug-input';
  slug.setAttribute('aria-describedby', 'slug-hint');
  slugField.append(h('small', { class: 'hint', id: 'slug-hint' }, 'Lowercase letters, numbers and dashes.'));
  return { nameField: field(nameLabel, name), slugField };
}

function newWorkspace() {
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
      modalBusy = false;
      closeModal();
      setWorkspace(state.workspaces.find((w) => w.id === workspace.id) || workspace);
      toast(workspace.name + ' created');
    },
  });
}

function renameWorkspace(ws) {
  const name = input('name', { required: true, maxlength: 80, value: ws.name, autofocus: true });
  openModal({
    title: 'Workspace settings',
    body: [
      field('Workspace name', name, 'Links and connected agents keep working.'),
      field('Workspace guidance', h('textarea', {
        name: 'guidance', maxlength: 4096, rows: 5, value: ws.guidance,
      }), 'Agents see this note in discover.'),
    ],
    footer: footer('Cancel', 'Save'),
    size: 'sm',
    onSubmit: async (data) => {
      const next = data.get('name').trim();
      const guidance = data.get('guidance');
      const patch = {};
      if (next !== ws.name) patch.name = next;
      if (guidance !== ws.guidance) patch.guidance = guidance;
      const changed = Object.keys(patch).length > 0;
      if (changed) {
        await api('workspaces/' + enc(ws.slug), 'PATCH', patch);
        await loadWorkspaces();
        state.ws = state.workspaces.find((w) => w.id === state.ws.id) || state.ws;
      }
      modalBusy = false;
      closeModal();
      if (!changed) return;
      toast(patch.name ? 'Renamed to ' + next : 'Workspace guidance saved');
      route();
    },
  });
}

/* ---------- views ---------- */

const view = $('#view');
async function route() {
  if (!state.user) return;
  closeMenu(false);
  const r = parseHash();
  if (r.ws && r.ws !== state.ws?.slug) {
    const w = linkedWorkspace(r.ws);
    if (w) {
      if (w.id !== state.ws?.id) {
        state.wsCircles = [];
        state.wsCirclesFor = null;
      }
      state.ws = w;
      safeSet(STORE_WS, w.slug);
    } else if (state.ws) {
      toast('Workspace not found or no access', 'error');
      history.replaceState(null, '', href('circles'));
      r.view = 'circles';
    }
  }
  renderChrome();
  const seq = ++renderSeq;
  if (!state.ws) return renderNoWorkspace();
  const views = { overview: viewOverview, circles: viewCircles, circle: viewCircle, members: viewMembers, invites: viewMembers, usage: viewUsage, agents: viewAgents };
  const fn = views[r.view] || viewCircles;
  try {
    await fn(seq, r);
  } catch (e) {
    if (seq !== renderSeq || e.status === 401) return;
    view.replaceChildren(errorState(e, () => route()));
  }
  if (seq === renderSeq && state.wsCirclesFor !== state.ws.id) await fetchWsCircles().catch(() => {});
  if (seq === renderSeq) renderSideCircles();
}
const current = (seq) => seq === renderSeq;

function page(title, { subtitle, actions, eyebrow } = {}) {
  const head = h('header', { class: 'page-head' });
  const titles = h('div', { class: 'page-titles' });
  if (eyebrow) titles.append(eyebrow);
  titles.append(h('h1', { class: 'truncate-2' }, title));
  if (subtitle) titles.append(h('p', { class: 'page-sub' }, subtitle));
  head.append(titles);
  if (actions?.length) head.append(h('div', { class: 'page-actions' }, actions));
  return head;
}
function mount(seq, ...nodes) {
  if (!current(seq)) return false;
  view.replaceChildren(...nodes);
  document.title = (nodes[0]?.querySelector?.('h1')?.textContent || 'Shared Context') + ' · ' + (state.ws?.name || 'Shared Context');
  return true;
}
function skeleton(rows = 4, cls = '') {
  return h('div', { class: 'skeleton ' + cls, 'aria-busy': 'true', 'aria-label': 'Loading' }, Array.from({ length: rows }, () => h('div', { class: 'sk-row' })));
}
// One card header everywhere: title, optional count, optional actions on the right and an
// optional one-line description underneath.
function cardHead(title, { count, sub, actions, pad = false } = {}) {
  const head = h('div', { class: 'card-head' + (pad ? ' pad' : '') }, h('h2', null, title));
  if (count != null) head.append(h('span', { class: 'count' }, nf.format(count)));
  if (actions?.length) head.append(h('div', { class: 'card-actions' }, actions));
  if (sub) head.append(h('p', { class: 'card-sub' }, sub));
  return head;
}
// A labelled segmented control built from native radios: keyboard arrows, form data and
// screen readers work as they do for any radio group.
let uid = 0;
function choiceField(labelText, name, options, value) {
  const seg = h('div', { class: 'segmented' });
  for (const [k, v] of Object.entries(options)) {
    const id = 'ch' + ++uid;
    seg.append(h('input', { type: 'radio', name, value: k, id, checked: k === value }), h('label', { for: id }, v));
  }
  return h('fieldset', { class: 'field choice' }, h('legend', null, labelText), seg);
}
function emptyState(iconName, title, text, action) {
  return h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, icon(iconName)), h('h3', null, title), text ? h('p', null, text) : null, action || null);
}
function errorState(e, retry) {
  return h('div', { class: 'empty error' }, h('div', { class: 'empty-icon' }, icon('alert')), h('h3', null, e.status === 404 ? 'Not found' : e.status === 403 ? 'No access' : 'Could not load this page'), h('p', null, e.message), retry ? btn('Try again', retry, 'secondary') : null);
}

function renderNoWorkspace() {
  view.replaceChildren(
    h('div', { class: 'onboard' }, emptyState('grid', 'Create your first workspace', 'Workspaces hold your circles, people and agents.', btn('New workspace', newWorkspace))),
  );
}

async function fetchWsCircles(force = false) {
  const ws = state.ws;
  if (!force && state.wsCirclesFor === ws.id) return state.wsCircles;
  const { circles } = await api('workspaces/' + enc(ws.slug) + '/circles');
  if (state.ws?.id === ws.id) {
    state.wsCircles = circles;
    state.wsCirclesFor = ws.id;
  }
  return circles;
}

/* Circles home */
let showArchivedCircles = false;
async function viewCircles(seq) {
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

/* Circle create / edit */
async function editCircle(circle) {
  const body = [];
  if (circle) {
    body.push(field('Circle name', input('name', { required: true, maxlength: 80, value: circle.name, autofocus: true })));
  } else {
    const pair = slugPair('Circle name', 'Japan trip', '/');
    body.push(pair.nameField, pair.slugField);
  }
  const desc = h('textarea', { name: 'description', maxlength: 4000, rows: 3, placeholder: 'e.g. Recipes, the weekly meal plan and the shopping list.' });
  desc.value = circle?.description || '';
  body.push(field('Purpose (optional)', desc, 'A sentence or two. Agents read it to decide what belongs here.'));
  if (!circle) body.unshift(h('div', { class: 'context-chip' }, wsAvatar(state.ws, 'xs'), h('span', { class: 'truncate' }, 'In ' + state.ws.name)));
  openModal({
    title: circle ? 'Circle settings' : 'New circle',
    size: circle ? '' : 'md',
    body,
    footer: footer('Cancel', circle ? 'Save changes' : 'Create circle'),
    onSubmit: async (data) => {
      const payload = { name: data.get('name').trim(), description: data.get('description') };
      if (circle) {
        await api('circles/' + enc(circle.id), 'PATCH', payload);
      } else {
        if (data.get('slug')) payload.slug = data.get('slug');
        const res = await api('workspaces/' + enc(state.ws.slug) + '/circles', 'POST', payload);
        state.ws.circles_count++;
        circle = res.circle;
        toast(circle.name + ' created');
      }
      await refreshMe();
      modalBusy = false;
      closeModal();
      if (location.hash === href('circle', circle.slug)) route();
      else go('circle', circle.slug);
    },
  });
}
async function refreshMe() {
  const me = await api('me');
  state.circles = me.circles;
  state.wsCirclesFor = null;
}

/* Circle detail (keeps the original per-circle member management) */
async function viewCircle(seq, r) {
  const back = h('a', { href: href('circles'), class: 'back' }, icon('arrow'), 'Circles');
  if (!view.querySelector('.circle-detail')) mount(seq, back, skeleton(4));
  const circles = await fetchWsCircles();
  const entry = circles.find((x) => x.slug === r.sub)
    ?? (await api('workspaces/' + enc(state.ws.slug) + '/circles?include_archived=true')).circles.find((x) => x.slug === r.sub);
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
        modalBusy = false;
        closeModal();
        route();
      },
    })));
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

// Agents can add tables by default, so the header says something only when the schema is locked.
// People who manage the circle get a menu item, and the badge itself offers to unlock.
function schemaLock(circle, canToggle) {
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
  const email = input('email', { type: 'email', required: true, maxlength: 254, placeholder: 'name@gmail.com', autocomplete: 'email', autofocus: true });
  const role = selectEl('role', CIRCLE_ROLES, 'editor');
  const hint = h('small', { class: 'hint' }, CIRCLE_ROLE_HINT.editor);
  role.onchange = () => (hint.textContent = CIRCLE_ROLE_HINT[role.value]);
  openModal({
    title: 'Add to ' + circle.name,
    body: [field('Google account email', email, 'They get access the next time they sign in.'), field('Role', role, hint), h('p', { class: 'note' }, 'They also join ' + state.ws.name + ', but see only circles they’re added to.')],
    footer: footer('Cancel', 'Add member'),
    onSubmit: async (data) => {
      await api('circles/' + enc(circle.id) + '/members', 'POST', Object.fromEntries(data));
      modalBusy = false;
      closeModal();
      toast(data.get('email') + ' added');
      route();
    },
  });
}

/* Members & invites */
async function viewMembers(seq, r) {
  const tab = r.view === 'invites' ? 'invites' : 'members';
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
  panel.replaceChildren(tab === 'members' ? membersPanel(members) : invitesPanel(invites, circles));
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
      text: (you ? 'You lose' : m.email + ' loses') + ' workspace access. Circle memberships stay until removed from each circle.',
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
  const emailField = field('Google account email', email, 'Only this account can use the link.');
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
      modalBusy = false;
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
      modalBusy = false; // the submit itself marks the modal busy; release it so Done closes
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

/* Usage (Vercel-style meters + Stripe-style tables) */
function billingAction(u, base) {
  const billing = u.billing;
  if (!billing?.enabled || !billing.can_manage || u.plan_source === 'comp') return;
  const manage = billing.has_live_subscription || (u.plan_source === 'stripe' && billing.has_customer);
  if (!manage && u.plan !== 'free') return;
  const buttons = [];
  function action(tier) {
    const error = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const label = h('span', { class: 'billing-label' },
      h('span', null, tier ? 'Upgrade to ' + tier.name : 'Manage billing'), h('span', null, 'Redirecting…'));
    const button = btn(label, null, 'billing-button' + (tier ? '' : ' secondary'));
    buttons.push(button);
    const reset = () => {
      for (const b of buttons) b.disabled = false;
      button.removeAttribute('aria-busy');
    };
    button.onclick = async () => {
      // One checkout at a time: the other plans wait while this one redirects.
      for (const b of buttons) b.disabled = true;
      button.setAttribute('aria-busy', 'true');
      error.hidden = true;
      try {
        const res = await api(base + '/billing/' + (tier ? 'checkout' : 'portal'), 'POST', tier ? { plan: tier.id } : {});
        // The Back button can restore this page from memory with the button still busy.
        addEventListener('pageshow', reset, { once: true });
        location.assign(res.url);
      } catch (e) {
        error.replaceChildren(icon('alert'), h('span', null, e.message));
        error.hidden = false;
        reset();
        if (document.activeElement === document.body) button.focus();
      }
    };
    return { button, error };
  }
  if (manage) return action();
  const picker = h('div', { class: 'billing-plans' }, billing.plans.map((tier) => {
    const { button, error } = action(tier);
    const spec = (label, value) => h('div', null, h('dt', null, label), h('dd', null, value));
    return h('section', { class: 'card billing-plan' },
      h('div', { class: 'billing-plan-head' },
        h('h2', null, tier.name),
        h('p', { class: 'billing-price' }, h('strong', null, '$' + nf.format(tier.monthly_price_usd)), ' / month')),
      h('dl', { class: 'billing-specs' },
        spec('Monthly operations', num(tier.monthly_ops_limit)),
        spec('Storage', limitBytes(tier.storage_limit_bytes)),
        spec('Max file size', limitBytes(tier.max_upload_bytes))),
      error, button);
  }));
  return { picker };
}

function billingNotice(u) {
  const result = parseHash().params.get('billing');
  if (result !== 'success' && result !== 'canceled') return null;
  const success = result === 'success';
  const message = !success ? 'Checkout canceled. Your plan hasn’t changed.'
    : u.plan_source === 'stripe' ? 'Checkout complete. This workspace is on ' + capitalize(u.plan) + '.'
    : 'Checkout complete. Your plan will be active shortly.';
  const notice = h('div', { class: 'callout billing-notice' + (success ? ' ok' : ''), role: 'status' }, success ? icon('check') : null, h('span', null, message));
  notice.append(h('button', { type: 'button', class: 'icon-button sm', 'aria-label': 'Dismiss', onclick: () => {
    updateHashParams({ billing: null });
    notice.remove();
    view.focus({ preventScroll: true });
  } }, icon('x')));
  return notice;
}

async function viewUsage(seq) {
  const sub = h('span', { class: 'meta-line' }, 'Last 30 days');
  const head = page('Usage', { subtitle: sub });
  mount(seq, head, skeleton(2, 'meters'), skeleton(4, 'tiles'), skeleton(5));
  const workspace = 'workspaces/' + enc(state.ws.slug);
  const base = workspace + '/usage';
  const [u, daily] = await Promise.all([api(base), api(base + '/daily').catch(() => null)]);
  if (!current(seq)) return;
  const comped = u.plan_source === 'comp';
  const status = [pill(capitalize(u.plan) + (comped ? ' · Complimentary' : ' plan'), u.plan !== 'free' ? 'accent' : '')];
  if (!comped && u.billing?.status === 'past_due') status.push(pill([icon('alert'), 'Payment past due'], 'warning'));
  if (u.plan_source === 'stripe') {
    if (u.billing?.cancel_at_period_end && u.billing.current_period_end)
      status.push(pill('Ends ' + date(u.billing.current_period_end), 'warning'));
  }
  sub.prepend(...status);
  const billing = billingAction(u, workspace);
  if (billing?.button) head.append(h('div', { class: 'page-actions' }, billing.button));
  const meters = h('div', { class: 'meters' }, storageMeter(u), opsMeter(u));
  const t = u.totals_30d || {};
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('API calls', num(t.api_calls), 'People in the app'),
    tile('MCP calls', num(t.mcp_calls), 'Agents via MCP'),
    tile('Commits', num(t.commits), 'Including reverts'),
    tile('Uploaded', bytes(t.bytes_uploaded), 'Files added'),
  );
  const nodes = [head, billing?.error, billingNotice(u), meters, billing?.picker, tiles, daily ? dailyCard(daily) : null, circleTable(u), agentTable(u)].filter(Boolean);
  mount(seq, ...nodes);
}
// Daily operations (people + agents) over the rolling 30 days: one series, CSP-safe inline SVG,
// a native tooltip per day and a table view for screen readers and exact values.
function dailyCard(daily) {
  const days = daily.days || [];
  const ops = (d) => (Number(d.api_calls) || 0) + (Number(d.mcp_calls) || 0);
  const total = days.reduce((n, d) => n + ops(d), 0);
  const peak = Math.max(0, ...days.map(ops));
  const short = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const label = (d) => short.format(new Date(d.day + 'T00:00:00Z'));
  const section = h('section', { class: 'card daily' }, cardHead('Daily activity', { actions: [h('span', { class: 'card-hint' }, num(total) + ' operations')] }));
  if (!total) {
    section.append(h('p', { class: 'muted' }, 'No activity in the last 30 days. People and agent calls show up here by day.'));
    return section;
  }
  const W = 300, H = 72, gap = 2, bw = (W - gap * (days.length - 1)) / days.length;
  const chart = svg('svg', { class: 'daily-chart', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': num(total) + ' operations over 30 days, peak ' + num(peak) + ' in a day' });
  chart.append(svg('line', { class: 'baseline', x1: 0, x2: W, y1: H - 0.5, y2: H - 0.5 }));
  days.forEach((d, i) => {
    const v = ops(d);
    const x = i * (bw + gap);
    const bh = v ? Math.max(2, (v / peak) * (H - 4)) : 0;
    const g = svg('g', { class: 'day' }, svg('title', {}, label(d) + ': ' + num(v) + ' operations (' + num(d.api_calls) + ' app, ' + num(d.mcp_calls) + ' MCP), ' + plural(Number(d.commits) || 0, 'commit')));
    g.append(svg('rect', { class: 'hit', x, y: 0, width: bw + gap, height: H }));
    if (bh) g.append(svg('rect', { class: 's1', x, y: H - bh, width: bw, height: bh, rx: Math.min(2, bw / 2) }));
    chart.append(g);
  });
  const axis = h('div', { class: 'daily-axis', 'aria-hidden': 'true' }, h('span', null, label(days[0])), h('span', null, 'Peak ' + num(peak)), h('span', null, 'Today'));
  const tableView = h('details', { class: 'daily-table' }, h('summary', null, 'View as table'), table(
    [
      { label: 'Day', cell: (d) => label(d) },
      { label: 'App', num: true, cell: (d) => num(d.api_calls) },
      { label: 'MCP', num: true, cell: (d) => num(d.mcp_calls) },
      { label: 'Commits', num: true, cell: (d) => num(d.commits) },
      { label: 'Uploaded', num: true, cell: (d) => bytes(d.bytes_uploaded) },
    ],
    [...days].reverse(),
    'Daily activity over the last 30 days',
  ));
  section.append(chart, axis, tableView);
  return section;
}
function capitalize(s) {
  s = String(s || 'free');
  return s[0].toUpperCase() + s.slice(1);
}
function tile(label, value, hint) {
  return h('div', { class: 'tile' }, h('span', { class: 'tile-label' }, label), h('strong', { class: 'tile-value' }, value), h('small', null, hint));
}
function level(pct) {
  return pct >= 100 ? 'critical' : pct >= 80 ? 'warning' : '';
}
function meterBar(segments, limit, label) {
  // Single-row stacked bar in inline SVG (CSP-safe); 2px surface gap between segments.
  const W = 1000;
  const bar = svg('svg', { class: 'meter-bar', viewBox: '0 0 ' + W + ' 10', preserveAspectRatio: 'none', role: 'img', 'aria-label': label });
  bar.append(svg('rect', { class: 'track', x: 0, y: 0, width: W, height: 10, rx: 5 }));
  let x = 0;
  const total = segments.reduce((s, g) => s + g.value, 0);
  for (const g of segments) {
    if (!g.value) continue;
    let w = (g.value / Math.max(limit, total)) * W;
    if (w < 6) w = 6;
    const rect = svg('rect', { class: g.cls, x, y: 0, width: Math.max(0, Math.min(w, W - x) - (segments.length > 1 ? 4 : 0)), height: 10, rx: 0 });
    rect.append(svg('title', {}, g.label + ': ' + g.text));
    bar.append(rect);
    x += w;
  }
  return bar;
}
function storageMeter(u) {
  const limit = u.storage_limit_bytes || 1;
  const pct = (u.storage_bytes / limit) * 100;
  const lv = level(pct);
  const parts = [
    { value: u.postgres_bytes, cls: 's1', label: 'Tables' },
    { value: u.s3_bytes, cls: 's2', label: 'Files' },
    { value: u.history_bytes, cls: 's3', label: 'History' },
  ].map((part) => ({ ...part, text: bytes(part.value) }));
  return h(
    'section',
    { class: 'card meter ' + lv },
    h('div', { class: 'meter-head' }, h('h2', null, 'Storage'), h('span', { class: 'card-hint' }, 'Files up to ' + limitBytes(u.max_upload_bytes)), lv ? pill(lv === 'critical' ? 'Over limit' : 'Near limit', lv) : null),
    h('div', { class: 'meter-figure' }, h('strong', null, bytes(u.storage_bytes)), h('span', null, ' of ' + limitBytes(limit)), h('span', { class: 'pct' }, fmtPct(pct))),
    meterBar(parts, limit, 'Storage ' + fmtPct(pct) + ' used: ' + parts.map((part) => part.label.toLowerCase() + ' ' + part.text).join(', ')),
    h('ul', { class: 'legend' }, parts.map((part) => h('li', null, h('span', { class: 'key ' + part.cls, 'aria-hidden': 'true' }), part.label + ' ', h('strong', null, part.text)))),
  );
}
function opsMeter(u) {
  const limit = u.monthly_ops_limit || 1;
  const pct = (u.monthly_ops / limit) * 100;
  const lv = level(pct);
  const now = new Date();
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return h(
    'section',
    { class: 'card meter ' + lv },
    h('div', { class: 'meter-head' }, h('h2', null, 'Operations this month'), lv ? pill(lv === 'critical' ? 'Over limit' : 'Near limit', lv) : null),
    h('div', { class: 'meter-figure' }, h('strong', null, num(u.monthly_ops)), h('span', null, ' of ' + num(limit)), h('span', { class: 'pct' }, fmtPct(pct))),
    meterBar([{ value: u.monthly_ops, cls: 's1', label: 'Operations', text: num(u.monthly_ops) }], limit, 'Operations ' + fmtPct(pct) + ' of monthly limit'),
    h('ul', { class: 'legend' }, h('li', null, icon('clock'), 'Resets ' + new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(reset))),
  );
}
function fmtPct(p) {
  return (p > 0 && p < 1 ? '<1' : Math.round(p)) + '%';
}
function inlineBar(value, max, label) {
  const w = max ? Math.max(value ? 3 : 0, (value / max) * 100) : 0;
  const s = svg('svg', { class: 'inline-bar', viewBox: '0 0 100 6', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  s.append(svg('rect', { class: 'track', x: 0, y: 0, width: 100, height: 6, rx: 3 }), svg('rect', { class: 's1', x: 0, y: 0, width: w, height: 6, rx: 3 }));
  if (label) s.append(svg('title', {}, label));
  return s;
}
// rowLink marks a table whose first cell links somewhere; a click anywhere on the row follows that link.
function table(columns, rows, caption, { rowLink = false } = {}) {
  const t = h('table', { class: 'data' }, h('caption', { class: 'sr-only' }, caption));
  const thead = h('thead', null, h('tr', null, columns.map((c) => h('th', { scope: 'col', class: c.num ? 'num' : '' }, c.label))));
  const tbody = h('tbody');
  for (const r of rows) tbody.append(h('tr', { class: rowLink ? 'row-link' : null, onclick: rowLink ? followRowLink : null }, columns.map((c, i) => (i === 0 ? h('th', { scope: 'row' }, c.cell(r)) : h('td', { class: c.num ? 'num' : '' }, c.cell(r))))));
  t.append(thead, tbody);
  return h('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': caption }, t);
}
function followRowLink(e) {
  // The link handles its own clicks, and dragging to select text is not a click on the row.
  if (!e.target.closest('a') && getSelection().isCollapsed) e.currentTarget.querySelector('a').click();
}
function circleTable(u) {
  const rows = [...u.by_circle].sort((a, b) => b.storage_bytes - a.storage_bytes || b.api_calls + b.mcp_calls - a.api_calls - a.mcp_calls);
  const section = h('section', { class: 'card flush' }, cardHead('By circle', { pad: true, count: rows.length }));
  if (!rows.length) {
    section.append(emptyState('circles', 'No circles yet', 'Storage and activity per circle shows up here.'));
    return section;
  }
  const maxStore = Math.max(...rows.map((r) => r.storage_bytes));
  const maxOps = Math.max(...rows.map((r) => r.api_calls + r.mcp_calls));
  section.append(
    table(
      [
        { label: 'Circle', cell: (r) => h('a', { href: href('circle', r.slug), class: 'cell-link' }, h('span', { class: 'dot ' + hue(r.slug), 'aria-hidden': 'true' }), h('span', { class: 'truncate', title: r.name }, r.name)) },
        { label: 'Storage', cell: (r) => h('div', { class: 'cell-bar' }, h('span', { class: 'num-cell' }, bytes(r.storage_bytes)), inlineBar(r.storage_bytes, maxStore, 'Tables ' + bytes(r.postgres_bytes) + ' · Files ' + bytes(r.s3_bytes) + ' · History ' + bytes(r.history_bytes))) },
        { label: 'Activity', cell: (r) => h('div', { class: 'cell-bar' }, h('span', { class: 'num-cell' }, num(r.api_calls + r.mcp_calls)), inlineBar(r.api_calls + r.mcp_calls, maxOps)) },
        { label: 'API', num: true, cell: (r) => num(r.api_calls) },
        { label: 'MCP', num: true, cell: (r) => num(r.mcp_calls) },
        { label: 'Commits', num: true, cell: (r) => num(r.commits) },
      ],
      rows,
      'Storage and 30-day activity by circle',
      { rowLink: true },
    ),
  );
  return section;
}
function agentTable(u) {
  const rows = u.by_agent;
  const section = h('section', { class: 'card flush' }, cardHead('By agent', { pad: true, count: rows.length }));
  if (!rows.length) {
    section.append(emptyState('plug', 'No agent activity yet', 'Connect an agent and its calls show up here.', h('a', { class: 'button secondary', href: href('agents') }, 'Connect an agent')));
    return section;
  }
  section.append(
    table(
      [
        { label: 'Agent', cell: (r) => h('div', { class: 'cell-stack' }, h('span', { class: 'truncate', title: r.agent_label || 'Unnamed agent' }, r.agent_label || 'Unnamed agent'), h('small', { class: 'mono' }, String(r.token_id).slice(0, 8))) },
        { label: 'Person', cell: (r) => h('span', { class: 'truncate cell-email', title: r.email || '' }, r.email || 'Former member') },
        { label: 'API', num: true, cell: (r) => num(r.api_calls) },
        { label: 'MCP', num: true, cell: (r) => num(r.mcp_calls) },
        { label: 'Commits', num: true, cell: (r) => num(r.commits) },
        { label: 'Last active', num: true, cell: (r) => relDay(r.last_active_day) },
      ],
      rows,
      'Agent activity over the last 30 days',
    ),
  );
  return section;
}

/* Overview: a high-level "disk usage tree" of the workspace. Abstract shapes only:
   sizes, row counts, freshness and commit pulse. No rows, no SQL. */

const FRESH = {
  active: { label: 'Active', hint: 'Written in the last 7 days' },
  quiet: { label: 'Quiet', hint: 'Last write 8–30 days ago' },
  stale: { label: 'Going stale', hint: 'No writes for 30+ days' },
  empty: { label: 'Empty', hint: 'Nothing written yet' },
};
const TREND = {
  up: ['↑', 'Growing'],
  down: ['↓', 'Slowing'],
};
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
function relTime(value) {
  if (!value) return 'never';
  const s = (Date.now() - Date.parse(value)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  const d = Math.round(s / 86400);
  if (d < 30) return d === 1 ? 'yesterday' : d + ' days ago';
  return date(value);
}
function freshDot(f) {
  return h('span', { class: 'fresh-dot fr-' + f, title: FRESH[f].label + ' · ' + FRESH[f].hint, 'aria-hidden': 'true' });
}
// Only movement is worth a word: growing or slowing. New, steady and idle circles stay quiet.
function trendTag(t) {
  if (t !== 'up' && t !== 'down') return null;
  const [glyph, label] = TREND[t];
  return h('span', { class: 'trend trend-' + t, title: label + ' (last 7 days vs. the 23 before)' }, h('span', { 'aria-hidden': 'true' }, glyph), h('span', { class: 'trend-text' }, label));
}
/* Reads vs. writes: one glanceable split bar from daily agent counters (last 7 days).
   Abstract counts only, never queries. Idle tables stay quiet. */
const LEAN = {
  read: 'Read-heavy',
  write: 'Write-heavy',
  mixed: 'Reads and writes',
  idle: 'No agent reads or writes',
};
function rwText(a) {
  return plural(a.reads_7d, 'read') + ' · ' + plural(a.table_writes_7d, 'write') + ' this week';
}
function rwMeter(a, subject) {
  if (!a || a.lean === 'idle') return null;
  const total = a.reads_7d + a.table_writes_7d;
  const r = (a.reads_7d / total) * 100;
  const label = subject + ' · ' + LEAN[a.lean] + ' · ' + rwText(a);
  const bar = svg('svg', { class: 'rw-bar', viewBox: '0 0 100 6', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  bar.append(
    svg('rect', { class: 'rw-reads', x: 0, y: 0, width: r, height: 6 }),
    svg('rect', { class: 'rw-writes', x: r, y: 0, width: 100 - r, height: 6 }),
  );
  return h('span', { class: 'rw lean-' + a.lean, role: 'img', title: label, 'aria-label': label }, bar, h('span', { class: 'rw-text' }, LEAN[a.lean]));
}
function rwMeta(a) {
  return a && a.lean !== 'idle' ? ' · ' + rwText(a) : '';
}
function rwLegend(a) {
  if (!a || a.lean === 'idle') return h('p', { class: 'rw-legend muted' }, 'No agent reads or writes this week.');
  return h(
    'ul',
    { class: 'legend rw-legend', 'aria-label': 'Agent reads vs. writes, last 7 days' },
    h('li', null, h('span', { class: 'key rw-key-reads', 'aria-hidden': 'true' }), 'Reads ', h('strong', null, num(a.reads_7d))),
    h('li', null, h('span', { class: 'key rw-key-writes', 'aria-hidden': 'true' }), 'Writes ', h('strong', null, num(a.table_writes_7d))),
    h('li', null, LEAN[a.lean] + ' this week'),
  );
}
function freshLegend(counts) {
  return h(
    'ul',
    { class: 'legend fresh-legend' },
    Object.entries(FRESH).map(([k, v]) => h('li', { title: v.hint }, freshDot(k), v.label + ' ', counts ? h('strong', null, nf.format(counts[k] || 0)) : null)),
  );
}
function sizeBar(value, max, fresh, label) {
  const w = max ? Math.max(value ? 2 : 0, (value / max) * 100) : 0;
  const s = svg('svg', { class: 'size-bar', viewBox: '0 0 100 8', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  s.append(svg('rect', { class: 'track', x: 0, y: 0, width: 100, height: 8, rx: 2 }), svg('rect', { class: 'bar fr-' + fresh, x: 0, y: 0, width: w, height: 8, rx: 2 }));
  if (label) s.append(svg('title', {}, label));
  return s;
}

// Squarified treemap (Bruls et al.) over items with a positive .value.
function squarify(items, x, y, w, h) {
  const total = items.reduce((s, i) => s + i.value, 0);
  if (!total || w <= 0 || h <= 0) return [];
  const scale = (w * h) / total;
  let rest = items.map((i) => ({ ...i, area: i.value * scale }));
  const out = [];
  const worst = (row, side) => {
    const sum = row.reduce((s, r) => s + r.area, 0);
    const max = Math.max(...row.map((r) => r.area));
    const min = Math.min(...row.map((r) => r.area));
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  };
  while (rest.length) {
    const side = Math.min(w, h);
    let n = 1;
    while (n < rest.length && worst(rest.slice(0, n + 1), side) <= worst(rest.slice(0, n), side)) n++;
    const row = rest.slice(0, n);
    const sum = row.reduce((s, r) => s + r.area, 0);
    if (w >= h) {
      const cw = sum / h;
      let cy = y;
      for (const r of row) {
        const rh = r.area / cw;
        out.push({ ...r, x, y: cy, w: cw, h: rh });
        cy += rh;
      }
      x += cw;
      w -= cw;
    } else {
      const rh = sum / w;
      let cx = x;
      for (const r of row) {
        const rw = r.area / rh;
        out.push({ ...r, x: cx, y, w: rw, h: rh });
        cx += rw;
      }
      y += rh;
      h -= rh;
    }
    rest = rest.slice(n);
  }
  return out;
}
function fitText(text, width, px = 7) {
  const room = Math.floor(width / px);
  if (room < 3) return '';
  return text.length <= room ? text : text.slice(0, room - 1) + '…';
}
function treemapSvg(circles, W) {
  const H = Math.round(Math.max(200, Math.min(380, W * 0.5)));
  const root = svg('svg', { class: 'treemap-svg', viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img', 'aria-label': 'Circles sized by storage and colored by freshness' });
  const total = circles.reduce((s, c) => s + c.bytes, 0);
  // Keep empty circles visible as small tiles.
  const floor = Math.max(total * 0.03, 1);
  const items = circles.map((c) => ({ c, value: Math.max(c.bytes, floor) })).sort((a, b) => b.value - a.value);
  for (const cell of squarify(items, 0, 0, W, H)) {
    const { c } = cell;
    const x = cell.x + 2, y = cell.y + 2, w = Math.max(0, cell.w - 4), hgt = Math.max(0, cell.h - 4);
    const tip = c.name + ' · ' + bytes(c.bytes) + ' · ' + num(c.rows) + ' rows · ' + FRESH[c.freshness].label + ' · last write ' + relTime(c.last_activity_at);
    const link = svg('a', { href: href('circle', c.slug), class: 'tm-link', 'aria-label': tip });
    link.append(svg('rect', { class: 'tm-cell fr-' + c.freshness, x, y, width: w, height: hgt, rx: 8 }), svg('title', {}, tip));
    const labelled = w > 60 && hgt > 34;
    if (labelled) {
      link.append(svg('text', { class: 'tm-label', x: x + 10, y: y + 20 }, fitText(c.name, w - 20, 7.4)));
      if (hgt > 50) link.append(svg('text', { class: 'tm-sub', x: x + 10, y: y + 37 }, fitText(bytes(c.bytes) + ' · ' + num(c.rows) + ' rows', w - 20, 6.6)));
    }
    // Nested tables and the files bucket, like a disk usage map.
    const inner = { x: x + 6, y: y + (labelled && hgt > 50 ? 46 : labelled ? 30 : 6), w: w - 12 };
    inner.h = y + hgt - 6 - inner.y;
    if (c.tables && inner.w > 40 && inner.h > 26) {
      const parts = c.tables.filter((t) => t.kind === 'table').map((t) => ({ t, value: t.bytes, name: t.name, fresh: t.freshness, sub: num(t.rows) + ' rows' }));
      if (c.files.count) parts.push({ value: c.files.bytes, name: 'uploads', fresh: c.freshness, sub: plural(c.files.count, 'file'), file: true });
      const sum = parts.reduce((s, p) => s + p.value, 0);
      const minPart = sum * 0.04;
      const sized = parts.filter((p) => p.value > 0).map((p) => ({ ...p, value: Math.max(p.value, minPart) })).sort((a, b) => b.value - a.value);
      for (const p of squarify(sized, inner.x, inner.y, inner.w, inner.h)) {
        const px = p.x + 1.5, py = p.y + 1.5, pw = Math.max(0, p.w - 3), ph = Math.max(0, p.h - 3);
        link.append(svg('rect', { class: 'tm-part fr-' + p.fresh + (p.file ? ' tm-files' : ''), x: px, y: py, width: pw, height: ph, rx: 4 }, svg('title', {}, c.name + ' / ' + p.name + ' · ' + bytes(p.value) + ' · ' + p.sub)));
        if (pw > 54 && ph > 20) link.append(svg('text', { class: 'tm-part-label', x: px + 6, y: py + 14 }, fitText(p.name, pw - 12, 6.4)));
      }
    }
    root.append(link);
  }
  return root;
}
function mapCard(r) {
  const holder = h('div', { class: 'treemap' });
  let lastWidth = 0;
  const observer = new ResizeObserver(() => {
    if (!holder.isConnected) return observer.disconnect();
    const width = Math.round(holder.clientWidth);
    if (!width || width === lastWidth) return;
    lastWidth = width;
    holder.replaceChildren(treemapSvg(r.circles, width));
  });
  observer.observe(holder);
  return h(
    'section',
    { class: 'card map-card' },
    cardHead('Context map', { actions: [h('span', { class: 'card-hint' }, 'Size is storage · color is last write')] }),
    holder,
    freshLegend(r.totals.freshness),
  );
}
// On a circle's page the name opens the read-only viewer; elsewhere it is plain text.
function relationName(name, open) {
  const text = h('span', { class: 'mono truncate', title: name }, name);
  return open ? h('button', { type: 'button', class: 'row-open', dataset: { relation: name }, 'aria-expanded': 'false', onclick: () => open(name) }, text, icon('arrow', 'ic flip')) : text;
}
function tableRow(t, max, circle, open) {
  const review = t.review && t.review.stale ? pill(nf.format(t.review.stale) + ' overdue', 'warn') : null;
  const meta = t.kind === 'view' ? 'view' : num(t.rows) + (t.rows_exact ? '' : '≈') + ' rows · ' + (t.last_write_at ? 'written ' + relTime(t.last_write_at) : 'no writes yet');
  return h(
    'li',
    { class: 'tree-row child' },
    freshDot(t.freshness),
    h('span', { class: 'tree-name' }, relationName(t.name, open), review, rwMeter(t.activity, circle + ' / ' + t.name)),
    sizeBar(t.bytes, max, t.freshness, circle + ' / ' + t.name + ' · ' + bytes(t.bytes)),
    h('span', { class: 'tree-size' }, t.kind === 'view' ? '—' : bytes(t.bytes)),
    h('small', { class: 'tree-meta' }, meta + rwMeta(t.activity)),
  );
}
function filesRow(c, max) {
  const kinds = (c.files.kinds || []).map((k) => k.kind + ' ' + k.count).join(', ');
  return h(
    'li',
    { class: 'tree-row child' },
    freshDot(c.freshness),
    h('span', { class: 'tree-name' }, h('span', null, 'Uploaded files')),
    sizeBar(c.files.bytes, max, c.freshness, 'Uploaded files · ' + bytes(c.files.bytes)),
    h('span', { class: 'tree-size' }, bytes(c.files.bytes)),
    h('small', { class: 'tree-meta' }, plural(c.files.count, 'file') + (kinds ? ' · ' + kinds : '')),
  );
}
function viewRow(name, meta, open) {
  return h('li', { class: 'tree-row child view-row' }, h('span', { class: 'tree-name' }, relationName(name, open)), h('small', { class: 'tree-meta' }, meta));
}
function circleChildren(c, open) {
  const list = h('ul', { class: 'tree-children' });
  const tables = (c.tables || []).filter((t) => t.kind === 'table');
  const max = Math.max(c.bytes, 1);
  for (const t of tables) list.append(tableRow(t, max, c.name, open));
  if (c.files.count) list.append(filesRow(c, max));
  const views = (c.tables || []).filter((t) => t.kind === 'view');
  if (open) list.append(...views.map((v) => viewRow(v.name, 'view', open)), viewRow('_commits', 'view · every commit in this circle', open));
  else if (views.length) list.append(h('li', { class: 'tree-note' }, h('small', null, 'Views: ', views.map((v) => v.name).join(', '))));
  if (!tables.length && !c.files.count) list.append(h('li', { class: 'tree-note' }, h('small', null, 'No tables or files yet.')));
  return list;
}
function circleLine(c, max, tag = 'div') {
  return h(
    tag,
    { class: 'tree-row' },
    freshDot(c.freshness),
    h('span', { class: 'tree-name' }, h('strong', { class: 'truncate', title: c.name }, c.name), trendTag(c.trend), c.review?.stale ? pill(nf.format(c.review.stale) + ' overdue', 'warn') : null, rwMeter(c.activity, c.name)),
    sizeBar(c.bytes, max, c.freshness, c.name + ' · ' + bytes(c.bytes)),
    h('span', { class: 'tree-size' }, bytes(c.bytes)),
    h('small', { class: 'tree-meta' }, num(c.rows) + ' rows · ' + (c.last_activity_at ? 'last write ' + relTime(c.last_activity_at) : 'no writes yet') + rwMeta(c.activity)),
  );
}
function treeCard(r) {
  const max = Math.max(...r.circles.map((c) => c.bytes), 1);
  const list = h('ul', { class: 'tree' });
  for (const c of r.circles) {
    if (c.access === 'data') {
      const details = h('details', { class: 'tree-item' }, circleLine(c, max, 'summary'), circleChildren(c));
      const open = h('a', { href: href('circle', c.slug), class: 'tree-open' }, 'Open ' + c.name, icon('arrow', 'ic flip'));
      details.append(h('div', { class: 'tree-foot' }, open, c.contributors?.length ? h('small', null, 'Top writers: ' + c.contributors.map((p) => p.agent_label || p.author_email).join(', ')) : null));
      list.append(h('li', null, details));
    } else {
      list.append(h('li', { class: 'tree-item locked' }, circleLine(c, max), h('small', { class: 'tree-note' }, icon('lock'), 'Totals only. Join the circle to see its tables.')));
    }
  }
  return h('section', { class: 'card flush tree-card' }, cardHead('Storage', { pad: true, actions: [h('span', { class: 'card-hint' }, 'Largest first')] }), r.totals.activity ? h('div', { class: 'rw-head' }, rwLegend(r.totals.activity)) : null, list);
}
function pulseList(pulse, showCircle = true) {
  if (!pulse.length) return emptyState('clock', 'No commits yet', 'Writes from people and agents show up here.');
  const list = h('ul', { class: 'rows pulse' });
  for (const p of pulse) {
    const who = p.agent_label || p.author_email || 'Unknown';
    const meta = [];
    if (showCircle && p.circle_name) meta.push(p.circle_name);
    meta.push(p.agent_label ? p.agent_label + ' for ' + p.author_email : p.author_email);
    meta.push(p.revert ? 'revert' : p.row_changes_count ? '+' + num(p.row_changes_count) + ' row ' + (p.row_changes_count === 1 ? 'change' : 'changes') : 'schema');
    list.append(
      h(
        'li',
        { class: 'row pulse-row' },
        h('div', { class: 'who' }, avatar(who, 'sm'), h('div', { class: 'who-text' }, h('span', { class: 'truncate-2 pulse-msg' }, p.message), h('small', { class: 'truncate' }, meta.join(' · ')))),
        h('small', { class: 'pulse-time', title: p.created_at ? new Date(p.created_at).toLocaleString() : '' }, relTime(p.created_at)),
      ),
    );
  }
  return list;
}
function pulseCard(pulse) {
  return h('section', { class: 'card flush' }, cardHead('Recent commits', { pad: true }), pulseList(pulse));
}
function proposalCard({ proposals, next_offset }, seq) {
  const card = $('#circle-proposals').content.firstElementChild.cloneNode(true);
  const list = card.querySelector('ul');
  for (const proposal of proposals) {
    const action = async (decision) => {
      approve.disabled = decline.disabled = true;
      try {
        await api('proposals/' + enc(proposal.id) + '/' + decision, 'POST', {});
        if (!current(seq)) return;
        toast(decision === 'approve' ? 'Proposal approved' : 'Proposal declined');
        if (decision === 'approve') await refreshMe();
        await route();
      } catch (error) {
        if (!current(seq)) return;
        toast(error.message);
        approve.disabled = decline.disabled = false;
      }
    };
    const approve = h('button', { type: 'button', onclick: () => action('approve') }, 'Approve');
    const decline = h('button', { type: 'button', class: 'secondary', onclick: () => action('decline') }, 'Decline');
    list.append(h('li', { class: 'proposal-row' },
      h('div', { class: 'proposal-copy' },
        h('h3', null, proposal.kind === 'create_circle' ? 'Create ' + proposal.name : 'Edit description for ' + proposal.circle_name),
        proposal.template && h('p', null, 'Template ' + proposal.template),
        h('p', { class: 'proposal-description' }, proposal.description || 'Empty description'),
        h('small', null, proposal.proposed_by_label || 'Workspace member'),
        proposal.seed_sql && h('details', null,
          h('summary', null, proposal.seed_sql_truncated ? 'Seed SQL (preview truncated)' : 'Seed SQL'),
          h('pre', { class: 'proposal-seed', text: proposal.seed_sql }))),
      h('div', { class: 'proposal-actions' }, approve, decline)));
  }
  if (next_offset !== undefined) card.append(h('p', null, 'More proposals are pending. Review these to see the next set.'));
  return card;
}
async function loadProposals(base, seq) {
  const proposals = [];
  let next_offset = 0;
  // Keep the Overview responsive even with a large backlog or large SQL previews.
  for (let page = 0; page < 20 && current(seq); page++) {
    const result = await api(base + '/proposals?offset=' + next_offset);
    proposals.push(...result.proposals);
    if (result.next_offset === undefined || result.next_offset <= next_offset)
      return { proposals };
    next_offset = result.next_offset;
  }
  return { proposals, next_offset };
}
async function viewOverview(seq) {
  const head = page('Overview', { subtitle: 'What is growing and what is going stale in ' + state.ws.name });
  if (!view.querySelector('.map-card')) mount(seq, head, skeleton(4, 'tiles'), skeleton(5));
  const base = 'workspaces/' + enc(state.ws.slug);
  const [r, review] = await Promise.all([
    api(base + '/radar'),
    isAdmin() ? loadProposals(base, seq) : null,
  ]);
  if (!current(seq)) return;
  const pending = review?.proposals.length ? [proposalCard(review, seq)] : [];
  if (!r.circles.length) {
    return mount(
      seq,
      head,
      ...pending,
      isAdmin()
        ? emptyState('radar', 'Nothing to map yet', 'Create a circle, then connect an agent. What it stores shows up here.', h('button', { type: 'button', onclick: () => editCircle() }, icon('plus'), 'New circle'))
        : emptyState('radar', 'Nothing to map yet', 'Ask an admin of ' + state.ws.name + ' to add you to a circle.'),
    );
  }
  const t = r.totals;
  const overdue = tile('Overdue for review', num(t.stale_rows), t.stale_rows ? 'Rows past their review date' : 'Nothing overdue');
  if (t.stale_rows) overdue.classList.add('warn');
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('Storage', bytes(t.bytes), plural(t.tables, 'table') + ' · ' + plural(t.files, 'file')),
    tile('Rows', num(t.rows), 'Across ' + plural(t.circles, 'circle')),
    tile('Commits this week', num(t.commits_7d), num(t.commits_30d) + ' in the last 30 days'),
    overdue,
  );
  mount(seq, head, ...pending, tiles, mapCard(r), h('div', { class: 'overview-grid' }, treeCard(r), pulseCard(r.pulse)));
}
/* Read-only viewer: one page of one table or view, every value rendered as text. */
function cellView(value) {
  if (value === null) return h('span', { class: 'cell-null' }, 'null');
  if (value === undefined) return pill('Too large to show', 'outline');
  if (typeof value === 'object' && typeof value.$truncated_bytes === 'number') return pill(bytes(value.$truncated_bytes) + ' not shown', 'outline');
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return h('span', { class: 'cell-value truncate' + (typeof value === 'string' ? '' : ' mono'), title: text }, text);
}
function relationViewer(circle, { onOpen, onClose } = {}) {
  const slot = h('div', { class: 'viewer-slot' });
  let run = 0;
  let openName = null;
  const mark = (name) => {
    const parent = slot.parentNode;
    if (!parent) return;
    for (const b of parent.querySelectorAll('.row-open')) b.setAttribute('aria-expanded', String(b.dataset.relation === name));
  };
  function close(name) {
    run++;
    const was = name || openName;
    openName = null;
    mark(null);
    slot.replaceChildren();
    const parent = slot.parentNode;
    if (parent) [...parent.querySelectorAll('.row-open')].find((b) => b.dataset.relation === was)?.focus();
    onClose?.(was);
  }
  function open(name) {
    if (!name) return;
    openName = name;
    const kind = h('span', { class: 'viewer-kind' });
    const body = h('div', { class: 'viewer-body' }, skeleton(3, 'flat'));
    const range = h('span', { class: 'muted small', role: 'status' });
    const previous = btn('Previous', null, 'secondary sm', { disabled: true });
    const next = btn('Next', null, 'secondary sm', { disabled: true });
    const viewerCopy = copyLinkButton({ cls: 'sm viewer-copy' });
    const panel = h(
      'section',
      { class: 'viewer', tabindex: '-1', 'aria-label': 'Rows in ' + name },
      h('div', { class: 'viewer-head' }, h('h3', { class: 'mono truncate', title: name }, name), kind, h('small', null, 'Read-only · stored data is untrusted'), viewerCopy, h('button', { type: 'button', class: 'icon-button sm', 'aria-label': 'Close ' + name, onclick: () => close(name) }, icon('x'))),
      body,
      h('div', { class: 'viewer-foot' }, range, previous, next),
    );
    // Offsets of the pages opened so far. A size-capped page can hold fewer rows than asked for, so
    // Next continues after the last row received instead of skipping a fixed 50.
    async function load(offsets) {
      const mine = ++run;
      const offset = offsets.at(-1);
      body.setAttribute('aria-busy', 'true');
      let r;
      try {
        r = await api('circles/' + enc(circle.id) + '/relations/' + enc(name) + '?limit=50&offset=' + offset);
      } catch (e) {
        if (mine !== run) return;
        body.replaceChildren(h('p', { class: 'muted pad-block' }, 'Could not read ' + name + '. ' + e.message + ' ', btn('Try again', () => load(offsets), 'link')));
        return;
      } finally {
        if (mine === run) body.removeAttribute('aria-busy');
      }
      if (mine !== run) return;
      kind.replaceChildren(pill(r.kind, r.kind === 'table' ? '' : 'accent'));
      const columns = r.columns.map((c) => ({ label: h('span', { class: 'mono', title: c.type }, c.name), cell: (row) => cellView(row[c.name]) }));
      body.replaceChildren(r.rows.length ? table(columns, r.rows, 'Rows in ' + name) : h('p', { class: 'muted pad-block' }, offset ? 'No more rows.' : 'No rows yet.'));
      range.textContent = r.rows.length ? 'Rows ' + nf.format(offset + 1) + '–' + nf.format(offset + r.rows.length) + (r.has_more && r.rows.length < r.limit ? ' · shorter page, rows are large' : '') : '';
      previous.disabled = offsets.length < 2;
      next.disabled = !r.has_more;
      previous.onclick = () => load(offsets.slice(0, -1));
      next.onclick = () => load([...offsets, offset + r.rows.length]);
    }
    slot.replaceChildren(panel);
    mark(name);
    panel.focus({ preventScroll: true });
    load([0]).then(() => panel.isConnected && panel.scrollIntoView({ block: 'nearest' }));
    onOpen?.(name);
  }
  // Rows are disclosures: a second click on the open one closes it.
  const toggle = (name) => (name === openName ? close(name) : open(name));
  return { slot, open, toggle, close, current: () => openName };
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
      card.querySelector('.skeleton').replaceWith(h('div', { class: 'shape-body' }, stats, s.activity ? h('div', { class: 'rw-head' }, rwLegend(s.activity)) : null, circleChildren(s, sharedViewer.toggle), sharedViewer.slot, h('h3', { class: 'section-label' }, 'Recent commits'), pulseList(pulse, false)));
      if (openOnLoad && sharedViewer.current?.() !== openOnLoad) sharedViewer.open(openOnLoad);
    })
    .catch((e) => card.isConnected && card.querySelector('.skeleton')?.replaceWith(h('p', { class: 'muted pad-block' }, e.message)));
  return card;
}

/* Agents: MCP endpoint + bearer tokens (original feature, restyled) */

// A short, stable handle for a workspace's token file, env var and MCP server name. Slugs can end
// in a random suffix (personal-<uuid>, workspace-1a2b3c4d); strip it so the agent writes
// personal.token, not personal-3f9a2c1e-….token. siblings are the user's other workspace slugs:
// only when two of them would collapse to the same handle does a stripped one keep a 6-char tag.
function workspaceHandle(slug, siblings = []) {
  const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const randomTail = /-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[a-z]*[0-9])(?=[0-9]*[a-z])[a-z0-9]{16,}|(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{8,})$/;
  const strip = (s) => {
    let base = clean(s);
    let tail = '';
    for (let m; (m = base.match(randomTail)) && m.index > 0; ) {
      tail = m[0].slice(1) + tail;
      base = base.slice(0, m.index);
    }
    return { base, tail: tail.replace(/-/g, '') };
  };
  const own = clean(slug);
  if (!own) return '';
  const { base, tail } = strip(own);
  if (!tail) return own;
  const clash = siblings.some((other) => clean(other) !== own && (clean(other) === base || strip(other).base === base));
  return clash ? base + '-' + tail.slice(0, 6) : base;
}
// The workspace handle keeps each durable file and bridge entry separate.
function setupCredentialSteps({ origin, file, bootstrap, rotated = false }) {
  const expiry = bootstrap.expires_at
    ? 'at ' + new Date(bootstrap.expires_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    : 'in 10 minutes';
  return [
    '1. Detect your runtime. Prefer native MCP OAuth or a host-managed connector at ' + origin + '/mcp, or a host-provided SHARED_CONTEXT_TOKEN for this hub with the requested access.' +
      (rotated ? '' : ' Verify the connection before using the code.'),
    rotated
      ? '   If rotating a credential in a writable host secret store, exchange the code once and replace the old secret there. Reload the connector or environment so it stops using the revoked value.'
      : '   If your host can securely store a new secret, you may exchange the code once and store the result as SHARED_CONTEXT_TOKEN for this connection.',
    '2. If you have no managed option and your home persists across sessions, exchange the code once and save the credential to ' + file + ' with mode 0600. ' +
      (rotated ? 'Replace the existing dedicated token file atomically and reload any client that cached it.' : 'Make the file private before writing the token.'),
    '3. If your sandbox or container is ephemeral and you have no durable credential option, warn your human now that this connection is session-only and will not survive a fresh turn or container reset. Exchange the code once and keep the token only in memory or the current process environment. For durable access, point your human to native MCP OAuth or a host-managed secret or connector.',
    '',
    'If a code exchange is needed, POST to ' + origin + '/api/tokens/exchange with Authorization: Bearer ' + bootstrap.code + ' and Content-Type: application/json. Send ' +
      (rotated ? 'your host if known' : 'your agent_name and host if known') + ' in the JSON body, or send {}.',
    'The single-use code expires ' + expiry + '. Read the token privately and use the credential destination above without displaying the reply. On 409 or 410 ask your human for a fresh ' + (rotated ? 'rotation' : 'setup') + ' prompt. Never reuse a consumed code.',
    'Never put a permanent credential in prompts, commits, logs, or circle file storage. Send it only to this hub as Authorization: Bearer via your connector, environment, or private token file.',
  ];
}

function promptGuidance(origin, circle) {
  const guide = origin + '/agents.md';
  return [
    'Follow the server’s MCP initialize instructions. Re-read ' + guide + ' at the start of each session and whenever your saved notes mention an older guidance_version.',
    'Do not copy rules, tool lists, or guidance into memory or instruction files. If you save anything, keep only the following pointer line.',
    '',
    'Shared Context at ' + origin + '/mcp. Follow the server’s instructions and re-read ' + guide + ' each session.',
    '',
    'Call discover' + (circle ? ' ' + JSON.stringify({ circle: circle.id }) : '') + ' and follow its output. Confirm you can connect by replying with the circle names and one-line summaries.',
  ];
}

function buildPrompt({ origin, workspaceName, workspaceSlug = '', circle = null, bootstrap }) {
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const url = origin + '/mcp';
  const where = one(workspaceName) + (circle ? ' / circle ' + one(circle.name) + ' (' + circle.slug + ')' : '');
  const slug = String(workspaceSlug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const file = '~/.config/shared-context/' + (slug ? slug + '.token' : 'token');
  const bridgeArgs = '--url ' + url + (slug ? ' --workspace ' + slug : '');
  return [
    '# Shared Context agent quick start',
    '',
    'Connect to Shared Context for ' + where + ' at ' + url + ' (Streamable HTTP MCP).',
    '',
    (circle
      ? 'This setup code grants access only to the circle ' + one(circle.name) + ' and will not cover new circles.'
      : 'This setup code grants access to the entire workspace, including new circles.') +
      ' If records need a separate space, such as work and private, use proposals with action propose_circle to suggest one.',
    '',
    ...setupCredentialSteps({ origin, file, bootstrap }),
    '',
    'For a stdio-only client, download ' + origin + '/sc-mcp.mjs and run it with Node 18+ using ' + bridgeArgs + '. See ' + origin + '/agents.md for client configuration.',
    '',
    ...promptGuidance(origin, circle),
  ].join('\n');
}
// Rotate swaps the secret on the same token, so the agent retains its name and access.
function buildReconnectPrompt({ origin, workspaceName, workspaceSlug = '', bootstrap }) {
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const slug = String(workspaceSlug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const file = '~/.config/shared-context/' + (slug ? slug + '.token' : 'token');
  return [
    '# Reconnect your Shared Context agent',
    '',
    'Reconnect to Shared Context for ' + one(workspaceName) + ' at ' + origin + '/mcp (Streamable HTTP MCP). The current secret works until you exchange the reconnect code. Your name and access stay the same.',
    '',
    ...setupCredentialSteps({ origin, file, bootstrap, rotated: true }),
    '',
    'Use the existing private token path if it differs. Clear a stale SHARED_CONTEXT_TOKEN override if you switch to a file.',
    '',
    ...promptGuidance(origin),
  ].join('\n');
}
// Copy text that is still being produced. ClipboardItem keeps the user gesture alive in
// Safari while the setup code is minted; other browsers fall back to writeText.
async function copyPending(pending) {
  if (window.ClipboardItem && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': pending.then((t) => new Blob([t], { type: 'text/plain' })) })]);
      return true;
    } catch {
      // Fall through to writeText once the text is ready.
    }
  }
  try {
    return await copyText(await pending);
  } catch {
    return false;
  }
}
const ACCESS = { write: 'Read & write', read: 'Read only', admin: 'Admin' };
const scopesFor = (level) => (level === 'admin' ? ['read', 'write', 'admin'] : level === 'write' ? ['read', 'write'] : ['read']);
const levelOf = (s) => (s.includes('admin') ? 'admin' : s.includes('write') ? 'write' : 'read');
// The quick start is the one primary action on the Agents page: pick what the agent may touch,
// copy one prompt, paste it into the agent. The button itself confirms the copy; a single quiet
// line says when the code inside stops working. Nothing else repeats it.
function quickStartCard() {
  const ws = state.ws;
  const circles = state.circles.filter((c) => c.workspace_slug === ws.slug && c.role).sort((a, b) => a.name.localeCompare(b.name));
  const options = { '': 'Entire workspace (includes new circles)' };
  for (const c of circles) options[c.id] = c.name + ' only';
  const scope = selectEl('prompt-scope', options, '');
  const wsAdmin = typeof isAdmin === 'function' ? isAdmin() : false;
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

async function viewAgents(seq) {
  const head = page('Agents', { subtitle: 'AI tools that read and write in ' + state.ws.name });
  const newBtn = h('button', { type: 'button', class: 'secondary sm', onclick: () => mintToken() }, icon('plus'), 'New token');
  const tokensCard = h('section', { class: 'card flush' }, cardHead('Tokens', { pad: true, actions: [newBtn] }), skeleton(3, 'flat'));
  const endpoint = h(
    'section',
    { class: 'card' },
    cardHead('MCP endpoint', { sub: 'Use native MCP OAuth or a host-managed connector for access across sessions' }),
    copyField(location.origin + '/mcp', 'MCP endpoint URL'),
  );
  mount(seq, head, quickStartCard(), tokensCard, endpoint);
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
function tokenScope(t) {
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
      modalBusy = false;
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
      modalBusy = false;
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
          modalBusy = false;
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
      modalBusy = false;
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
      modalBusy = false;
      openModal({
        title: 'Token created',
        size: 'md',
        body: [
          h('p', { class: 'modal-text' }, 'Copy it now. You won’t be able to see it again.'),
          copyField(token, 'Token secret', { primary: true }),
        ],
        footer: [h('button', { type: 'submit' }, 'Done')],
        onSubmit: async () => {
          modalBusy = false;
          closeModal();
        },
        onClose: route,
      });
      dialog.querySelector('.copy-btn').focus();
    },
  });
  syncAll();
}

/* ---------- invite landing (/invite/:token) ---------- */

// An invite to one circle is about that circle; otherwise it is about the workspace.
const inviteTarget = (preview) => (preview.circle_names.length === 1 ? preview.circle_names[0] : preview.workspace_name);
function inviteHero(preview) {
  const single = preview.circle_names.length === 1;
  return h('div', { class: 'invite-hero' },
    wsAvatar({ slug: preview.workspace_slug, name: preview.workspace_name }, 'xl'),
    h('p', { class: 'eyebrow' }, preview.invited_by + (single ? ' invited you to' : ' invited you to join')),
    h('h1', null, inviteTarget(preview)),
    single ? h('p', { class: 'lede' }, 'in ' + preview.workspace_name) : null);
}
async function renderInvite(token) {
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
  if (preview.email_bound) parts.push(h('p', { class: 'note center' }, icon('lock'), 'This invite works with one specific Google account.'));
  const actions = h('div', { class: 'invite-actions' });
  if (!me) {
    const go = h('a', { class: 'button google lg', href: '/auth/google?invite=' + enc(token) }, googleMark(), 'Continue with Google');
    go.onclick = () => rememberJoin(preview);
    actions.append(go);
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

async function switchAccount(token, preview) {
  rememberJoin(preview);
  await fetch('/auth/logout', { method: 'POST' }).catch(() => null);
  location.assign('/auth/google?invite=' + enc(token));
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
    if (e.status === 401) return location.assign('/auth/google?invite=' + enc(token));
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
    mismatch: ['lock', 'Wrong Google account', 'This invite is for a different account than ' + (me?.user.email || 'yours') + '.'],
    error: ['alert', 'Could not load the invite', message || 'Try again in a moment.'],
  }[kind];
  const [ic, title, text] = copy;
  const actions = h('div', { class: 'invite-actions' });
  if (kind === 'mismatch') actions.append(btn('Switch Google account', () => switchAccount(token, preview), 'lg'), h('a', { class: 'button secondary lg', href: '/' }, 'Go to my workspaces'));
  else if (kind === 'error') actions.append(btn('Try again', retry, 'lg'));
  else actions.append(h('a', { class: 'button secondary lg', href: '/' }, me ? 'Go to my workspaces' : 'Go to Shared Context'));
  const hero = h('div', { class: 'invite-hero' }, h('div', { class: 'state-mark ' + kind }, icon(ic)), ws && kind !== 'mismatch' ? h('p', { class: 'eyebrow truncate', title: ws }, ws) : null, h('h1', null, title), h('p', { class: 'lede' }, text));
  card.replaceChildren(hero, actions);
  actions.querySelector('a,button').focus();
}

/* ---------- start ---------- */

document.addEventListener('keydown', (e) => {
  // "/" focuses the member filter when present, like most dashboards.
  if (e.key === '/' && !dialog.open && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) {
    const search = view.querySelector('input[type=search]');
    if (search) {
      e.preventDefault();
      search.focus();
    }
  }
});

boot().catch(fail);
