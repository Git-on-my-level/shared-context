import { MAX_UPLOAD_BYTES } from '../../src/plans.ts';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, posix, resolve } from 'node:path';

export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const MAX_ATTACHMENT_BYTES = MAX_UPLOAD_BYTES;

type EdgeState = 'resolved' | 'ambiguous' | 'unresolved' | 'out_of_scope' | 'unreadable';
type Rejection = 'out_of_scope' | 'unreadable';
type Link = {
  raw: string;
  target: string;
  heading: string | null;
  alias: string | null;
  embed: boolean;
  wiki: boolean;
};
export type Edge = Link & {
  occurrence: number;
  state: EdgeState;
  candidates: string[];
  target_path: string | null;
  target_note_id: string | null;
};
export type VaultFile = {
  source_path: string;
  sha256: string;
  size_bytes: number;
  kind: 'note' | 'attachment';
  frontmatter: string | null;
  links: Link[];
};
export type Vault = {
  files: VaultFile[];
  excluded: { source_path: string; state: Rejection; reason: string }[];
  duplicate_basenames: { basename: string; paths: string[] }[];
  resolveLinks: (file: VaultFile) => Edge[];
  read: (file: VaultFile) => Promise<Buffer>;
};

export function safeRelative(path: string) {
  return !isAbsolute(path) && !path.includes('\\') && !path.includes('\0') &&
    !/^[a-z]:/i.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

function markdown(bytes: Buffer) {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  const frontmatter = text.match(/^---[ \t]*\r?\n[\s\S]*?^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m)?.[0];
  const front = frontmatter && text.startsWith(frontmatter) ? frontmatter : '';
  const links: Link[] = [];
  let fence: string | undefined;
  let inline: string | undefined;
  let comment = false;
  // Recognize wikilinks and inline Markdown links outside fenced code, code spans and comments.
  for (const line of text.slice(front.length).split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (!inline && !comment && marker) {
      fence = marker[1];
      continue;
    }
    const tokens = /\\.|<!--|-->|\x60+|!?\[\[([^\]\r\n]+)\]\]|!?\[([^\]\r\n]*)\]\(\s*(?:<([^>]+)>|([^\s()]+))(?:(?:[ \t]+)["'][^"']*["'])?\s*\)/g;
    for (const [raw, wikiText, label, angle, dest] of line.matchAll(tokens)) {
      const wiki = wikiText?.replace(/\\\|/g, '|');
      if (!inline && raw === '<!--') comment = true;
      if (raw === '-->') comment = false;
      if (comment) continue;
      if (raw.startsWith('`')) {
        if (!inline) inline = raw;
        else if (inline === raw) inline = undefined;
        continue;
      }
      if (inline || (wiki === undefined && label === undefined)) continue;
      const pipe = wiki?.indexOf('|') ?? -1;
      const destination = wiki === undefined ? angle ?? dest : pipe < 0 ? wiki : wiki.slice(0, pipe);
      const [path, ...fragment] = destination.split('#');
      if (wiki === undefined && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path) && !/^(?:file:|[a-z]:)/i.test(path)) continue;
      let target = path.trim();
      if (wiki === undefined) {
        try { target = decodeURIComponent(target); } catch { /* Keep a literal percent in a local path. */ }
      }
      links.push({
        raw, target, heading: fragment.length ? fragment.join('#').trim() : null,
        alias: wiki === undefined ? label : pipe < 0 ? null : wiki.slice(pipe + 1).trim(),
        embed: raw.startsWith('!'), wiki: wiki !== undefined,
      });
    }
  }
  return { frontmatter: front || null, links };
}

function localPath(base: string, target: string) {
  const normalized = posix.normalize(posix.join(base, target));
  return safeRelative(normalized) ? normalized : null;
}

export class VaultRootError extends Error {}

async function vaultRoot(input: string) {
  const absolute = resolve(input);
  try {
    const stat = await lstat(absolute);
    if (!stat.isDirectory()) {
      if (stat.isSymbolicLink()) throw new VaultRootError('Vault root must be a real directory');
      throw new VaultRootError('Vault root not found: ' + input);
    }
    return await realpath(absolute);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new VaultRootError('Vault root not found: ' + input);
    throw error;
  }
}

const fold = (value: string) => value.normalize('NFC').toLowerCase().normalize('NFC');
const noteName = (path: string) => basename(path).replace(/\.md$/i, '');

