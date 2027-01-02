import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { setup } from './fixture.ts';

type Token = { id: string; label: string; workspace_id: string | null; allowed_circle_ids: string[] };
const labels = (tokens: Token[]) => tokens.map((t) => t.label).sort();

test('the Agents page lists only tokens that reach the active workspace', async () => {
  const f = await setup();
  // setup() made "Family" in the caller's personal workspace, plus a circle token named "Agent".
  const personal = (await f.a('/workspaces')).workspaces[0];
  assert.match(personal.slug, /^personal-[0-9a-f-]{36}$/);
  const { workspace: other } = await f.a('/workspaces', 'POST', { name: 'Side project' }, 201);
  const { circle: docs } = await f.a('/workspaces/' + other.slug + '/circles', 'POST', { name: 'Docs' }, 201);

  const mint = (label: string, grant: Partial<Token>) =>
    f.a('/tokens', 'POST', { label, scopes: ['read'], allowed_circle_ids: [], workspace_id: null, ...grant }, 201);
  await mint('Personal wide', { workspace_id: personal.id });
  await mint('Side wide', { workspace_id: other.id });
  await mint('Side docs', { allowed_circle_ids: [docs.id] });
  await mint('Both circles', { allowed_circle_ids: [f.circle.id, docs.id] });

  const mine = (await f.a('/workspaces/' + personal.slug + '/tokens')).tokens as Token[];
  assert.deepEqual(labels(mine), ['Agent', 'Both circles', 'Personal wide']);
  const side = (await f.a('/workspaces/' + other.slug + '/tokens')).tokens as Token[];
  assert.deepEqual(labels(side), ['Both circles', 'Side docs', 'Side wide']);

  // The unscoped list stays backwards compatible: every token the caller owns.
  const all = (await f.a('/tokens')).tokens as Token[];
  assert.deepEqual(labels(all), ['Agent', 'Both circles', 'Personal wide', 'Side docs', 'Side wide']);

  // Revocation does not move a token between workspaces; the UI hides revoked rows.
  const sideWide = side.find((t) => t.label === 'Side wide')!;
  await f.a('/tokens/' + sideWide.id, 'DELETE');
  const after = (await f.a('/workspaces/' + other.slug + '/tokens')).tokens as (Token & { revoked_at: string | null })[];
  assert.ok(after.find((t) => t.id === sideWide.id)?.revoked_at);
  assert.ok(!((await f.a('/workspaces/' + personal.slug + '/tokens')).tokens as Token[]).some((t) => t.id === sideWide.id));

  // Someone else's workspace is not readable, and their tokens never show up in mine.
  const bob = f.api(await f.login('bob@example.test'));
  await bob('/workspaces/' + other.slug + '/tokens', 'GET', undefined, 404);
  const { workspace: bobs } = await bob('/workspaces', 'POST', { name: 'Bob home' }, 201);
  await bob('/tokens', 'POST', { label: 'Bob bot', scopes: ['read'], allowed_circle_ids: [], workspace_id: bobs.id }, 201);
  assert.ok(!labels((await f.a('/workspaces/' + personal.slug + '/tokens')).tokens).includes('Bob bot'));
  assert.deepEqual(labels((await bob('/workspaces/' + bobs.slug + '/tokens')).tokens), ['Bob bot']);
});

test('the Agents page reads tokens through the workspace route', async () => {
  const js = readFileSync('public/app.js', 'utf8');
  assert.match(js, /api\('workspaces\/' \+ enc\(state\.ws\.slug\) \+ '\/tokens'\)/);
  assert.doesNotMatch(js, /await api\('tokens'\)/);
});

function load<T>(name: string): T {
  const js = readFileSync('public/app.js', 'utf8');
  const pick = (fn: string) => {
    const start = js.indexOf('function ' + fn + '(');
    assert.ok(start >= 0, fn + ' exists');
    return js.slice(start, js.indexOf('\n}\n', start) + 2);
  };
  const source = ['workspaceHandle', 'setupCredentialSteps', 'promptGuidance', 'buildPrompt', 'buildReconnectPrompt'].map(pick).join('\n');
  return new Function(source + '\nreturn ' + name + ';')() as T;
}

