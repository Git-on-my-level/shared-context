import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { appFixture, file, fixture, json, origin, setup, setupAgent } from './fixture.ts';
import { openPglite } from '../dev/pglite.ts';
import { csp } from '../src/http.ts';
import { guardQuery } from '../src/sql-guard.ts';
import { createApp } from '../src/app.ts';
import { postgres } from '../src/postgres.ts';

test('HTML from static assets gets the strict CSP, other responses do not', async () => {
  const f = fixture();
  const page = await f.request('/');
  assert.equal(page.headers.get('content-security-policy'), csp);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(csp, /script-src 'self'; style-src 'self'/);
  // The invite shell is also served from ASSETS.
  assert.equal((await f.request('/invite/abc')).headers.get('content-security-policy'), csp);
  // JSON keeps no CSP.
  assert.equal((await f.request('/api/me')).headers.get('content-security-policy'), null);
});

test('headerless static assets and SPA shell get MIME types, nosniff and CSP', async () => {
  const f = fixture();
  f.env.ASSETS.fetch = async (request) => {
    const path = new URL(request.url).pathname;
    const files = ['/', '/index.html', '/app.js', '/app.css'];
    return files.includes(path)
      ? new Response(new TextEncoder().encode(path))
      : new Response(null, { status: 404 });
  };
  for (const [path, type, body] of [
    ['/', 'text/html', '/'],
    ['/index.html', 'text/html', '/index.html'],
    ['/workspace/settings', 'text/html', '/'],
    ['/invite/abc', 'text/html', '/'],
    ['/app.js', 'text/javascript', '/app.js'],
    ['/app.css', 'text/css', '/app.css'],
  ]) {
    const response = await f.request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), type + '; charset=utf-8', path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(response.headers.get('content-security-policy'), csp, path);
    assert.equal(await response.text(), body, path);
  }
  assert.equal((await f.request('/missing.js')).status, 404);
});

test('GET /api/health checks the database without leaking errors', async () => {
  const f = fixture();
  const ok = await f.request('/api/health');
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, db: 'ok' });
  const broken = createApp(() => ({
    transaction: async () => {
      throw new Error('connection refused postgres://user:secret@host/db');
    },
  }));
  const down = await broken.request(origin + '/api/health', {}, f.env, {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  });
  assert.equal(down.status, 503);
  const text = await down.text();
  assert.deepEqual(JSON.parse(text), { ok: false, db: 'error' });
  assert.doesNotMatch(text, /secret|postgres/);
});

test('a bare POST to the bootstrap exchange reaches auth instead of failing with 415', async () => {
  const f = await setup();
  const minted = await f.a('/bootstrap-tokens', 'POST',
    { label: 'Laptop', scopes: ['read'], allowed_circle_ids: [f.circle.id] }, 201);
  // Like `curl -X POST -H "Authorization: Bearer scb_..."`: no Content-Type, no body.
  const invalid = await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer scb_' + 'x'.repeat(43) },
  });
  assert.equal(invalid.status, 401);
  const out = await json(await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + minted.bootstrap_token },
  }));
  assert.match(out.token, /^sc_/);
  // Other API writes still require JSON, and a non-JSON body to the exchange is still refused.
  const text = await f.request('/api/circles', {
    method: 'POST',
    headers: { cookie: f.cookie, origin, 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(text.status, 415);
  const form = await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + minted.bootstrap_token, 'Content-Type': 'text/plain' },
    body: 'x',
  });
  assert.equal(form.status, 415);
  // A headerless POST with a non-empty body (including NUL smuggling) must still be refused with 415.
  const noTypeBody = await f.request('/api/tokens/exchange', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + minted.bootstrap_token },
    body: JSON.stringify({ host: 'bad\u0000host' }),
  });
  assert.equal(noTypeBody.status, 415);
});

test('creating circles and workspaces with the same name picks a free slug; explicit clashes say so', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const make = async (body: object, status = 201) => (await a('/circles', 'POST', body, status));
  assert.equal((await make({ name: 'Family' })).circle.slug, 'family');
  assert.equal((await make({ name: 'Family' })).circle.slug, 'family-2');
  assert.equal((await make({ name: 'Family!' })).circle.slug, 'family-3');
  const clash = await make({ name: 'Anything', slug: 'family' }, 409);
  assert.match(clash.error, /slug "family" is already taken/);
  const ws = (name: string, slug?: string, status = 201) => a('/workspaces', 'POST', { name, slug }, status);
  assert.equal((await ws('Team')).workspace.slug, 'team');
  assert.equal((await ws('Team')).workspace.slug, 'team-2');
  assert.match((await ws('X', 'team', 409)).error, /already taken/);
});

