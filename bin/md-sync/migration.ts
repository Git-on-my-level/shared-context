import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type Transport } from '../cli/client.ts';
import { Store, type Attachment, type IndexedEdge, type Note } from './store.ts';
import { MAX_ATTACHMENT_BYTES, safeRelative, scanVault, sha256, type Edge, type Vault, type VaultFile } from './vault.ts';

type Scope = { transport: Transport; circle: string; namespace: string };
type Source = { root: string };
type Change = 'add' | 'rename' | 'update' | 'reindex' | 'unchanged';

function matchFiles<T extends Attachment>(files: VaultFile[], previous: T[]) {
  const matches = new Map<string, T>();
  const oldByPath = new Map(previous.map((file) => [file.source_path, file]));
  for (const file of files) {
    const old = oldByPath.get(file.source_path);
    if (old) {
      matches.set(file.source_path, old);
      oldByPath.delete(file.source_path);
    }
  }

  // A rename is inferred only for a one-to-one match among vanished and new paths with the same bytes.
  const byHash = <F extends Attachment>(entries: Iterable<F>) => {
    const groups = new Map<string, F[]>();
    for (const entry of entries) {
      const group = groups.get(entry.sha256) ?? [];
      group.push(entry);
      groups.set(entry.sha256, group);
    }
    return groups;
  };
  const gone = byHash(oldByPath.values());
  for (const [hash, added] of byHash(files.filter((file) => !matches.has(file.source_path)))) {
    const removed = gone.get(hash);
    if (added.length !== 1 || removed?.length !== 1) continue;
    matches.set(added[0].source_path, removed[0]);
    oldByPath.delete(removed[0].source_path);
  }
  return { matches, retained: [...oldByPath.values()] };
}

function changeFor(file: VaultFile, old?: Attachment): Change {
  if (!old) return 'add';
  if (old.source_path !== file.source_path) return 'rename';
  return old.sha256 === file.sha256 ? 'unchanged' : 'update';
}

const edgeKey = (edge: Edge) => JSON.stringify([edge.raw, edge.occurrence]);

async function plan(vault: Vault, store?: Store) {
  const previous: { notes: Note[]; attachments: Attachment[]; edges: IndexedEdge[] } =
    store ? await store.index() : { notes: [], attachments: [], edges: [] };
  const noteFiles = vault.files.filter((file) => file.kind === 'note');
  const attachmentFiles = vault.files.filter((file) => file.kind === 'attachment');
  const notes = matchFiles(noteFiles, previous.notes);
  const attachments = matchFiles(attachmentFiles, previous.attachments);
  const oldEdges = new Map<string, Map<string, Edge>>();
  for (const row of previous.edges) {
    const edges = oldEdges.get(row.source_note_id) ?? new Map<string, Edge>();
    edges.set(edgeKey(row.edge), row.edge);
    oldEdges.set(row.source_note_id, edges);
  }

  const plannedNotes = noteFiles.map((file) => {
    const old = notes.matches.get(file.source_path);
    const change = changeFor(file, old);
    const { source_path, sha256, size_bytes } = file;
    return { file, old, change, note: { note_id: old?.note_id ?? randomUUID(), source_path, sha256, size_bytes } };
  });
  const ids = new Map(plannedNotes.map(({ note }) => [note.source_path, note.note_id]));
  const paths = new Map([...notes.retained, ...plannedNotes.map(({ note }) => note)].map((note) => [note.note_id, note.source_path]));
  const indexed = plannedNotes.map(({ file, old, note, change }) => {
    const before = oldEdges.get(note.note_id) ?? new Map<string, Edge>();
    const edges = vault.resolveLinks(file).map((edge) => {
      const prior = before.get(edgeKey(edge));
      if (prior?.state === 'ambiguous' && prior.wiki && !prior.target.includes('/')) return prior;
      if (prior?.state === 'resolved' && prior.target_note_id && paths.has(prior.target_note_id)) {
        const path = paths.get(prior.target_note_id)!;
        return { ...edge, state: 'resolved' as const, target_note_id: prior.target_note_id, target_path: path, candidates: [path] };
      }
      return { ...edge, target_note_id: edge.target_path ? ids.get(edge.target_path) ?? null : null };
    });
    const reindex = edges.length !== before.size || edges.some((edge) => !isDeepStrictEqual(edge, before.get(edgeKey(edge))));
    return { file, old, note, edges, change, reindex };
  });
  const binaries = attachmentFiles.map((file) => {
    const old = attachments.matches.get(file.source_path);
    return { file, old, change: changeFor(file, old) };
  });
  function summary(file: VaultFile, change: Change, old?: Attachment, edges?: Edge[]) {
    const { links: _links, ...info } = file;
    return {
      ...info, change,
      ...(change === 'rename' ? { previous_path: old?.source_path } : {}),
      ...(edges ? { edges: edges.map((edge) => ({
        ...edge,
        target_note_id: edge.target_path && notes.matches.has(edge.target_path) ? edge.target_note_id : null,
      })) } : {}),
    };
  }
  const summaries = [
    ...indexed.map(({ file, change, old, edges, reindex }) =>
      summary(file, change === 'unchanged' && reindex ? 'reindex' : change, old, edges)),
    ...binaries.map(({ file, change, old }) => summary(file, change, old)),
  ];
  const report = {
    formatting: 'Original bytes, including line endings, frontmatter, and link markup',
    comparison: store ? 'target circle' : 'local inventory (no target circle)',
    files: summaries.sort((a, b) => a.source_path.localeCompare(b.source_path)),
    excluded: vault.excluded,
    duplicate_basenames: vault.duplicate_basenames,
    retained: [...notes.retained, ...attachments.retained].map((file) => file.source_path).sort(),
    blockers: binaries.filter(({ file }) => file.size_bytes > MAX_ATTACHMENT_BYTES)
      .map(({ file }) => ({ source_path: file.source_path, reason: 'Attachment exceeds 250 MiB. Your workspace plan may have a lower upload limit.' })),
  };
  return { indexed, binaries, report };
}

