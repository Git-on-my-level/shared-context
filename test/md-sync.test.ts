import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { exportVault, importVault, previewVault } from '../bin/md-sync/migration.ts';
import { createClient, McpError, type Transport } from '../bin/cli/client.ts';
import { normalizeUrl } from '../bin/sc-mcp.mjs';
import { Store } from '../bin/md-sync/store.ts';
import type { VaultFile } from '../bin/md-sync/vault.ts';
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

for (const { name, alreadyFinalized, reportedHash, downloadStatus, corrupt, replace } of [
  { name: 'a matching finalized hash', reportedHash: 'matching' },
  { name: 'a matching download when the finalized hash is null' },
  { name: 'a matching download when the finalized hash differs', reportedHash: 'different' },
  { name: 'a corrupt download after finalize', corrupt: true, replace: true },
  { name: 'a failed download after finalize', downloadStatus: 503, replace: true },
  { name: 'a missing already-finalized object', alreadyFinalized: true, downloadStatus: 404, replace: true },
  { name: 'an inaccessible already-finalized object', alreadyFinalized: true, downloadStatus: 403, replace: true },
  { name: 'a corrupt already-finalized object', alreadyFinalized: true, corrupt: true, replace: true },
]) {
  test('Markdown attachment recovery handles ' + name, async () => {
    const bytes = Buffer.alloc(reportedHash ? 8 : 10 * 1024 * 1024 + 1, 1);
    const file: VaultFile = {
      source_path: 'diagram.png', sha256: hash(bytes), size_bytes: bytes.length,
      kind: 'attachment', frontmatter: null, links: [],
    };
    const previousId = crypto.randomUUID();
    const replacementId = crypto.randomUUID();
    const requests: string[] = [];
    const commits: string[] = [];
    const transport: Transport = {
      async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
        if (tool === 'query') return { rows: [{ file_id: previousId, ready: false }] } as T;
        if (tool === 'commit') {
          commits.push(String(args.sql));
          return { commit_id: crypto.randomUUID() } as T;
        }
        requests.push(String(args.action));
        switch (args.action) {
          case 'get_download_url':
            if (args.file_id === replacementId) return { download_url: origin + '/replacement' } as T;
            assert.equal(args.file_id, previousId);
            if (!alreadyFinalized && requests.length === 1) throw new McpError('File is not ready', { status: 409 });
            return { download_url: origin + '/download' } as T;
          case 'finalize_upload':
            assert.equal(args.sha256, reportedHash ? file.sha256 : undefined);
            if (args.file_id === replacementId) return { sha256: null } as T;
            assert.equal(args.file_id, previousId);
            if (reportedHash === 'matching') return { sha256: file.sha256 } as T;
            return { sha256: reportedHash === 'different' ? hash(Buffer.from('different')) : null } as T;
          case 'request_upload':
            return { file_id: replacementId, upload_url: origin + '/upload', headers: {} } as T;
          default:
            throw Error('Unexpected files action ' + args.action);
        }
      },
      async fetch(input, init) {
        if (input === origin + '/replacement') {
          requests.push('GET replacement');
          return new Response(new Uint8Array(bytes));
        }
        if (input === origin + '/download') {
          requests.push('GET');
          if (downloadStatus) return new Response(null, { status: downloadStatus });
          return new Response(corrupt ? 'corrupt' : new Uint8Array(bytes));
        }
        assert.equal(input, origin + '/upload');
        assert.equal(init?.method, 'PUT');
        assert.deepEqual(init?.body, bytes);
        requests.push('PUT');
        return new Response(null);
      },
    };
    await new Store(transport, 'family', 'test-vault').writeAttachment(file, bytes);

    const expected = ['get_download_url'];
    if (!alreadyFinalized) {
      expected.push('finalize_upload');
      if (reportedHash !== 'matching') expected.push('get_download_url');
    }
    if (reportedHash !== 'matching') expected.push('GET');
    if (replace) expected.push('request_upload', 'PUT', 'finalize_upload', 'get_download_url', 'GET replacement');
    assert.deepEqual(requests, expected);
    const ready = commits.filter((sql) => sql.startsWith('UPDATE md_sync_objects SET ready=true'));
    assert.equal(ready.length, 1);
    assert.ok(ready[0].includes("AND file_id='" + (replace ? replacementId : previousId) + "'"));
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
      ['Cafe\u0301.md', Buffer.from('# Café\n')],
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
    const transport = createClient({ url: normalizeUrl(origin), source: { value: token.token, source: 'test' }, fetchImpl: send });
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
    assert.equal(after.notes.length, first.notes.length);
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

    await chmod(privateFile, 0o600);
    const repaired = await importVault({ root, ...scope });
    assert.equal(repaired.files.find((file) => file.source_path === 'index.md')?.change, 'reindex');
    const repairedIndex = await snapshot();
    const privateNote = repairedIndex.notes.find((note) => note.source_path === 'private.md');
    assert.ok(privateNote);
    const repairedEdge = sourceEdge(repairedIndex, unreadable).edge;
    assert.equal(repairedEdge.state, 'resolved');
    assert.equal(repairedEdge.target_note_id, privateNote.note_id);
    assert.equal(repairedEdge.target_path, privateNote.source_path);
  } finally {
    await Promise.allSettled(pending);
    await pg.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('vault preview skips tool directories and resolves wikilinks by exact form before folded matches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sc-md-sync-links-'));
  try {
    const decomposed = 'Cafe\u0301.md';
    const pipe = String.raw`[[note\|display]]`;
    await writeFile(join(root, 'index.md'),
      [pipe, '[[CAFÉ]]', '[[folder/other]]', '[[Mixed]]', '[[MIXED]]', '[[.GIT/Note]]'].join('\n'));
    for (const path of [decomposed, 'Note.md', 'Folder/Other.md', 'a/Mixed.md', 'b/mixed.md',
      '.git/Note.md', '.obsidian/Note.md', '.trash/Note.md', 'nested/.tool/Note.md', 'node_modules/Note.md']) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, '');
    }
    const report = await previewVault({ root });
    assert.deepEqual(report.excluded.map(({ source_path, reason }) => [source_path, reason]), [
      ['.git', 'tool_directory'], ['.obsidian', 'tool_directory'], ['.trash', 'tool_directory'],
      ['nested/.tool', 'tool_directory'], ['node_modules', 'tool_directory'],
    ]);
    assert.deepEqual(report.duplicate_basenames.map(({ paths }) => paths), [['a/Mixed.md', 'b/mixed.md']]);
    const edges = report.files.find(({ source_path }) => source_path === 'index.md')?.edges;
    assert.ok(edges);
    assert.deepEqual(edges.map(({ target_path }) => target_path),
      ['Note.md', decomposed, 'Folder/Other.md', 'a/Mixed.md', null, null]);
    assert.equal(edges[0].raw, pipe);
    assert.equal(edges[0].alias, 'display');
    assert.equal(edges[4].state, 'ambiguous');
    assert.deepEqual(edges[4].candidates, ['a/Mixed.md', 'b/mixed.md']);
    assert.equal(edges[5].state, 'out_of_scope');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('sc-md-sync reports missing and non-directory roots as usage errors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sc-md-sync-root-'));
  try {
    const file = join(directory, 'file');
    await writeFile(file, '');
    const cli = join(import.meta.dirname, '../bin/sc-md-sync.ts');
    for (const root of [join(directory, 'missing'), file, join(file, 'child')]) {
      await assert.rejects(previewVault({ root }), { message: 'Vault root not found: ' + root });
      const diagnostic = join(directory, 'stderr');
      const stderr = await open(diagnostic, 'w');
      try {
        const status = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(process.execPath,
            ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, 'preview', '--root', root],
            { stdio: ['ignore', 'ignore', stderr.fd] });
          child.once('error', reject);
          child.once('close', resolve);
        });
        assert.equal(status, 2);
        assert.equal(await readFile(diagnostic, 'utf8'), 'sc-md-sync is deprecated, use: ctx sync\n' +
          JSON.stringify({ code: 'usage', message: 'Vault root not found: ' + root, retryable: false, write_sent: false, next: 'ctx help sync' }) + '\n');
      } finally {
        await stderr.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Pass 6 md-sync hardening: Store.open uses discover head, Store.commit preserves head on skipped commits, and exportVault rejects path-prefix collisions upfront', async () => {
  // 1. Store.open reads authoritative head_commit_id and schema existence via discover,
  // and Store.commit preserves head when a no-op commit is skipped (commit_id: null).
  const head1 = crypto.randomUUID();
  const head2 = crypto.randomUUID();
  const seenCalls: { name: string; args: Record<string, unknown> }[] = [];
  const transport: Transport = {
    async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
      seenCalls.push({ name, args });
      if (name === 'discover') {
        return { circles: [{ head_commit_id: head1, tables: [{ name: 'md_sync_notes', kind: 'table' }] }] } as T;
      }
      if (name === 'commit' && args.message === 'No-op') {
        assert.equal(args.expected_head, head1);
        return { skipped: true, commit_id: null, head: 3, head_commit_id: head1 } as T;
      }
      if (name === 'commit' && args.message === 'Next') {
        assert.equal(args.expected_head, head1);
        return { commit_id: head2, head: 4 } as T;
      }
      throw Error('Unexpected call ' + name);
    },
    fetch: async () => { throw Error('unexpected fetch'); },
  };
  const store = new Store(transport, 'family', 'ns');
  await store.open();
  assert.equal(store.head, head1);
  assert.equal(store.exists, true);
  assert.deepEqual(seenCalls.map((c) => c.name), ['discover']);

  await store.commit('No-op', 'INSERT INTO md_sync_note_chunks VALUES (1) ON CONFLICT DO NOTHING');
  assert.equal(store.head, head1, 'skipped commit must not wipe store.head to null');
  await store.commit('Next', 'INSERT INTO md_sync_notes VALUES (1)');
  assert.equal(store.head, head2);

  // 2. exportVault rejects file-vs-directory path-prefix collisions upfront (before downloading any bytes).
  const outBase = await mkdtemp(join(tmpdir(), 'sc-md-export-collision-'));
  try {
    for (const paths of [['notes', 'notes/a.md'], ['notes/a.md', 'notes']]) {
      let fetchedChunks = false;
      const collideTransport: Transport = {
        async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === 'discover') {
            return { circles: [{ head_commit_id: head1, tables: [{ name: 'md_sync_notes', kind: 'table' }] }] } as T;
          }
          if (name === 'query') {
            const sql = String(args.sql);
            if (sql.includes('FROM md_sync_notes')) {
              return {
                rows: paths.map((source_path) => ({
                  note_id: crypto.randomUUID(), source_path, sha256: '0'.repeat(64), size_bytes: 0,
                })),
                truncated: false,
              } as T;
            }
            if (sql.includes('FROM md_sync_note_chunks')) fetchedChunks = true;
            return { rows: [], truncated: false } as T;
          }
          throw Error('Unexpected call ' + name);
        },
        fetch: async () => { throw Error('unexpected fetch'); },
      };
      await assert.rejects(
        () => exportVault({ transport: collideTransport, circle: 'family', namespace: 'ns', output: join(outBase, 'out') }),
        /Unsafe or duplicate export path/,
      );
      assert.equal(fetchedChunks, false, 'collision must fail before downloading note bytes');
    }

    if (process.platform === 'darwin' || process.platform === 'win32') {
      const nfcTransport: Transport = {
        async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === 'discover') {
            return { circles: [{ head_commit_id: head1, tables: [{ name: 'md_sync_notes', kind: 'table' }] }] } as T;
          }
          if (name === 'query' && String(args.sql).includes('FROM md_sync_notes')) {
            return {
              rows: ['Cafe\u0301.md', 'Caf\u00e9.md'].map((source_path) => ({
                note_id: crypto.randomUUID(), source_path, sha256: '0'.repeat(64), size_bytes: 0,
              })),
              truncated: false,
            } as T;
          }
          return { rows: [], truncated: false } as T;
        },
        fetch: async () => { throw Error('unexpected fetch'); },
      };
      await assert.rejects(
        () => exportVault({ transport: nfcTransport, circle: 'family', namespace: 'ns', output: join(outBase, 'nfc') }),
        /Unsafe or duplicate export path/,
      );
    }
  } finally {
    await rm(outBase, { recursive: true, force: true });
  }
});

