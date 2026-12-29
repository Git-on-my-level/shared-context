import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';

const js = readFileSync('public/app.js', 'utf8');
const css = readFileSync('public/app.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const pick = (fn: string) => {
  const start = js.search(new RegExp('^(?:async )?function ' + fn + '\\(', 'm'));
  assert.ok(start >= 0, fn + ' exists');
  return js.slice(start, js.indexOf('\n}\n', start) + 2);
};
// Every rule whose selector list contains this exact selector.
const rule = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter(([, list]) => list.split(',').some((s) => s.trim() === selector)).map(([, , body]) => body).join('\n');

// Just enough DOM to run the real builders and press the real handlers.
class El {
  static active: El | null = null;
  children: unknown[] = [];
  parent: El | null = null;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  listeners: Record<string, ((e: unknown) => void)[]> = {};
  hidden = false; disabled = false; value = ''; textContent = ''; title = '';
  onclick?: (e?: unknown) => unknown;
  onkeydown?: (e: unknown) => unknown;
  tag: string;
  constructor(tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) {
    this.tag = tag;
    for (const [k, v] of Object.entries(props ?? {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') || ['hidden', 'disabled', 'value', 'title', 'dataset'].includes(k)) Object.assign(this, { [k]: v });
      if (!k.startsWith('on')) this.attrs[k] = String(v);
    }
    this.append(...children);
  }
  append(...more: unknown[]) {
    for (const c of more.flat(Infinity)) {
      if (c == null || c === false) continue;
      if (c instanceof El) c.parent = this;
      this.children.push(c);
    }
  }
  replaceChildren(...more: unknown[]) { this.children = []; this.append(...more); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  addEventListener(name: string, fn: (e: unknown) => void) { (this.listeners[name] ||= []).push(fn); }
  removeEventListener() {}
  focus() { El.active = this; }
  has(cls: string) { return (this.attrs.class ?? '').split(/\s+/).includes(cls); }
  contains(el: El): boolean { return this.all().includes(el); }
  closest(cls: string): El | null { return this.has(cls.slice(1)) ? this : this.parent?.closest(cls) ?? null; }
  all(): El[] { return [this, ...this.children.flatMap((c) => (c instanceof El ? c.all() : []))]; }
  text(): string { return this.textContent + this.children.map((c) => (c instanceof El ? c.text() : String(c))).join(''); }
  find(test: (e: El) => boolean) { return this.all().find(test); }
}
const h = (tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) => new El(tag, props, ...children);
const document = { get activeElement() { return El.active; }, addEventListener() {}, removeEventListener() {} };
const base = {
  h, document, svg: h, icon: () => null, pill: (t: string, tone = '') => h('span', { class: 'pill ' + tone }, t),
  plural: (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's'), num: String, bytes: String, relTime: String, enc: encodeURIComponent,
  freshDot: () => null, rwMeter: () => null, rwMeta: () => '', sizeBar: () => null, trendTag: () => null,
};
function run<T>(names: string[], extra: Record<string, unknown> = {}, out = names) {
  const deps = { ...base, ...extra };
  return new Function(...Object.keys(deps), names.map(pick).join('\n') + '\nreturn { ' + out.join(', ') + ' };')(...Object.values(deps)) as T;
}
const key = (k: string) => ({ key: k, preventDefault() {} });

test('every table, view and _commits row is one full-row button', async () => {
  const opened: string[] = [];
  const { circleChildren } = run<{ circleChildren: (c: object, open?: (n: string) => void) => El }>(
    ['circleChildren', 'tableRow', 'filesRow', 'viewRow', 'relationName']);
  const table = (name: string, kind = 'table') => ({ name, kind, rows: 1, rows_exact: true, bytes: 1, freshness: 'active' });
  const circle = { name: 'Family', bytes: 2, freshness: 'active', tables: [table('files'), table('game_sessions'), table('recent', 'view')], files: { count: 1, bytes: 1 } };
  const rows = circleChildren(circle, (n) => opened.push(n)).all().filter((e) => e.has('tree-row'));
  const buttons = rows.map((row) => row.all().filter((e) => ['button', 'a'].includes(e.tag)));
  assert.deepEqual(buttons.map((b) => b.length), [1, 1, 0, 1, 1], 'one control per row; the uploads total has no viewer');
  buttons.flat().forEach((b) => { assert.ok(b.has('row-open')); b.onclick!(); });
  assert.deepEqual(opened, ['files', 'game_sessions', 'recent', '_commits']);
  assert.ok(!circleChildren(circle).find((e) => e.tag === 'button'), 'the Overview tree stays plain text');
});

test('the row button covers its row and keeps covering it while pressed', async () => {
  for (const row of ['.tree-children .tree-row.child', '.cross-search-row']) assert.match(rule(row), /position: relative/);
  assert.match(rule('.row-open::after'), /position: absolute;\s*inset: 0/);
  // A filter or transform on the pressed button would shrink ::after to the name, so the click would miss.
  assert.match(rule('button:active:not(:disabled)'), /filter: brightness/);
  assert.match(rule('button.row-open:active:not(:disabled)'), /filter: none/);
  assert.doesNotMatch(rule('.row-open') + rule('button.row-open:hover:not(:disabled)'), /position|transform|filter/);
  assert.match(rule('.row-open:focus-visible::after'), /outline: 2px solid/);
  assert.match(pick('renderSearchResults'), /class: 'row-open cross-search-open'/);
});

test('only rows with an action react to hover', async () => {
  for (const selector of ['.row:hover', 'table.data tbody tr:hover', '.pill:hover', '.tile:hover', '.card:hover']) assert.equal(rule(selector), '', selector);
  assert.match(rule('.row-link'), /cursor: pointer/);
  assert.ok(rule('.row-link:hover'));
  assert.equal(js.match(/rowLink: true/g)?.length, 1, 'only the By circle table links its rows');
  assert.match(pick('circleTable'), /rowLink: true/);
  let clicks = 0;
  const { followRowLink } = run<{ followRowLink: (e: object) => void }>(['followRowLink'], { getSelection: () => ({ isCollapsed: true }) });
  const currentTarget = { querySelector: () => ({ click: () => clicks++ }) };
  followRowLink({ target: { closest: () => null }, currentTarget });
  followRowLink({ target: { closest: () => ({}) }, currentTarget });
  assert.equal(clicks, 1, 'the link itself is not followed twice');
});

test('the circle header keeps two buttons and one More menu', async () => {
  const src = pick('viewCircle');
  assert.equal(src.match(/actions\.push\(/g)?.length, 3);
  for (const part of ['copyLinkButton(', "'Settings'", 'more.root']) assert.ok(src.includes(part), part);
  for (const part of ["menuItem('Schema & Trash'", 'items.push(exportJsonButton(', 'items.push(lock.item)', 'items.push(menuItem(label']) assert.ok(src.includes(part), part);
  assert.doesNotMatch(js, /'Agents can add tables'/);
});

test('the More menu opens, moves with the keyboard and closes before an item runs', async () => {
  const { moreMenu } = run<{ moreMenu: (label: string, items: (El | null)[]) => { root: El; button: El } }>(['moreMenu', 'menuKeys'], {}, ['moreMenu']);
  const items = ['One', 'Two'].map((t) => h('button', { class: 'menu-item' }, t));
  const { root, button } = moreMenu('More actions', [items[0], null, items[1]]);
  const menu = root.find((e) => e.attrs.role === 'menu')!;
  assert.equal(menu.hidden, true);
  button.onclick!();
  assert.deepEqual([menu.hidden, button.attrs['aria-expanded'], El.active], [false, 'true', items[0]]);
  menu.onkeydown!(key('ArrowDown'));
  assert.equal(El.active, items[1]);
  menu.onkeydown!(key('ArrowDown'));
  assert.equal(El.active, items[0]);
  menu.listeners.click[0]({ target: items[0] });
  assert.deepEqual([menu.hidden, El.active], [true, button]);
});

test('the schema badge appears only while locked and offers to unlock only to managers', async () => {
  const patches: object[] = [];
  let confirm: { work: () => Promise<void> } | undefined;
  const { schemaLock } = run<{ schemaLock: (c: object, can: boolean) => { badge: El; item: El | null } }>(['schemaLock'], {
    api: async (_p: string, _m: string, body: { allow_agent_ddl: boolean }) => { patches.push(body); return { circle: body }; },
    toast: () => {}, fail: assert.fail, confirmModal: (o: typeof confirm) => { confirm = o; },
  });
  const { badge, item } = schemaLock({ id: 'c', name: 'Family', allow_agent_ddl: true }, true);
  assert.deepEqual([badge.text(), item!.text()], ['', 'Lock schema']);
  await item!.onclick!();
  assert.deepEqual([badge.text(), item!.text()], ['Schema locked', 'Unlock schema']);
  confirm = undefined;
  await item!.onclick!();
  assert.equal(patches.length, 1, 'the More menu also asks before unlocking');
  assert.ok(confirm, 'More menu Unlock schema opens confirmation modal');
  confirm = undefined;
  badge.find((e) => e.tag === 'button')!.onclick!();
  assert.equal(patches.length, 1, 'the badge asks before unlocking');
  await confirm!.work();
  assert.deepEqual([patches.at(-1), badge.text()], [{ allow_agent_ddl: true }, '']);
  const reader = schemaLock({ id: 'c', name: 'Family', allow_agent_ddl: false }, false);
  assert.deepEqual([reader.item, reader.badge.text(), reader.badge.find((e) => e.tag === 'button')], [null, 'Schema locked', undefined]);
});

const spaces = [
  { id: '1', slug: 'mine', name: 'Same', role: 'owner', circles_count: 1, owner_name: null },
  { id: '2', slug: 'shared', name: 'Same', guidance: 'Original note', role: 'admin', circles_count: 2, owner_name: 'Ada' },
  { id: '3', slug: 'guest', name: 'Guest', role: 'member', circles_count: 0, owner_name: 'Bo' },
];
function switcher() {
  const calls: string[] = [];
  const wsMenu = h('div', { hidden: true });
  const { openMenu } = run<{ openMenu: () => void }>(['openMenu', 'menuKeys', 'wsLine', 'wsAvatar', 'hue', 'initials'], {
    wsMenu, wsButton: h('button'), state: { workspaces: spaces, ws: spaces[0], user: { email: 'me@example.test' } }, avatar: () => null,
    closeMenu: () => calls.push('close'), setWorkspace: (w: { slug: string }) => calls.push('switch ' + w.slug),
    renameWorkspace: (w: { slug: string }) => calls.push('rename ' + w.slug), newWorkspace: () => {}, signOut: () => {},
  }, ['openMenu']);
  openMenu();
  return { wsMenu, calls };
}

test('the switcher says whose each workspace is and colors it by slug', async () => {
  const { wsMenu } = switcher();
  const rows = wsMenu.all().filter((e) => e.has('menu-row'));
  assert.deepEqual(rows.map((r) => r.find((e) => e.tag === 'small')!.text()),
    ['Yours · 1 circle', 'Shared by Ada · 2 circles', 'Shared by Bo · 0 circles']);
  assert.doesNotMatch(wsMenu.text(), /Rename workspace/);
  assert.doesNotMatch(js, /'ws-avatar[^']*' \+ hue\((?!ws\?*\.slug)/, 'no workspace avatar is colored by name');
});

test('the rename pencil renames that workspace without switching and is reachable by arrow keys', async () => {
  const { wsMenu, calls } = switcher();
  const pencils = wsMenu.all().filter((e) => e.has('icon-button'));
  assert.equal(pencils.length, 2, 'members get no pencil');
  assert.deepEqual(pencils.map((p) => p.attrs['aria-label']), ['Edit Same', 'Edit Same']);
  wsMenu.onkeydown!(key('ArrowDown'));
  wsMenu.onkeydown!(key('ArrowRight'));
  assert.equal(El.active, pencils[1]);
  El.active!.onclick!();
  assert.deepEqual(calls, ['close', 'rename shared']);
  wsMenu.onkeydown!(key('ArrowDown'));
  assert.ok(El.active!.has('menu-item') && El.active!.text().includes('Guest'));
});

test('saving a rename keeps the active workspace, and an unchanged name just closes', async () => {
  const log: string[] = [];
  const patches: object[] = [];
  const state = { ws: spaces[0], workspaces: spaces };
  let modal: { onSubmit: (d: FormData) => Promise<void> } | undefined;
  let note: El | undefined;
  const { renameWorkspace } = run<{ renameWorkspace: (w: object) => void }>(['renameWorkspace'], {
    state, modalBusy: false, input: () => null, footer: () => null, field: (label: string, control: El, hint: string) => {
      if (label === 'Workspace guidance') note = control;
      else log.push(hint);
    },
    openModal: (o: typeof modal) => { modal = o; }, closeModal: () => log.push('close'), toast: (t: string) => log.push(t), route: () => {},
    api: async (path: string, method: string, body: { name?: string; guidance?: string }) => {
      patches.push(body);
      log.push(method + ' ' + path + ' ' + (body.name ?? body.guidance));
    }, loadWorkspaces: async () => {},
  });
  const save = async (name: string, guidance = 'Original note') => { log.length = 0; const d = new FormData(); d.set('name', name); d.set('guidance', guidance); await modal!.onSubmit(d); return [...log]; };
  renameWorkspace(spaces[1]);
  assert.equal(note?.tag, 'textarea');
  assert.equal(note?.value, 'Original note');
  assert.equal(note?.attrs.maxlength, '4096');
  assert.match(rule('textarea'), /font-size: var\(--field-font\)/);
  assert.match(css, /--field-font: 16px/);
  assert.doesNotMatch(pick('renameWorkspace'), /\.select\(|\bstyle:|innerHTML/);
  assert.deepEqual(log, ['Links and connected agents keep working.']);
  assert.deepEqual(await save(' Same '), ['close']);
  assert.deepEqual(await save('Lab'), ['PATCH workspaces/shared Lab', 'close', 'Renamed to Lab']);
  assert.deepEqual(await save('Same', 'New note'), ['PATCH workspaces/shared New note', 'close', 'Workspace guidance saved']);
  await save('Lab', 'New note');
  await save('Same', '');
  assert.deepEqual(patches, [
    { name: 'Lab' }, { guidance: 'New note' }, { name: 'Lab', guidance: 'New note' }, { guidance: '' },
  ]);
  assert.equal(state.ws.slug, 'mine');
});

test('an invite to one circle leads with the circle, any other with the workspace', async () => {
  const inviteTarget = new Function(js.match(/^const inviteTarget = .*$/m)![0] + '\nreturn inviteTarget;')();
  const { inviteHero } = run<{ inviteHero: (p: object) => El }>(['inviteHero', 'wsAvatar', 'hue', 'initials'], { inviteTarget }, ['inviteHero']);
  const lines = (circle_names: string[]) => inviteHero({ invited_by: 'Ada', workspace_name: 'Lab', workspace_slug: 'lab', circle_names })
    .all().filter((e) => ['p', 'h1'].includes(e.tag)).map((e) => e.text());
  assert.deepEqual(lines(['Trip']), ['Ada invited you to', 'Trip', 'in Lab']);
  for (const names of [[], ['Trip', 'Home']]) assert.deepEqual(lines(names), ['Ada invited you to join', 'Lab']);
  assert.match(pick('addCircleMember'), /They also join ' \+ state\.ws\.name \+ ', but see only circles they’re added to\./);
});
