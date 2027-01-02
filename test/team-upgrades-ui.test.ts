import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';

import { appModules, appSource, dom, El, FakeEvent, settle, sourceOf, uiTest } from './fake-dom.ts';
import { crossTableSearch, exportJsonButton, parseAttachmentFilename, schemaTrashPanel } from '../public/app/circle-tools.js';
import { copyLinkButton, h } from '../public/app/dom.js';
import { parseHash, updateHashParams } from '../public/app/nav.js';
import { pickInitialWorkspace, renderRoute, views } from '../public/app/router.js';
import { state } from '../public/app/state.js';

const css = readFileSync('public/app.css', 'utf8');
const html = readFileSync('public/index.html', 'utf8');
// The app's own h() builds fake elements here, so read them as such.
const el = (node: unknown) => node as El;
const slot = (cls: string) => el(h('div', { class: cls, hidden: true }));

/* ---------- strict CSP: re-run the project rule on the updated file ---------- */

test('strict CSP: no inline scripts, onclick attrs, innerHTML or inline styles', async () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /\son\w+=|<style|style=/i);
  assert.doesNotMatch(appSource, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|style:\s*['"{]|setAttribute\(\s*['"](?:style|on)/);
  for (const cls of ['.row-open', '.viewer-head', '.viewer-foot', '.cell-value', '.cell-null', '.schema-lock', '.copy-fallback', '.schema-trash', '.cross-search', '.copy-link-btn', '.export-json-btn']) {
    assert.ok(css.includes(cls), 'CSS has ' + cls);
  }
});

test('app modules import each other by explicit relative path, with no cycles', async () => {
  const graph = new Map([...appModules].map(([file, source]) => [file, [...source.matchAll(/^(?:import|\}) .*?'([^']+)';$/gm)].map(([, spec]) => {
    assert.match(spec, /^\.\/(app\/)?[\w-]+\.js$/, file + ' imports ' + spec);
    const target = (file.startsWith('app/') ? 'app/' : '') + spec.slice(2);
    assert.ok(appModules.has(target), file + ' imports a missing module ' + spec);
    return target;
  })]));
  const visit = (file: string, path: string[]) => {
    assert.ok(!path.includes(file), 'import cycle: ' + [...path, file].join(' > '));
    for (const next of graph.get(file)!) visit(next, [...path, file]);
  };
  visit('app.js', []);
  assert.ok(graph.get('app.js')!.length > 0);
});

/* ---------- deep-link helpers: parseHash + updateHashParams ---------- */

uiTest('parseHash extracts workspace, view, sub and query params from the hash', async () => {
  for (const [input, want] of [
    ['', { ws: null, view: 'circles', sub: null, t: null, panel: null, commit: null }],
    ['#/acme', { ws: 'acme', view: 'circles', sub: null, t: null, panel: null, commit: null }],
    ['#/acme/circle/family', { ws: 'acme', view: 'circle', sub: 'family', t: null, panel: null, commit: null }],
    ['#/acme/circle/family?t=people', { ws: 'acme', view: 'circle', sub: 'family', t: 'people', panel: null, commit: null }],
    ['#/acme/circle/family?panel=ddl&t=people', { ws: 'acme', view: 'circle', sub: 'family', t: 'people', panel: 'ddl', commit: null }],
    ['#/acme/circle/family?commit=c123', { ws: 'acme', view: 'circle', sub: 'family', t: null, panel: null, commit: 'c123' }],
    ['#/acme/circle/japan%20trip?t=itinerary', { ws: 'acme', view: 'circle', sub: 'japan trip', t: 'itinerary', panel: null, commit: null }],
  ] as [string, Record<string, string | null>][]) {
    dom.location.hash = input;
    const r = parseHash();
    assert.deepEqual(
      { ws: r.ws, view: r.view, sub: r.sub, t: r.params.get('t'), panel: r.params.get('panel'), commit: r.params.get('commit') },
      want,
      input,
    );
  }
});

