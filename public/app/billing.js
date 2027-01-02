// Usage and billing.
import { bytes, current, date, enc, limitBytes, nf, num, plural, relDay, state } from './state.js';
import { btn, cardHead, emptyState, h, hue, icon, mount, page, pill, skeleton, svg, table, tile, view } from './dom.js';
import { api } from './api.js';
import { href, parseHash, updateHashParams } from './nav.js';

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
        spec('Max file size', limitBytes(tier.max_upload_bytes)),
        spec('History kept', tier.history_retention_days ? plural(tier.history_retention_days, 'day') : 'Unlimited'),
        spec('Requests per minute', num(tier.requests_per_minute))),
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

export async function viewUsage(seq) {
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
