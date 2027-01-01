import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';

// Shared source + picker (matches the human-viewer-and-controls style).
const js = readFileSync('public/app.js', 'utf8');
const css = readFileSync('public/app.css', 'utf8');
const html = readFileSync('public/index.html', 'utf8');
const pick = (fn: string) => {
  const start = js.indexOf('function ' + fn + '(');
  assert.ok(start >= 0, fn + ' exists');
  return js.slice(start, js.indexOf('\n}\n', start) + 2);
};

/* ---------- strict CSP: re-run the project rule on the updated file ---------- */

test('strict CSP: no inline scripts, onclick attrs, innerHTML or inline styles', async () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /\son\w+=|<style|style=/i);
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|style:\s*['"{]|setAttribute\(\s*['"](?:style|on)/);
  for (const cls of ['.row-open', '.viewer-head', '.viewer-foot', '.cell-value', '.cell-null', '.schema-lock', '.copy-fallback', '.schema-trash', '.cross-search', '.copy-link-btn', '.export-json-btn']) {
    assert.ok(css.includes(cls), 'CSS has ' + cls);
  }
});

/* ---------- fake DOM used by behavioural tests ---------- */

class FakeEvent {
  defaultPrevented = false;
  currentTarget: El;
  key?: string;
  constructor(el: El, key?: string) {
    this.currentTarget = el;
    this.key = key;
  }
  preventDefault() { this.defaultPrevented = true; }
}

class El {
  tag: string;
  children: (El | string)[] = [];
  className = '';
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  checked = false;
  readOnly = false;
  tabindex = '';
  parentNode: El | null = null;
  isRoot = false;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  listeners: Record<string, Function[]> = {};
  onclick?: (e?: FakeEvent) => unknown;
  onchange?: (e?: FakeEvent) => void;
  oninput?: (e?: FakeEvent) => void;
  onkeydown?: (e: FakeEvent) => void;
  onsubmit?: (e: FakeEvent) => void;
  onfocus?: () => void;
  ariaBusy = '';
  classList: { toggle: (c: string, force?: boolean) => void; add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
  constructor(tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) {
    this.tag = tag;
    const self = this;
    this.classList = {
      contains: (c) => self.className.split(/\s+/).includes(c),
      add: (c) => { if (!self.classList.contains(c)) self.className = (self.className + ' ' + c).trim(); },
      remove: (c) => { self.className = self.className.split(/\s+/).filter((x) => x !== c).join(' '); },
      toggle: (c, force) => {
        const has = self.classList.contains(c);
        const want = force !== undefined ? force : !has;
        if (want && !has) self.classList.add(c);
        if (!want && has) self.classList.remove(c);
      },
    };
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') this.className = String(v);
        else if (k === 'text') this.textContent = String(v);
        else if (k === 'dataset') Object.assign(this.dataset, v as Record<string, string>);
        else if (k.startsWith('on')) (this as any)[k] = v;
        else if (['value', 'checked', 'disabled', 'hidden', 'readOnly', 'required', 'selected', 'open'].includes(k)) (this as any)[k] = v;
        else this.attrs[k] = String(v);
      }
    }
    this.append(...children);
  }
  append(...more: unknown[]) {
    for (const c of (more as unknown[]).flat(Infinity)) {
      if (c == null || c === false) continue;
      if (c instanceof El) {
        c.parentNode = this;
        this.children.push(c);
      } else {
        this.children.push(String(c));
      }
    }
  }
  prepend(...more: unknown[]) {
    const list: (El | string)[] = [];
    for (const c of (more as unknown[]).flat(Infinity)) {
      if (c == null || c === false) continue;
      if (c instanceof El) {
        c.parentNode = this;
        list.push(c);
      } else {
        list.push(String(c));
      }
    }
    this.children.unshift(...list);
  }
  replaceChildren(...more: unknown[]) {
    for (const c of this.children) if (c instanceof El) c.parentNode = null;
    this.children = [];
    this.append(...more);
  }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
    if (k === 'aria-busy') this.ariaBusy = String(v);
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
    if (k === 'aria-busy') this.ariaBusy = '';
  }
  focus() {}
  select() {}
  click() { return this.onclick?.(new FakeEvent(this)); }
  addEventListener(name: string, fn: Function) {
    (this.listeners[name] ||= []).push(fn);
  }
  removeEventListener(name: string, fn: Function) {
    this.listeners[name] = (this.listeners[name] || []).filter((x) => x !== fn);
  }
  dispatch(name: string, event?: unknown) {
    for (const fn of this.listeners[name] || []) fn(event || new FakeEvent(this));
  }
  scrollIntoView() {}
  get isConnected(): boolean {
    let n: El | null = this;
    while (n) {
      if (n.isRoot) return true;
      n = n.parentNode;
    }
    return false;
  }
  all(): El[] {
    return [this, ...this.children.flatMap((c) => (c instanceof El ? c.all() : []))];
  }
  text(): string {
    let out = this.textContent + this.value;
    for (const c of this.children) out += c instanceof El ? c.text() : String(c ?? '');
    return out;
  }
  matches(selector: string): boolean {
    const s = selector.trim();
    if (s.startsWith('.')) return this.className.split(/\s+/).includes(s.slice(1));
    if (s === 'input:checked') return this.tag === 'input' && !!this.checked;
    return this.tag === s;
  }
  querySelector(selector: string): El | null {
    for (const e of this.all()) if (e !== this && e.matches(selector)) return e;
    return null;
  }
  querySelectorAll(selector: string): El[] {
    return this.all().filter((e) => e !== this && e.matches(selector));
  }
}

