import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { appModules, dom, El, FakeEvent, settle, uiTest } from './fake-dom.ts';
import { viewAgents } from '../public/app/agents.js';
import { editCircle, loadPendingProposals, renameWorkspace, renderChrome } from '../public/app/chrome.js';
import { canRevert, commitModal, downloadFile, filesModal } from '../public/app/circle-tools.js';
import { viewCircle } from '../public/app/circles.js';
import { viewMembers } from '../public/app/members.js';
import { linkedCircle } from '../public/app/nav.js';
import { pulseList } from '../public/app/radar.js';
import { boot } from '../public/app/router.js';
import { emailSignin, signinReturn, switchingAccount } from '../public/app/signin.js';
import { nextRender as seq, state } from '../public/app/state.js';
import { getPlan, rateLimits, type PlanId } from '../src/plans.ts';

const el = (node: unknown) => node as El;
const button = (root: El, text: string) => root.find((e) => e.tag === 'button' && e.text().trim() === text);
const ws = { id: 'w', slug: 'acme', name: 'Acme', role: 'owner', guidance: '' };
const circle = { id: 'c', slug: 'family', name: 'Family', description: '', role: 'owner', allow_agent_ddl: true };
const signedIn = (extra: object = {}) => Object.assign(state, {
  user: { email: 'me@example.test' }, ws, workspaces: [ws], circles: [circle], wsCircles: [circle], wsCirclesFor: 'w',
  pendingProposals: 0, pendingProposalsMore: false, pendingProposalsFor: null, ...extra,
});

uiTest('email sign-in posts the address and return path, then says to check the inbox', async () => {
  const calls: { url: string; body: unknown }[] = [];
  let status = 200;
  dom.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return { ok: status === 200, status, json: async () => ({}) };
  };
  let remembered = 0;
  const root = el(emailSignin({ returnTo: '/invite/x', onSent: () => remembered++ } as object));
  const field = root.find((e) => e.tag === 'input')!;
  (field as unknown as { checkValidity(): boolean }).checkValidity = () => field.value.includes('@');
  const submit = () => root.find((e) => e.tag === 'form')!.onsubmit!(new FakeEvent(root)) as Promise<void>;
  const alert = () => root.find((e) => e.attrs.role === 'alert')!;
  field.value = 'nope';
  await submit();
  assert.deepEqual([calls.length, alert().text()], [0, 'Enter your email address.']);
  field.value = ' a@example.test ';
  for (const [code, text] of [[503, /isn’t available right now/], [400, /Check the email address/], [429, /Too many links requested/], [500, /Could not send the link/]] as const) {
    status = code;
    await submit();
    assert.match(alert().text(), text);
  }
  status = 200;
  await submit();
  assert.deepEqual(calls.at(-1), { url: '/auth/magic/start', body: { email: 'a@example.test', return_to: '/invite/x' } });
  assert.match(root.text(), /Check your email.*a@example\.test.*works once, for 15 minutes/);
  assert.equal(remembered, 1);
  button(root, 'Use a different email')!.click();
  assert.ok(root.find((e) => e.tag === 'form'));

  assert.equal(signinReturn('?next=' + encodeURIComponent('/oauth/authorize?a=1')), '/oauth/authorize?a=1');
  for (const next of ['', '?next=https://evil.test', '?next=//evil.test', '?next=/api/me']) assert.equal(signinReturn(next), '/');
  assert.deepEqual([switchingAccount('?next=%2Foauth%2Fauthorize%3Fswitch%3D1'), switchingAccount('?next=%2F&switch=1')], [false, true]);
});

uiTest('switching accounts shows the sign-in page to someone already signed in', async () => {
  const visited: string[] = [];
  const next = '/oauth/authorize?a=1';
  const location = Object.assign(dom.location, { pathname: '/signin', search: '', replace: (to: string) => visited.push(to) });
  dom.cleanup.push(() => { location.search = ''; });
  dom.fetch = async (url) => ({ ok: true, status: 200, json: async () => url === '/api/me' ? { user: { email: 'me@example.test' }, circles: [] } : { workspaces: [ws] } });
  location.search = '?next=' + encodeURIComponent(next);
  await boot();
  assert.deepEqual(visited, [next]);
  location.search += '&switch=1';
  await boot();
  assert.deepEqual(visited, [next]);
  assert.equal(dom.body.querySelector('#signin')!.hidden, false);
});

