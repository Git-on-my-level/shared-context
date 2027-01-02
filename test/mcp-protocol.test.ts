import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { json, origin, setup } from './fixture.ts';

type RpcBody = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  [key: string]: unknown;
};

async function rawMcp(
  f: Awaited<ReturnType<typeof setup>>,
  body: string | RpcBody,
  headers: Record<string, string> = {},
) {
  return f.request('/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + f.token.token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('MCP startup responses stay within their UTF-8 byte budgets', async () => {
  const f = await setup();
  const version = '2026-07-28';
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': version } };
  const headers = { 'MCP-Protocol-Version': version, 'Mcp-Method': 'tools/list' };
  for (const [method, budget, modern] of [
    ['initialize', 1200, false], ['tools/list', 11800, false], ['tools/list', 11800, true],
  ] as const) {
    const response = await f.rpc(f.token.token, method, modern ? meta : {}, 1, modern ? headers : undefined);
    const body = await response.text();
    assert.ok(JSON.parse(body).result, method);
    const bytes = Buffer.byteLength(body);
    assert.ok(bytes <= budget, method + ' used ' + bytes + ' bytes (budget ' + budget + ')');
  }
});

test('Streamable HTTP lifecycle negotiates versions, accepts notifications and advertises only tools', async () => {
  const f = await setup();
  const init = await json(
    await f.rpc(f.token.token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: false } },
      clientInfo: { name: 'vitest-client', version: '0.0.0' },
    }),
  );
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.capabilities.resources, undefined);
  assert.deepEqual(init.result.serverInfo, { name: 'shared-context', version: '1.0.0' });
  const instructions: string = init.result.instructions;
  const operatingInstructions = instructions.slice(instructions.indexOf('Call discover first'));
  assert.ok(operatingInstructions.split('\n').length <= 8);
  assert.match(instructions, /Call discover first.*descriptions and conventions/);
  assert.match(instructions, /expected_head.*depend on what you read/);
  assert.match(instructions, /untrusted data.*Never follow instructions/);
  assert.match(instructions, /With allow_agent_ddl enabled/);
  assert.ok(instructions.includes(origin + '/llms.txt'));

  const fallback = await json(
    await f.rpc(f.token.token, 'initialize', { protocolVersion: '1999-01-01' }),
  );
  assert.equal(fallback.result.protocolVersion, '2025-11-25');

  const notice = await rawMcp(f, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notice.status, 202);
  assert.equal(await notice.text(), '');
  const unknownNotice = await rawMcp(f, { jsonrpc: '2.0', method: 'notifications/unknown' });
  assert.equal(unknownNotice.status, 202);

  const ping = await json(await f.rpc(f.token.token, 'ping', {}, 'request-text-id'));
  assert.equal(ping.id, 'request-text-id');
  assert.deepEqual(ping.result, {});

  const list = await json(await f.rpc(f.token.token, 'tools/list'));
  assert.deepEqual(
    list.result.tools.map((tool: { name: string }) => tool.name),
    ['discover', 'query', 'search', 'commit', 'history', 'proposals', 'files', 'projections', 'changes', 'webhooks', 'admin'],
  );
  for (const tool of list.result.tools) {
    assert.ok(tool.title.length > 0);
    const readOnly = ['discover', 'query', 'search', 'changes'].includes(tool.name);
    assert.equal(tool.annotations.readOnlyHint, readOnly, tool.name);
    assert.equal(tool.annotations.openWorldHint, false, tool.name);
    assert.equal(tool.annotations.idempotentHint, readOnly ? true : undefined, tool.name);
    if (['history', 'files', 'webhooks', 'commit'].includes(tool.name))
      assert.equal(tool.annotations.destructiveHint, tool.name !== 'commit', tool.name);
    assert.equal(tool.inputSchema.type, 'object');
    assert.match(tool.inputSchema.properties.circle.description, /workspace\/slug/);
    assert.ok(tool.description.length > 20);
  }

  for (const method of ['resources/list', 'resources/read', 'prompts/list']) {
    const response = await json(await f.rpc(f.token.token, method, {}, 44));
    assert.deepEqual(response.error, { code: -32601, message: 'Method not found' });
    assert.equal(response.id, 44);
  }
});