test('radar counts a DDL-only commit as activity even though it changes no rows', async () => {
  const f = await setup();
  await f.commit('CREATE TABLE people (id int PRIMARY KEY, name text)', 'Add people table');
  const ws = (await f.a('/workspaces')).workspaces[0];
  const [c] = (await f.a('/workspaces/' + ws.slug + '/radar')).circles;
  // writes_* are row changes by design; commits_* and freshness carry schema-only activity.
  assert.equal(c.commits_7d, 1);
  assert.equal(c.rows_written_7d, 0);
  assert.equal(c.freshness, 'active');
  assert.equal(c.trend, 'new');
});


test('SQL guard validates qualified relations inside grouped joins', async () => {
  const join = 'SELECT a.id FROM (other_schema.t AS a JOIN b ON a.id = b.id)';
  for (const sql of [join, join.replace('FROM (', 'FROM ((') + ')',
    'SELECT a.id FROM (other_schema.t a JOIN b AS other_schema ON a.id = other_schema.id)',
    'SELECT a.id FROM x, (other_schema.t a JOIN b ON a.id = b.id)']) {
    assert.throws(() => guardQuery(sql), /Cross-schema references/);
  }
  assert.doesNotThrow(() => guardQuery(join.replace('other_schema.t', 't')));
  assert.doesNotThrow(() => guardQuery(join, new Map([['other_schema', 'c_000000000000']])));
});