const commit = {
  id: 'k', message: 'Added a note', author_email: 'me@example.test', author_agent_label: 'Claude', created_at: '2027-01-01T00:00:00Z',
  row_changes_count: 3, schema_changes: [], sql_text: 'INSERT INTO notes', revertable: true,
};
const changes = [
  { op: 'INSERT', table_name: 'notes', pk: { id: 1 }, before_diff: null, after_diff: { body: '<b>hi</b>' } },
  { op: 'UPDATE', table_name: 'notes', pk: { id: 2 }, before_diff: { body: 'old' }, after_diff: { body: 'new' } },
];

uiTest('a commit opens as a read-only diff and reverts after a confirmation', async () => {
  signedIn();
  const calls: string[] = [];
  dom.api = async (path, method) => {
    calls.push(method + ' ' + path);
    if (path.endsWith('/revert')) return { ok: true };
    return path.endsWith('?offset=2') ? { commit, changes: [{ ...changes[0], pk: { id: 3 } }] } : { commit, changes };
  };
  const opened: unknown[] = [];
  const list = el(pulseList([{ id: 'k', message: 'Added a note', created_at: commit.created_at, author_email: 'me@example.test' }], false, ((p: unknown) => opened.push(p)) as never));
  list.find((e) => e.has('pulse-open'))!.click();
  assert.equal(opened.length, 1);
  assert.ok(!el(pulseList([{ id: 'k', message: 'x', created_at: commit.created_at }], false)).find((e) => e.tag === 'button'));

  await commitModal(circle, 'k');
  assert.match(dom.modal.text(), /Added a note.*Claude for me@example\.test.*Added.*notes · id 1.*<b>hi<\/b>.*Changed.*old.*new.*Showing 2 of 3 row changes/s);
  assert.ok(!dom.modal.find((e) => ['input', 'textarea', 'b'].includes(e.tag)), 'values are text and nothing is editable');
  await button(dom.modal, 'Show more')!.click();
  await settle();
  assert.match(dom.modal.text(), /id 3/);
  state.user = null as never; // route() after the save draws nothing while signed out
  button(dom.modal, 'Revert commit')!.click();
  assert.match(dom.modal.text(), /Revert this commit\?/);
  assert.ok(!calls.some((c) => c.startsWith('POST')));
  await dom.submit();
  assert.ok(calls.includes('POST circles/c/history/k/revert'));
  assert.ok(dom.toasts.includes('Commit reverted'));
});

uiTest('Revert is offered only where the server would accept it', async () => {
  signedIn({ ws: { ...ws, role: 'member' } });
  const can = (role: string | null, extra: object = {}, c: object = {}, rows: object[] = changes) =>
    canRevert({ ...circle, role, ...c }, { ...commit, ...extra }, rows);
  assert.equal(can('owner', { author_email: 'x@example.test' }), true);
  assert.equal(can('editor'), true);
  assert.equal(can('editor', { author_email: 'x@example.test' }), false);
  assert.equal(can('reader'), false);
  assert.equal(can(null), false);
  assert.equal(can('owner', { revertable: false }), false, 'compacted');
  assert.equal(can('owner', {}, { archived_at: '2027-01-01' }), false);
  assert.equal(can('owner', {}, {}, []), false, 'nothing to undo');
  dom.api = async () => ({ commit: { ...commit, revertable: false, warning: 'Row values expired.' }, changes });
  await commitModal(circle, 'k');
  assert.equal(button(dom.modal, 'Revert commit')!.hidden, true);
  assert.match(dom.modal.text(), /Row values expired/);
});

uiTest('uploaded files list with a Download button that opens the signed link', async () => {
  signedIn();
  const went: string[] = [];
  const tab = { opener: {}, location: { replace: (url: string) => went.push(url) }, close: () => went.push('closed') };
  (window as unknown as { open: unknown }).open = () => tab;
  dom.api = async (path) => {
    if (path.includes('/download')) return { download_url: 'https://storage.test/' + path };
    return { files: [{ file_id: 'f1', filename: 'bill.png', size_bytes: 12, created_at: commit.created_at }], truncated: path.endsWith('offset=0') };
  };
  await filesModal(circle);
  assert.match(dom.modal.text(), /bill\.png/);
  const more = button(dom.modal, 'Load more')!;
  assert.equal(more.hidden, false);
  await more.click();
  await settle();
  assert.equal(more.hidden, true);
  dom.modal.find((e) => e.attrs['aria-label'] === 'Download bill.png')!.click();
  await settle();
  assert.deepEqual(went, ['https://storage.test/circles/c/files/f1/download']);
  assert.equal(tab.opener, null);
  dom.api = async () => { throw Object.assign(new Error('gone'), { status: 404 }); };
  await downloadFile(circle, 'f2');
  assert.equal(went.at(-1), 'closed');
  assert.equal(dom.toasts.length, 1);
});