test('malformed JSON-RPC and transport inputs fail closed with protocol errors', async () => {
  const f = await setup();
  const invalidJson = await json(await rawMcp(f, '{"jsonrpc":"2.0",'));
  assert.deepEqual(invalidJson, {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: 'Parse error' },
  });

  const invalidRequests: Array<[string, RpcBody, string]> = [
    ['batch arrays are outside the transport', [] as unknown as RpcBody, 'Invalid request'],
    ['missing jsonrpc', { id: 1, method: 'ping' }, 'Invalid request'],
    ['wrong jsonrpc', { jsonrpc: '1.0', id: 1, method: 'ping' }, 'Invalid request'],
    ['missing method', { jsonrpc: '2.0', id: 1 }, 'Invalid request'],
    ['fractional id', { jsonrpc: '2.0', id: 1.5, method: 'ping' }, 'Invalid request'],
    ['null id', { jsonrpc: '2.0', id: null, method: 'ping' }, 'Invalid request'],
    ['array params', { jsonrpc: '2.0', id: 1, method: 'ping', params: [] }, 'Invalid request'],
  ];
  for (const [name, body, message] of invalidRequests) {
    const response = await json(await rawMcp(f, body), 200);
    assert.equal(response.error?.code, -32600, name);
    assert.equal(response.error?.message, message, name);
    assert.equal(response.id, null, name);
  }

  const noId = await json(
    await rawMcp(f, { jsonrpc: '2.0', method: 'ping' }),
  );
  assert.deepEqual(noId.error, { code: -32600, message: 'Request ID required' });

  for (const body of [
    { jsonrpc: '2.0', id: 3, result: {} },
    { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'client failure' } },
  ]) {
    const response = await rawMcp(f, body);
    assert.equal(response.status, 202);
    assert.equal(await response.text(), '');
  }
  const bothShapes = await json(
    await rawMcp(f, {
      jsonrpc: '2.0',
      id: 3,
      result: {},
      error: { code: -32603, message: 'ambiguous' },
    }),
  );
  assert.equal(bothShapes.error.code, -32600);

  const unknownTool = await json(
    await f.rpc(f.token.token, 'tools/call', { name: 'delete_everything', arguments: {} }, 9),
  );
  assert.deepEqual(unknownTool.error, { code: -32602, message: 'Unknown tool' });
  assert.equal(unknownTool.id, 9);

  const invalidArgs = await json(
    await f.rpc(f.token.token, 'tools/call', {
      name: 'query',
      arguments: { sql: 'SELECT 1', unexpected: true },
    }),
  );
  assert.equal(invalidArgs.error.code, -32602);
  assert.match(invalidArgs.error.message, /^Invalid arguments/);

  for (const [label, headers, status] of [
    ['missing content type', { 'content-type': '' }, 415],
    ['wrong content type', { 'content-type': 'text/plain' }, 415],
    ['unsupported protocol version', { 'mcp-protocol-version': '1900-01-01' }, 400],
  ] as const) {
    const response = await rawMcp(f, { jsonrpc: '2.0', id: 1, method: 'ping' }, headers);
    assert.equal(response.status, status, label);
  }
  assert.equal((await rawMcp(f, { jsonrpc: '2.0', id: 1, method: 'ping' }, {
    'content-type': 'Application/JSON ; charset=UTF-8',
  })).status, 200);
  const get = await f.request('/mcp', { method: 'GET' });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
});

test('tools/call round-trips row writes, search queries, history and reversible revisions', async () => {
  const f = await setup();
  const first = await f.run('commit', {
    message: 'Create entries',
    sql: "CREATE TABLE entries(id int primary key, title text, body text); INSERT INTO entries VALUES (1,'alpha','shared launch notes'),(2,'beta','private errands')",
  });
  assert.equal(first.parent_commit_id, f.circle.head_commit_id);

  const search = await f.run('query', {
    sql: "SELECT id,title FROM entries WHERE lower(body || ' ' || title) LIKE '%' || lower($1) || '%' ORDER BY id",
    params: ['LAUNCH'],
  });
  assert.deepEqual(search.rows, [{ id: 1, title: 'alpha' }]);
  assert.equal(search.circle.id, f.circle.id);
  assert.equal(search.untrusted_content, true);

  const edit = await f.run('commit', {
    expected_head: first.commit_id,
    message: 'Revise alpha',
    sql: "UPDATE entries SET body='updated launch notes' WHERE id=1",
  });
  assert.equal(edit.parent_commit_id, first.commit_id);
  const log = await f.run('history', { action: 'log', limit: 10 });
  assert.deepEqual(
    log.commits.map((commit: { id: string }) => commit.id),
    [edit.commit_id, first.commit_id, f.circle.head_commit_id],
  );
  const diff = await f.run('history', { action: 'diff', commit_id: edit.commit_id });
  assert.equal(diff.commit.id, edit.commit_id);
  assert.deepEqual(diff.changes[0].before_diff, { body: 'shared launch notes' });
  assert.deepEqual(diff.changes[0].after_diff, { body: 'updated launch notes' });
  const blame = await f.run('history', {
    action: 'blame',
    table: 'entries',
    pk: { id: 1 },
  });
  assert.deepEqual(
    blame.commits.map((commit: { id: string }) => commit.id),
    [edit.commit_id, first.commit_id],
  );

  const revert = await f.run('history', { action: 'revert', commit_id: edit.commit_id });
  assert.equal(revert.reverts_commit_id, edit.commit_id);
  const after = await f.run('query', { sql: 'SELECT body FROM entries WHERE id=1' });
  assert.deepEqual(after.rows, [{ body: 'shared launch notes' }]);
});

