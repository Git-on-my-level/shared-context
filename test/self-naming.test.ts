import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { json, setup } from './fixture.ts';
import { selfLabel } from '../src/bootstrap.ts';
import { cleanText } from '../src/model.ts';

type Fixture = Awaited<ReturnType<typeof setup>>;

async function exchange(f: Fixture, body: unknown, accept = 'application/json', label = 'Quick start · Family') {
  const { bootstrap_token } = await f.a(
    '/bootstrap-tokens',
    'POST',
    { label, scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id] },
    201,
  );
  return f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bootstrap_token, 'Content-Type': 'application/json', accept },
    body: JSON.stringify(body),
  });
}

test('exchange names the token from label, agent_name/host/client, host only, or the grant label', async () => {
  const f = await setup();
  const labels: Array<[unknown, string]> = [
    [{ label: '  Research bot  ', agent_name: 'ignored', host: 'ignored' }, 'Research bot'],
    [{ agent_name: 'Scout', host: 'laptop-1' }, 'Scout (laptop-1)'],
    [{ name: 'Scout', client: 'Codex', host: 'laptop-1' }, 'Scout · Codex (laptop-1)'],
    [{ agent_name: 'Scout', client: 'scout', host: 'SCOUT' }, 'Scout'],
    [{ agent_name: 'Scout' }, 'Scout'],
    [{ client: 'Codex', host: 'laptop-1' }, 'Codex (laptop-1)'],
    [{ client: 'Codex' }, 'Codex'],
    [{ host: 'laptop-1' }, 'Quick start · Family (laptop-1)'],
    [{ agent_name: 'YOUR_AGENT_NAME', host: 'laptop-1' }, 'Quick start · Family (laptop-1)'],
    [{ agent_name: '<your-agent-name>' }, 'Quick start · Family'],
    [{ agent_name: '', host: '' }, 'Quick start · Family'],
    [{}, 'Quick start · Family'],
    [{ agent_name: 42, host: ['x'], label: {} }, 'Quick start · Family'],
  ];
  for (const [body, expected] of labels) {
    const out = await json(await exchange(f, body));
    assert.equal(out.label, expected, JSON.stringify(body));
    // The same label is what the human sees in the Agents list.
    const listed = (await f.a('/tokens')).tokens.find((t: { id: string }) => t.id === out.token_id);
    assert.equal(listed.label, expected);
  }
});

test('exchange sanitizes and bounds self-reported names, and text/plain still returns only the secret', async () => {
  const f = await setup();
  const cleaned = await json(
    await exchange(f, { agent_name: 'Bot <b>"x"</b> Name (admin)', host: 'h'.repeat(500) }),
  );
  assert.ok(cleaned.label.length <= 120, 'bounded: ' + cleaned.label.length);
  assert.match(cleaned.label, /^Bot bx\/b Name admin \(h+\)$/);
  const long = await json(await exchange(f, { label: 'L'.repeat(500) }));
  assert.equal(long.label.length, 120);
  assert.equal(cleanText('  a\u0007 b\u200bc  ', 10), 'a b c');
  assert.equal(selfLabel(null, 'Grant'), 'Grant');
  assert.equal(selfLabel([], 'Grant'), 'Grant');

  const raw = await exchange(f, { agent_name: 'Scout', host: 'box' }, 'text/plain');
  assert.equal(raw.status, 200);
  assert.match(raw.headers.get('content-type')!, /^text\/plain/);
  const secret = await raw.text();
  assert.match(secret, /^sc_[\w-]{43}\n$/);
  const listed = (await f.a('/tokens')).tokens.find((t: { label: string }) => t.label === 'Scout (box)');
  assert.ok(listed, 'text/plain exchange still applies the self-reported name');
});

test('PATCH /api/tokens/:id renames a live token for its owner only', async () => {
  const f = await setup();
  const out = await json(await exchange(f, { agent_name: 'Scout', host: 'box' }));
  const path = '/tokens/' + out.token_id;
  const renamed = await f.a(path, 'PATCH', { label: 'Scout on the NAS' });
  assert.equal(renamed.token.label, 'Scout on the NAS');
  assert.equal(renamed.token.id, out.token_id);
  assert.equal(renamed.token.token_prefix, out.token_prefix);
  assert.ok(!JSON.stringify(renamed).includes(out.token));
  assert.equal((await f.a('/tokens')).tokens.find((t: { id: string }) => t.id === out.token_id).label, 'Scout on the NAS');
  // The renamed token keeps working.
  assert.equal((await f.call(out.token, 'discover')).circles.length, 1);

  await f.a(path, 'PATCH', { label: '   ' }, 400);
  await f.a(path, 'PATCH', { label: ' Scout on the NAS' }, 400);
  await f.a(path, 'PATCH', { label: '\u0000\u202e' }, 400);
  await f.a(path, 'PATCH', {}, 400);
  await f.a(path, 'PATCH', { label: 'x', scopes: ['write'] }, 400);
  await f.a('/tokens/not-a-uuid', 'PATCH', { label: 'x' }, 400);
  await f.a('/tokens/' + crypto.randomUUID(), 'PATCH', { label: 'x' }, 404);
  assert.equal((await f.a(path, 'PATCH', { label: 'L'.repeat(300) })).token.label.length, 120);
  await f.a(path, 'PATCH', { label: 'Scout on the NAS' });

  // Another signed-in user cannot rename it; an agent token and anonymous callers cannot either.
  const bob = f.api(await f.login('bob@example.test'));
  await bob(path, 'PATCH', { label: 'Hijacked' }, 404);
  const asAgent = await f.request('/api/tokens/' + out.token_id, {
    method: 'PATCH',
    headers: { authorization: 'Bearer ' + out.token, origin: 'https://hub.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Hijacked' }),
  });
  assert.equal((await json(asAgent, 403)).code, 'use_mcp_or_token_route');
  const anonymous = await f.request('/api/tokens/' + out.token_id, {
    method: 'PATCH',
    headers: { origin: 'https://hub.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Hijacked' }),
  });
  assert.equal(anonymous.status, 401);

  // Revoked tokens stay revoked and cannot be renamed.
  await f.a(path, 'DELETE');
  await f.a(path, 'PATCH', { label: 'Zombie' }, 404);
  assert.equal(f.sql.prepare('SELECT label FROM agent_tokens WHERE id=?').get(out.token_id)?.label, 'Scout on the NAS');
});

