import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './runner.ts';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { appFixture, origin } from './fixture.ts';

type Page = {
  circle: string; relation: string; kind: string; columns: { name: string; type: string }[];
  rows: Record<string, unknown>[]; offset: number; limit: number; has_more: boolean;
  truncated: boolean; truncated_by?: string; untrusted_content: boolean;
};

// Real Postgres. owner owns both circles, admin is a workspace admin outside them, member edits Family.
async function viewerFixture() {
  const { pg, database } = await openPglite();
  await seed(database, origin);
  const f = appFixture(database);
  f.env.ALLOWED_EMAILS = 'owner@dev.local, stranger@dev.local';
  const cookie = await f.login('owner@dev.local');
  const owner = f.api(cookie);
  const { circle: family } = await owner('/circles/family');
  const { circle: japan } = await owner('/circles/japan-trip');
  const { token } = await owner('/tokens', 'POST', {
    label: 'Seeder', scopes: ['read', 'write'], allowed_circle_ids: [family.id, japan.id],
  }, 201);
  const commit = (sql: string, circle = 'family') => f.call(token, 'commit', { circle, sql, message: 'Seed' });
  return { ...f, pg, cookie, owner, family, japan, token, commit };
}

test('the relation viewer pages through tables, views, projections and _commits', { timeout: 60_000 }, async () => {
  const f = await viewerFixture();
  try {
    await f.commit('CREATE TABLE people (id int PRIMARY KEY, name text, active boolean, extra jsonb)');
    await f.commit(`INSERT INTO people SELECT n, 'Person ' || n, n % 2 = 0, NULL FROM generate_series(1, 120) AS n`);
    await f.commit('CREATE VIEW first_people AS SELECT id, name FROM people WHERE id <= 3');
    const page = (name: string, query = '', status = 200, circle = 'family'): Promise<Page> =>
      f.owner('/circles/' + circle + '/relations/' + name + query, 'GET', undefined, status);

    const first = await page('people');
    assert.deepEqual(
      { ...first, rows: first.rows.length },
      {
        circle: 'family', relation: 'people', kind: 'table', rows: 50, offset: 0, limit: 50, has_more: true,
        truncated: false, untrusted_content: true,
        columns: [{ name: 'id', type: 'integer' }, { name: 'name', type: 'text' }, { name: 'active', type: 'boolean' }, { name: 'extra', type: 'jsonb' }],
      },
    );
    assert.deepEqual(first.rows[1], { id: 2, name: 'Person 2', active: true, extra: null });
    const last = await page('people', '?limit=50&offset=100');
    assert.deepEqual([last.rows.length, last.rows[0].id, last.has_more], [20, 101, false]);
    const exact = await page('people', '?limit=20&offset=100');
    assert.deepEqual([exact.rows.length, exact.has_more], [20, false], 'an exactly full last page has no next page');
    assert.deepEqual((await page('people', '?offset=500')).rows, []);

    // Limits are clamped to 1..50. Malformed paging is rejected.
    assert.equal((await page('people', '?limit=5000')).rows.length, 50);
    assert.equal((await page('people', '?limit=0')).rows.length, 1);
    for (const bad of ['?offset=-1', '?offset=1.5', '?limit=ten', '?offset=1;SELECT%201']) await page('people', bad, 400);

    const view = await page('first_people');
    assert.deepEqual([view.kind, view.rows.length, view.has_more], ['view', 3, false]);
    await f.owner('/projections', 'POST', {
      source_circle: f.family.id, target_circle: f.japan.id, view_name: 'shared_people',
      select_sql: 'SELECT id, name FROM people WHERE id <= 2',
    }, 201);
    const shared = await page('shared_people', '', 200, 'japan-trip');
    assert.deepEqual([shared.kind, shared.columns.map((c) => c.name), shared.rows.length], ['projection', ['id', 'name'], 2]);
    const commits = await page('_commits');
    assert.equal(commits.kind, 'view');
    assert.ok(commits.columns.some((c) => c.name === 'message'));
    assert.ok(commits.rows.some((r) => r.message === 'Seed'));

    // A member reads the same data, and circle IDs work like slugs.
    const member = f.api(await f.login('member@dev.local'));
    assert.equal((await member('/circles/' + f.family.id + '/relations/people')).rows.length, 50);
  } finally {
    await f.pg.close();
  }
});