test('workspace handles drop random slug suffixes and only disambiguate on a clash', async () => {
  const handle = load<(slug: string, siblings?: string[]) => string>('workspaceHandle');
  const uuid = 'personal-3f9a2c1e-6f6e-400a-9324-96481d086a19';
  assert.equal(handle(uuid), 'personal');
  assert.equal(handle(uuid, [uuid, 'acme-research']), 'personal', 'its own slug is not a clash');
  assert.equal(handle('omi-3f9a2c1e-7b44-4d0e-9c55-1a2b3c4d5e6f'), 'omi');
  assert.equal(handle('workspace-1a2b3c4d'), 'workspace', 'the makeSlug fallback suffix');
  assert.equal(handle('team-x7k2p9q4m1z8w3v6'), 'team', 'long mixed random tail');
  // Meaningful slugs stay as they are, including words, years and dates.
  for (const kept of ['acme-research', 'family', 'archive-2025', 'archive-20251231', 'q4-planning', 'deadbeef-cafe'])
    assert.equal(handle(kept), kept);
  // Two workspaces that would both be "personal": the stripped one keeps a short tag.
  assert.equal(handle(uuid, ['personal']), 'personal-3f9a2c');
  assert.equal(handle('personal', [uuid]), 'personal');
  const twin = 'personal-99aa0011-6f6e-400a-9324-96481d086a19';
  assert.equal(handle(uuid, [twin]), 'personal-3f9a2c');
  assert.equal(handle(twin, [uuid]), 'personal-99aa00');
  // Unsafe characters never reach a path or env var.
  assert.equal(handle('a b;rm -rf'), 'abrm-rf');
  assert.equal(handle(''), '');
});

test('the quick-start prompt for a personal-<uuid> workspace uses the short handle everywhere', async () => {
  const handle = load<(slug: string, siblings?: string[]) => string>('workspaceHandle');
  const buildPrompt = load<(o: Record<string, unknown>) => string>('buildPrompt');
  const slug = 'personal-3f9a2c1e-6f6e-400a-9324-96481d086a19';
  const prompt = buildPrompt({ origin: 'https://hub.test', workspaceName: 'Personal', workspaceSlug: handle(slug), bootstrap: { code: 'scb_CODE', expires_at: null } });
  assert.match(prompt, /~\/.config\/shared-context\/personal\.token with mode 0600/);
  assert.ok(prompt.includes('--url https://hub.test/mcp --workspace personal'));
  assert.ok(!prompt.includes('3f9a2c1e'), 'no UUID anywhere in the prompt');
});

test('setup and rotation prompts select authentication based on the agent runtime', async () => {
  const base = {
    origin: 'https://hub.test', workspaceName: 'Personal', workspaceSlug: 'personal',
    bootstrap: { code: 'scb_CODE', expires_at: '2026-12-21T20:00:00Z' }, token: 'sc_NEVER_PASTE',
  };
  for (const name of ['buildPrompt', 'buildReconnectPrompt']) {
    const prompt = load<(options: typeof base) => string>(name)(base);
    assert.match(prompt, /https:\/\/hub\.test\/mcp \(Streamable HTTP MCP\)/);
    assert.match(prompt, /Detect your runtime.*MCP OAuth.*host-managed connector.*SHARED_CONTEXT_TOKEN/);
    assert.match(prompt, /home persists.*~\/\.config\/shared-context\/personal\.token with mode 0600/);
    assert.match(prompt, /ephemeral.*warn your human.*session-only.*fresh turn or container reset/);
    assert.match(prompt, /POST to https:\/\/hub\.test\/api\/tokens\/exchange with Authorization: Bearer scb_CODE/);
    assert.match(prompt, /Never reuse a consumed code/);
    assert.match(prompt, /Never put a permanent credential in prompts, commits, logs, or circle file storage/);
    assert.doesNotMatch(prompt, /sc_NEVER_PASTE/);
  }
  const reconnect = load<(options: typeof base) => string>('buildReconnectPrompt')(base);
  assert.match(reconnect, /The current secret works until you exchange the reconnect code/);
  assert.match(reconnect, /replace the old secret there/);
  assert.match(reconnect, /Replace the existing dedicated token file atomically/);
  assert.match(reconnect, /Clear a stale SHARED_CONTEXT_TOKEN override/);
  assert.doesNotMatch(readFileSync('public/app.js', 'utf8'), /Copy as agent prompt/);
});