uiTest('updateHashParams rewrites only the query-string portion via replaceState', async () => {
  const loc = dom.location;
  loc.hash = '#/acme/circle/family?keep=1';
  const calls = dom.replaced;

  updateHashParams({ t: 'people' });
  assert.ok(loc.hash.includes('t=people'), 'sets t');
  assert.ok(loc.hash.includes('keep=1'), 'keeps existing params');

  updateHashParams({ panel: 'ddl' });
  assert.ok(loc.hash.includes('panel=ddl') && loc.hash.includes('t=people'));

  updateHashParams({ t: null });
  assert.ok(!loc.hash.includes('t=people'), 'null removes the key');
  assert.ok(loc.hash.includes('panel=ddl'));

  // No change when target equals current.
  const before = calls.length;
  updateHashParams({ panel: 'ddl' });
  assert.equal(calls.length, before, 'no-op does not call replaceState');

  // Empty removes.
  updateHashParams({ panel: '' });
  assert.ok(!loc.hash.includes('panel'), 'empty removes the key');

  // No query string when every param is cleared.
  updateHashParams({ keep: null });
  assert.equal(loc.hash, '#/acme/circle/family');
});

/* ---------- former workspace slugs in links ---------- */

function router(hash: string, { pathname = '/', stored = 'beta', joining = null as string | null } = {}) {
  Object.assign(dom.location, { hash, pathname });
  dom.toasts = [];
  dom.storage = { 'ctx.workspace': stored };
  if (joining) dom.storage['ctx.joining'] = JSON.stringify({ slug: joining, name: 'Joined', at: Date.now() });
  const seen: { view: string; sub: string | null; t: string | null }[] = [];
  const show = async (_seq: number, r: { view: string; sub: string | null; params: URLSearchParams }) => {
    seen.push({ view: r.view, sub: r.sub, t: r.params.get('t') });
  };
  const original = { ...views };
  dom.cleanup.push(() => Object.assign(views, original));
  for (const name of Object.keys(views)) Object.assign(views, { [name]: show });
  dom.api = async () => ({ circles: [] });
  Object.assign(state, {
    user: { email: 'me@acme' }, ws: null, circles: [], wsCircles: [], wsCirclesFor: null,
    // Beta comes first, so a missed alias would open the wrong workspace.
    workspaces: [{ id: '2', slug: 'beta', name: 'Beta' }, { id: '1', slug: 'apex', name: 'Apex', aliases: ['acme', 'first'] }],
  });
  return {
    pickInitialWorkspace, route: renderRoute, location: dom.location, storage: dom.storage, toasts: dom.toasts, views: seen,
    state: state as unknown as { ws: { id: string; slug: string } | null; wsCircles: unknown[]; wsCirclesFor: string | null },
  };
}

uiTest('opening a bookmark with a former workspace slug keeps the requested view', async () => {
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
    assert.equal(app.storage['ctx.workspace'], 'apex');
    assert.deepEqual(app.views, [view]);
    assert.deepEqual(app.toasts, []);
  }
});