test('size-capped pages lose no rows and hide trashed tables and columns', { timeout: 60_000 }, async () => {
  const f = await viewerFixture();
  try {
    await f.commit('CREATE TABLE notes (id int PRIMARY KEY, body text, old text)');
    await f.commit(`INSERT INTO notes SELECT n, repeat('x', 3000), 'gone' FROM generate_series(1, 30) AS n`);
    await f.commit(`INSERT INTO notes VALUES (31, repeat('y', 9000), 'gone')`);
    const seen: unknown[] = [];
    let pages = 0;
    for (let offset = 0, more = true; more; pages++) {
      const page: Page = await f.owner('/circles/family/relations/notes?offset=' + offset);
      assert.ok(JSON.stringify(page.rows).length <= 32768);
      if (page.rows.length < 30 && page.has_more) assert.deepEqual([page.truncated, page.truncated_by], [true, 'bytes']);
      seen.push(...page.rows.map((r) => r.id));
      offset += page.rows.length;
      more = page.has_more;
      const large = page.rows.find((r) => r.id === 31);
      if (large) assert.deepEqual(Object.keys(large.body as object), ['$truncated_bytes']);
    }
    assert.ok(pages > 1);
    assert.deepEqual(seen, Array.from({ length: 31 }, (_, i) => i + 1));

    await f.commit('ALTER TABLE notes DROP COLUMN old');
    const { columns, rows }: Page = await f.owner('/circles/family/relations/notes?limit=1');
    assert.deepEqual([columns.map((c) => c.name), Object.keys(rows[0])], [['id', 'body'], ['id', 'body']]);
    await f.commit('DROP TABLE notes');
    await f.owner('/circles/family/relations/notes', 'GET', undefined, 404);
    const trash = (await f.pg.query<{ relname: string }>("SELECT relname FROM pg_class WHERE relkind='r' AND relname LIKE '\\_\\_sc\\_trash%'")).rows;
    assert.equal(trash.length, 1);
    await f.owner('/circles/family/relations/' + trash[0].relname, 'GET', undefined, 404);
  } finally {
    await f.pg.close();
  }
});

test('the relation viewer needs a member session and a plain existing relation name', { timeout: 60_000 }, async () => {
  const f = await viewerFixture();
  try {
    await f.commit('CREATE TABLE secrets (id int PRIMARY KEY, body text)');
    await f.commit("INSERT INTO secrets VALUES (1, 'members only')");
    const path = '/circles/family/relations/secrets';

    assert.equal((await f.request('/api' + path)).status, 401);
    const viaToken = await f.request('/api' + path, { headers: { authorization: 'Bearer ' + f.token } });
    assert.ok([401, 403].includes(viaToken.status), 'agent tokens use the query tool');

    const admin = f.api(await f.login('admin@dev.local'));
    assert.equal((await admin('/circles/family')).circle.role, null);
    const denied = await admin(path, 'GET', undefined, 403);
    assert.doesNotMatch(JSON.stringify(denied), /members only/);
    // Existence of a relation is not revealed either.
    assert.deepEqual(await admin('/circles/family/relations/nope', 'GET', undefined, 403), denied);
    const stranger = f.api(await f.login('stranger@dev.local'));
    await stranger(path, 'GET', undefined, 404);

    await f.owner('/circles/family/relations/nope', 'GET', undefined, 404);
    await f.owner('/circles/family/relations/pg_class', 'GET', undefined, 404);
    await f.owner('/circles/family/relations/users', 'GET', undefined, 404);
    for (const bad of ['secrets; DROP TABLE secrets', 'secrets"', 'secrets" WHERE 1=1 --', 'public.users', '1secrets', 'a-b', 'sécrets', 'x'.repeat(64)])
      await f.owner('/circles/family/relations/' + encodeURIComponent(bad), 'GET', undefined, 400);
    assert.equal((await f.owner(path)).rows[0].body, 'members only');
  } finally {
    await f.pg.close();
  }
});

