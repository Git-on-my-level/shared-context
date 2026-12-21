import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { exportVault, importVault, previewVault } from '../bin/md-sync/migration.ts';
import { streamableHttp } from '../bin/md-sync/mcp.ts';
import { Store } from '../bin/md-sync/store.ts';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { devStorage, s3Prefix } from '../dev/storage.ts';
import { createApp } from '../src/app.ts';
import { issue, type Env } from '../src/auth.ts';
import { tokenInput } from '../src/model.ts';
import { seedSql, templates } from '../src/templates.ts';
import { test } from './runner.ts';

const origin = 'https://hub.test';
const qualified = '[[folder/target#Heading|Alias]]';
const renamedLink = '[[b/shared]]';
const ambiguous = '[[shared]]';
const unreadable = '[[private.md]]';
const missing = '[[missing]]';
const outside = '[[../outside.md]]';
const symlinked = '[[shortcut.md]]';
const embed = '![[diagram.png]]';
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

type Report = Awaited<ReturnType<typeof previewVault>>;

function assertLinkReport(report: Report) {
  assert.deepEqual(report.duplicate_basenames, [
    { basename: 'shared', paths: ['a/shared.md', 'b/shared.md'] },
  ]);
  assert.deepEqual(report.excluded.map(({ source_path, state }) => [source_path, state]), [
    ['private.md', 'unreadable'],
    ['shortcut.md', 'out_of_scope'],
  ]);
  const source = report.files.find((file) => file.source_path === 'index.md');
  assert.ok(source?.edges);
  assert.deepEqual(Object.fromEntries(source.edges.map((edge) => [edge.raw, edge.state])), {
    [qualified]: 'resolved',
    [renamedLink]: 'resolved',
    [ambiguous]: 'ambiguous',
    [unreadable]: 'unreadable',
    [missing]: 'unresolved',
    [outside]: 'out_of_scope',
    [symlinked]: 'out_of_scope',
    [embed]: 'resolved',
  });
}

