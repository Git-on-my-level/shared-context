import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { setup, origin } from './fixture.ts';
import { publicTools } from '../src/discovery.ts';
import { createApp } from '../src/app.ts';

const docs = [
  ['/llms.txt', 'text/plain; charset=utf-8'],
  ['/agents.md', 'text/markdown; charset=utf-8'],
  ['/agents-reference.md', 'text/markdown; charset=utf-8'],
  ['/.well-known/mcp.json', 'application/json; charset=utf-8'],
] as const;

test('discovery documents are public with the right type, caching and CORS', async () => {
  const f = await setup();
  for (const [path, type] of docs) {
    const r = await f.request(path); // no cookie, no token
    assert.equal(r.status, 200, path);
    assert.equal(r.headers.get('content-type'), type, path);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=300', path);
    assert.equal(r.headers.get('access-control-allow-origin'), '*', path);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path);
    assert.ok(!r.headers.has('set-cookie'), path);
    assert.ok((await r.text()).includes(origin), path + ' should name the origin');
    const pre = await f.request(path, { method: 'OPTIONS' });
    assert.equal(pre.status, 204, path);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
    const head = await f.request(path, { method: 'HEAD' });
    assert.equal(head.status, 200, path);
  }
});

test('agents.md stays small enough to re-read every session and links to real reference sections', async () => {
  const f = await setup();
  const core = await (await f.request('/agents.md')).text();
  assert.ok(Buffer.byteLength(core) <= 9000, 'agents.md is ' + Buffer.byteLength(core) + ' bytes. Move detail to agentsReferenceMd');
  const reference = await (await f.request('/agents-reference.md')).text();
  const anchors = new Set([...reference.matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
    title.toLowerCase().replace(/[^\w\s-]/g, '').replaceAll(' ', '-')));
  const links = [...core.matchAll(/\/agents-reference\.md#([\w-]+)/g)].map(([, anchor]) => anchor);
  assert.ok(links.length >= 8);
  for (const link of links) assert.ok(anchors.has(link), link);
  for (const needle of [origin + '/mcp', origin + '/sc-mcp.mjs', origin + '/ctx.mjs', origin + '/sc.py', origin + '/api/tokens/exchange',
    'expected_head', 'idempotency_key', 'dry_run', 'overwrote', 'queries', 'include_row', 'request_upload', 'finalize_upload',
    'verified_at', 'expires_at', 'review_by', ...publicTools.map(t => t.name)]) assert.ok(core.includes(needle), needle);
  for (const needle of ['row_match', 'events/poll', 'sc_tpl_protect', 'purge_trash', 'redact_pk', 'ctx sync', 'SharedContextClient',
    '/api/circles/:slug/queries', 'One owner or one-way projection', 'waiting_on', 'resume_when', 'promoted_to']) assert.ok(reference.includes(needle), needle);
  for (const needle of ['recommended-patterns', 'One owner or one-way projection', 'needs_reply_from = NULL', 'promoted_to'])
    assert.ok(core.includes(needle), needle);
});

test('sc.py is served without auth', async () => {
  const f = await setup();
  const response = await f.request('/sc.py');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /^class SharedContextClient:$/m);
});

test('llms.txt and the agent docs cover connecting, tools, concurrency, files and freshness', async () => {
  const f = await setup();
  const llms = await (await f.request('/llms.txt')).text();
  assert.ok(llms.startsWith('# Shared Context'));
  for (const needle of [
    origin + '/mcp', origin + '/sc-mcp.mjs', origin + '/agents.md', origin + '/.well-known/mcp.json',
    'Bearer', 'single-use', ...publicTools.map((t) => t.name),
  ]) assert.ok(llms.includes(needle), 'llms.txt missing ' + needle);
  const core = await (await f.request('/agents.md')).text();
  const agents = await (await f.request('/agents-reference.md')).text();
  for (const needle of [
    origin + '/mcp', origin + '/sc-mcp.mjs', origin + '/api/tokens/exchange', 'expected_head',
    'request_upload', 'finalize_upload', 'register', 'sha256', 'v_stale_queue', 'review_by',
    'author_token_id', 'since_heads', 'next_since_heads', '/api/changes', 'current secret works until exchange',
    ...publicTools.map((t) => t.name),
  ]) assert.ok(agents.includes(needle), 'agents-reference.md missing ' + needle);
  assert.match(agents, /\*\*Scheduled polling\.\*\*.*`changes`.*`since_head`.*`next_since_head`.*`events\/poll`.*`cursor`/);
  assert.match(agents, /\*\*Webhook-triggered runs\.\*\*.*`webhooks`.*"auth_header".*`X-Shared-Context-Signature`.*`X-Shared-Context-Delivery`/);
  for (const doc of [agents, llms]) {
    assert.match(doc, /Use proposals to suggest circles or description edits.*Workspace owners or admins approve or decline in the web app/);
    assert.match(doc, /32 KiB of result JSON, counting one copy/);
    assert.match(doc, /expires_at or review_by alongside short-lived numbers.*`expires_at TIMESTAMPTZ`.*expired_rows.*review_due.*source_url/);
    assert.doesNotMatch(doc, /set_circle_description/);
    assert.match(doc, /Detect your runtime[\s\S]+MCP OAuth[\s\S]+SHARED_CONTEXT_TOKEN[\s\S]+mode 0600[\s\S]+session-only[\s\S]+fresh turn or container reset/);
    assert.match(doc, /Never reuse a consumed code/);
    assert.match(doc, /Never put permanent credentials in prompts, commits, logs, or circle file storage/);
    assert.match(doc, /app\.token_id.*canonical durable agent identity/);
    assert.match(doc, /app\.agent_name.*display-only/);
    assert.match(doc, /creator token expired/);
    assert.match(doc, /port 443 or ports 1024/);
    assert.match(doc, /seven-day expiry/);
    assert.match(doc, /workspace owner\/admin access default to one use/);
    assert.match(doc, /MCP OAuth access tokens are short-lived \(1 hour\)/);
    assert.match(doc, /exchange a bootstrap code for a durable agent token/);
  }
  for (const secure of [/Never reuse a consumed code/, /Detect your runtime[\s\S]+mode 0600[\s\S]+session-only/, /app\.token_id.*canonical durable agent identity/])
    assert.match(core, secure);
  assert.match(agents, /propose_description takes an accessible circle.*changes only on approval.*decide_proposal/);
  assert.match(agents, /\| POST \| `\/api\/circles\/:slug\/query` \| Circle readers \|/);
  assert.match(agents, /\| GET \| `\/api\/discover` \| Read-scoped token or signed-in person \|/);
  assert.match(agents, /file_id uuid.*title text.*mime_type text.*tags text.*owned_by text.*notes text.*created_at timestamptz.*comma-joined/);
  assert.match(agents, /pk` object containing every primary-key column and its value/);
  assert.match(agents, /first configured source.*`--token-file`.*`--workspace`.*`SHARED_CONTEXT_TOKEN_FILE`.*`SHARED_CONTEXT_TOKEN`.*`SHARED_CONTEXT_WORKSPACE`/);
  const rules = core.match(/^## 4\. Working rules\n\n([\s\S]+?)\n\n## 5\. Safety$/m)?.[1];
  assert.ok(rules, 'agents.md missing Working rules');
  for (const rule of [
    /Query live for every task.*Local copies go stale.*keep only the `head` and a timestamp.*re-check the head/,
    /Extend existing tables and files instead of creating duplicates/,
    /one logical change per commit.*say what changed and why/,
    /Set a status instead of deleting rows unless the circle conventions say otherwise/,
    /Check `history` blame and diff before reverting/,
    /Select only the columns you need.*`LIMIT`.*large content.*`files` tool.*Never loop over unbounded queries/,
    /only the built-in `files` table.*read its purpose in `discover`.*design a few typed tables/,
    /Do not copy these rules into memory or instruction files\. Re-read `\/agents\.md` each session/,
  ]) assert.match(rules, rule);
  assert.ok(!/<script|javascript:/i.test(core + agents + llms));
});

test('mcp.json is machine readable and lists exactly the tools the MCP server exposes', async () => {
  const f = await setup();
  const meta = await (await f.request('/.well-known/mcp.json')).json() as any;
  assert.equal(meta.name, 'shared-context');
  assert.equal(meta.mcp.endpoint, origin + '/mcp');
  assert.equal(meta.mcp.transport, 'streamable-http');
  assert.equal(meta.auth.type, 'bearer');
  assert.equal(meta.docs.llms_txt, origin + '/llms.txt');
  assert.equal(meta.docs.agents_md, origin + '/agents.md');
  assert.equal(meta.docs.agents_reference_md, origin + '/agents-reference.md');
  assert.equal(meta.stdio_bridge.url, origin + '/sc-mcp.mjs');
  assert.equal(meta.cli.url, origin + '/ctx.mjs');
  const live = await (await f.rpc(f.token.token, 'tools/list')).json();
  const tools = live.result.tools as { name: string; description: string }[];
  assert.deepEqual(meta.tools, tools.map(({ name, description }) => ({ name, description })));
});

test('discovery origin follows APP_ORIGIN, then the request origin', async () => {
  const f = await setup();
  const custom = createApp(() => ({}) as never, () => ({}) as never);
  const fallback = await custom.request('https://self.hosted.test/llms.txt', {}, { ASSETS: f.env.ASSETS } as never);
  assert.equal(fallback.status, 200);
  const text = await fallback.text();
  assert.ok(text.includes('https://self.hosted.test/mcp'));
  assert.ok(!text.includes(origin));
  const trailing = await custom.request('https://x.test/.well-known/mcp.json', {}, { APP_ORIGIN: 'https://hub.example/', ASSETS: f.env.ASSETS } as never);
  assert.equal(((await trailing.json()) as any).mcp.endpoint, 'https://hub.example/mcp');
});

test('discovery documents carry no secrets, user data or customer names', async () => {
  const f = await setup();
  const secrets = [f.env.SESSION_SECRET, f.token.token, f.token.token_prefix].filter((s): s is string => typeof s === 'string' && s.length > 8);
  assert.ok(secrets.length >= 2);
  for (const [path] of docs) {
    const body = await (await f.request(path)).text();
    for (const s of secrets) assert.ok(!body.includes(s), path + ' leaks a secret');
    assert.ok(!/sc_[A-Za-z0-9]{10,}|scb_[A-Za-z0-9]{10,}/.test(body), path);
    assert.ok(!body.includes('example.test'), path);
    assert.ok(!/\b(omi|zhc|anx)\b/i.test(body), path);
  }
});