test('Pass 7 md-sync hardening: Store.pages rejects stalled cursors and Store.download bounds attachment size', async () => {
  // 1. Store.pages rejects non-advancing/cyclic pagination cursors instead of looping infinitely.
  let queryCalls = 0;
  const stalledTransport: Transport = {
    async call<T>(name: string): Promise<T> {
      if (name === 'discover') {
        return { circles: [{ head_commit_id: null, tables: [{ name: 'md_sync_notes', kind: 'table' }] }] } as T;
      }
      if (name === 'query') {
        queryCalls++;
        return {
          rows: [{ note_id: crypto.randomUUID(), source_path: 'same.md', sha256: '0'.repeat(64), size_bytes: 0 }],
          truncated: true,
        } as T;
      }
      throw Error('Unexpected ' + name);
    },
    fetch: async () => { throw Error('unexpected fetch'); },
  };
  const stalled = new Store(stalledTransport, 'family', 'ns');
  await stalled.open();
  await assert.rejects(() => stalled.index(), /pagination cursor did not advance/i);
  assert.equal(queryCalls, 2);

  // 2. Store.download rejects attachments exceeding 250 MiB via Content-Length or streaming body and cancels the stream.
  let headerCanceled = false;
  let streamCanceled = false;
  let pulls = 0;
  const makeDownloadStore = (fetchImpl: typeof fetch) => new Store({
    async call<T>(name: string): Promise<T> {
      if (name === 'query') return { rows: [{ file_id: crypto.randomUUID(), ready: true }], truncated: false } as T;
      if (name === 'files') return { download_url: 'https://s3.test/download/big.bin' } as T;
      throw Error('Unexpected ' + name);
    },
    fetch: fetchImpl,
  }, 'family', 'ns');

  const largerStore = makeDownloadStore(async () => new Response(new Uint8Array(26 * 1024 * 1024)));
  const larger = await largerStore.attachmentBytes({ source_path: 'large.bin', sha256: '0'.repeat(64), size_bytes: 26 * 1024 * 1024 });
  assert.equal(larger.length, 26 * 1024 * 1024);

  const headerStore = makeDownloadStore(async () => new Response(
    new ReadableStream({ cancel() { headerCanceled = true; } }),
    { status: 200, headers: { 'content-length': String(250 * 1024 * 1024 + 1) } },
  ));
  await assert.rejects(
    () => headerStore.attachmentBytes({ source_path: 'big.bin', sha256: '0'.repeat(64), size_bytes: 100 }),
    /exceeds/,
  );
  assert.equal(headerCanceled, true);

  const streamStore = makeDownloadStore(async () => new Response(
    new ReadableStream({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(100 * 1024 * 1024));
      },
      cancel() { streamCanceled = true; },
    }, { highWaterMark: 0 }),
    { status: 200 },
  ));
  await assert.rejects(
    () => streamStore.attachmentBytes({ source_path: 'stream.bin', sha256: '0'.repeat(64), size_bytes: 100 }),
    /exceeds/,
  );
  assert.equal(streamCanceled, true);
  assert.equal(pulls, 3, 'download must stop and cancel once 250 MiB is exceeded');
});