function makeH() {
  return (tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) => new El(tag, props, ...children);
}

// A set of lightweight stand-ins for the helpers picked functions call. Unused keys are harmless.
function commonDeps(overrides: Record<string, unknown> = {}) {
  const h = makeH();
  const icon = (_name?: string, cls?: string) => h('svg', { class: cls || 'ic' });
  const pill = (text: string, tone = '') => h('span', { class: ('pill ' + tone).trim() }, text);
  const btn = (text: unknown, onclick: unknown, cls = '') => {
    const b = h('button', { type: 'button', class: cls, onclick }, text as any);
    return b;
  };
  const skeleton = (_rows = 3, cls = '') => h('div', { class: ('skeleton ' + cls).trim() });
  const cardHead = (title: string) => h('div', { class: 'card-head' }, h('h2', null, title));
  const nf = { format: (n: number) => String(n) };
  const compact = nf;
  const plural = (n: number, one: string, many = one + 's') => String(n) + ' ' + (n === 1 ? one : many);
  const date = (v: string | null) => (v ? v : '');
  const relFuture = (v: string | null) => (v ? 'in ' + v : 'expired');
  const relTime = (v: string | null) => (v ? v : 'never');
  const copyField = (value: string, label: string) => h('div', { class: 'copy-field' }, h('input', { value, class: 'mono', readOnly: true, 'aria-label': label }));
  const matchMedia = () => ({ matches: false });
  class ApiError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status; } }
  const toast = () => {};
  const defaults: Record<string, unknown> = {
    h,
    icon,
    pill,
    btn,
    skeleton,
    cardHead,
    nf,
    compact,
    plural,
    date,
    relFuture,
    relTime,
    copyField,
    matchMedia,
    ApiError,
    toast,
    enc: encodeURIComponent,
    state: { ws: { slug: 'acme', name: 'Acme' }, user: { email: 'me@acme' } },
    setTimeout: (_fn: () => void) => 0,
    clearTimeout: () => {},
    api: async () => ({}),
    fetch: async () => new Response(),
    copyText: async () => true,
  };
  for (const [k, v] of Object.entries(overrides)) defaults[k] = v;
  return defaults;
}

function evalFns<T extends Record<string, unknown>>(names: string[], extras: Record<string, unknown> = {}) {
  const deps = commonDeps(extras);
  const source = names.map(pick).join('\n');
  return new Function(...Object.keys(deps), source + '\nreturn { ' + names.join(', ') + ' };')(...Object.values(deps)) as T;
}

/* ---------- deep-link helpers: parseHash + updateHashParams ---------- */

test('parseHash extracts workspace, view, sub and query params from the hash', async () => {
  for (const [input, want] of [
    ['', { ws: null, view: 'circles', sub: null, t: null, panel: null, commit: null }],
    ['#/acme', { ws: 'acme', view: 'circles', sub: null, t: null, panel: null, commit: null }],
    ['#/acme/circle/family', { ws: 'acme', view: 'circle', sub: 'family', t: null, panel: null, commit: null }],
    ['#/acme/circle/family?t=people', { ws: 'acme', view: 'circle', sub: 'family', t: 'people', panel: null, commit: null }],
    ['#/acme/circle/family?panel=ddl&t=people', { ws: 'acme', view: 'circle', sub: 'family', t: 'people', panel: 'ddl', commit: null }],
    ['#/acme/circle/family?commit=c123', { ws: 'acme', view: 'circle', sub: 'family', t: null, panel: null, commit: 'c123' }],
    ['#/acme/circle/japan%20trip?t=itinerary', { ws: 'acme', view: 'circle', sub: 'japan trip', t: 'itinerary', panel: null, commit: null }],
  ] as [string, Record<string, string | null>][]) {
    const loc = { hash: input };
    const parseHash = new Function('location', pick('parseHash') + '\nreturn parseHash;')(loc);
    const r = parseHash();
    assert.deepEqual(
      { ws: r.ws, view: r.view, sub: r.sub, t: r.params.get('t'), panel: r.params.get('panel'), commit: r.params.get('commit') },
      want,
      input,
    );
  }
});