test('Markdown migration retries, preserves link identities on rename, and restores original bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sc-md-sync-'));
  const pending: Promise<unknown>[] = [];
  const { pg, database } = await openPglite();
  try {
    const root = join(directory, 'vault');
    const output = join(directory, 'restored');
    const original = new Map([
      ['index.md', Buffer.from('\uFEFF---\r\ntitle: Café\r\n---\r\n' +
        [qualified, renamedLink, ambiguous, unreadable, missing, outside, symlinked, embed].join('\r\n'))],
      ['a/shared.md', Buffer.from('# First shared note\n\n[[index]]\n')],
      ['b/shared.md', Buffer.from('# Second shared note\n\n[[a/shared]]\n')],
      ['folder/target.md', Buffer.from('# Heading\n\n[[index]]\n')],
      ['other.md', Buffer.from('[[folder/target]]\n\n' + 'Markdown text.\n'.repeat(600))],
      ['diagram.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0x0d, 0x0a])],
    ]);
    for (const [path, bytes] of original) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes);
    }
    const outsideFile = join(directory, 'outside.md');
    await writeFile(outsideFile, 'Outside the vault');
    await symlink(outsideFile, join(root, 'shortcut.md'), 'file');
    const privateFile = join(root, 'private.md');
    await writeFile(privateFile, 'Unreadable note');
    await chmod(privateFile, 0o000);

    const local = await previewVault({ root });
    assertLinkReport(local);
    assert.deepEqual(local.files.map((file) => file.source_path).sort(), [...original.keys()].sort());

    const secret = crypto.randomUUID();
    const objects = devStorage(origin, secret);
    const env: Env = {
      APP_ORIGIN: origin,
      SESSION_SECRET: secret,
      GOOGLE_CLIENT_ID: 'test',
      GOOGLE_CLIENT_SECRET: 'test',
      DATABASE_URL: '',
      S3_ENDPOINT: '',
      S3_REGION: 'local',
      S3_BUCKET: 'local',
      S3_ACCESS_KEY_ID: '',
      S3_SECRET_ACCESS_KEY: '',
      ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    };
    await seed(database, origin);
    const token = await database.transaction(async (db) => {
      const [circle] = await db.query<{ id: string; created_by: string }>(
        "SELECT id, created_by FROM circles WHERE slug = 'family'",
      );
      const user = await db.user(circle.created_by);
      assert.ok(user);
      return issue(db, { user }, tokenInput.parse({
        label: 'Markdown migration',
        scopes: ['read', 'write'],
        allowed_circle_ids: [circle.id],
      }));
    });
    const app = createApp(() => database, () => objects.storage);
    const ctx = {
      waitUntil(task: Promise<unknown>) { pending.push(task); },
      passThroughOnException() {},
      props: {},
    };
    let uploads = 0;
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.origin, origin);
      if (url.pathname.startsWith(s3Prefix) && request.method === 'PUT' &&
          !request.headers.has('content-length') && Buffer.isBuffer(init?.body)) {
        // In-memory dispatch skips the Content-Length that Node fetch adds on the wire.
        request.headers.set('content-length', String(init.body.length));
      }
      const object = await objects.handle(request);
      if (!object) return app.fetch(request, env, ctx);
      if (request.method === 'PUT' && object.ok) uploads++;
      return object;
    };
    const transport = streamableHttp(origin, token.token, send);
    const scope = { transport, circle: 'family', namespace: 'test-vault' };
    const { commit_id: initialHead } = await transport.call<{ commit_id: string }>('commit', {
      circle: scope.circle, message: 'Add the built-in files table',
      sql: seedSql(templates.starter), expected_head: null,
    });
    const snapshot = async () => {
      const store = new Store(transport, scope.circle, scope.namespace);
      await store.open();
      return { head: store.head, ...await store.index() };
    };

    const preview = await previewVault({ root, scope });
    assertLinkReport(preview);
    assert.equal((await snapshot()).head, initialHead, 'preview left the circle untouched');

    const imported = await importVault({ root, ...scope });
    assertLinkReport(imported);
    assert.deepEqual(imported.files, preview.files);
    const first = await snapshot();
    assert.deepEqual(first.notes.map((note) => note.source_path).sort(),
      [...original.keys()].filter((path) => path.endsWith('.md')).sort());
    assert.deepEqual(first.attachments.map((file) => file.source_path), ['diagram.png']);
    assert.equal(first.edges.length, 12);
    assert.equal(uploads, 1);

    const retry = await importVault({ root, ...scope });
    assert.ok(retry.files.every((file) => file.change === 'unchanged'));
    assert.deepEqual(await snapshot(), first, 'retry created no commits or duplicate rows');
    assert.equal(uploads, 1, 'retry did not upload the attachment again');

    const source = first.notes.find((note) => note.source_path === 'index.md');
    const target = first.notes.find((note) => note.source_path === 'b/shared.md');
    assert.ok(source && target);
    const sourceEdge = (index: typeof first, raw: string) => {
      const row = index.edges.find((row) => row.source_note_id === source.note_id && row.edge.raw === raw);
      assert.ok(row, raw);
      return row;
    };
    const heading = sourceEdge(first, qualified).edge;
    assert.equal(heading.target_note_id, first.notes.find((note) => note.source_path === 'folder/target.md')?.note_id);
    assert.equal(heading.target_path, 'folder/target.md');
    assert.equal(heading.heading, 'Heading');
    assert.equal(heading.alias, 'Alias');
    const attachment = sourceEdge(first, embed).edge;
    assert.equal(attachment.embed, true);
    assert.equal(attachment.target_path, 'diagram.png');
    assert.equal(attachment.target_note_id, null);
    const oldEdge = sourceEdge(first, renamedLink);
    assert.equal(oldEdge.edge.state, 'resolved');
    assert.equal(oldEdge.edge.target_note_id, target.note_id);
    assert.deepEqual(sourceEdge(first, ambiguous).edge.candidates, ['a/shared.md', 'b/shared.md']);

    await rename(join(root, 'b/shared.md'), join(root, 'b/renamed.md'));
    const rescanned = await previewVault({ root });
    const rescannedEdges = rescanned.files.find((file) => file.source_path === 'index.md')?.edges;
    assert.equal(rescannedEdges?.find((edge) => edge.raw === ambiguous)?.target_path, 'a/shared.md');
    const reimported = await importVault({ root, ...scope });
    assert.equal(reimported.files.find((file) => file.source_path === 'index.md')?.change, 'reindex');
    const after = await snapshot();
    assert.equal(after.notes.length, 5);
    assert.equal(after.edges.length, first.edges.length);
    assert.deepEqual(after.notes.find((note) => note.source_path === 'index.md'), source);
    assert.deepEqual(after.notes.find((note) => note.source_path === 'b/renamed.md'), {
      ...target, source_path: 'b/renamed.md',
    });
    assert.deepEqual(sourceEdge(after, renamedLink), {
      ...oldEdge,
      edge: { ...oldEdge.edge, target_path: 'b/renamed.md', candidates: ['b/renamed.md'] },
    });
    for (const [raw, state] of [[ambiguous, 'ambiguous'], [unreadable, 'unreadable']]) {
      const row = sourceEdge(after, raw);
      assert.equal(row.edge.state, state);
      assert.equal(row.edge.target_note_id, null);
      assert.deepEqual(row, sourceEdge(first, raw));
    }

    const expected = new Map(original);
    expected.set('b/renamed.md', original.get('b/shared.md')!);
    expected.delete('b/shared.md');
    const exported = await exportVault({ output, ...scope });
    assert.deepEqual(exported.files.map((file) => file.source_path).sort(), [...expected.keys()].sort());
    const onDisk = await readdir(output, { recursive: true, withFileTypes: true });
    assert.deepEqual(onDisk.filter((entry) => entry.isFile())
      .map((entry) => relative(output, join(entry.parentPath, entry.name))).sort(), [...expected.keys()].sort());
    for (const file of exported.files) {
      const bytes = await readFile(join(output, file.source_path));
      const originalBytes = expected.get(file.source_path)!;
      assert.deepEqual(bytes, originalBytes, file.source_path);
      assert.equal(hash(bytes), hash(originalBytes), file.source_path);
      assert.equal(file.sha256, hash(originalBytes), file.source_path);
    }
  } finally {
    await Promise.allSettled(pending);
    await pg.close();
    await rm(directory, { recursive: true, force: true });
  }
});