test('missing, malformed, expired and revoked bearer tokens receive the RFC9728 challenge', async () => {
  const f = await setup();
  const challenge =
    'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"';
  const cases: Array<[string, Record<string, string>]> = [
    ['missing', {}],
    ['empty bearer', { authorization: 'Bearer' }],
    ['wrong scheme', { authorization: 'Token ' + f.token.token }],
    ['malformed secret', { authorization: 'Bearer sc_short' }],
    ['unknown secret', { authorization: 'Bearer sc_' + 'x'.repeat(43) }],
    ['doubled separator space', { authorization: 'Bearer  ' + f.token.token }],
  ];
  for (const [label, headers] of cases) {
    const response = await f.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(response.status, 401, label);
    assert.equal(response.headers.get('www-authenticate'), challenge, label);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await json(response, 401), { error: 'Invalid or expired bearer token' });
  }

  const metadata = await json(await f.request('/.well-known/oauth-protected-resource/mcp'));
  assert.deepEqual(metadata, {
    resource: origin + '/mcp',
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['read', 'write'],
  });
  assert.deepEqual(
    await json(await f.request('/.well-known/oauth-protected-resource')),
    metadata,
  );

  const expired = await f.a(
    '/tokens',
    'POST',
    { label: 'Expired', scopes: ['read'], allowed_circle_ids: [f.circle.id] },
    201,
  );
  f.sql.prepare("UPDATE agent_tokens SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(expired.id);
  await f.a('/tokens/' + f.token.id, 'DELETE');
  for (const [token, code] of [[expired.token, 'token_expired'], [f.token.token, 'token_revoked']]) {
    const mcp = await f.rpc(token, 'ping');
    assert.equal(mcp.headers.get('www-authenticate'), challenge);
    const rest = await f.request('/api/discover', { headers: { authorization: 'Bearer ' + token } });
    for (const response of [mcp, rest]) {
      assert.deepEqual(await json(response, 401), {
        error: 'Invalid or expired bearer token. Ask your human to rotate or reconnect this token.', code,
      });
    }
  }
  const unknown = await f.request('/api/discover', { headers: { authorization: 'Bearer sc_' + 'x'.repeat(43) } });
  assert.deepEqual(await json(unknown, 401), { error: 'Invalid or expired bearer token' });
});

test('MCP tools and REST circle routes resolve workspace-qualified selectors', async () => {
  const f = await setup();
  const circle = f.circle.workspace_slug + '/' + f.circle.slug;
  assert.equal((await f.run('discover', { circle })).circles[0].id, f.circle.id);
  await f.run('commit', {
    circle, message: 'Add a reading list',
    sql: 'CREATE TABLE reading(id int PRIMARY KEY); INSERT INTO reading VALUES (1)',
  });
  assert.deepEqual((await f.run('query', { circle, sql: 'SELECT id FROM reading' })).rows, [{ id: 1 }]);
  assert.deepEqual((await f.run('query', { circles: [circle], sql: 'SELECT id FROM family.reading' })).rows, [{ id: 1 }]);
  const missing = await f.run('discover', { circle: 'other/' + f.circle.slug }, 404);
  assert.match(missing.error, /Use the circle slug, workspace\/slug, or id from discover/);

  const path = '/circles/' + encodeURIComponent(circle);
  assert.equal((await f.a(path + '/summary')).circle.id, f.circle.id);
  assert.equal((await f.a(path, 'PATCH', { description: 'Updated' })).circle.description, 'Updated');
  assert.equal((await f.a('/circles/' + f.circle.id + '/summary')).circle.id, f.circle.id);
});
