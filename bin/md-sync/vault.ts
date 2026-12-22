import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, posix, resolve } from 'node:path';

export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export type EdgeState = 'resolved' | 'ambiguous' | 'unresolved' | 'out_of_scope' | 'unreadable';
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
    for (const match of line.matchAll(tokens)) {
      const [raw, wiki, label, angle, dest] = match;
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

export async function scanVault(input: string): Promise<Vault> {
  const absolute = resolve(input);
  if (!(await lstat(absolute)).isDirectory()) throw Error('Vault root must be a real directory');
  const root = await realpath(absolute);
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
          await withEntry(access, name, path, true, (dir) => walk(dir, path));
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
  const byName = new Map<string, string[]>();
  for (const path of [...byPath.keys(), ...denied.keys()]) {
    const name = basename(path).replace(/\.md$/i, '');
    const paths = byName.get(name) ?? [];
    paths.push(path);
    byName.set(name, paths);
  }
  const duplicate_basenames = Array.from(byName, ([basename, paths]) => ({ basename, paths: paths.sort() }))
    .filter(({ paths }) => paths.length > 1).sort((a, b) => a.basename.localeCompare(b.basename));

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
        candidates = (byName.get(target.replace(/\.md$/i, '')) ?? [])
          .filter((path) => !/\.md$/i.test(target) || /\.md$/i.test(path));
        state = candidates.length > 1 ? 'ambiguous' : candidates.length ? status(candidates[0]) : 'unresolved';
      } else if (target) {
        const relative = localPath(posix.dirname(file.source_path), target);
        const rooted = link.wiki && !target.startsWith('.') ? localPath('.', target) : null;
        if (!relative && !rooted) state = 'out_of_scope';
        for (const path of new Set([rooted, relative])) {
          if (!path) continue;
          const options = [path, ...(!posix.extname(path) ? [path + '.md'] : [])];
          const found = options.find((option) => status(option) !== 'unresolved');
          if (found) {
            candidates = [found];
            state = status(found);
            break;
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
