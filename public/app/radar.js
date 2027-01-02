// Overview: a high-level "disk usage tree" of the workspace. Abstract shapes only:
// sizes, row counts, freshness and commit pulse. No rows, no SQL.
import { bytes, current, enc, isAdmin, nf, num, plural, relTime, state } from './state.js';
import {
  $, avatar, cardHead, emptyState, h, icon, mount, page, pill, skeleton, svg, tile, toast, view,
} from './dom.js';
import { api, refreshMe } from './api.js';
import { href, route } from './nav.js';
import { editCircle, setPendingProposals } from './chrome.js';
import { commitModal } from './circle-tools.js';

export const FRESH = {
  active: { label: 'Active', hint: 'Written in the last 7 days' },
  quiet: { label: 'Quiet', hint: 'Last write 8–30 days ago' },
  stale: { label: 'Going stale', hint: 'No writes for 30+ days' },
  empty: { label: 'Empty', hint: 'Nothing written yet' },
};
const TREND = {
  up: ['↑', 'Growing'],
  down: ['↓', 'Slowing'],
};
export function freshDot(f) {
  return h('span', { class: 'fresh-dot fr-' + f, title: FRESH[f].label + ' · ' + FRESH[f].hint, 'aria-hidden': 'true' });
}
// Only movement is worth a word: growing or slowing. New, steady and idle circles stay quiet.
export function trendTag(t) {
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
export function rwLegend(a) {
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
function filesRow(c, max, openFiles) {
  const kinds = (c.files.kinds || []).map((k) => k.kind + ' ' + k.count).join(', ');
  return h(
    'li',
    { class: 'tree-row child' },
    freshDot(c.freshness),
    h('span', { class: 'tree-name' }, openFiles
      ? h('button', { type: 'button', class: 'files-open', 'aria-haspopup': 'dialog', onclick: openFiles }, 'Uploaded files', icon('arrow', 'ic flip'))
      : h('span', null, 'Uploaded files')),
    sizeBar(c.files.bytes, max, c.freshness, 'Uploaded files · ' + bytes(c.files.bytes)),
    h('span', { class: 'tree-size' }, bytes(c.files.bytes)),
    h('small', { class: 'tree-meta' }, plural(c.files.count, 'file') + (kinds ? ' · ' + kinds : '')),
  );
}
function viewRow(name, meta, open) {
  return h('li', { class: 'tree-row child view-row' }, h('span', { class: 'tree-name' }, relationName(name, open)), h('small', { class: 'tree-meta' }, meta));
}
export function circleChildren(c, open, openFiles) {
  const list = h('ul', { class: 'tree-children' });
  const tables = (c.tables || []).filter((t) => t.kind === 'table');
  const max = Math.max(c.bytes, 1);
  for (const t of tables) list.append(tableRow(t, max, c.name, open));
  if (c.files.count) list.append(filesRow(c, max, openFiles));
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
// open(commit) makes each message a button for the commit's changes.
export function pulseList(pulse, showCircle = true, open = null) {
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
        h('div', { class: 'who' }, avatar(who, 'sm'), h('div', { class: 'who-text' }, open
          ? h('button', { type: 'button', class: 'pulse-open', 'aria-haspopup': 'dialog', onclick: () => open(p) }, h('span', { class: 'truncate-2 pulse-msg' }, p.message))
          : h('span', { class: 'truncate-2 pulse-msg' }, p.message), h('small', { class: 'truncate' }, meta.join(' · ')))),
        h('small', { class: 'pulse-time', title: p.created_at ? new Date(p.created_at).toLocaleString() : '' }, relTime(p.created_at)),
      ),
    );
  }
  return list;
}
function pulseCard({ pulse, circles }) {
  const open = (p) => {
    const c = circles.find((c) => c.slug === p.circle_slug);
    if (c) commitModal(c, p.id);
  };
  return h('section', { class: 'card flush' }, cardHead('Recent commits', { pad: true }), pulseList(pulse, true, open));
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
export async function loadProposals(base, seq) {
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
export async function viewOverview(seq) {
  const head = page('Overview', { subtitle: 'What is growing and what is going stale in ' + state.ws.name });
  if (!view.querySelector('.map-card')) mount(seq, head, skeleton(4, 'tiles'), skeleton(5));
  const base = 'workspaces/' + enc(state.ws.slug);
  const [r, review] = await Promise.all([
    api(base + '/radar'),
    isAdmin() ? loadProposals(base, seq) : null,
  ]);
  if (!current(seq)) return;
  if (review) setPendingProposals(state.ws.id, review.proposals.length, review.next_offset !== undefined);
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
  mount(seq, head, ...pending, tiles, mapCard(r), h('div', { class: 'overview-grid' }, treeCard(r), pulseCard(r)));
}
