import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { appSource as js, dom, El, FakeEvent, sourceOf as pick, uiTest } from './fake-dom.ts';
import { moreMenu, openMenu, renameWorkspace } from '../public/app/chrome.js';
import { schemaLock } from '../public/app/circles.js';
import { followRowLink, h } from '../public/app/dom.js';
import { inviteHero } from '../public/app/invite.js';
import { closeModal } from '../public/app/modal.js';
import { circleChildren } from '../public/app/radar.js';
import { state } from '../public/app/state.js';

const css = readFileSync('public/app.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
// The app's own h() builds fake elements here, so read them as such.
const el = (node: unknown) => node as El;
// Every rule whose selector list contains this exact selector.
const rule = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter(([, list]) => list.split(',').some((s) => s.trim() === selector)).map(([, , body]) => body).join('\n');

uiTest('every table, view and _commits row is one full-row button', async () => {
  const opened: string[] = [];
  const table = (name: string, kind = 'table') => ({ name, kind, rows: 1, rows_exact: true, bytes: 1, freshness: 'active' });
  const circle = { name: 'Family', bytes: 2, freshness: 'active', tables: [table('files'), table('game_sessions'), table('recent', 'view')], files: { count: 1, bytes: 1 } };
  const rows = el(circleChildren(circle, (n: string) => opened.push(n))).all().filter((e) => e.has('tree-row'));
  const buttons = rows.map((row) => row.all().filter((e) => ['button', 'a'].includes(e.tag)));
  assert.deepEqual(buttons.map((b) => b.length), [1, 1, 0, 1, 1], 'one control per row; the uploads total has no viewer');
  buttons.flat().forEach((b) => { assert.ok(b.has('row-open')); b.click(); });
  assert.deepEqual(opened, ['files', 'game_sessions', 'recent', '_commits']);
  assert.ok(!el(circleChildren(circle, undefined)).find((e) => e.tag === 'button'), 'the Overview tree stays plain text');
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

uiTest('only rows with an action react to hover', async () => {
  for (const selector of ['.row:hover', 'table.data tbody tr:hover', '.pill:hover', '.tile:hover', '.card:hover']) assert.equal(rule(selector), '', selector);
  assert.match(rule('.row-link'), /cursor: pointer/);
  assert.ok(rule('.row-link:hover'));
  assert.equal(js.match(/rowLink: true/g)?.length, 1, 'only the By circle table links its rows');
  assert.match(pick('circleTable'), /rowLink: true/);
  let clicks = 0;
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

uiTest('the More menu opens, moves with the keyboard and closes before an item runs', async () => {
  const items = ['One', 'Two'].map((t) => el(h('button', { class: 'menu-item' }, t)));
  const built = moreMenu('More actions', [items[0], null, items[1]]);
  const [root, button] = [el(built.root), el(built.button)];
  const menu = root.find((e) => e.attrs.role === 'menu')!;
  assert.equal(menu.hidden, true);
  button.click();
  assert.deepEqual([menu.hidden, button.attrs['aria-expanded'], dom.active], [false, 'true', items[0]]);
  menu.press('ArrowDown');
  assert.equal(dom.active, items[1]);
  menu.press('ArrowDown');
  assert.equal(dom.active, items[0]);
  menu.dispatch('click', new FakeEvent(items[0]));
  assert.deepEqual([menu.hidden, dom.active], [true, button]);
});

uiTest('the schema badge appears only while locked and offers to unlock only to managers', async () => {
  const patches: object[] = [];
  dom.api = async (path, method, body) => {
    assert.deepEqual([path, method], ['circles/c', 'PATCH']);
    patches.push(body);
    return { circle: body };
  };
  const lock = (circle: object, can: boolean) => {
    const { badge, item } = schemaLock(circle, can);
    return { badge: el(badge), item: item && el(item) };
  };
  const { badge, item } = lock({ id: 'c', name: 'Family', allow_agent_ddl: true }, true);
  assert.deepEqual([badge.text(), item!.text()], ['', 'Lock schema']);
  await item!.click();
  assert.deepEqual([badge.text(), item!.text()], ['Schema locked', 'Unlock schema']);
  assert.equal(dom.modal.open, false);
  await item!.click();
  assert.equal(patches.length, 1, 'the More menu also asks before unlocking');
  assert.ok(dom.modal.open && dom.modal.text().includes('Unlock schema?'), 'More menu Unlock schema opens confirmation modal');
  closeModal();
  assert.equal(dom.modal.open, false);
  badge.find((e) => e.tag === 'button')!.click();
  assert.equal(patches.length, 1, 'the badge asks before unlocking');
  assert.ok(dom.modal.open);
  await dom.submit();
  assert.deepEqual([patches.at(-1), badge.text()], [{ allow_agent_ddl: true }, '']);
  assert.equal(dom.modal.open, false);
  assert.deepEqual(dom.toasts, ['Schema locked', 'Schema unlocked. Agents can add tables.']);
  const reader = lock({ id: 'c', name: 'Family', allow_agent_ddl: false }, false);
  assert.deepEqual([reader.item, reader.badge.text(), reader.badge.find((e) => e.tag === 'button')], [null, 'Schema locked', undefined]);
});

const spaces = [
  { id: '1', slug: 'mine', name: 'Same', role: 'owner', circles_count: 1, owner_name: null },
  { id: '2', slug: 'shared', name: 'Same', guidance: 'Original note', role: 'admin', circles_count: 2, owner_name: 'Ada' },
  { id: '3', slug: 'guest', name: 'Guest', role: 'member', circles_count: 0, owner_name: 'Bo' },
];
function switcher() {
  Object.assign(state, { workspaces: spaces, ws: spaces[0], user: { email: 'me@example.test' } });
  openMenu();
  return { wsMenu: dom.body.querySelector('#ws-menu')! };
}

uiTest('the switcher says whose each workspace is and colors it by slug', async () => {
  const { wsMenu } = switcher();
  const rows = wsMenu.all().filter((e) => e.has('menu-row'));
  assert.deepEqual(rows.map((r) => r.find((e) => e.tag === 'small')!.text()),
    ['Yours · 1 circle', 'Shared by Ada · 2 circles', 'Shared by Bo · 0 circles']);
  assert.doesNotMatch(wsMenu.text(), /Rename workspace/);
  assert.doesNotMatch(js, /'ws-avatar[^']*' \+ hue\((?!ws\?*\.slug)/, 'no workspace avatar is colored by name');
});

uiTest('the rename pencil renames that workspace without switching and is reachable by arrow keys', async () => {
  const { wsMenu } = switcher();
  const pencils = wsMenu.all().filter((e) => e.has('icon-button'));
  assert.equal(pencils.length, 2, 'members get no pencil');
  assert.deepEqual(pencils.map((p) => p.attrs['aria-label']), ['Edit Same', 'Edit Same']);
  wsMenu.press('ArrowDown');
  wsMenu.press('ArrowRight');
  assert.equal(dom.active, pencils[1]);
  wsMenu.press('ArrowDown');
  assert.ok(dom.active.has('menu-item') && dom.active.text().includes('Guest'));
  wsMenu.press('ArrowUp');
  wsMenu.press('ArrowRight');
  assert.equal(dom.active, pencils[1]);
  dom.active.click();
  assert.equal(wsMenu.hidden, true, 'the menu closes');
  assert.ok(dom.modal.open && dom.modal.text().includes('Workspace settings'));
  assert.equal(dom.modal.querySelector('textarea')!.value, 'Original note', 'it edits the workspace in that row');
  assert.equal(state.ws, spaces[0], 'without switching to it');
});

uiTest('saving a rename keeps the active workspace, and an unchanged name just closes', async () => {
  const log: string[] = [];
  const patches: object[] = [];
  // Signed out, so the route() after a save does not draw a page.
  Object.assign(state, { ws: spaces[0], workspaces: spaces, user: null });
  dom.api = async (path, method, body) => {
    if (method === 'GET') return { workspaces: spaces };
    patches.push(body);
    log.push(method + ' ' + path + ' ' + (body.name ?? body.guidance));
  };
  const logClose = () => log.push('close');
  dom.modal.addEventListener('close', logClose);
  dom.cleanup.push(() => dom.modal.removeEventListener('close', logClose));
  const save = async (name: string, guidance = 'Original note') => {
    log.length = dom.toasts.length = 0;
    renameWorkspace(spaces[1]);
    dom.modal.querySelector('input[name="name"]')!.value = name;
    dom.modal.querySelector('textarea')!.value = guidance;
    await dom.submit();
    return [...log, ...dom.toasts];
  };
  renameWorkspace(spaces[1]);
  const note = dom.modal.querySelector('textarea[name="guidance"]');
  assert.equal(note?.tag, 'textarea');
  assert.equal(note?.value, 'Original note');
  assert.equal(note?.attrs.maxlength, '4096');
  assert.match(rule('textarea'), /font-size: var\(--field-font\)/);
  assert.match(css, /--field-font: 16px/);
  assert.doesNotMatch(pick('renameWorkspace'), /\.select\(|\bstyle:|innerHTML/);
  assert.ok(dom.modal.text().includes('Links and connected agents keep working.'));
  closeModal();
  assert.deepEqual(await save(' Same '), ['close']);
  assert.deepEqual(await save('Lab'), ['PATCH workspaces/shared Lab', 'close', 'Renamed to Lab']);
  assert.deepEqual(await save('Same', 'New note'), ['PATCH workspaces/shared New note', 'close', 'Workspace guidance saved']);
  await save('Lab', 'New note');
  await save('Same', '');
  assert.deepEqual(patches, [
    { name: 'Lab' }, { guidance: 'New note' }, { name: 'Lab', guidance: 'New note' }, { guidance: '' },
  ]);
  assert.equal((state.ws as unknown as { slug: string }).slug, 'mine');
});

uiTest('an invite to one circle leads with the circle, any other with the workspace', async () => {
  const lines = (circle_names: string[]) => el(inviteHero({ invited_by: 'Ada', workspace_name: 'Lab', workspace_slug: 'lab', circle_names }))
    .all().filter((e) => ['p', 'h1'].includes(e.tag)).map((e) => e.text());
  assert.deepEqual(lines(['Trip']), ['Ada invited you to', 'Trip', 'in Lab']);
  for (const names of [[], ['Trip', 'Home']]) assert.deepEqual(lines(names), ['Ada invited you to join', 'Lab']);
  assert.match(pick('addCircleMember'), /They also join ' \+ state\.ws\.name \+ ', but see only circles they’re added to\./);
});