uiTest('only archived circles can be deleted, after typing the slug', async () => {
  const archived = { ...circle, archived_at: '2027-01-01T00:00:00Z' };
  const calls: string[] = [];
  const draw = async (c: object) => {
    signedIn({ circles: [c], wsCircles: [c] });
    dom.api = async (path, method) => {
      calls.push(method + ' ' + path);
      if (path.endsWith('/summary')) return { circle: c, summary: {} };
      return { circle: c, members: [], circles: [c], workspaces: [ws], relations: [], webhooks: [], files: [] };
    };
    void viewCircle(seq(), { view: 'circle', sub: 'family', params: new URLSearchParams() });
    for (let i = 0; i < 5; i++) await settle();
    return dom.body.querySelector('#view')!.find((e) => e.has('menu-item') && e.text().includes('Delete permanently'));
  };
  assert.equal(await draw(circle), undefined);
  const item = await draw(archived);
  assert.ok(item, 'archived circles offer deletion');
  item.click();
  assert.match(dom.modal.text(), /Delete Family\?.*can’t be undone.*Type family to confirm/s);
  const typed = dom.modal.querySelector('input[name="confirm"]')!;
  typed.value = 'famil';
  await dom.submit();
  assert.ok(dom.modal.open && !calls.some((c) => c.startsWith('DELETE')));
  typed.value = 'family';
  await dom.submit();
  assert.ok(calls.includes('DELETE circles/c'));
  assert.equal(dom.modal.open, false);
});

uiTest('the audit log pages through events and names their circles', async () => {
  signedIn();
  const event = (i: number) => ({ id: String(i), action: 'circle.renamed', actor_email: 'ada@example.test', circle_id: 'c', created_at: commit.created_at, details: { old_slug: 'a', new_slug: 'b' } });
  const asked: string[] = [];
  dom.api = async (path) => {
    if (path.includes('/audit-log')) {
      asked.push(path.split('?')[1]);
      return { events: Array.from({ length: path.endsWith('offset=0') ? 50 : 3 }, (_, i) => event(i)) };
    }
    return { members: [], invites: [], circles: [circle] };
  };
  await viewMembers(seq(), { view: 'audit', sub: null, params: new URLSearchParams() });
  await settle();
  const view = dom.body.querySelector('#view')!;
  assert.match(view.text(), /Circle renamed.*Family · old slug a · new slug b.*By ada@example\.test/s);
  const more = button(view, 'Load more')!;
  assert.equal(more.hidden, false);
  await more.click();
  await settle();
  assert.deepEqual(asked, ['limit=50&offset=0', 'limit=50&offset=50']);
  assert.equal(more.hidden, true);
  assert.equal(view.all().filter((e) => e.tag === 'li' && e.has('row')).length, 53);
});

uiTest('a new circle offers a template, and settings send only what changed', async () => {
  signedIn({ user: null });
  const sent: { path: string; method: string; body: any }[] = [];
  dom.api = async (path, method, body) => {
    if (path === 'circle-templates') return { templates: [{ name: 'empty', label: 'Empty', description: 'Nothing' }, { name: 'starter', label: 'Starter', description: 'Notes and tasks' }] };
    if (method !== 'GET') sent.push({ path, method, body });
    return { circle: { ...circle, slug: body?.slug ?? 'family' }, circles: [circle], workspaces: [ws] };
  };
  await editCircle();
  const pick = dom.modal.querySelector('select[name="template"]')!;
  assert.equal(pick.value, 'starter');
  assert.match(dom.modal.text(), /Notes and tasks/);
  dom.modal.querySelector('input[name="name"]')!.value = 'Trip';
  await dom.submit();
  assert.equal(sent[0].body.template, 'starter');

  await editCircle(circle);
  assert.ok(!dom.modal.querySelector('select[name="template"]'));
  assert.match(dom.modal.text(), /The old URL keeps working/);
  dom.modal.querySelector('input[name="slug"]')!.value = 'kin';
  await dom.submit();
  assert.deepEqual(sent[1], { path: 'circles/c', method: 'PATCH', body: { slug: 'kin' } });

  renameWorkspace(ws);
  dom.modal.querySelector('input[name="slug"]')!.value = 'apex';
  await dom.submit();
  assert.deepEqual(sent[2], { path: 'workspaces/acme', method: 'PATCH', body: { slug: 'apex' } });
  renameWorkspace({ ...ws, role: 'admin' });
  assert.ok(!dom.modal.querySelector('input[name="slug"]'), 'only owners change the workspace URL');
});