async function connect({ transport, circle, namespace }: Scope) {
  if (!circle.trim() || !namespace.trim() || namespace.includes('\0')) throw Error('A circle and source namespace are required');
  const store = new Store(transport, circle, namespace);
  await store.open();
  return store;
}

export async function previewVault({ root, scope }: Source & { scope?: Scope }) {
  return (await plan(await scanVault(root), scope && await connect(scope))).report;
}

export async function importVault(options: Source & Scope) {
  const vault = await scanVault(options.root);
  const store = await connect(options);
  const { indexed, binaries, report } = await plan(vault, store);
  if (report.blockers.length) throw Error(report.blockers.map(({ source_path, reason }) => source_path + ': ' + reason).join('\n'));
  if (!indexed.length && !binaries.length) return report;
  await store.ensureSchema();
  // Establish every note ID before publishing edges, including on retry after a partial import.
  for (const { file, note, change } of indexed) {
    if (change === 'unchanged') continue;
    if (change === 'add' || change === 'update') await store.stageNote(file, await vault.read(file));
    await store.writeNote(note);
  }
  for (const { file, old, change } of binaries) {
    if (change !== 'unchanged') await store.writeAttachment(file, await vault.read(file), old?.source_path);
  }
  for (const { note, edges, reindex } of indexed) {
    if (reindex) await store.writeEdges(note.note_id, edges);
  }
  return report;
}

export async function exportVault(options: Scope & { output: string }) {
  const store = await connect(options);
  const { notes, attachments } = await store.index();
  const files = [...notes, ...attachments].sort((a, b) => a.source_path.localeCompare(b.source_path));
  const foldExport = (value: string) =>
    process.platform === 'win32' || process.platform === 'darwin'
      ? value.normalize('NFC').toLowerCase()
      : value;
  const used = new Set<string>();
  const dirs = new Set<string>();
  for (const file of files) {
    const path = file.source_path;
    const key = foldExport(path);
    if (!safeRelative(path) || used.has(key) || dirs.has(key)) throw Error('Unsafe or duplicate export path: ' + path);
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (used.has(parent)) throw Error('Unsafe or duplicate export path: ' + path);
      dirs.add(parent);
    }
    used.add(key);
  }

  const output = resolve(options.output);
  const existing = await lstat(output).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && (!existing.isDirectory() || (await readdir(output)).length)) {
    throw Error('Export output must be a new or empty directory');
  }
  const stage = await mkdtemp(join(dirname(output), '.' + basename(output) + '.sc-md-'));
  try {
    for (const file of files) {
      const bytes = 'note_id' in file ? await store.noteBytes(file.sha256) : await store.attachmentBytes(file);
      const destination = join(stage, file.source_path);
      if (bytes.length !== Number(file.size_bytes) || sha256(bytes) !== file.sha256) {
        throw Error('SHA-256 or byte count mismatch: ' + file.source_path);
      }
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes, { flag: 'wx' });
    }
    await rename(stage, output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { output, files: files.map(({ source_path, sha256, size_bytes }) => ({ source_path, sha256, size_bytes })) };
}
