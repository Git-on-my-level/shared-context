// DOM building blocks: elements, icons, page and card layout, toast and clipboard.
// Every node is created through h()/svg() and all user text goes through textContent (strict CSP).
import { current, nf, plural, state } from './state.js';

export const $ = (selector, root = document) => root.querySelector(selector);
const SVGNS = 'http://www.w3.org/2000/svg';
export const view = $('#view');

/* ---------- DOM helpers ---------- */

export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) setProps(node, props);
  append(node, children);
  return node;
}
export function svg(tag, attrs = {}, ...children) {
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
export function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}
export function icon(name, cls = 'ic') {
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
export function btn(text, onclick, cls = '', extra = {}) {
  return h('button', { type: 'button', class: cls, onclick, ...extra }, text);
}
export function initials(text) {
  const base = String(text || '?').split('@')[0].replace(/[^\p{L}\p{N} ._-]/gu, '');
  const parts = base.split(/[ ._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}
export function hue(text) {
  let n = 0;
  for (const ch of String(text)) n = (n * 31 + ch.codePointAt(0)) >>> 0;
  return 'tone-' + (n % 6);
}
export function avatar(text, cls = '') {
  return h('span', { class: 'avatar ' + hue(text) + ' ' + cls, 'aria-hidden': 'true' }, initials(text));
}
// Colored by slug, which never changes, so a rename keeps the color and same-named workspaces differ.
export function wsAvatar(ws, cls = '') {
  return h('span', { class: 'ws-avatar ' + cls + ' ' + hue(ws.slug), 'aria-hidden': 'true' }, initials(ws.name));
}
export function wsLine(ws) {
  return (ws.owner_name === null ? 'Yours' : 'Shared by ' + ws.owner_name) + ' · ' + plural(ws.circles_count, 'circle');
}
export function pill(text, tone = '') {
  return h('span', { class: 'pill ' + tone }, text);
}

/* ---------- toast ---------- */

export const toastEl = $('#toast');
let toastTimer;
export function toast(text, tone = '') {
  clearTimeout(toastTimer);
  const dialog = $('#modal');
  (dialog.open ? dialog : document.body).append(toastEl);
  toastEl.className = 'toast ' + tone;
  toastEl.replaceChildren(tone === 'error' ? icon('alert') : icon('check'), h('span', null, text));
  toastEl.hidden = false;
  toastTimer = setTimeout(() => (toastEl.hidden = true), tone === 'error' ? 6000 : 3200);
}
export function fail(e) {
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
export function copyField(value, label, { primary = false, onCopied } = {}) {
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
export function copyButton(label, getValue, { primary = false, cls = '', announce = 'Copied to clipboard', onFail } = {}) {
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

// A compact "Copy link" button that copies location.href. On a clipboard-blocked environment the
// caller's fallbackSlot is filled with a selectable copy field; the live region announces either
// outcome to assistive tech.
export function copyLinkButton({ cls = 'sm', label = 'Copy link', fallbackSlot } = {}) {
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
// Copy text that is still being produced. ClipboardItem keeps the user gesture alive in
// Safari while the setup code is minted; other browsers fall back to writeText.
export async function copyPending(pending) {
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

/* ---------- page and card layout ---------- */

export function showOnly(id) {
  for (const s of ['boot', 'signin', 'invite', 'app']) $('#' + s).hidden = s !== id;
}
export function page(title, { subtitle, actions, eyebrow } = {}) {
  const head = h('header', { class: 'page-head' });
  const titles = h('div', { class: 'page-titles' });
  if (eyebrow) titles.append(eyebrow);
  titles.append(h('h1', { class: 'truncate-2' }, title));
  if (subtitle) titles.append(h('p', { class: 'page-sub' }, subtitle));
  head.append(titles);
  if (actions?.length) head.append(h('div', { class: 'page-actions' }, actions));
  return head;
}
export function mount(seq, ...nodes) {
  if (!current(seq)) return false;
  view.replaceChildren(...nodes);
  document.title = (nodes[0]?.querySelector?.('h1')?.textContent || 'Shared Context') + ' · ' + (state.ws?.name || 'Shared Context');
  return true;
}
export function skeleton(rows = 4, cls = '') {
  return h('div', { class: 'skeleton ' + cls, 'aria-busy': 'true', 'aria-label': 'Loading' }, Array.from({ length: rows }, () => h('div', { class: 'sk-row' })));
}
// One card header everywhere: title, optional count, optional actions on the right and an
// optional one-line description underneath.
export function cardHead(title, { count, sub, actions, pad = false } = {}) {
  const head = h('div', { class: 'card-head' + (pad ? ' pad' : '') }, h('h2', null, title));
  if (count != null) head.append(h('span', { class: 'count' }, nf.format(count)));
  if (actions?.length) head.append(h('div', { class: 'card-actions' }, actions));
  if (sub) head.append(h('p', { class: 'card-sub' }, sub));
  return head;
}
// A labelled segmented control built from native radios: keyboard arrows, form data and
// screen readers work as they do for any radio group.
let uid = 0;
export function choiceField(labelText, name, options, value) {
  const seg = h('div', { class: 'segmented' });
  for (const [k, v] of Object.entries(options)) {
    const id = 'ch' + ++uid;
    seg.append(h('input', { type: 'radio', name, value: k, id, checked: k === value }), h('label', { for: id }, v));
  }
  return h('fieldset', { class: 'field choice' }, h('legend', null, labelText), seg);
}
export function emptyState(iconName, title, text, action) {
  return h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, icon(iconName)), h('h3', null, title), text ? h('p', null, text) : null, action || null);
}
export function errorState(e, retry) {
  return h('div', { class: 'empty error' }, h('div', { class: 'empty-icon' }, icon('alert')), h('h3', null, e.status === 404 ? 'Not found' : e.status === 403 ? 'No access' : 'Could not load this page'), h('p', null, e.message), retry ? btn('Try again', retry, 'secondary') : null);
}
export function tile(label, value, hint) {
  return h('div', { class: 'tile' }, h('span', { class: 'tile-label' }, label), h('strong', { class: 'tile-value' }, value), h('small', null, hint));
}
// rowLink marks a table whose first cell links somewhere; a click anywhere on the row follows that link.
export function table(columns, rows, caption, { rowLink = false } = {}) {
  const t = h('table', { class: 'data' }, h('caption', { class: 'sr-only' }, caption));
  const thead = h('thead', null, h('tr', null, columns.map((c) => h('th', { scope: 'col', class: c.num ? 'num' : '' }, c.label))));
  const tbody = h('tbody');
  for (const r of rows) tbody.append(h('tr', { class: rowLink ? 'row-link' : null, onclick: rowLink ? followRowLink : null }, columns.map((c, i) => (i === 0 ? h('th', { scope: 'row' }, c.cell(r)) : h('td', { class: c.num ? 'num' : '' }, c.cell(r))))));
  t.append(thead, tbody);
  return h('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': caption }, t);
}
export function followRowLink(e) {
  // The link handles its own clicks, and dragging to select text is not a click on the row.
  if (!e.target.closest('a') && getSelection().isCollapsed) e.currentTarget.querySelector('a').click();
}