test('CLI static asset routes preserve 304 Not Modified from ASSETS', async () => {
  const f = fixture();
  f.env.ASSETS.fetch = async (req: RequestInfo | URL) => {
    const inm = req instanceof Request ? req.headers.get('if-none-match') : null;
    if (inm === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    return new Response('// body', { status: 200, headers: { etag: '"v1"' } });
  };
  for (const path of ['/sc-mcp.mjs', '/ctx.mjs', '/ctx']) {
    const response = await f.request(path, { headers: { 'if-none-match': '"v1"' } });
    assert.equal(response.status, 304, path);
    assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  }
});

test('freeSlug allocates unique slugs for repeated 63-character display names', async () => {
  const f = fixture();
  const a = f.api(await f.login());
  const longName = 'a'.repeat(63);
  const first = (await a('/circles', 'POST', { name: longName }, 201)).circle.slug;
  const second = (await a('/circles', 'POST', { name: longName }, 201)).circle.slug;
  const third = (await a('/circles', 'POST', { name: longName }, 201)).circle.slug;
  assert.equal(first, 'a'.repeat(63));
  assert.equal(second, 'a'.repeat(61) + '-2');
  assert.equal(third, 'a'.repeat(61) + '-3');
});

test('postgres transaction preserves original errors and committed results when cleanup fails', async () => {
  const brokenRollback = postgres(() => ({
    async connect() {},
    async query(sql) {
      if (sql === 'ROLLBACK') throw new Error('socket closed on rollback');
      return { rows: [] };
    },
    async end() { throw new Error('socket closed on end'); },
  }));
  await assert.rejects(
    () => brokenRollback.transaction(async () => { throw new Error('original failure'); }),
    /original failure/,
  );

  const brokenEnd = postgres(() => ({
    async connect() {},
    async query() { return { rows: [] }; },
    async end() { throw new Error('socket closed after commit'); },
  }));
  assert.equal(await brokenEnd.transaction(async () => 'committed'), 'committed');
});

test('lock acquisition follows canonical order (sc_schema -> circle_archive -> row locks) across files, trash, projections and webhooks', async () => {
  const f = await setup();
  await f.commit(
    'CREATE TABLE files (file_id uuid PRIMARY KEY, title text NOT NULL, mime_type text, tags text, owned_by text, notes text); ' +
    'CREATE TABLE notes (id int PRIMARY KEY, body text)',
    'Create files and notes tables',
  );

  const schemaLock = (s: string) => s.includes("hashtext('sc_schema:'");
  const archiveLock = (s: string) => s.includes('pg_advisory_xact_lock_shared(hashtext($1))');
  const filesForUpdate = (s: string) => s.includes('FROM files WHERE id=$1 AND circle_id=$2') && s.includes('FOR UPDATE');
  const webhookForUpdate = (s: string) => s.includes('FROM circle_webhooks w') && s.includes('FOR UPDATE OF w');

  // Helper: slice calls recorded during one operation and assert canonical lock order.
  async function trace<T>(fn: () => Promise<T>) {
    const start = f.calls.length;
    const out = await fn();
    return { out, calls: f.calls.slice(start) };
  }

  // 1. files finalize_upload WITH register: lockSchema -> lockActiveCircle -> files FOR UPDATE (no lockSchema after lockActiveCircle).
  const up1 = await f.run('files', { action: 'request_upload', ...file });
  const key1 = 'circles/' + f.circle.id + '/' + up1.file_id + '/' + file.filename;
  f.objects.set(key1, file.size_bytes);
  const finReg = await trace(() => f.run('files', {
    action: 'finalize_upload',
    file_id: up1.file_id,
    register: { title: 'Receipt' },
    expected_head: 0, // stale head so we can also test registration retry
  }));
  assert.equal(finReg.out.status, 'ready');
  assert.equal(finReg.out.registered, false);
  assert.equal(finReg.out.register_code, 'head_conflict');
  const s1 = finReg.calls.findIndex(schemaLock);
  const a1 = finReg.calls.findIndex(archiveLock);
  const r1 = finReg.calls.findIndex(filesForUpdate);
  assert.ok(s1 >= 0 && a1 > s1 && r1 > a1, `expected schema(${s1}) < archive(${a1}) < files FOR UPDATE(${r1})`);
  assert.equal(finReg.calls.findIndex((c, i) => i > a1 && schemaLock(c)), -1, 'no lockSchema after lockActiveCircle');

  // 2. files finalize_upload retry on ready file WITH register: same canonical order.
  const finRetry = await trace(() => f.run('files', {
    action: 'finalize_upload',
    file_id: up1.file_id,
    register: { title: 'Receipt' },
    expected_head: finReg.out.head,
  }));
  assert.equal(finRetry.out.registered, true);
  const s2 = finRetry.calls.findIndex(schemaLock);
  const a2 = finRetry.calls.findIndex(archiveLock);
  const r2 = finRetry.calls.findIndex(filesForUpdate);
  assert.ok(s2 >= 0 && a2 > s2 && r2 > a2, `expected schema(${s2}) < archive(${a2}) < files FOR UPDATE(${r2})`);
  assert.equal(finRetry.calls.findIndex((c, i) => i > a2 && schemaLock(c)), -1);

  // 3. files delete WITH unregister: lockSchema -> lockActiveCircle -> files FOR UPDATE.
  const delUnreg = await trace(() => f.run('files', { action: 'delete', file_id: up1.file_id, unregister: true }));
  assert.equal(delUnreg.out.deleted, true);
  assert.equal(delUnreg.out.unregistered, true);
  const s3 = delUnreg.calls.findIndex(schemaLock);
  const a3 = delUnreg.calls.findIndex(archiveLock);
  const r3 = delUnreg.calls.findIndex(filesForUpdate);
  assert.ok(s3 >= 0 && a3 > s3 && r3 > a3, `expected schema(${s3}) < archive(${a3}) < files FOR UPDATE(${r3})`);
  assert.equal(delUnreg.calls.findIndex((c, i) => i > a3 && schemaLock(c)), -1);

  // 4. files finalize_upload WITHOUT register and delete WITHOUT unregister: no unnecessary schema lock.
  const up2 = await f.run('files', { action: 'request_upload', ...file });
  const key2 = 'circles/' + f.circle.id + '/' + up2.file_id + '/' + file.filename;
  f.objects.set(key2, file.size_bytes);
  const finPlain = await trace(() => f.run('files', { action: 'finalize_upload', file_id: up2.file_id }));
  assert.equal(finPlain.calls.findIndex(schemaLock), -1, 'finalize without register takes no schema lock');
  assert.ok(finPlain.calls.findIndex(archiveLock) < finPlain.calls.findIndex(filesForUpdate));
  const delPlain = await trace(() => f.run('files', { action: 'delete', file_id: up2.file_id }));
  assert.equal(delPlain.calls.findIndex(schemaLock), -1, 'delete without unregister takes no schema lock');
  assert.ok(delPlain.calls.findIndex(archiveLock) < delPlain.calls.findIndex(filesForUpdate));

  // 5. history purge_trash: lockSchema -> lockActiveCircle.
  const purge = await trace(() => f.run('history', { action: 'purge_trash' }));
  assert.ok(purge.calls.findIndex(schemaLock) >= 0 && purge.calls.findIndex(schemaLock) < purge.calls.findIndex(archiveLock));

  // 6. webhooks delete (MCP and human REST): lockActiveCircle strictly BEFORE circle_webhooks FOR UPDATE OF w.
  const wh1 = await f.run('webhooks', { action: 'create', url: 'https://hooks.example.org/a' });
  const mcpDel = await trace(() => f.run('webhooks', { action: 'delete', webhook_id: wh1.webhook.id }));
  const wa1 = mcpDel.calls.findIndex(archiveLock);
  const wr1 = mcpDel.calls.findIndex(webhookForUpdate);
  assert.ok(wa1 >= 0 && wr1 > wa1, `MCP webhook delete: expected archive(${wa1}) < webhook FOR UPDATE(${wr1})`);
  assert.equal(mcpDel.calls.findIndex((c, i) => i > wr1 && archiveLock(c)), -1, 'no lockActiveCircle after webhook FOR UPDATE');

  const wh2 = await f.a('/circles/family/webhooks', 'POST', { url: 'https://hooks.example.org/b' }, 201);
  const restDel = await trace(() => f.a('/circles/family/webhooks/' + wh2.webhook.id, 'DELETE'));
  const wa2 = restDel.calls.findIndex(archiveLock);
  const wr2 = restDel.calls.findIndex(webhookForUpdate);
  assert.ok(wa2 >= 0 && wr2 > wa2, `REST webhook delete: expected archive(${wa2}) < webhook FOR UPDATE(${wr2})`);
  assert.equal(restDel.calls.findIndex((c, i) => i > wr2 && archiveLock(c)), -1);
});

test('modern MCP 2026-07-28 rejects named methods when both Mcp-Name header and params.name are missing', async () => {
  const f = await setup();
  const headers = { 'MCP-Protocol-Version': '2026-07-28' };
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  for (const method of ['tools/call', 'events/poll']) {
    const missing = await json(
      await f.rpc(f.token.token, method, { _meta: meta }, 1, { ...headers, 'Mcp-Method': method }),
      400,
    );
    assert.equal(missing.error.code, -32020, method);
    const emptyName = await json(
      await f.rpc(f.token.token, method, { name: '', _meta: meta }, 2, { ...headers, 'Mcp-Method': method, 'Mcp-Name': '' }),
      400,
    );
    assert.equal(emptyName.error.code, -32020, method + ' empty name');
  }
});

test('canonical lock order holds on real Postgres across files, trash restore, projections and webhooks', { timeout: 60_000 }, async () => {
  const { pg, database } = await openPglite();
  const recorded: { sql: string; params: unknown[] }[] = [];
  const spyDb = {
    transaction<T>(fn: Parameters<typeof database.transaction<T>>[0], readOnly?: boolean) {
      return database.transaction((store) => fn({
        ...store,
        query: (sql, params = [], count) => {
          recorded.push({ sql, params });
          return store.query(sql, params, count);
        },
      }), readOnly);
    },
  };
  try {
    const f = await setupAgent(appFixture(spyDb));
    await f.commit(
      'CREATE TABLE files (file_id uuid PRIMARY KEY, title text NOT NULL, mime_type text, tags text, owned_by text, notes text); ' +
      'CREATE TABLE notes (id int PRIMARY KEY, body text)',
      'Create files and notes tables',
    );
    const trace = async <T>(fn: () => Promise<T>) => {
      const start = recorded.length;
      const out = await fn();
      return { out, calls: recorded.slice(start) };
    };
    const isSchemaLock = (c: { sql: string; params: unknown[] }, id?: string) =>
      c.sql.includes("hashtext('sc_schema:'") && (!id || c.params[0] === id);
    const isArchiveLock = (c: { sql: string; params: unknown[] }, id?: string) =>
      c.sql.includes('pg_advisory_xact_lock_shared(hashtext($1))') &&
      (id ? c.params[0] === 'circle_archive:' + id : String(c.params[0] ?? '').startsWith('circle_archive:'));

    // files finalize_upload + register and delete + unregister on real Postgres.
    const up = await f.run('files', { action: 'request_upload', ...file });
    f.objects.set('circles/' + f.circle.id + '/' + up.file_id + '/' + file.filename, file.size_bytes);
    const fin = await trace(() => f.run('files', { action: 'finalize_upload', file_id: up.file_id, register: { title: 'Doc' } }));
    assert.equal(fin.out.registered, true);
    const fs = fin.calls.findIndex((c) => isSchemaLock(c, f.circle.id));
    const fa = fin.calls.findIndex((c) => isArchiveLock(c, f.circle.id));
    const fr = fin.calls.findIndex((c) => c.sql.includes('FROM files WHERE id=$1 AND circle_id=$2') && c.sql.includes('FOR UPDATE'));
    assert.ok(fs >= 0 && fa > fs && fr > fa, `finalize+register PG order: schema=${fs}, archive=${fa}, row=${fr}`);

    const del = await trace(() => f.run('files', { action: 'delete', file_id: up.file_id, unregister: true }));
    assert.equal(del.out.unregistered, true);
    const ds = del.calls.findIndex((c) => isSchemaLock(c, f.circle.id));
    const da = del.calls.findIndex((c) => isArchiveLock(c, f.circle.id));
    const dr = del.calls.findIndex((c) => c.sql.includes('FROM files WHERE id=$1 AND circle_id=$2') && c.sql.includes('FOR UPDATE'));
    assert.ok(ds >= 0 && da > ds && dr > da, `delete+unregister PG order: schema=${ds}, archive=${da}, row=${dr}`);

    // trash restore on real Postgres: lockSchema -> lockActiveCircle -> circle_trash FOR UPDATE.
    await f.commit('DROP TABLE notes', 'Soft-drop notes');
    const trash = await f.run('history', { action: 'trash' });
    const rest = await trace(() => f.a('/circles/family/trash/' + trash.trash[0].id + '/restore', 'POST', {}));
    assert.equal(rest.out.ok, true);
    const rs = rest.calls.findIndex((c) => isSchemaLock(c, f.circle.id));
    const ra = rest.calls.findIndex((c) => isArchiveLock(c, f.circle.id));
    const rr = rest.calls.findIndex((c) => c.sql.includes('FROM circle_trash') && c.sql.includes('FOR UPDATE'));
    assert.ok(rs >= 0 && ra > rs && rr > ra, `trash restore PG order: schema=${rs}, archive=${ra}, row=${rr}`);

    // projections create & revoke on real Postgres: all lockSchema before all lockActiveCircle.
    const { circle: target } = await f.a('/circles', 'POST', { name: 'Target', slug: 'target', template: 'blank' }, 201);
    const bothToken = await f.a('/tokens', 'POST', { label: 'Both', scopes: ['read', 'write'], allowed_circle_ids: [f.circle.id, target.id] }, 201);
    const pub = await trace(() => f.call(bothToken.token, 'projections', {
      action: 'create', source_circle: 'family', target_circle: 'target', view_name: 'v_notes', select_sql: 'SELECT id FROM notes',
    }));
    const lastPubSchema = pub.calls.findLastIndex((c) => isSchemaLock(c));
    const firstPubArchive = pub.calls.findIndex((c) => isArchiveLock(c));
    assert.ok(lastPubSchema >= 0 && firstPubArchive > lastPubSchema, `projection create PG order: lastSchema=${lastPubSchema}, firstArchive=${firstPubArchive}`);
    const rev = await trace(() => f.call(bothToken.token, 'projections', { action: 'revoke', projection_id: pub.out.projection.id }));
    const lastRevSchema = rev.calls.findLastIndex((c) => isSchemaLock(c));
    const firstRevArchive = rev.calls.findIndex((c) => isArchiveLock(c));
    assert.ok(lastRevSchema >= 0 && firstRevArchive > lastRevSchema, `projection revoke PG order: lastSchema=${lastRevSchema}, firstArchive=${firstRevArchive}`);

    // webhook delete (MCP & REST) on real Postgres: lockActiveCircle strictly before FOR UPDATE OF w.
    const wh = await f.run('webhooks', { action: 'create', url: 'https://hooks.example.org/pg' });
    const whDel = await trace(() => f.run('webhooks', { action: 'delete', webhook_id: wh.webhook.id }));
    const wa = whDel.calls.findIndex((c) => isArchiveLock(c, f.circle.id));
    const wr = whDel.calls.findIndex((c) => c.sql.includes('FROM circle_webhooks w') && c.sql.includes('FOR UPDATE OF w'));
    assert.ok(wa >= 0 && wr > wa && whDel.calls.findIndex((c, i) => i > wr && isArchiveLock(c)) === -1);
  } finally {
    await pg.close();
  }
});