test('updateHashParams rewrites only the query-string portion via replaceState', async () => {
  const loc = { hash: '#/acme/circle/family?keep=1' };
  const calls: { url: string }[] = [];
  const hist = { replaceState: (_s: unknown, _t: string, url: string) => {
    calls.push({ url });
    const hashIndex = url.indexOf('#');
    loc.hash = hashIndex >= 0 ? url.slice(hashIndex) : url;
  } };
  const make = new Function(
    'location', 'history', 'enc',
    pick('parseHash') + '\n' + pick('updateHashParams') + '\nreturn { updateHashParams, parseHash };',
  );
  const api = make(loc, hist, encodeURIComponent);

  api.updateHashParams({ t: 'people' });
  assert.ok(loc.hash.includes('t=people'), 'sets t');
  assert.ok(loc.hash.includes('keep=1'), 'keeps existing params');

  api.updateHashParams({ panel: 'ddl' });
  assert.ok(loc.hash.includes('panel=ddl') && loc.hash.includes('t=people'));

  api.updateHashParams({ t: null });
  assert.ok(!loc.hash.includes('t=people'), 'null removes the key');
  assert.ok(loc.hash.includes('panel=ddl'));

  // No change when target equals current.
  const before = calls.length;
  api.updateHashParams({ panel: 'ddl' });
  assert.equal(calls.length, before, 'no-op does not call replaceState');

  // Empty removes.
  api.updateHashParams({ panel: '' });
  assert.ok(!loc.hash.includes('panel'), 'empty removes the key');

  // No query string when every param is cleared.
  api.updateHashParams({ keep: null });
  assert.equal(loc.hash, '#/acme/circle/family');
});

/* ---------- former workspace slugs in links ---------- */

function router(hash: string, { pathname = '/', stored = 'beta', joining = null as string | null } = {}) {
  const location = { hash, pathname };
  const toasts: string[] = [];
  const views: { view: string; sub: string | null; t: string | null }[] = [];
  const storage: Record<string, string | null> = {
    ws: stored, join: joining && JSON.stringify({ slug: joining, name: 'Joined', at: Date.now() }),
  };
  const show = (_seq: number, r: { view: string; sub: string | null; params: URLSearchParams }) => {
    views.push({ view: r.view, sub: r.sub, t: r.params.get('t') });
  };
  const state = {
    user: {}, ws: null as { id: string; slug: string } | null, wsCircles: [] as string[], wsCirclesFor: null as string | null,
    // Beta comes first, so a missed alias would open the wrong workspace.
    workspaces: [{ id: '2', slug: 'beta' }, { id: '1', slug: 'apex', aliases: ['acme', 'first'] }],
  };
  const deps = {
    location, state, enc: encodeURIComponent, STORE_WS: 'ws', STORE_JOIN: 'join',
    history: { replaceState(_s: unknown, _t: string, url: string) {
      const at = url.indexOf('#');
      if (at > 0) location.pathname = url.slice(0, at);
      location.hash = url.slice(at);
    } },
    localStorage: { getItem: (k: string) => storage[k] ?? null, setItem: (k: string, v: string) => { storage[k] = v; }, removeItem: (k: string) => { delete storage[k]; } },
    toast: (text: string) => toasts.push(text), setTimeout: () => {}, closeMenu() {}, renderChrome() {}, renderSideCircles() {},
    renderNoWorkspace() {}, fetchWsCircles: async () => {}, view: {}, errorState() {},
    viewOverview: show, viewCircles: show, viewCircle: show, viewMembers: show, viewUsage: show, viewAgents: show,
  };
  const source = 'let renderSeq = 0;\n' + js.match(/^const findWorkspace = .*$/m)![0] + '\n' +
    ['parseHash', 'linkedWorkspace', 'href', 'pickInitialWorkspace', 'safeGet', 'safeSet', 'setWorkspace'].map(pick).join('\n') +
    '\nasync ' + pick('route') + '\nreturn { pickInitialWorkspace, route };';
  const api = new Function(...Object.keys(deps), source)(...Object.values(deps)) as { pickInitialWorkspace(): void; route(): Promise<void> };
  return { ...api, location, state, storage, toasts, views };
}

test('opening a bookmark with a former workspace slug keeps the requested view', async () => {
  for (const [hash, want, view] of [
    ['#/acme/circle/general', '#/apex/circle/general', { view: 'circle', sub: 'general', t: null }],
    ['#/first/circle/japan%20trip?t=a%2Fb&panel=ddl', '#/apex/circle/japan%20trip?t=a%2Fb&panel=ddl', { view: 'circle', sub: 'japan trip', t: 'a/b' }],
    ['#/acme/members', '#/apex/members', { view: 'members', sub: null, t: null }],
    ['#acme', '#/apex', { view: 'circles', sub: null, t: null }],
    ['#/apex/circle/general', '#/apex/circle/general', { view: 'circle', sub: 'general', t: null }],
  ] as const) {
    const app = router(hash);
    app.pickInitialWorkspace();
    await app.route();
    assert.equal(app.location.hash, want);
    assert.equal(app.state.ws!.slug, 'apex');
    assert.equal(app.storage.ws, 'apex');
    assert.deepEqual(app.views, [view]);
    assert.deepEqual(app.toasts, []);
  }
});