uiTest('admins see a pending proposal count beside Overview', async () => {
  signedIn();
  dom.location.hash = '#/acme/circles';
  const asked: string[] = [];
  dom.api = async (path) => { asked.push(path); return { proposals: [{}, {}] }; };
  await loadPendingProposals();
  const nav = dom.body.querySelector('#nav')!;
  assert.match(nav.text(), /2 pending proposals/);
  await loadPendingProposals();
  assert.equal(asked.length, 1, 'asked once per workspace');
  Object.assign(state, { ws: { ...ws, role: 'member' } });
  renderChrome();
  assert.doesNotMatch(nav.text(), /pending/);
});

uiTest('a link with a former circle slug opens the circle and updates the hash', async () => {
  dom.location.hash = '#/acme/circle/old-name?t=notes';
  const circles = [{ slug: 'other', aliases: [] }, { slug: 'new-name', aliases: ['old-name'] }];
  assert.equal(linkedCircle(circles, 'old-name'), circles[1]);
  assert.equal(dom.location.hash, '#/acme/circle/new-name?t=notes');
  // A live slug always wins over a former one.
  assert.equal(linkedCircle([...circles, { slug: 'old-name' }], 'old-name').slug, 'old-name');
  assert.equal(linkedCircle(circles, 'nope'), undefined);
});

uiTest('the Agents page says which setup each kind of agent needs', async () => {
  signedIn();
  dom.api = async () => ({ tokens: [], circles: [circle], templates: [] });
  await viewAgents(seq());
  const guide = dom.body.querySelector('#view')!.find((e) => e.has('connect-guide'))!;
  assert.equal(guide.all().filter((e) => e.tag === 'li').length, 2);
  assert.match(guide.text(), /Claude\.ai or ChatGPT.*https:\/\/hub\.test\/mcp.*Claude Code, Codex, Cursor or a terminal.*setup prompt/s);
});

test('removal and invite copy match what the server does', async () => {
  const members = appModules.get('app/members.js')!;
  assert.doesNotMatch(members, /Circle memberships stay/);
  assert.match(members, /access to every circle in/);
  assert.doesNotMatch([...appModules.values()].join('\n'), /Google account email|specific Google account/);
});

test('landing pricing matches the plans the server enforces', async () => {
  const html = readFileSync('public/landing.html', 'utf8');
  const rows = Object.fromEntries([...html.matchAll(/<tr><th scope="row">([^<]+)<\/th>(.*?)<\/tr>/g)]
    .map(([, name, cells]) => [name, [...cells.matchAll(/<td>([^<]*)<\/td>/g)].map((m) => m[1])]));
  const ids: PlanId[] = ['free', 'pro', 'scale', 'swarm'];
  const size = (n: number) => n >= 2 ** 30 ? n / 2 ** 30 + ' GiB' : n / 2 ** 20 + ' MiB';
  const nf = new Intl.NumberFormat('en-US');
  const each = (f: (plan: ReturnType<typeof getPlan<PlanId>>, id: PlanId) => string) => ids.map((id) => f(getPlan(id), id));
  assert.deepEqual(rows, {
    'Price per month': each((p) => '$' + p.monthly_price_usd),
    Storage: each((p) => size(p.storage_limit_bytes)),
    'Operations per month': each((p) => nf.format(p.monthly_ops_limit)),
    'Requests per minute': each((_, id) => nf.format(rateLimits[id].rpm)),
    'Max file size': each((p) => size(p.max_upload_bytes)),
    'History kept': each((p) => p.history_retention_days ? p.history_retention_days + ' days' : 'Unlimited'),
  });
  assert.match(html, /href="https:\/\/github\.com\/Git-on-my-level\/shared-context"/);
  assert.ok(!/<script(?![^>]*\bsrc=)|<style|\sstyle=|\son\w+=/i.test(html), 'landing stays within the strict CSP');
});

test('new dialogs and sign-in have styles, and the email field never triggers zoom on touch', async () => {
  const css = readFileSync('public/app.css', 'utf8');
  for (const cls of ['.email-signin', '.gate-or', '.pulse-open', '.files-open', '.commit-view', '.commit-change', '.connect-guide', '.nav-count', '.load-more']) assert.ok(css.includes(cls + ' ') || css.includes(cls + ',') || css.includes(cls + ':'), cls);
  assert.match(css, /\.email-signin input \{[^}]*font-size: 16px/);
});
