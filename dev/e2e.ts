// Live end-to-end pass against dev:local with headless Chromium (`npm run e2e:local`).
// Boots the dev server in-process, drives every human flow in the UI, exercises the agent
// side over real HTTP, and screenshots key screens at 1280px and 390px in light and dark.
// Playwright is not a dependency: install it locally (`npm i --no-save playwright` and
// `npx playwright install chromium`) or provide it via NODE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { startDevServer } from './server.ts';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = resolve(process.env.E2E_OUT ?? '.dev-e2e');
mkdirSync(out, { recursive: true });
const dev = await startDevServer({ port: 0, quiet: true });
const browser = await chromium.launch();
const results: { name: string; ok: boolean; error?: string }[] = [];
const problems: string[] = [];
const origin = dev.origin;

type Page = any;
type Config = { name: string; viewport: { width: number; height: number }; colorScheme: 'light' | 'dark'; isMobile?: boolean };
const desktop: Config = { name: 'desktop-light', viewport: { width: 1280, height: 860 }, colorScheme: 'light' };
const configs: Config[] = [
  desktop,
  { name: 'desktop-dark', viewport: { width: 1280, height: 860 }, colorScheme: 'dark' },
  { name: 'mobile-light', viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true },
  { name: 'mobile-dark', viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true },
];

async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: String((error as Error)?.stack ?? error).split('\n').slice(0, 4).join('\n') });
  }
}