export async function scanVault(input: string): Promise<Vault> {
  const root = await vaultRoot(input);
  const files: VaultFile[] = [];
  const excluded: Vault['excluded'] = [];
  const denied = new Map<string, Rejection>();
  const reject = (path: string, state: Rejection, reason: string) => {
    denied.set(path, state);
    excluded.push({ source_path: path, state, reason });
  };

  // Walk from verified directory handles on Linux. Elsewhere check canonical paths before opening
  // and use no-follow opens where supported. Symlinks, including internal ones, are outside the allowlist.
  async function withEntry<T>(parent: string, name: string, display: string, directory: boolean, use: (access: string, bytes: () => Promise<Buffer>) => Promise<T>) {
    const path = join(parent, name);
    if (process.platform !== 'linux' && await realpath(path) !== join(root, display)) throw Error('Path changed');
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0) | (directory ? constants.O_DIRECTORY ?? 0 : 0));
    try {
      const stat = await handle.stat();
      if (directory ? !stat.isDirectory() : !stat.isFile()) throw Error('File type changed');
      if (process.platform !== 'win32' && (!(stat.mode & 0o444) || directory && !(stat.mode & 0o111))) throw Error('Permission denied');
      const anchored = process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : path;
      return await use(anchored, () => handle.readFile());
    } finally {
      await handle.close();
    }
  }

  async function walk(access: string, prefix: string) {
    for (const name of (await readdir(access)).sort()) {
      const path = prefix ? prefix + '/' + name : name;
      try {
        const stat = await lstat(join(access, name));
        if (!safeRelative(path) || stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) {
          reject(path, 'out_of_scope', 'Symlink, special file, or unsupported path');
        } else if (stat.isDirectory()) {
          if (name.startsWith('.') || name === 'node_modules') reject(path, 'out_of_scope', 'tool_directory');
          else await withEntry(access, name, path, true, (dir) => walk(dir, path));
        } else {
          const bytes = await withEntry(access, name, path, false, (_, read) => read());
          const kind = extname(path).toLowerCase() === '.md' ? 'note' : 'attachment';
          files.push({
            source_path: path, kind, sha256: sha256(bytes), size_bytes: bytes.length,
            ...(kind === 'note' ? markdown(bytes) : { frontmatter: null, links: [] }),
          });
        }
      } catch {
        reject(path, 'unreadable', 'Could not read the file or directory');
      }
    }
  }
  const inRoot = <T>(use: (access: string) => Promise<T>) => withEntry(dirname(root), basename(root), '', true, use);
  await inRoot((access) => walk(access, ''));
  const byPath = new Map(files.map((f) => [f.source_path, f]));
  const toolDirectories = new Set(excluded.filter((entry) => entry.reason === 'tool_directory')
    .map((entry) => entry.source_path));
  const byName = new Map<string, string[]>();
  const byFoldedPath = new Map<string, string[]>();
  const foldedToolDirectories = new Set([...toolDirectories].map(fold));
  function indexPath(index: Map<string, string[]>, key: string, path: string) {
    const group = index.get(key);
    if (group) group.push(path);
    else index.set(key, [path]);
  }
  for (const path of [...byPath.keys(), ...denied.keys()]) {
    indexPath(byFoldedPath, fold(path), path);
    if (!toolDirectories.has(path)) indexPath(byName, fold(noteName(path)), path);
  }
  const duplicate_basenames = Array.from(byName.values())
    .filter((paths) => paths.length > 1)
    .map((paths) => ({ basename: noteName(paths[0]), paths: [...paths].sort() }))
    .sort((a, b) => a.basename.localeCompare(b.basename));

  function status(path: string) {
    if (byPath.has(path)) return 'resolved';
    for (let parent = path; parent !== '.'; parent = posix.dirname(parent)) {
      const rejected = denied.get(parent);
      if (rejected) return rejected;
    }
    return 'unresolved';
  }

  function resolveLinks(file: VaultFile): Edge[] {
    const occurrences = new Map<string, number>();
    return file.links.map((link) => {
      const occurrence = (occurrences.get(link.raw) ?? 0) + 1;
      occurrences.set(link.raw, occurrence);
      const { target } = link;
      let candidates: string[] = [];
      let state: EdgeState = 'unresolved';
      if (!target && link.heading !== null) {
        candidates = [file.source_path];
        state = 'resolved';
      } else if (/^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(target) || target.includes('\\') || target.includes('\0')) {
        state = 'out_of_scope';
      } else if (target && link.wiki && !target.includes('/')) {
        const explicitNote = /\.md$/i.test(target);
        candidates = (byName.get(fold(noteName(target))) ?? [])
          .filter((path) => !explicitNote || /\.md$/i.test(path));
        const exact = candidates.filter((path) => (explicitNote ? basename(path) : noteName(path)) === target);
        if (exact.length) candidates = exact;
        state = candidates.length > 1 ? 'ambiguous' : candidates.length ? status(candidates[0]) : 'unresolved';
      } else if (target) {
        const relative = localPath(posix.dirname(file.source_path), target);
        const rooted = link.wiki && !target.startsWith('.') ? localPath('.', target) : null;
        const options = [...new Set([rooted, relative])].flatMap((path) =>
          path ? [path, ...(!posix.extname(path) ? [path + '.md'] : [])] : []);
        if (!options.length) state = 'out_of_scope';
        const exact = options.find((option) => status(option) !== 'unresolved');
        if (exact) {
          candidates = [exact];
          state = status(exact);
        } else if (link.wiki) {
          for (const option of options) {
            const matches = byFoldedPath.get(fold(option));
            if (matches) {
              candidates = matches;
              state = matches.length > 1 ? 'ambiguous' : status(matches[0]);
              break;
            }
            // A folded link into a skipped directory is still outside the scanned scope.
            for (let parent = posix.dirname(option); parent !== '.'; parent = posix.dirname(parent)) {
              if (foldedToolDirectories.has(fold(parent))) state = 'out_of_scope';
            }
            if (state === 'out_of_scope') break;
          }
        }
      }
      return { ...link, occurrence, state, candidates, target_path: state === 'resolved' ? candidates[0] : null, target_note_id: null };
    });
  }

  async function read(file: VaultFile) {
    if (byPath.get(file.source_path) !== file) throw Error('Path is outside the scanned allowlist');
    const parts = file.source_path.split('/');
    function descend(dir: string, i: number): Promise<Buffer> {
      const directory = i < parts.length - 1;
      return withEntry(dir, parts[i], parts.slice(0, i + 1).join('/'), directory,
        (access, bytes) => directory ? descend(access, i + 1) : bytes());
    }
    const bytes = await inRoot((access) => descend(access, 0));
    if (sha256(bytes) !== file.sha256) throw Error('Source changed after scan: ' + file.source_path);
    return bytes;
  }
  return { files, excluded, duplicate_basenames, resolveLinks, read };
}