test('setup and reconnect prompts point to live guidance and allow only a saved pointer', async () => {
  const options = { origin: 'https://hub.test', workspaceName: 'Personal', bootstrap: { code: 'scb_CODE' } };
  for (const name of ['buildPrompt', 'buildReconnectPrompt']) {
    const prompt = load<(input: typeof options) => string>(name)(options);
    assert.match(prompt, /Follow the server’s MCP initialize instructions/);
    assert.match(prompt, /Re-read https:\/\/hub\.test\/agents\.md at the start of each session.*older guidance_version/);
    assert.match(prompt, /Do not copy rules, tool lists, or guidance into memory or instruction files/);
    assert.match(prompt, /^Shared Context at https:\/\/hub\.test\/mcp\. Follow the server’s instructions and re-read https:\/\/hub\.test\/agents\.md each session\.$/m);
    assert.match(prompt, /Call discover and follow its output\. Confirm you can connect by replying with the circle names and one-line summaries\.$/);
    assert.doesNotMatch(prompt, /Add one paragraph|## (Tools|How circles work|SQL guardrails|Working rules|First run)/);
  }
});

test('the page and setup prompt say whether access covers new circles', async () => {
  const buildPrompt = load<(o: Record<string, unknown>) => string>('buildPrompt');
  const options = { origin: 'https://hub.test', workspaceName: 'Personal', bootstrap: { code: 'scb_CODE' } };
  const whole = buildPrompt(options);
  assert.match(whole, /grants access to the entire workspace, including new circles\./);
  const scoped = buildPrompt({ ...options, circle: { id: 'c1', slug: 'family', name: 'Family' } });
  assert.match(scoped, /grants access only to the circle Family and will not cover new circles\./);
  assert.doesNotMatch(scoped, /entire workspace/);
  for (const prompt of [whole, scoped]) assert.match(prompt, /separate space.*proposals.*propose_circle/);

  const js = readFileSync('public/app.js', 'utf8');
  const start = js.indexOf('function tokenScope(');
  const state = { ws: { slug: 'w' }, wsCircles: [], circles: ['Family', 'Work', 'Notes'].map(name => ({ id: name, name, workspace_slug: 'w' })) };
  const tokenScope = new Function('state', 'plural', js.slice(start, js.indexOf('\n}\n', start) + 2) + '\nreturn tokenScope;')(
    state, (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's')) as (t: object) => string;
  assert.equal(tokenScope({ workspace_id: 'w1', allowed_circle_ids: [] }), 'Entire workspace (includes new circles)');
  assert.equal(tokenScope({ workspace_id: null, allowed_circle_ids: ['Family', 'Work'] }), 'Only Family, Work (not new circles)');
  assert.equal(tokenScope({ workspace_id: null, allowed_circle_ids: ['Family', 'Work', 'Notes', 'x'] }), 'Only Family and 2 more +1 elsewhere (not new circles)');
  assert.equal(tokenScope({ workspace_id: null, allowed_circle_ids: ['x'] }), 'Only 1 circle (not new circles)');
  assert.match(js, /'': 'Entire workspace \(includes new circles\)'/);
});

// Native replaceChildren/append stringify null as the text "null"; the h()/append() helpers skip it.
// trendTag() returns null for quiet trends, so the circle status must go through the helper.
test('circle status never renders a literal "null" when the trend is quiet', async () => {
  const js = readFileSync('public/app.js', 'utf8');
  assert.doesNotMatch(js, /\.replaceChildren\([^;]*trendTag\(/, 'trendTag() result must not reach native replaceChildren');
  assert.match(js, /append\(status, \[freshDot\(s\.freshness\), h\('span', null, FRESH\[s\.freshness\]\.label\), trendTag\(s\.trend\)\]\)/);

  // Evaluate the real helper against a tiny fake DOM to prove null children are dropped.
  const pick = (fn: string) => {
    const start = js.indexOf('function ' + fn + '(');
    assert.ok(start >= 0, fn + ' exists');
    return js.slice(start, js.indexOf('\n}\n', start) + 2);
  };
  class FakeNode {
    children: unknown[] = [];
    append(...kids: unknown[]) {
      this.children.push(...kids);
    }
  }
  const doc = { createTextNode: (t: string) => ({ text: t }) };
  const append = new Function('Node', 'document', pick('append') + '\nreturn append;')(FakeNode, doc) as (n: FakeNode, c: unknown[]) => void;
  const status = new FakeNode();
  const dot = new FakeNode();
  const label = new FakeNode();
  append(status, [dot, label, null]);
  assert.deepEqual(status.children, [dot, label]);
  assert.ok(!status.children.some((c) => !(c instanceof FakeNode) && String((c as { text?: string }).text) === 'null'));

  // No other native replaceChildren call passes a conditional that can be null.
  for (const m of js.matchAll(/\.replaceChildren\(([^;]*?)\);/gs)) {
    assert.doesNotMatch(m[1], /\?[^;]*:\s*null/, 'nullable child passed to replaceChildren: ' + m[0].slice(0, 80));
  }
});

test('the setup prompt calls discover with the selected circle ID when supplied', async () => {
  const buildPrompt = load<(o: Record<string, unknown>) => string>('buildPrompt');
  const options = { origin: 'https://hub.test', workspaceName: 'Personal', bootstrap: { code: 'scb_CODE' } };
  const prompt = buildPrompt({ ...options, circle: { id: 'a7f45f89-4a75-4e8f-91fb-5ff15643b627', slug: 'family', name: 'Family' } });
  assert.match(prompt, /Personal \/ circle Family \(family\)/);
  assert.match(prompt, /^Call discover \{"circle":"a7f45f89-4a75-4e8f-91fb-5ff15643b627"\} and follow its output\./m);
});