async function context(config: Config = desktop) {
  const ctx = await browser.newContext({
    viewport: config.viewport,
    colorScheme: config.colorScheme,
    isMobile: config.isMobile,
    hasTouch: config.isMobile,
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  ctx.on('page', (page: Page) => watch(page, config.name));
  return ctx;
}
function watch(page: Page, label: string) {
  page.on('console', (m: any) => {
    const text = m.text();
    // Expected 4xx API answers (signed-out probe, conflicts, unknown invites) are not errors.
    if (m.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d/.test(text)) problems.push(label + ' console: ' + text);
  });
  page.on('pageerror', (e: Error) => problems.push(label + ' pageerror: ' + e.message));
}

async function signIn(page: Page, email: string, start = '/auth/google') {
  await page.goto(origin + start);
  await page.waitForURL(/\/__dev\/google/);
  await page.getByRole('button', { name: new RegExp(email.replace('.', '\\.')) }).click();
}
async function app(page: Page) {
  await page.waitForSelector('#app:not([hidden]) #view h1');
}
async function toast(page: Page, text: RegExp) {
  await page.locator('#toast:not([hidden])', { hasText: text }).waitFor();
}
async function shot(page: Page, name: string) {
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(out, name + '.png') });
}
/** Inputs, selects, textareas and buttons must each have an accessible name. */
async function unlabeled(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('input:not([type=hidden]),select,textarea,button,a[href]')]
      .filter((el) => (el as HTMLElement).offsetParent !== null || el.closest('dialog[open]'))
      .filter((el) => {
        const e = el as HTMLInputElement;
        const named = e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || e.labels?.length || e.title;
        return !named && !(e.textContent || '').trim();
      })
      .map((el) => el.outerHTML.slice(0, 120)),
  );
}
async function invite(page: Page, data: Record<string, unknown>, slug = 'dev') {
  return page.evaluate(
    async ([body, ws]: [unknown, string]) => {
      const r = await fetch('/api/workspaces/' + ws + '/invites', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return (await r.json()) as { url: string; invite: { id: string } };
    },
    [data, slug],
  );
}
async function rpc(token: string, method: string, params: unknown = {}) {
  const r = await fetch(origin + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: r.status, body: r.status === 401 ? await r.json() : await r.json() };
}

// ---------- signed-out landing and dev sign-in ----------
const ownerCtx = await context();
const owner = await ownerCtx.newPage();
await step('signed-out landing shows the public landing page and opens /signin', async () => {
  await owner.goto(origin + '/');
  await owner.waitForSelector('#showcase');
  assert.match(await owner.title(), /^Shared Context/);
  const cta = owner.getByRole('link', { name: 'Get started' });
  assert.ok(await cta.isVisible());
  await cta.click();
  await owner.waitForURL(/\/signin$/);
  await owner.waitForSelector('#signin:not([hidden])');
  assert.ok(await owner.getByRole('link', { name: 'Continue with Google' }).isVisible());
});
await step('dev sign-in as the owner lands on the dev workspace', async () => {
  await owner.getByRole('link', { name: 'Continue with Google' }).click();
  await owner.waitForURL(/\/__dev\/google/);
  assert.deepEqual(await unlabeled(owner), []);
  await owner.getByRole('button', { name: /owner@dev\.local/ }).click();
  await app(owner);
  assert.match(owner.url(), /#\/dev\/circles$/);
  assert.equal(await owner.locator('#ws-name').textContent(), 'Dev Workspace');
  assert.deepEqual(await unlabeled(owner), []);
});

// ---------- workspaces ----------
await step('workspace switcher: keyboard menu, create workspace, persistence across reload', async () => {
  await owner.locator('#ws-button').focus();
  await owner.keyboard.press('ArrowDown');
  await owner.waitForSelector('#ws-menu:not([hidden])');
  assert.equal(await owner.evaluate(() => document.activeElement?.getAttribute('role')), 'menuitemradio');
  await owner.keyboard.press('Escape');
  assert.equal(await owner.evaluate(() => document.activeElement?.id), 'ws-button');
  await owner.locator('#ws-button').click();
  await owner.getByRole('menuitem', { name: 'New workspace' }).click();
  await owner.getByLabel('Workspace name').fill('Research Lab');
  assert.equal(await owner.locator('#slug-input').inputValue(), 'research-lab');
  await owner.getByRole('button', { name: 'Create workspace' }).click();
  await owner.waitForURL(/#\/research-lab\/circles$/);
  await toast(owner, /Research Lab created/);
  await owner.getByText('Create your first circle', { exact: false }).or(owner.getByText('No circles yet')).first().waitFor();
  await owner.reload();
  await app(owner);
  assert.equal(await owner.locator('#ws-name').textContent(), 'Research Lab');
  await owner.goto(origin + '/');
  await app(owner);
  assert.equal(await owner.locator('#ws-name').textContent(), 'Research Lab', 'remembered without a hash');
  await owner.locator('#ws-button').click();
  await owner.getByRole('menuitemradio', { name: /Dev Workspace/ }).click();
  await owner.waitForURL(/#\/dev\/circles$/);
});

// ---------- circles ----------
await step('circle creation, then editing name and purpose', async () => {
  await owner.getByRole('button', { name: 'New circle' }).first().click();
  await owner.getByLabel('Circle name').fill('Recipes');
  await owner.getByLabel('Purpose (optional)').fill('One row per dish.');
  await owner.getByRole('button', { name: 'Create circle' }).click();
  await owner.waitForURL(/#\/dev\/circle\/recipes$/);
  await owner.getByRole('heading', { level: 1, name: 'Recipes' }).waitFor();
  await owner.getByText('One row per dish.').waitFor();
  await owner.getByRole('button', { name: 'Settings' }).click();
  await owner.getByLabel('Circle name').fill('Family recipes');
  await owner.getByLabel('Purpose (optional)').fill('One row per dish. Metric units.');
  await owner.getByRole('button', { name: 'Save changes' }).click();
  await owner.getByRole('heading', { level: 1, name: 'Family recipes' }).waitFor();
  await owner.getByText('Metric units.').waitFor();
  assert.ok(await owner.locator('#side-circles').getByText('Family recipes').isVisible());
});
await step('a taken circle URL shows an inline form error', async () => {
  await owner.goto(origin + '/#/dev/circles');
  await app(owner);
  await owner.getByRole('button', { name: 'New circle' }).first().click();
  await owner.getByLabel('Circle name').fill('Family');
  await owner.getByLabel('URL').fill('family');
  await owner.getByRole('button', { name: 'Create circle' }).click();
  await owner.locator('dialog .form-error', { hasText: 'taken' }).waitFor();
  await owner.keyboard.press('Escape');
  await owner.waitForFunction(() => !(document.getElementById('modal') as HTMLDialogElement).open);
});

// ---------- rename, commits, files and deletion ----------
await step('circle rename keeps old links working', async () => {
  await owner.goto(origin + '/#/dev/circle/family');
  await owner.getByRole('button', { name: 'Settings' }).click();
  await owner.getByLabel('URL').fill('kin');
  await shot(owner, 'circle-settings');
  await owner.getByRole('button', { name: 'Save' }).click();
  await owner.waitForFunction(() => !(document.getElementById('modal') as HTMLDialogElement).open);
  await owner.goto(origin + '/#/dev/circle/family?t=notes');
  await owner.waitForURL(/#\/dev\/circle\/kin/);
  await owner.getByRole('heading', { name: 'Family', level: 1 }).waitFor();
});
await step('a commit opens as a diff and reverts', async () => {
  const { token, id } = await owner.evaluate(async () => {
    const post = async (path: string, body: object) => (await fetch('/api' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const me = await (await fetch('/api/circles/kin')).json();
    const made = await post('/tokens', { label: 'E2E writer', scopes: ['read', 'write'], allowed_circle_ids: [me.circle.id] });
    return { token: made.token, id: me.circle.id };
  });
  const commit = (message: string, sql: string) => rpc(token, 'tools/call', { name: 'commit', arguments: { circle: id, message, sql } });
  await commit('Add a packing table', 'CREATE TABLE packing (id int PRIMARY KEY, item text, packed boolean)');
  await commit('Pack the tent', "INSERT INTO packing VALUES (1,'Tent, four person',true),(2,'Stove',false)");
  await commit('Swap the stove', "UPDATE packing SET item='Gas stove with a much longer description than fits in one narrow column', packed=true WHERE id=2");
  for (const config of configs) {
    const ctx = await context(config);
    const page = await ctx.newPage();
    await signIn(page, 'owner@dev.local');
    await app(page);
    await page.goto(origin + '/#/dev/circle/kin');
    await page.getByRole('button', { name: 'Swap the stove' }).waitFor();
    await shot(page, config.name + '-circle');
    await page.getByRole('button', { name: 'Swap the stove' }).click();
    await page.locator('dialog .commit-change').first().waitFor();
    await shot(page, config.name + '-commit');
    assert.deepEqual(await unlabeled(page), []);
    await ctx.close();
  }
  await owner.goto(origin + '/#/dev/overview');
  await owner.getByRole('button', { name: 'Swap the stove' }).click();
  await owner.getByRole('button', { name: 'Revert commit' }).click();
  await owner.getByRole('dialog').getByText('Revert this commit?').waitFor();
  await owner.getByRole('button', { name: 'Revert commit' }).click();
  await toast(owner, /Commit reverted/);
  const rows = await rpc(token, 'tools/call', { name: 'query', arguments: { circle: id, sql: 'SELECT item FROM packing WHERE id=2' } });
  assert.match(JSON.stringify(rows.body), /Stove/);
});
await step('an archived circle is deleted only after typing its slug', async () => {
  await owner.evaluate(async () => {
    const post = (path: string, body: object) => fetch('/api' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await post('/workspaces/dev/circles', { name: 'Scratch' });
    await post('/circles/scratch/archive', {});
  });
  await owner.goto(origin + '/#/dev/circle/scratch');
  await owner.getByRole('button', { name: 'More' }).click();
  await owner.getByRole('menuitem', { name: 'Delete permanently' }).click();
  await shot(owner, 'delete-circle');
  await owner.getByLabel('Type scratch to confirm').fill('scratch');
  await owner.getByRole('button', { name: 'Delete permanently' }).click();
  await toast(owner, /Scratch deleted/);
  await owner.waitForURL(/#\/dev\/circles$/);
});
await step('email sign-in: link arrives, opens a confirmation page and signs in once', async () => {
  for (const config of configs) {
    const ctx = await context(config);
    const page = await ctx.newPage();
    await page.goto(origin + '/signin');
    await page.getByLabel('Email address').fill('mail-' + config.name + '@dev.local');
    await shot(page, config.name + '-signin');
    await page.getByRole('button', { name: 'Continue with email' }).click();
    await page.getByText('Check your email').waitFor();
    await shot(page, config.name + '-signin-sent');
    const link = /http\S+\/auth\/magic\/verify\S+/.exec(dev.emails.at(-1)!.text)![0];
    await page.goto(link);
    await page.getByRole('button', { name: /Sign in/ }).waitFor();
    await shot(page, config.name + '-signin-confirm');
    await page.getByRole('button', { name: /Sign in/ }).click();
    await app(page);
    assert.equal((await page.goto(link)).status(), 410);
    await shot(page, config.name + '-signin-used');
    await ctx.close();
  }
});

// ---------- members and invites ----------
let emailInviteUrl = '';
await step('email invite: one-time link reveal, copy, listed under invites', async () => {
  await owner.goto(origin + '/#/dev/members');
  await owner.getByRole('button', { name: 'Invite people' }).click();
  await owner.getByText('By email').click();
  await owner.getByLabel('Email', { exact: true }).fill('guest@dev.local');
  await owner.getByLabel('Family', { exact: true }).check();
  await owner.getByRole('button', { name: 'Create invite' }).click();
  const link = owner.getByRole('textbox', { name: 'Invite link' });
  await link.waitFor();
  emailInviteUrl = await link.inputValue();
  assert.match(emailInviteUrl, new RegExp('^' + origin + '/invite/[\\w-]{43}$'));
  await owner.getByRole('button', { name: 'Copy' }).click();
  await owner.getByText('Copied.').waitFor();
  assert.equal(await owner.evaluate(() => navigator.clipboard.readText()), emailInviteUrl);
  await owner.getByRole('button', { name: 'Done' }).click();
  await owner.waitForURL(/#\/dev\/invites$/);
  await owner.locator('.rows .row', { hasText: 'guest@dev.local' }).waitFor();
  // The raw link is never listed again.
  assert.ok(!(await owner.locator('#view').innerText()).includes(emailInviteUrl.split('/').pop()!));
});
await step('shareable link with a use limit, then dismiss without copying', async () => {
  await owner.getByRole('button', { name: 'Invite people' }).click();
  await owner.getByLabel('Max uses').selectOption('1');
  await owner.getByRole('button', { name: 'Create link' }).click();
  await owner.getByRole('textbox', { name: 'Invite link' }).waitFor();
  await owner.keyboard.press('Escape');
  await toast(owner, /no longer viewable/);
  await owner.locator('.rows .row', { hasText: '0 of 1 used' }).waitFor();
});
await step('role changes, last-owner protection and member removal', async () => {
  await owner.goto(origin + '/#/dev/members');
  const ownerSelect = owner.getByLabel('Workspace role for owner@dev.local');
  await ownerSelect.waitFor();
  assert.ok(await ownerSelect.isDisabled(), 'last signed-in owner cannot be demoted');
  assert.ok(await owner.getByRole('button', { name: 'Leave Dev Workspace' }).isDisabled());
  await owner.getByLabel('Workspace role for admin@dev.local').selectOption('member');
  await toast(owner, /admin@dev\.local is now member/);
  await owner.getByLabel('Workspace role for admin@dev.local').selectOption('admin');
  await toast(owner, /admin@dev\.local is now admin/);
  await owner.evaluate(() => fetch('/api/workspaces/dev/members', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'temp@dev.local', role: 'member' }) }));
  await owner.reload();
  await app(owner);
  await owner.locator('.row', { hasText: 'temp@dev.local' }).getByText('Pending').waitFor();
  await owner.getByRole('button', { name: 'Remove temp@dev.local' }).click();
  await owner.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await toast(owner, /temp@dev\.local removed/);
  assert.equal(await owner.locator('.row', { hasText: 'temp@dev.local' }).count(), 0);
});
await step('revoke an invite from the invites tab', async () => {
  await owner.goto(origin + '/#/dev/invites');
  await owner.getByRole('button', { name: 'Revoke invite guest@dev.local' }).click();
  await owner.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
  await toast(owner, /Invite revoked/);
  await owner.locator('details.inactive summary').click();
  await owner.locator('details.inactive .row', { hasText: 'guest@dev.local' }).getByText('Revoked').waitFor();
});

// ---------- plain member read-only experience ----------
const memberCtx = await context();
const member = await memberCtx.newPage();
await step('plain member sees a read-only workspace', async () => {
  await signIn(member, 'member@dev.local');
  await app(member);
  assert.equal(await member.getByRole('button', { name: 'New circle' }).count(), 0);
  await member.goto(origin + '/#/dev/members');
  await member.getByText('You are a member of Dev Workspace.').waitFor();
  assert.equal(await member.getByRole('button', { name: 'Invite people' }).count(), 0);
  await member.goto(origin + '/#/dev/circle/family');
  await member.getByRole('heading', { level: 1, name: 'Family' }).waitFor();
  assert.equal(await member.getByRole('button', { name: 'Edit' }).count(), 0);
  assert.equal(await member.locator('#view select').count(), 0);
  await member.goto(origin + '/#/dev/usage');
  await member.getByRole('heading', { name: 'By circle' }).waitFor();
  assert.deepEqual(await unlabeled(member), []);
});

// ---------- invite landing states ----------
const seededToken = dev.seeded!.invite_url.split('/').pop()!;
await step('invite landing: signed-out preview, join via sign-in lands on the right workspace', async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  await page.goto(dev.seeded!.invite_url);
  await page.getByRole('heading', { name: 'Dev Workspace' }).waitFor();
  await page.getByText('This invite only works for the email address it was sent to.').waitFor();
  await page.getByRole('link', { name: 'Continue with Google to join' }).click();
  await page.waitForURL(/\/__dev\/google/);
  await page.getByRole('button', { name: /invitee@dev\.local/ }).click();
  await app(page);
  assert.equal(await page.locator('#ws-name').textContent(), 'Dev Workspace');
  assert.match(page.url(), /#\/dev\/circles$/);
  await toast(page, /Welcome to Dev Workspace/);
  await page.getByText('Family').first().waitFor();
  await ctx.close();
});
await step('invite landing: used up, expired, revoked and unknown tokens', async () => {
  const page = await ownerCtx.newPage();
  const used = await invite(owner, { max_uses: 1 });
  await dev.pg.query('UPDATE invites SET uses_count=1 WHERE id=$1', [used.invite.id]);
  await page.goto(used.url);
  await page.getByRole('heading', { name: 'This invite is fully used' }).waitFor();
  const expired = await invite(owner, {});
  await dev.pg.query("UPDATE invites SET expires_at=now()-interval '1 day' WHERE id=$1", [expired.invite.id]);
  await page.goto(expired.url);
  await page.getByRole('heading', { name: 'This invite has expired' }).waitFor();
  await page.goto(emailInviteUrl);
  await page.getByRole('heading', { name: 'This invite was revoked' }).waitFor();
  await page.goto(origin + '/invite/' + 'x'.repeat(43));
  await page.getByRole('heading', { name: 'Invite not found' }).waitFor();
  await page.goto(origin + '/invite/not-a-token');
  await page.getByRole('heading', { name: 'Invite not found' }).waitFor();
  await page.close();
});
await step('invite landing: signed-in accept of a link into a second workspace', async () => {
  const link = await invite(owner, {}, 'research-lab');
  await member.goto(link.url);
  await member.getByRole('heading', { name: 'Research Lab' }).waitFor();
  await member.getByText('Signed in as').waitFor();
  await member.getByRole('button', { name: 'Accept invite' }).click();
  await member.waitForURL(/#\/research-lab\/circles$/);
  await app(member);
  assert.equal(await member.locator('#ws-name').textContent(), 'Research Lab');
});
await step('invite landing: email mismatch shows the wrong-account state', async () => {
  const bound = await invite(owner, { email: 'someone-else@dev.local' });
  await member.goto(bound.url);
  await member.getByRole('button', { name: 'Accept invite' }).click();
  await member.getByRole('heading', { name: 'Wrong account' }).waitFor();
  assert.ok(await member.getByRole('button', { name: 'Switch account' }).isVisible());
});

// ---------- agents ----------
let secret = '';
await step('agents: MCP endpoint copy, mint token, live MCP round trip, revoke', async () => {
  await owner.goto(origin + '/#/dev/agents');
  const endpoint = owner.getByLabel('MCP endpoint URL');
  await endpoint.waitFor();
  assert.equal(await endpoint.inputValue(), origin + '/mcp');
  await owner.getByRole('button', { name: 'Mint token' }).first().click();
  await owner.getByLabel('Agent label').fill('E2E agent');
  await owner.locator('dialog .check').filter({ has: owner.locator('span.truncate', { hasText: /^Family$/ }) }).locator('input').check();
  await owner.getByLabel('Access').selectOption('write');
  await owner.getByRole('dialog').getByRole('button', { name: 'Mint token' }).click();
  const field = owner.getByRole('textbox', { name: 'Token secret' });
  await field.waitFor();
  secret = await field.inputValue();
  assert.match(secret, /^sc_[\w-]{43}$/);
  await owner.getByRole('button', { name: 'Done' }).click();
  await owner.locator('.rows .row', { hasText: 'E2E agent' }).waitFor();
  const init = await rpc(secret, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.body.result.serverInfo.name, 'shared-context');
  const commit = await rpc(secret, 'tools/call', { name: 'commit', arguments: { circle: 'family', message: 'Seed', sql: "CREATE TABLE notes (id int PRIMARY KEY, body text); INSERT INTO notes VALUES (1,'hi')" } });
  assert.equal(commit.body.result.isError, false, JSON.stringify(commit.body));
  const query = await rpc(secret, 'tools/call', { name: 'query', arguments: { circle: 'family', sql: 'SELECT body FROM notes' } });
  assert.deepEqual(query.body.result.structuredContent.rows, [{ body: 'hi' }]);
  await dev.idle();
  await owner.goto(origin + '/#/dev/usage');
  await owner.locator('table', { hasText: 'E2E agent' }).waitFor();
  await owner.getByRole('heading', { name: 'Daily activity' }).waitFor();
  await owner.goto(origin + '/#/dev/agents');
  await owner.getByRole('button', { name: 'Revoke token E2E agent' }).click();
  await owner.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
  await toast(owner, /Token revoked/);
  assert.equal((await rpc(secret, 'ping')).status, 401);
});
await step('usage: empty states in a fresh workspace', async () => {
  await owner.goto(origin + '/#/research-lab/usage');
  await owner.getByText('No agent activity yet').waitFor();
  await owner.getByText('No circles yet').waitFor();
});

// ---------- screenshots at both widths, both themes ----------
await step('screens render at 1280/390 in light/dark with no overflow', async () => {
  for (const config of configs) {
    const ctx = await context(config);
    const page = await ctx.newPage();
    await page.goto(origin + '/');
    await page.waitForSelector('#showcase');
    await shot(page, config.name + '-landing');
    await page.goto(dev.seeded!.invite_url.replace(seededToken, 'y'.repeat(43)));
    await page.getByRole('heading', { name: 'Invite not found' }).waitFor();
    const live = await invite(owner, { circle_ids: [] });
    await page.goto(live.url);
    await page.getByRole('heading', { name: 'Dev Workspace' }).waitFor();
    await shot(page, config.name + '-invite');
    await signIn(page, 'owner@dev.local');
    await app(page);
    for (const view of ['overview', 'circles', 'members', 'invites', 'audit', 'usage', 'agents']) {
      await page.goto(origin + '/#/dev/' + view);
      await page.locator('#view .skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
      await page.waitForTimeout(250);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, config.name + ' ' + view + ' overflows by ' + overflow + 'px');
      await shot(page, config.name + '-' + view);
    }
    if (config.isMobile) {
      await page.goto(origin + '/#/dev/usage');
      await page.locator('.card.flush .table-wrap').first().waitFor();
      const header = await page.locator('.sidebar').boundingBox();
      assert.ok(header && header.height < 140, 'mobile header stays compact: ' + header?.height);
      const wide = await page.locator('.card.flush .table-wrap').first().evaluate((el: HTMLElement) => el.scrollWidth > el.clientWidth);
      assert.ok(wide, 'usage tables scroll sideways on mobile');
    }
    await ctx.close();
  }
});

await step('no console errors, page errors or CSP violations', async () => {
  assert.equal(problems.length, 0, problems.join('\n'));
});

await browser.close();
await dev.close();
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.error ? '\n  ' + r.error.replaceAll('\n', '\n  ') : ''));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} e2e steps passed. Screenshots: ${out}`);
process.exit(failed ? 1 : 0);