test('stored and invited former slugs select the renamed workspace, and unknown slugs still fall back', async () => {
  for (const [hash, options, want] of [
    ['', { stored: 'acme' }, '#/apex/circles'],
    ['', { joining: 'acme' }, '#/apex/circles'],
    ['#/nope/circle/general', {}, '#/beta/circles'],
  ] as const) {
    const app = router(hash, options);
    app.pickInitialWorkspace();
    assert.equal(app.location.hash, want);
  }
});

test('navigating to a former workspace slug in an open tab resolves it', async () => {
  const app = router('#/beta/circles');
  app.pickInitialWorkspace();
  app.location.hash = '#/acme/circle/general?t=notes';
  await app.route();
  assert.equal(app.location.hash, '#/apex/circle/general?t=notes');
  assert.equal(app.state.ws!.slug, 'apex');

  // The same workspace under its old slug keeps its loaded circles.
  Object.assign(app.state, { wsCircles: ['general'], wsCirclesFor: '1' });
  app.location.hash = '#/first/usage';
  await app.route();
  assert.equal(app.location.hash, '#/apex/usage');
  assert.deepEqual(app.state.wsCircles, ['general']);
  assert.deepEqual(app.toasts, []);

  app.location.hash = '#/nope/usage';
  await app.route();
  assert.equal(app.location.hash, '#/apex/circles');
  assert.deepEqual(app.toasts, ['Workspace not found or no access']);
  assert.deepEqual(app.views.map((v) => v.view), ['circle', 'usage', 'circles']);
});

test('deep-link restore in viewCircle reads t and panel from parsed params', async () => {
  const src = js.slice(js.indexOf('async function viewCircle('), js.indexOf('/* Read-only viewer:'));
  assert.ok(src.includes("r.params?.get('panel') === 'ddl'"), 'panel=ddl drives panelOpen');
  assert.ok(src.includes("r.params?.get('t') || null"), 'relation name restored from ?t=');
  assert.ok(src.includes("updateHashParams({ t: name })"), 'viewer open writes t');
  assert.ok(src.includes("updateHashParams({ t: null })"), 'viewer close clears t');
  assert.ok(src.includes("updateHashParams({ panel: panelOpen ? 'ddl' : null })"), 'DDL toggle writes panel');
});

/* ---------- Copy link button ---------- */

test('copyLinkButton copies location.href; falls back on clipboard failure', async () => {
  for (const copyWorks of [true, false]) {
    const copied: string[] = [];
    const loc = { hash: '#/acme/circle/family?t=people', href: 'https://host/#/acme/circle/family?t=people' };
    const copyText = async (text: string) => { if (!copyWorks) return false; copied.push(text); return true; };
    const timers: (() => void)[] = [];
    const deps = commonDeps({
      location: loc,
      copyText,
      setTimeout: (fn: () => void) => { timers.push(fn); return 0; },
      matchMedia: () => ({ matches: true }),
    });
    const source = pick('copyLinkButton');
    const build = new Function(...Object.keys(deps), source + '\nreturn copyLinkButton;')(...Object.values(deps));
    const h = deps.h as (tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) => El;
    const fallback: El = h('div', { class: 'copy-fallback', hidden: true });
    const b: El = build({ fallbackSlot: fallback });
    assert.ok(b.text().includes('Copy link'), 'idle label is Copy link');
    await b.click();
    if (copyWorks) {
      assert.deepEqual(copied, [loc.href], 'copied the current URL');
      assert.ok(b.className.includes('copied'));
      assert.ok(b.text().includes('Copied'));
      assert.equal(fallback.hidden, true);
      // Simulate the timeout firing to restore label.
      timers[0]?.();
      assert.ok(b.text().includes('Copy link'));
    } else {
      assert.deepEqual(copied, []);
      assert.equal(fallback.hidden, false, 'fallback revealed when clipboard blocked');
      const input = fallback.querySelector('input');
      assert.ok(input, 'fallback has a selectable input');
      assert.equal(input!.value, loc.href);
    }
  }
});

/* ---------- Export JSON ---------- */