test('token grant and exchange errors identify invalid label fields', async () => {
  const f = await setup();
  const [{ id: workspaceId }] = (await f.a('/workspaces')).workspaces;
  const scopes = ['read'];
  for (const label of ['Scout@host', 'Scout\nBot', ' Scout', 'Scout ', 'Scout\u202eBot', 'Scout＠host']) {
    for (const [route, reach] of [
      ['/tokens', { allowed_circle_ids: [f.circle.id] }],
      ['/tokens', { workspace_id: workspaceId }],
      ['/bootstrap-tokens', { workspace_id: workspaceId }],
    ] as const) {
      const failure = await f.a(route, 'POST', { label, scopes, ...reach }, 400);
      assert.match(failure.error, /^label:/);
      assert.deepEqual(failure.fields, ['label']);
    }
  }
  for (const field of ['label', 'agent_name', 'name', 'client', 'host']) {
    const failure = await json(await exchange(f, { [field]: 'Scout@host' }), 400);
    assert.ok(failure.error.startsWith(field + ':'));
  }
  const control = await json(await exchange(f, { agent_name: 'Scout\nBot' }), 400);
  assert.match(control.error, /^agent_name:/);
  const extra = await f.a('/tokens', 'POST', {
    label: 'Scout', scopes, workspace_id: workspaceId, unexpected: true,
  }, 400);
  assert.match(extra.error, /^unexpected:/);
  assert.deepEqual(extra.fields, ['unexpected']);
});

// Evaluate the prompt builder and its credential helper without loading the browser UI.
function loadBuildPrompt() {
  const js = readFileSync('public/app.js', 'utf8');
  const source = ['setupCredentialSteps', 'buildPrompt'].map((name) => {
    const start = js.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' exists');
    return js.slice(start, js.indexOf('\n}\n', start) + 2);
  });
  return new Function(source.join('\n') + '\nreturn buildPrompt;')() as (o: Record<string, unknown>) => string;
}

test('quick-start prompt saves to a workspace-scoped token path and self-names via the exchange body', async () => {
  const buildPrompt = loadBuildPrompt();
  const base = { origin: 'https://hub.test', workspaceName: 'Acme Research', workspaceSlug: 'acme-research' };
  const prompt = buildPrompt({ ...base, bootstrap: { code: 'scb_CODE', expires_at: null } });
  const file = '~/.config/shared-context/acme-research.token';
  assert.ok(prompt.includes('save the credential to ' + file + ' with mode 0600'));
  assert.ok(prompt.includes('claude mcp add --transport http shared-context-acme-research https://hub.test/mcp'));
  assert.ok(prompt.includes('"--workspace","acme-research"'));
  assert.ok(!prompt.includes('shared-context/token'), 'never the shared single-file path');
  assert.ok(prompt.includes('Send your agent_name and host if known in the JSON body, or send {}.'));

  // A slug is reduced to safe characters, and an empty slug keeps the default path.
  assert.ok(buildPrompt({ ...base, workspaceSlug: 'a b;rm -rf', bootstrap: { code: 'c' } }).includes('/abrm-rf.token'));
  const legacy = buildPrompt({ ...base, workspaceSlug: '', bootstrap: { code: 'c' } });
  assert.ok(legacy.includes('~/.config/shared-context/token'));
});

test('agents tab renames in a modal that respects the strict CSP and iOS Safari quirks', async () => {
  const js = readFileSync('public/app.js', 'utf8');
  const css = readFileSync('public/app.css', 'utf8');
  assert.match(js, /'tokens\/' \+ enc\(t\.id\), 'PATCH'/);
  assert.match(js, /btn\('Rename', \(\) => renameToken\(t\)/);
  assert.match(js, /title: 'Rename agent'/);
  assert.doesNotMatch(js, /\.setAttribute\(\s*['"]style['"]|\.innerHTML\s*=/);
  // No submit button detached from its form (fragile on iOS Safari) and no leftover inline-rename code.
  assert.doesNotMatch(js, /setAttribute\(\s*['"]form['"]/);
  assert.doesNotMatch(js + css, /inline-rename|token-row\.editing/);
  // Only a failed clipboard write or a mouse may pre-select text; a tap must not raise the iOS callout bar.
  assert.match(js, /\(pointer: fine\)'\)\.matches && input\.select\(\)/);
  // Every field is 16px on phones and touch devices so iOS Safari never zooms on focus.
  assert.match(css, /@media \(max-width: 760px\), \(pointer: coarse\) \{[^@]*\.copy-field input,[^@]*\.prompt-fallback \{\s*font-size: 16px;/);
});