test('managers can lock and unlock the schema and the summary follows', { timeout: 60_000 }, async () => {
  const f = await viewerFixture();
  try {
    const locked = async () => (await f.owner('/circles/family/summary')).circle.allow_agent_ddl;
    const create = (name: string, status = 200) =>
      f.call(f.token, 'commit', { circle: 'family', sql: `CREATE TABLE ${name} (id int PRIMARY KEY)`, message: 'Add ' + name }, status);
    assert.equal(await locked(), true);
    assert.equal((await f.owner('/circles/family', 'PATCH', { allow_agent_ddl: false })).circle.allow_agent_ddl, false);
    assert.equal(await locked(), false);
    assert.equal((await f.owner('/circles/family')).circle.allow_agent_ddl, false);
    await create('blocked', 403);

    // A workspace admin outside the circle may flip it, a plain editor may not.
    const member = f.api(await f.login('member@dev.local'));
    await member('/circles/family', 'PATCH', { allow_agent_ddl: true }, 403);
    assert.equal(await locked(), false);
    const admin = f.api(await f.login('admin@dev.local'));
    assert.equal((await admin('/circles/family', 'PATCH', { allow_agent_ddl: true })).circle.allow_agent_ddl, true);
    assert.equal(await locked(), true);
    await create('allowed');
  } finally {
    await f.pg.close();
  }
});

const js = readFileSync('public/app.js', 'utf8');
const css = readFileSync('public/app.css', 'utf8');
const html = readFileSync('public/index.html', 'utf8');
const pick = (fn: string) => {
  const start = js.indexOf('function ' + fn + '(');
  assert.ok(start >= 0, fn + ' exists');
  return js.slice(start, js.indexOf('\n}\n', start) + 2);
};

test('the new controls keep strict CSP and offer no SQL or editing', async () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /\son\w+=|<style|style=/i);
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|style:\s*['"{]|setAttribute\(\s*['"](?:style|on)/);
  const viewer = pick('relationViewer') + pick('cellView');
  assert.match(viewer, /'\/relations\/' \+ enc\(name\)/);
  assert.doesNotMatch(viewer, /'(?:POST|PATCH|DELETE)'|'\/query'|'textarea'|'input'|SELECT/);
  for (const cls of ['.row-open', '.viewer-head', '.viewer-foot', '.cell-value', '.cell-null', '.schema-lock', '.copy-fallback']) assert.ok(css.includes(cls), cls);
});

test('cells render every stored value as text', async () => {
  type Node = { tag: string; props: Record<string, string>; text: string };
  const h = (tag: string, props: Record<string, string>, text: string): Node => ({ tag, props, text });
  const cell = new Function('h', 'pill', 'bytes', pick('cellView') + '\nreturn cellView;')(
    h, (text: string) => h('pill', {}, text), (n: number) => n + ' B') as (value: unknown) => Node;
  assert.equal(cell(null).text, 'null');
  assert.equal(cell(undefined).tag, 'pill');
  assert.equal(cell(false).text, 'false');
  assert.equal(cell(0).text, '0');
  assert.equal(cell('').text, '');
  assert.equal(cell({ a: [1] }).text, '{"a":[1]}');
  assert.deepEqual([cell({ $truncated_bytes: 9000 }).tag, cell({ $truncated_bytes: 9000 }).text], ['pill', '9000 B not shown']);
  const hostile = '<img src=x onerror=alert(1)>';
  assert.deepEqual([cell(hostile).text, cell(hostile).props.title], [hostile, hostile]);
});

test('the setup code button copies only the code from the shared mint call', async () => {
  const card = pick('quickStartCard');
  assert.equal(card.match(/api\('bootstrap-tokens', 'POST'/g)?.length, 1, 'both buttons share one mint path');
  assert.match(card, /label: 'Copy setup code',[\s\S]*?text: \(minted\) => minted\.bootstrap_token,/);
  assert.ok(card.includes('Copied setup code · valid 10 min'));
  assert.match(card, /copyField\(code, 'Setup code'\)/);
  assert.match(card, /matchMedia\('\(pointer: fine\)'\)\.matches\) box\.select\(\)/);
  const f = await viewerFixture();
  try {
    const minted = await f.owner('/bootstrap-tokens', 'POST', {
      label: 'Quick start', scopes: ['read'], allowed_circle_ids: [f.family.id], workspace_id: null, expires_at: null,
    }, 201);
    assert.match(minted.bootstrap_token, /^scb_[\w-]+$/);
  } finally {
    await f.pg.close();
  }
});