test('exportJsonButton downloads the authenticated JSON and uses Content-Disposition filename', async () => {
  const anchors: El[] = [];
  const deps = commonDeps({
    state: { ws: { slug: 'acme' } },
    fetch: async (url: string) => {
      assert.equal(url, '/api/circles/family/export');
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-disposition' ? 'attachment; filename="acme-family-head-7.json"' : null) },
        blob: async () => ({ size: 12 }),
      };
    },
    document: {
      body: {
        append: (node: El) => { anchors.push(node); if (node instanceof El) node.isRoot = true; },
      },
      createElement: () => new El('a'),
    },
    URL: {
      createObjectURL: () => 'blob:1',
      revokeObjectURL: () => {},
    },
    setTimeout: (fn: () => void) => { fn(); return 0; },
  });
  const source = pick('parseAttachmentFilename') + '\n' + pick('exportJsonButton');
  const build = new Function(...Object.keys(deps), source + '\nreturn exportJsonButton;')(...Object.values(deps));
  const h = deps.h as (tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) => El;
  const errSlot: El = h('div', { class: 'export-error', hidden: true });
  const b: El = build({ slug: 'family', name: 'Family' } as any, { errorSlot: errSlot });
  await b.click();
  assert.equal(anchors.length, 1, 'anchor appended to document.body');
  const a = anchors[0];
  assert.equal(a.attrs.download, 'acme-family-head-7.json', 'filename taken from Content-Disposition');
  assert.equal(a.attrs.href, 'blob:1');
  assert.equal(errSlot.hidden, true, 'no inline error on happy path');
  assert.equal(b.disabled, false, 'button re-enabled after download');
});

test('exportJsonButton shows an inline error on a failed export; never navigates away', async () => {
  const navigations: string[] = [];
  const deps = commonDeps({
    state: { ws: { slug: 'acme' } },
    fetch: async () => ({
      ok: false,
      status: 500,
      headers: { get: () => null },
      blob: async () => { throw new Error('should not reach blob'); },
    }),
    document: {
      body: { append: (node: El) => navigations.push('append:' + (node as El).tag) },
      createElement: () => new El('a'),
    },
    URL: { createObjectURL: () => 'blob:never', revokeObjectURL: () => {} },
    setTimeout: (fn: () => void) => { fn(); return 0; },
  });
  const source = pick('parseAttachmentFilename') + '\n' + pick('exportJsonButton');
  const build = new Function(...Object.keys(deps), source + '\nreturn exportJsonButton;')(...Object.values(deps));
  const h = deps.h as (tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) => El;
  const errSlot: El = h('div', { class: 'export-error', hidden: true });
  const b: El = build({ slug: 'family', name: 'Family' } as any, { errorSlot: errSlot });
  await b.click();
  assert.equal(errSlot.hidden, false, 'inline error shown');
  assert.ok(errSlot.text().includes('Export failed'), 'error names the status');
  assert.equal(navigations.length, 0, 'never touched document.body');
  assert.equal(b.disabled, false, 'button re-enabled on failure');
});

test('parseAttachmentFilename handles quoted, bare and RFC 5987 (filename*) forms', async () => {
  const parse = new Function(pick('parseAttachmentFilename') + '\nreturn parseAttachmentFilename;')();
  assert.equal(parse('attachment; filename="acme-family.json"'), 'acme-family.json');
  assert.equal(parse('attachment; filename=acme-family.json'), 'acme-family.json');
  assert.equal(parse("attachment; filename*=UTF-8''acme%20family.json"), 'acme family.json');
  assert.equal(parse(null), null);
  assert.equal(parse('attachment'), null);
});

/* ---------- Schema & Trash panel + 1-click Restore ---------- */

function buildSchemaTrash(extra: Record<string, unknown>) {
  const names = ['schemaTrashPanel', 'renderSchemaTrash', 'trashRow', 'ddlCommitRow'];
  return evalFns<{
    schemaTrashPanel: (circle: any, opts: any) => { panel: El; reload: () => Promise<void> };
    renderSchemaTrash: Function;
    trashRow: Function;
    ddlCommitRow: Function;
  }>(names, extra);
}

const sampleDdl = {
  circle: 'family',
  workspace_slug: 'acme',
  allow_agent_ddl: true,
  ddl_commits: [
    { id: 'c1', head: 7, message: 'drop old column', author: 'alice@acme', created_at: '2026-12-01', statements: ['ALTER TABLE notes DROP COLUMN old'] },
    { id: 'c2', head: 8, message: 'add new table', author: 'bob@acme', created_at: '2026-12-02', statements: ['CREATE TABLE memos (...)'] },
  ],
  trash: [
    { id: 't1', kind: 'table', original_table: 'notes_v1', current_table: '__sc_trash_notes_v1', commit_id: 'c7', created_at: '2026-12-02T00:00:00Z', expires_at: '2027-01-01T00:00:00Z' },
    { id: 't2', kind: 'column', original_table: 'notes', original_column: 'old', commit_id: 'c7', created_at: '2026-12-02T00:00:00Z', expires_at: '2027-01-01T00:00:00Z' },
  ],
};

