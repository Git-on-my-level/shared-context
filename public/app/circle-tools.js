// Tools on a circle’s page: JSON export, schema & trash, cross-table search and the read-only viewer.
import { bytes, date, enc, isAdmin, nf, plural, relFuture, relTime, state } from './state.js';
import { btn, cardHead, copyLinkButton, fail, h, icon, pill, skeleton, table, toast } from './dom.js';
import { closeModal, confirmModal, openModal } from './modal.js';
import { route } from './nav.js';
import { ApiError, api } from './api.js';

// Strip filename from a Content-Disposition response header. Accepts filename*= (RFC 5987) and
// the plain filename= form; returns null when neither is present.
export function parseAttachmentFilename(disposition) {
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
export function exportJsonButton(circle, { errorSlot, fetchImpl = fetch, createObjectUrl, revokeObjectUrl } = {}) {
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
export function schemaTrashPanel(circle, { canWrite, archived = false, onReloaded, onClose, api: apiFn = api, preloaded = null } = {}) {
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
export function crossTableSearch(circle, { viewer, api: apiFn = api } = {}) {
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

/* One commit: who, when, what changed, and a single Revert button. */
const OPS = { INSERT: ['Added', 'accent'], UPDATE: ['Changed', ''], DELETE: ['Deleted', 'warn'] };
function changeView(change) {
  const before = change.before_diff || {};
  const after = change.after_diff || {};
  const [label, tone] = OPS[change.op] || [change.op, ''];
  const key = Object.entries(change.pk || {}).map(([k, v]) => k + ' ' + (typeof v === 'object' ? JSON.stringify(v) : v)).join(', ');
  const columns = [{ label: 'Column', cell: (name) => h('span', { class: 'mono' }, name) }];
  if (change.op !== 'INSERT') columns.push({ label: 'Before', cell: (name) => cellView(before[name]) });
  if (change.op !== 'DELETE') columns.push({ label: 'After', cell: (name) => cellView(after[name]) });
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return h('li', { class: 'commit-change' },
    h('div', { class: 'who-line' }, pill(label, tone), h('span', { class: 'mono truncate', title: change.table_name + ' ' + key }, change.table_name + (key ? ' · ' + key : ''))),
    names.length ? table(columns, names, label + ' row in ' + change.table_name) : h('p', { class: 'muted small' }, 'Values are no longer stored.'));
}
// The server decides. This only hides the button from people it would refuse: editors can undo
// commits made by them or their agents, circle owners and workspace admins any commit.
export function canRevert(circle, commit, changes) {
  if (!circle.role || circle.archived_at || commit.revertable === false) return false;
  if (!changes.length && !commit.schema_changes?.length) return false;
  return circle.role === 'owner' || isAdmin() || (circle.role === 'editor' && commit.author_email === state.user.email);
}
export async function commitModal(circle, commitId) {
  const path = 'circles/' + enc(circle.id) + '/history/' + enc(commitId);
  const body = h('div', { class: 'commit-view' }, skeleton(3, 'flat'));
  const revert = btn('Revert commit', null, 'danger', { hidden: true });
  openModal({ title: 'Commit', size: 'md', body, footer: [btn('Close', () => closeModal(), 'secondary'), revert] });
  let result;
  try {
    result = await api(path);
  } catch (e) {
    body.replaceChildren(h('p', { class: 'muted' }, e.message));
    return;
  }
  const { commit, changes } = result;
  const who = commit.author_agent_label ? commit.author_agent_label + ' for ' + commit.author_email : commit.author_email;
  const list = h('ul', { class: 'commit-changes' }, changes.map(changeView));
  const count = h('p', { class: 'muted small', role: 'status' });
  const more = btn('Show more', null, 'secondary sm');
  let shown = changes.length;
  const sync = (received) => {
    count.textContent = 'Showing ' + nf.format(shown) + ' of ' + plural(commit.row_changes_count, 'row change');
    count.hidden = shown >= commit.row_changes_count;
    more.hidden = count.hidden || !received;
  };
  more.onclick = async () => {
    more.disabled = true;
    try {
      const page = await api(path + '?offset=' + shown);
      list.append(...page.changes.map(changeView));
      shown += page.changes.length;
      sync(page.changes.length);
    } catch (e) {
      fail(e);
    } finally {
      more.disabled = false;
    }
  };
  sync(changes.length);
  const schema = (Array.isArray(commit.schema_changes) ? commit.schema_changes : [])
    .map((s) => h('li', null, String(s.action).replaceAll('_', ' ') + ' ', h('span', { class: 'mono' }, [s.table, s.column, s.name].filter(Boolean).join(' · '))));
  const view = h('div', { class: 'commit-view' },
    h('p', { class: 'commit-message' }, commit.message),
    h('p', { class: 'muted small' }, who + ' · ' + new Date(commit.created_at).toLocaleString() + (commit.reverts_commit_id ? ' · Revert of ' + commit.reverts_commit_id.slice(0, 8) : '')),
    commit.warning ? h('p', { class: 'note' }, icon('alert'), commit.warning) : null,
    schema.length ? h('ul', { class: 'commit-schema', 'aria-label': 'Schema changes' }, schema) : null,
    changes.length ? list : h('p', { class: 'muted' }, 'No row changes recorded.'),
    count, more,
    typeof commit.sql_text === 'string' && commit.sql_text ? h('details', { class: 'disclosure' }, h('summary', null, 'SQL'), h('pre', { class: 'proposal-seed' }, commit.sql_text)) : null);
  body.replaceChildren(view);
  revert.hidden = !canRevert(circle, commit, changes);
  revert.onclick = () => confirmModal({
    title: 'Revert this commit?',
    text: 'This undoes “' + commit.message + '” with a new commit. History keeps both. It stops if the same rows changed since.',
    action: 'Revert commit',
    work: async () => {
      const done = await api(path + '/revert', 'POST', {});
      toast(done.schema_not_reverted ? 'Row changes reverted. Table changes stay in place.' : 'Commit reverted');
      route();
    },
  });
}

/* Stored files. People can open them; agents manage them. */
export async function downloadFile(circle, fileId) {
  // Open the tab inside the click. Browsers block one opened after the request.
  const tab = window.open('', '_blank');
  try {
    const { download_url } = await api('circles/' + enc(circle.id) + '/files/' + enc(fileId) + '/download');
    if (!tab) return location.assign(download_url);
    tab.opener = null;
    tab.location.replace(download_url);
  } catch (e) {
    tab?.close();
    fail(e);
  }
}
function downloadButton(circle, fileId, name) {
  return btn('Download', () => downloadFile(circle, fileId), 'secondary sm', { 'aria-label': 'Download ' + name });
}
export async function filesModal(circle) {
  const list = h('ul', { class: 'rows' });
  const more = btn('Load more', null, 'secondary sm', { hidden: true });
  const body = h('div', { class: 'commit-view' }, skeleton(3, 'flat'));
  openModal({ title: 'Uploaded files', size: 'md', body, footer: [btn('Close', () => closeModal(), 'secondary')] });
  let offset = 0;
  const load = async () => {
    more.disabled = true;
    try {
      const { files, truncated } = await api('circles/' + enc(circle.id) + '/files?limit=50&offset=' + offset);
      offset += files.length;
      list.append(...files.map((f) => h('li', { class: 'row' },
        h('div', { class: 'who-text' }, h('span', { class: 'truncate', title: f.filename }, f.filename),
          h('small', null, bytes(f.size_bytes) + ' · ' + date(f.created_at))),
        downloadButton(circle, f.file_id, f.filename))));
      more.hidden = !truncated || !files.length;
      if (offset) body.replaceChildren(list, more);
      else body.replaceChildren(h('p', { class: 'muted' }, 'No files yet.'));
    } catch (e) {
      if (offset) fail(e);
      else body.replaceChildren(h('p', { class: 'muted' }, e.message));
    } finally {
      more.disabled = false;
    }
  };
  more.onclick = load;
  await load();
}

/* Read-only viewer: one page of one table or view, every value rendered as text. */
export function cellView(value) {
  if (value === null) return h('span', { class: 'cell-null' }, 'null');
  if (value === undefined) return pill('Too large to show', 'outline');
  if (typeof value === 'object' && typeof value.$truncated_bytes === 'number') return pill(bytes(value.$truncated_bytes) + ' not shown', 'outline');
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return h('span', { class: 'cell-value truncate' + (typeof value === 'string' ? '' : ' mono'), title: text }, text);
}
export function relationViewer(circle, { onOpen, onClose } = {}) {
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
      if (name === 'files' && r.columns.some((c) => c.name === 'file_id'))
        columns.push({ label: h('span', { class: 'sr-only' }, 'Download'), cell: (row) => (row.file_id ? downloadButton(circle, row.file_id, row.title || row.filename || 'file') : null) });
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