uiTest('stored and invited former slugs select the renamed workspace, and unknown slugs still fall back', async () => {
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

uiTest('navigating to a former workspace slug in an open tab resolves it', async () => {
  const app = router('#/beta/circles');
  app.pickInitialWorkspace();
  app.location.hash = '#/acme/circle/general?t=notes';
  await app.route();
  assert.equal(app.location.hash, '#/apex/circle/general?t=notes');
  assert.equal(app.state.ws!.slug, 'apex');

  // The same workspace under its old slug keeps its loaded circles.
  const loaded = [{ slug: 'general', name: 'General' }];
  Object.assign(app.state, { wsCircles: loaded, wsCirclesFor: '1' });
  app.location.hash = '#/first/usage';
  await app.route();
  assert.equal(app.location.hash, '#/apex/usage');
  assert.equal(app.state.wsCircles, loaded);
  assert.deepEqual(app.toasts, []);

  app.location.hash = '#/nope/usage';
  await app.route();
  assert.equal(app.location.hash, '#/apex/circles');
  assert.deepEqual(app.toasts, ['Workspace not found or no access']);
  assert.deepEqual(app.views.map((v) => v.view), ['circle', 'usage', 'circles']);
});

test('deep-link restore in viewCircle reads t and panel from parsed params', async () => {
  const src = sourceOf('viewCircle');
  assert.ok(src.includes("r.params?.get('panel') === 'ddl'"), 'panel=ddl drives panelOpen');
  assert.ok(src.includes("r.params?.get('t') || null"), 'relation name restored from ?t=');
  assert.ok(src.includes("updateHashParams({ t: name })"), 'viewer open writes t');
  assert.ok(src.includes("updateHashParams({ t: null })"), 'viewer close clears t');
  assert.ok(src.includes("updateHashParams({ panel: panelOpen ? 'ddl' : null })"), 'DDL toggle writes panel');
});

/* ---------- Copy link button ---------- */

uiTest('copyLinkButton copies location.href; falls back on clipboard failure', async () => {
  for (const copyWorks of [true, false]) {
    Object.assign(dom, { clipboardWorks: copyWorks, copied: [], timers: [], finePointer: true });
    const { copied, timers, location: loc } = dom;
    loc.hash = '#/acme/circle/family?t=people';
    const fallback = slot('copy-fallback');
    const b = el(copyLinkButton({ fallbackSlot: fallback } as object));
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

function setWorkspaceState() {
  Object.assign(state, { ws: { slug: 'acme', name: 'Acme' }, user: { email: 'me@acme' } });
}

uiTest('exportJsonButton downloads the authenticated JSON and uses Content-Disposition filename', async () => {
  setWorkspaceState();
  dom.fetch = async (url) => {
    assert.equal(url, '/api/circles/family/export');
    return {
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-disposition' ? 'attachment; filename="acme-family-head-7.json"' : null) },
      blob: async () => ({ size: 12 }),
    };
  };
  const errSlot = slot('export-error');
  const b = el(exportJsonButton({ slug: 'family', name: 'Family' }, { errorSlot: errSlot } as object));
  await b.click();
  const anchors = dom.appended.filter((e) => e.tag === 'a');
  assert.equal(anchors.length, 1, 'anchor appended to document.body');
  const a = anchors[0];
  assert.equal(a.attrs.download, 'acme-family-head-7.json', 'filename taken from Content-Disposition');
  assert.equal(a.attrs.href, 'blob:1');
  assert.equal(errSlot.hidden, true, 'no inline error on happy path');
  assert.equal(b.disabled, false, 'button re-enabled after download');
});

uiTest('exportJsonButton shows an inline error on a failed export; never navigates away', async () => {
  setWorkspaceState();
  dom.fetch = async () => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    blob: async () => { throw new Error('should not reach blob'); },
  });
  const errSlot = slot('export-error');
  const b = el(exportJsonButton({ slug: 'family', name: 'Family' }, { errorSlot: errSlot } as object));
  await b.click();
  assert.equal(errSlot.hidden, false, 'inline error shown');
  assert.ok(errSlot.text().includes('Export failed'), 'error names the status');
  assert.equal(dom.appended.length, 0, 'never touched document.body');
  assert.equal(b.disabled, false, 'button re-enabled on failure');
});

test('parseAttachmentFilename handles quoted, bare and RFC 5987 (filename*) forms', async () => {
  const parse = parseAttachmentFilename;
  assert.equal(parse('attachment; filename="acme-family.json"'), 'acme-family.json');
  assert.equal(parse('attachment; filename=acme-family.json'), 'acme-family.json');
  assert.equal(parse("attachment; filename*=UTF-8''acme%20family.json"), 'acme family.json');
  assert.equal(parse(null), null);
  assert.equal(parse('attachment'), null);
});

/* ---------- Schema & Trash panel + 1-click Restore ---------- */

type Api = typeof dom.api;
function trashPanel(api: Api, circle: object, options: { canWrite: boolean; archived?: boolean; onReloaded?: () => void }) {
  dom.api = api;
  return el(schemaTrashPanel(circle, options as Parameters<typeof schemaTrashPanel>[1]).panel);
}
function searchBox(api: Api, circle: object, open: (name: string) => void = () => {}) {
  dom.api = api;
  const { node, inputEl, submit, cancel, run } = crossTableSearch(circle, { viewer: { open } } as Parameters<typeof crossTableSearch>[1]);
  return { node: el(node), inputEl: el(inputEl), submit: el(submit), cancel, run };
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

uiTest('schemaTrashPanel renders both restorable trash and recent DDL commits', async () => {
  let fetched = 0;
  const api = async (path: string) => { fetched++; assert.equal(path, 'circles/family/ddl'); return sampleDdl; };
  const panel = trashPanel(api, { slug: 'family', name: 'Family' }, { canWrite: true });
  // Wait for the microtask-driven load() to settle.
  await settle();
  assert.equal(fetched, 1);
  const text = panel.text();
  assert.ok(text.includes('notes_v1'), 'lists dropped table');
  assert.ok(text.includes('notes.old'), 'lists dropped column as table.column');
  assert.ok(text.includes('#7') && text.includes('#8'), 'shows DDL heads');
  assert.ok(text.includes('drop old column'));
  assert.ok(panel.querySelector('.restore-btn'), 'restore button rendered for editors');
});

uiTest('1-click Restore disables during flight, refreshes on success, inline error on 409', async () => {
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
  const panel = trashPanel(
    api,
    { slug: 'family', name: 'Family' },
    { canWrite: true, archived: false, onReloaded: () => { onReloadedCount++; } },
  );
  await settle();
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
  const p2 = trashPanel(api2, { slug: 'family' }, { canWrite: true });
  await settle();
  const restore = p2.querySelector('.restore-btn')!;
  await restore.click();
  const errEl = p2.querySelector('.trash-error')!;
  assert.equal(errEl.hidden, false, 'inline error shown');
  assert.ok(errEl.text().includes('Conflict'));
  assert.equal(restore.disabled, false, 're-enabled so the user can try again');
});

uiTest('Restore is hidden for readers and archived circles, even with trash present', async () => {
  const api = async () => sampleDdl;
  const readerPanel = trashPanel(api, { slug: 'family' }, { canWrite: false });
  await settle();
  assert.equal(readerPanel.querySelectorAll('.restore-btn').length, 0, 'readers get no Restore buttons');

  const archivedPanel = trashPanel(api, { slug: 'family' }, { canWrite: true, archived: true });
  await settle();
  assert.equal(archivedPanel.querySelectorAll('.restore-btn').length, 0, 'archived circle hides Restore');
});

/* ---------- Cross-table search ---------- */

type DeferredSearch = {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  path: string;
};

uiTest('Cross-table search submits on Enter, cancels stale replies, and opens the viewer on click', async () => {
  const deferred: DeferredSearch[] = [];
  const api = (path: string) => new Promise((resolve, reject) => { deferred.push({ resolve, reject, path }); });
  const opened: string[] = [];
  const search = searchBox(api, { slug: 'family', name: 'Family' }, (name) => opened.push(name));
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
  await settle();
  assert.equal(node.querySelector('.cross-search-list'), null, 'cancelled reply did not render');

  // Fresh search renders results; clicking a match opens the viewer.
  input.value = 'alice';
  const fresh = search.run();
  // The run call records a new deferred.
  await settle();
  assert.equal(deferred.length, 2, 'new request kicked off');
  deferred[1].resolve({ circle: 'family', query: 'alice', matches: [{ table: 'people', matched_column: 'name', snippet: 'alice lives here', row: {} }], truncated: false });
  await fresh;
  const open = node.querySelector('.cross-search-open');
  assert.ok(open, 'open button rendered for match');
  assert.ok(open!.text().includes('people'));
  open!.click();
  assert.deepEqual(opened, ['people']);
});

uiTest('Cross-table search shows a friendly empty state and the truncated banner', async () => {
  const replies: unknown[] = [];
  const api = async (_p: string) => replies.shift();
  const search = searchBox(api, { slug: 'family', name: 'Family' });

  // No matches.
  replies.push({ circle: 'family', query: 'zz', matches: [], truncated: false });
  search.inputEl.value = 'zz';
  await search.run();
  await settle();
  assert.ok(search.node.text().includes('No matches'));

  // Truncated banner on the overflow case.
  replies.push({ circle: 'family', query: 'alice', matches: Array.from({ length: 25 }, (_, i) => ({ table: 't' + i, matched_column: 'name', snippet: 's', row: {} })), truncated: true });
  search.inputEl.value = 'alice';
  await search.run();
  await settle();
  assert.ok(search.node.text().includes('More are available'), 'truncated hint shown');
});

/* ---------- Ambiguous-slug regression: all 4 circle-scoped endpoints use circle.id ---------- */

uiTest('circle.id disambiguates export/ddl/restore/search when two workspaces share a slug', async () => {
  const uuid = '11111111-2222-3333-4444-555555555555';
  const slug = 'family';
  const circle = { id: uuid, slug, name: 'Family' };

  // 1) Export uses /api/circles/<id>/export, not the slug.
  const fetchCalls: string[] = [];
  setWorkspaceState();
  dom.fetch = async (url) => {
    fetchCalls.push(url);
    return {
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-disposition' ? 'attachment; filename="acme-family.json"' : null) },
      blob: async () => ({ size: 1 }),
    };
  };
  const exportBtn = el(exportJsonButton(circle, { errorSlot: slot('export-error') } as object));
  await exportBtn.click();
  dom.fetch = null;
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
  const panel = trashPanel(api, circle, { canWrite: true });
  await settle();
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
  const search = searchBox(searchApi, circle);
  search.inputEl.value = 'alice';
  await search.run();
  assert.equal(searchPaths.length, 1);
  assert.equal(searchPaths[0], 'circles/' + uuid + '/search?q=alice&limit=25', 'cross-table search uses circle.id');
  assert.ok(!searchPaths[0].includes('/circles/' + slug + '/'), 'search path never contains the bare slug');

  // Confirm that none of the four paths above fell back to the slug when both id and slug exist.
  for (const call of apiCalls) assert.ok(!call.path.startsWith('circles/' + slug + '/'), call.path);
});

uiTest('circle-scoped endpoints fall back to circle.slug when circle.id is absent', async () => {
  // Legacy circle objects that only expose slug still work.
  const circle = { slug: 'family', name: 'Family' };
  const apiCalls: string[] = [];
  const api = async (path: string) => { apiCalls.push(path); return sampleDdl; };
  trashPanel(api, circle, { canWrite: false });
  await settle();
  assert.equal(apiCalls[0], 'circles/family/ddl', 'falls back to slug when id missing');
});

/* ---------- Clear/cancel while a search is in flight re-enables Submit ---------- */

uiTest('Clear while a search is in flight immediately re-enables Submit and stays enabled', async () => {
  const deferred: DeferredSearch[] = [];
  const api = (path: string) => new Promise((resolve, reject) => { deferred.push({ resolve, reject, path }); });
  const search = searchBox(api, { id: 'uuid-1', slug: 'family', name: 'Family' });

  // Start a search — Submit goes busy.
  search.inputEl.value = 'alice';
  const first = search.run();
  await settle();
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
  await settle();
  assert.equal(deferred.length, 2, 'fresh search kicked off');
  assert.equal(search.submit.disabled, true, 'fresh search disables Submit again');
  deferred[1].resolve({ circle: 'family', query: 'bob', matches: [{ table: 'people', matched_column: 'name', snippet: 'bob', row: {} }], truncated: false });
  await second;
  assert.equal(search.submit.disabled, false, 'Submit re-enabled after fresh search settles');
  assert.ok(search.node.querySelector('.cross-search-list'), 'fresh search rendered results');
});

uiTest('cancel() while a search is in flight also re-enables Submit', async () => {
  const deferred: DeferredSearch[] = [];
  const api = (path: string) => new Promise((resolve, reject) => { deferred.push({ resolve, reject, path }); });
  const search = searchBox(api, { id: 'uuid-1', slug: 'family', name: 'Family' });

  search.inputEl.value = 'alice';
  const run = search.run();
  await settle();
  assert.equal(search.submit.disabled, true, 'disabled while in flight');

  search.cancel();
  assert.equal(search.submit.disabled, false, 'cancel() re-enables Submit immediately');
  assert.equal(search.submit.ariaBusy, '', 'cancel() clears aria-busy');

  deferred[0].resolve({ circle: 'family', query: 'alice', matches: [], truncated: false });
  await run;
  assert.equal(search.submit.disabled, false, 'stays enabled after stale resolve');
});