test('schemaTrashPanel renders both restorable trash and recent DDL commits', async () => {
  let fetched = 0;
  const api = async (path: string) => { fetched++; assert.equal(path, 'circles/family/ddl'); return sampleDdl; };
  const built = buildSchemaTrash({ api });
  const { panel } = built.schemaTrashPanel({ slug: 'family', name: 'Family' }, { canWrite: true });
  // Wait for the microtask-driven load() to settle.
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(fetched, 1);
  const text = panel.text();
  assert.ok(text.includes('notes_v1'), 'lists dropped table');
  assert.ok(text.includes('notes.old'), 'lists dropped column as table.column');
  assert.ok(text.includes('#7') && text.includes('#8'), 'shows DDL heads');
  assert.ok(text.includes('drop old column'));
  assert.ok(panel.querySelector('.restore-btn'), 'restore button rendered for editors');
});

test('1-click Restore disables during flight, refreshes on success, inline error on 409', async () => {
  const posts: { path: string }[] = [];
  let reloadCount = 0;
  let onReloadedCount = 0;
  let resolver: ((v: unknown) => void) | null = null;
  const api = async (path: string, method = 'GET') => {
    if (method === 'POST') {
      posts.push({ path });
      return new Promise((r) => { resolver = r; });
    }
    reloadCount++;
    return sampleDdl;
  };
  const built = buildSchemaTrash({ api });
  const { panel } = built.schemaTrashPanel(
    { slug: 'family', name: 'Family' },
    { canWrite: true, archived: false, onReloaded: () => { onReloadedCount++; } },
  );
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(reloadCount, 1, 'initial load counted');
  const restores = panel.querySelectorAll('.restore-btn');
  assert.equal(restores.length, 2, 'one Restore button per trash item');

  // Click the first Restore. It should POST and stay busy until the API resolves.
  const [first] = restores;
  const click = first.click();
  assert.equal(first.disabled, true, 'button disabled during restore');
  assert.equal(first.ariaBusy, 'true', 'aria-busy during restore');
  assert.deepEqual(posts.map((p) => p.path), ['circles/family/trash/t1/restore']);

  resolver!({ ok: true });
  await click;
  assert.equal(onReloadedCount, 1, 'parent notified on success');
  assert.ok(reloadCount >= 2, 'panel reloaded after restore');

  // Second attempt that fails with 409 keeps the error inline.
  const api2 = async (_path: string, method = 'GET') => {
    if (method === 'POST') { const e: any = new Error('Conflict'); e.status = 409; throw e; }
    return sampleDdl;
  };
  // Replace api via a new panel build to test the error path from fresh.
  const built2 = buildSchemaTrash({ api: api2 });
  const { panel: p2 } = built2.schemaTrashPanel({ slug: 'family' }, { canWrite: true });
  await new Promise((r) => setTimeout(r, 0));
  const restore = p2.querySelector('.restore-btn')!;
  await restore.click();
  const errEl = p2.querySelector('.trash-error')!;
  assert.equal(errEl.hidden, false, 'inline error shown');
  assert.ok(errEl.text().includes('Conflict'));
  assert.equal(restore.disabled, false, 're-enabled so the user can try again');
});

test('Restore is hidden for readers and archived circles, even with trash present', async () => {
  const api = async () => sampleDdl;
  const builtReader = buildSchemaTrash({ api });
  const { panel: readerPanel } = builtReader.schemaTrashPanel({ slug: 'family' }, { canWrite: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(readerPanel.querySelectorAll('.restore-btn').length, 0, 'readers get no Restore buttons');

  const builtArchived = buildSchemaTrash({ api });
  const { panel: archivedPanel } = builtArchived.schemaTrashPanel({ slug: 'family' }, { canWrite: true, archived: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(archivedPanel.querySelectorAll('.restore-btn').length, 0, 'archived circle hides Restore');
});

/* ---------- Cross-table search ---------- */

type DeferredSearch = {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  path: string;
};

test('Cross-table search submits on Enter, cancels stale replies, and opens the viewer on click', async () => {
  const deferred: DeferredSearch[] = [];
  const api = (path: string) => new Promise((resolve, reject) => { deferred.push({ resolve, reject, path }); });
  const opened: string[] = [];
  const viewer = { open: (name: string) => opened.push(name) };
  const names = ['crossTableSearch', 'renderSearchResults'];
  const built = evalFns<{ crossTableSearch: Function; renderSearchResults: Function }>(names, { api });

  const search = built.crossTableSearch({ slug: 'family', name: 'Family' }, { viewer });
  const input: El = search.inputEl;
  const node: El = search.node;

  // Enter key submits.
  input.value = 'alice';
  const ev = new FakeEvent(input, 'Enter');
  for (const fn of input.listeners['keydown'] || []) fn(ev);
  assert.equal(ev.defaultPrevented, true, 'Enter prevents default');
  assert.equal(deferred.length, 1, 'search request fired');
  assert.ok(deferred[0].path.includes('circles/family/search?q=alice&limit=25'));
  assert.equal(search.submit.disabled, true, 'submit disabled while in flight');

  // While the first search is in flight, cancel it (simulate switching circles). A late reply
  // then must not populate results.
  search.cancel();
  deferred[0].resolve({ circle: 'family', query: 'alice', matches: [{ table: 'people', matched_column: 'name', snippet: 'alice', row: {} }], truncated: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(node.querySelector('.cross-search-list'), null, 'cancelled reply did not render');

  // Fresh search renders results; clicking a match opens the viewer.
  input.value = 'alice';
  const fresh = search.run();
  // The run call records a new deferred.
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(deferred.length, 2, 'new request kicked off');
  deferred[1].resolve({ circle: 'family', query: 'alice', matches: [{ table: 'people', matched_column: 'name', snippet: 'alice lives here', row: {} }], truncated: false });
  await fresh;
  const open = node.querySelector('.cross-search-open');
  assert.ok(open, 'open button rendered for match');
  assert.ok(open!.text().includes('people'));
  open!.click();
  assert.deepEqual(opened, ['people']);
});

test('Cross-table search shows a friendly empty state and the truncated banner', async () => {
  const replies: unknown[] = [];
  const api = async (_p: string) => replies.shift();
  const names = ['crossTableSearch', 'renderSearchResults'];
  const built = evalFns<{ crossTableSearch: Function }>(names, { api });
  const search = built.crossTableSearch({ slug: 'family', name: 'Family' }, { viewer: { open: () => {} } });

  // No matches.
  replies.push({ circle: 'family', query: 'zz', matches: [], truncated: false });
  search.inputEl.value = 'zz';
  await search.run();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(search.node.text().includes('No matches'));

  // Truncated banner on the overflow case.
  replies.push({ circle: 'family', query: 'alice', matches: Array.from({ length: 25 }, (_, i) => ({ table: 't' + i, matched_column: 'name', snippet: 's', row: {} })), truncated: true });
  search.inputEl.value = 'alice';
  await search.run();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(search.node.text().includes('More are available'), 'truncated hint shown');
});

/* ---------- Ambiguous-slug regression: all 4 circle-scoped endpoints use circle.id ---------- */

test('circle.id disambiguates export/ddl/restore/search when two workspaces share a slug', async () => {
  const uuid = '11111111-2222-3333-4444-555555555555';
  const slug = 'family';
  const circle = { id: uuid, slug, name: 'Family' };

  // 1) Export uses /api/circles/<id>/export, not the slug.
  const fetchCalls: string[] = [];
  const exportDeps = commonDeps({
    state: { ws: { slug: 'acme' } },
    fetch: async (url: string) => {
      fetchCalls.push(url);
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-disposition' ? 'attachment; filename="acme-family.json"' : null) },
        blob: async () => ({ size: 1 }),
      };
    },
    document: {
      body: {
        append: (node: El) => { if (node instanceof El) node.isRoot = true; },
      },
      createElement: () => new El('a'),
    },
    URL: { createObjectURL: () => 'blob:1', revokeObjectURL: () => {} },
    setTimeout: (fn: () => void) => { fn(); return 0; },
  });
  const exportSrc = pick('parseAttachmentFilename') + '\n' + pick('exportJsonButton');
  const buildExport = new Function(...Object.keys(exportDeps), exportSrc + '\nreturn exportJsonButton;')(...Object.values(exportDeps));
  const exportErr: El = (exportDeps.h as any)('div', { class: 'export-error', hidden: true });
  const exportBtn: El = buildExport(circle as any, { errorSlot: exportErr });
  await exportBtn.click();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0], '/api/circles/' + uuid + '/export', 'export uses circle.id, not slug');
  assert.ok(!fetchCalls[0].includes('/circles/' + slug + '/'), 'export path never contains the bare slug');

  // 2) Schema & trash load uses circles/<id>/ddl.
  // 3) Restore POST uses circles/<id>/trash/<trashId>/restore.
  const apiCalls: { path: string; method: string }[] = [];
  let resolveRestore: ((v: unknown) => void) | null = null;
  const api = async (path: string, method = 'GET') => {
    apiCalls.push({ path, method });
    if (method === 'POST') return new Promise((r) => { resolveRestore = r; });
    return sampleDdl;
  };
  const built = buildSchemaTrash({ api });
  const { panel } = built.schemaTrashPanel(circle, { canWrite: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(apiCalls[0], { path: 'circles/' + uuid + '/ddl', method: 'GET' }, 'ddl load uses circle.id');
  const restores = panel.querySelectorAll('.restore-btn');
  assert.ok(restores.length > 0);
  const click = restores[0].click();
  assert.equal(apiCalls[1].path, 'circles/' + uuid + '/trash/t1/restore', 'trash restore uses circle.id');
  assert.equal(apiCalls[1].method, 'POST');
  resolveRestore!({ ok: true });
  await click;

  // 4) Cross-table search uses circles/<id>/search?q=...
  const searchPaths: string[] = [];
  const searchApi = async (path: string) => { searchPaths.push(path); return { circle: slug, query: 'a', matches: [], truncated: false }; };
  const names = ['crossTableSearch', 'renderSearchResults'];
  const sb = evalFns<{ crossTableSearch: Function }>(names, { api: searchApi });
  const search = sb.crossTableSearch(circle, { viewer: { open: () => {} } });
  search.inputEl.value = 'alice';
  await search.run();
  assert.equal(searchPaths.length, 1);
  assert.equal(searchPaths[0], 'circles/' + uuid + '/search?q=alice&limit=25', 'cross-table search uses circle.id');
  assert.ok(!searchPaths[0].includes('/circles/' + slug + '/'), 'search path never contains the bare slug');

  // Confirm that none of the four paths above fell back to the slug when both id and slug exist.
  for (const call of apiCalls) assert.ok(!call.path.startsWith('circles/' + slug + '/'), call.path);
});

test('circle-scoped endpoints fall back to circle.slug when circle.id is absent', async () => {
  // Legacy circle objects that only expose slug still work.
  const circle = { slug: 'family', name: 'Family' };
  const apiCalls: string[] = [];
  const api = async (path: string) => { apiCalls.push(path); return sampleDdl; };
  const built = buildSchemaTrash({ api });
  built.schemaTrashPanel(circle, { canWrite: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(apiCalls[0], 'circles/family/ddl', 'falls back to slug when id missing');
});

/* ---------- Clear/cancel while a search is in flight re-enables Submit ---------- */

test('Clear while a search is in flight immediately re-enables Submit and stays enabled', async () => {
  const deferred: DeferredSearch[] = [];
  const api = (path: string) => new Promise((resolve, reject) => { deferred.push({ resolve, reject, path }); });
  const names = ['crossTableSearch', 'renderSearchResults'];
  const built = evalFns<{ crossTableSearch: Function }>(names, { api });
  const search = built.crossTableSearch({ id: 'uuid-1', slug: 'family', name: 'Family' }, { viewer: { open: () => {} } });

  // Start a search — Submit goes busy.
  search.inputEl.value = 'alice';
  const first = search.run();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(deferred.length, 1, 'one request in flight');
  assert.equal(search.submit.disabled, true, 'Submit disabled during flight');
  assert.equal(search.submit.ariaBusy, 'true', 'aria-busy set during flight');

  // Clear while the request is pending (Node). Submit must come back immediately.
  const clearBtn = search.node.querySelector('.cross-search-clear')!;
  clearBtn.click();
  assert.equal(search.submit.disabled, false, 'Submit immediately re-enabled after Clear');
  assert.equal(search.submit.ariaBusy, '', 'aria-busy cleared after Clear');

  // Now the stale request resolves — because the finally runs on a stale seq, it must not
  // re-disable Submit, re-set aria-busy or render a result list.
  deferred[0].resolve({ circle: 'family', query: 'alice', matches: [{ table: 'people', matched_column: 'name', snippet: 's', row: {} }], truncated: false });
  await first;
  assert.equal(search.submit.disabled, false, 'stale resolve did not re-disable Submit');
  assert.equal(search.submit.ariaBusy, '', 'stale resolve did not re-set aria-busy');
  assert.equal(search.node.querySelector('.cross-search-list'), null, 'stale resolve did not render a result list');

  // A fresh search submits cleanly.
  search.inputEl.value = 'bob';
  const second = search.run();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(deferred.length, 2, 'fresh search kicked off');
  assert.equal(search.submit.disabled, true, 'fresh search disables Submit again');
  deferred[1].resolve({ circle: 'family', query: 'bob', matches: [{ table: 'people', matched_column: 'name', snippet: 'bob', row: {} }], truncated: false });
  await second;
  assert.equal(search.submit.disabled, false, 'Submit re-enabled after fresh search settles');
  assert.ok(search.node.querySelector('.cross-search-list'), 'fresh search rendered results');
});

test('cancel() while a search is in flight also re-enables Submit', async () => {
  const deferred: DeferredSearch[] = [];
  const api = (path: string) => new Promise((resolve, reject) => { deferred.push({ resolve, reject, path }); });
  const names = ['crossTableSearch', 'renderSearchResults'];
  const built = evalFns<{ crossTableSearch: Function }>(names, { api });
  const search = built.crossTableSearch({ id: 'uuid-1', slug: 'family', name: 'Family' }, { viewer: { open: () => {} } });

  search.inputEl.value = 'alice';
  const run = search.run();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(search.submit.disabled, true, 'disabled while in flight');

  search.cancel();
  assert.equal(search.submit.disabled, false, 'cancel() re-enables Submit immediately');
  assert.equal(search.submit.ariaBusy, '', 'cancel() clears aria-busy');

  deferred[0].resolve({ circle: 'family', query: 'alice', matches: [], truncated: false });
  await run;
  assert.equal(search.submit.disabled, false, 'stays enabled after stale resolve');
});
