import { basename } from 'node:path';
import { McpError, type Transport } from '../cli/client.ts';
import { MAX_ATTACHMENT_BYTES, sha256, type Edge, type VaultFile } from './vault.ts';

export type Note = { note_id: string; source_path: string; sha256: string; size_bytes: number };
export type Attachment = Omit<Note, 'note_id'>;
export type IndexedEdge = { edge_id: string; source_note_id: string; edge: Edge };
type StoredObject = { file_id: string; ready: boolean };
type Page<T> = { rows: T[]; truncated: boolean };

class AttachmentDownloadError extends Error {}

const schema = `
CREATE TABLE IF NOT EXISTS md_sync_notes (
  note_id uuid PRIMARY KEY, source_namespace text NOT NULL, source_path text NOT NULL,
  sha256 text NOT NULL, size_bytes bigint NOT NULL, UNIQUE (source_namespace, source_path)
);
CREATE TABLE IF NOT EXISTS md_sync_note_chunks (
  sha256 text NOT NULL, chunk_no integer NOT NULL, bytes_hex text NOT NULL,
  PRIMARY KEY (sha256, chunk_no)
);
CREATE TABLE IF NOT EXISTS md_sync_edges (
  edge_id text PRIMARY KEY, source_note_id uuid NOT NULL, raw_link text NOT NULL, occurrence integer NOT NULL,
  state text NOT NULL CHECK (state IN ('resolved','ambiguous','unresolved','out_of_scope','unreadable')),
  target_note_id uuid, target_path text, target text NOT NULL, heading text, alias text,
  embed boolean NOT NULL, wiki boolean NOT NULL, candidates jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS md_sync_attachments (
  source_namespace text NOT NULL, source_path text NOT NULL, sha256 text NOT NULL, size_bytes integer NOT NULL,
  PRIMARY KEY (source_namespace, source_path)
);
CREATE TABLE IF NOT EXISTS md_sync_objects (
  sha256 text PRIMARY KEY, file_id uuid NOT NULL, ready boolean NOT NULL
);
`;

function literal(value: string | number | boolean | null) {
  if (typeof value !== 'string') return String(value);
  if (value.includes('\0')) throw Error('Postgres text cannot contain NUL');
  return "'" + value.replaceAll("'", "''") + "'";
}

const tuple = (...values: Parameters<typeof literal>[0][]) => '(' + values.map(literal).join(',') + ')';
// Keep a row below both query response caps after the MCP JSON envelope is added.
const CHUNK_BYTES = 6000;

function edgeId(noteId: string, edge: Edge) {
  return sha256(Buffer.from(JSON.stringify([noteId, edge.raw, edge.occurrence])));
}

export class Store {
  head: string | null = null;
  exists = false;
  readonly transport: Transport;
  readonly circle: string;
  readonly namespace: string;

  constructor(transport: Transport, circle: string, namespace: string) {
    this.transport = transport;
    this.circle = circle;
    this.namespace = namespace;
  }

  private query<T>(sql: string, params: unknown[] = []) {
    return this.transport.call<Page<T>>('query', { circle: this.circle, sql, params });
  }

  private async *pages<T, K>(statement: string, params: unknown[], start: K, key: (row: T) => K) {
    let cursor = start;
    const seen = new Set<K>([start]);
    for (;;) {
      const { rows, truncated } = await this.query<T>(statement, [...params, cursor]);
      if (!rows.length) {
        if (truncated) throw Error('A Markdown index row exceeds the hub query response limit');
        return;
      }
      yield* rows;
      if (!truncated && rows.length < 100) return;
      const next = key(rows.at(-1)!);
      if (next === undefined || next === null || seen.has(next))
        throw Error('Markdown index pagination cursor did not advance');
      seen.add(next);
      cursor = next;
    }
  }

  async open() {
    // Use discover for the authoritative head_commit_id (immune to equal timestamps / clock skew)
    // and check whether the md_sync_notes index table exists in the same round trip.
    const { circles: [circle] } = await this.transport.call<{
      circles: { head_commit_id: string | null; tables?: { name: string; kind: string }[] }[];
    }>('discover', { circle: this.circle, detail: 'summary', tables: ['md_sync_notes'] });
    if (!circle) throw new McpError('Circle not found: ' + this.circle, { status: 404 });
    this.head = circle.head_commit_id ?? null;
    this.exists = (circle.tables ?? []).some((t) => t.name === 'md_sync_notes' && t.kind === 'table');
  }

  async commit(message: string, sql: string) {
    if (!sql) return;
    if (sql.length > 250_000) throw Error('A Markdown index update exceeds the hub commit size limit');
    try {
      const { commit_id, head_commit_id } = await this.transport.call<{
        commit_id: string | null; head_commit_id?: string | null;
      }>('commit', {
        circle: this.circle, message, sql, expected_head: this.head,
      });
      this.head = commit_id ?? (head_commit_id !== undefined ? head_commit_id : this.head);
    } catch (error) {
      if (error instanceof McpError && error.details.code === 'head_conflict') {
        throw new McpError('The circle changed during migration. Rerun the command to resume against the new head.', error.details);
      }
      throw error;
    }
  }

  async ensureSchema() {
    if (this.exists) return;
    await this.commit('Create Markdown migration tables', schema);
    this.exists = true;
  }

  async index() {
    const notes: Note[] = [];
    const attachments: Attachment[] = [];
    const edges: IndexedEdge[] = [];
    if (this.exists) {
      for await (const row of this.pages<Note, string>(
        'SELECT note_id, source_path, sha256, size_bytes FROM md_sync_notes WHERE source_namespace=$1 AND source_path>$2 ORDER BY source_path LIMIT 100',
        [this.namespace], '', (row) => row.source_path,
      )) notes.push(row);
      for await (const row of this.pages<Attachment, string>(
        'SELECT source_path, sha256, size_bytes FROM md_sync_attachments WHERE source_namespace=$1 AND source_path>$2 ORDER BY source_path LIMIT 100',
        [this.namespace], '', (row) => row.source_path,
      )) attachments.push(row);
      type Row = Omit<Edge, 'raw'> & { edge_id: string; source_note_id: string; raw_link: string };
      for await (const row of this.pages<Row, string>(
        `SELECT e.edge_id, e.source_note_id, e.raw_link, e.occurrence, e.state, e.candidates, e.target_path,
          e.target_note_id, e.target, e.heading, e.alias, e.embed, e.wiki
          FROM md_sync_edges e JOIN md_sync_notes n ON n.note_id=e.source_note_id
          WHERE n.source_namespace=$1 AND e.edge_id>$2 ORDER BY e.edge_id LIMIT 100`,
        [this.namespace], '', (row) => row.edge_id,
      )) {
        const { edge_id, source_note_id, raw_link, ...edge } = row;
        edges.push({ edge_id, source_note_id, edge: { ...edge, raw: raw_link } });
      }
    }
    return { notes, attachments, edges };
  }

  async stageNote(file: VaultFile, bytes: Buffer) {
    const known = new Set<number>();
    for await (const { chunk_no } of this.pages<{ chunk_no: number }, number>(
      'SELECT chunk_no FROM md_sync_note_chunks WHERE sha256=$1 AND chunk_no>$2 ORDER BY chunk_no LIMIT 100',
      [file.sha256], -1, (row) => row.chunk_no,
    )) known.add(chunk_no);
    let tuples: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const chunk = offset / CHUNK_BYTES;
      if (known.has(chunk)) continue;
      tuples.push(tuple(file.sha256, chunk, bytes.subarray(offset, offset + CHUNK_BYTES).toString('hex')));
      if (tuples.length === 14) {
        await this.writeChunks(tuples);
        tuples = [];
      }
    }
    await this.writeChunks(tuples);
  }

  private async writeChunks(tuples: string[]) {
    if (!tuples.length) return;
    await this.commit('Stage original Markdown bytes',
      'INSERT INTO md_sync_note_chunks (sha256, chunk_no, bytes_hex) VALUES ' + tuples.join(',') +
      ' ON CONFLICT (sha256, chunk_no) DO NOTHING');
  }

  async noteBytes(sha: string) {
    const buffers: Buffer[] = [];
    // Query rows cap any single column at 8 KiB, so read each hex chunk (up to 12,000 characters) in slices.
    for await (const row of this.pages<{ chunk_no: number; h0: string; h1: string; h2: string }, number>(
      'SELECT chunk_no, substr(bytes_hex, 1, 4096) AS h0, substr(bytes_hex, 4097, 4096) AS h1, substr(bytes_hex, 8193, 4096) AS h2 FROM md_sync_note_chunks WHERE sha256=$1 AND chunk_no>$2 ORDER BY chunk_no LIMIT 100',
      [sha], -1, (row) => row.chunk_no,
    )) buffers.push(Buffer.from(row.h0 + row.h1 + row.h2, 'hex'));
    return Buffer.concat(buffers);
  }

  async writeNote(note: Note) {
    await this.commit('Record Markdown note',
      'INSERT INTO md_sync_notes (note_id, source_namespace, source_path, sha256, size_bytes) VALUES ' +
      tuple(note.note_id, this.namespace, note.source_path, note.sha256, note.size_bytes) +
      ' ON CONFLICT (note_id) DO UPDATE SET source_path=excluded.source_path, sha256=excluded.sha256, size_bytes=excluded.size_bytes');
  }

  async writeEdges(noteId: string, edges: Edge[]) {
    const values = edges.map((edge) => tuple(
      edgeId(noteId, edge), noteId, edge.raw, edge.occurrence, edge.state, edge.target_note_id,
      edge.target_path, edge.target, edge.heading, edge.alias, edge.embed, edge.wiki, JSON.stringify(edge.candidates),
    ));
    await this.commit('Re-index Markdown links',
      'DELETE FROM md_sync_edges WHERE source_note_id=' + literal(noteId) +
      (values.length ? ';INSERT INTO md_sync_edges (edge_id, source_note_id, raw_link, occurrence, state, target_note_id, target_path, target, heading, alias, embed, wiki, candidates) VALUES ' + values.join(',') : ''));
  }

  async writeAttachment(file: VaultFile, bytes: Buffer, previousPath?: string) {
    if (bytes.length) await this.ensureObject(file, bytes);
    const rename = previousPath && previousPath !== file.source_path
      ? 'DELETE FROM md_sync_attachments WHERE source_namespace=' + literal(this.namespace) + ' AND source_path=' + literal(previousPath) + ';'
      : '';
    await this.commit('Record Markdown attachment',
      rename + 'INSERT INTO md_sync_attachments (source_namespace, source_path, sha256, size_bytes) VALUES ' +
      tuple(this.namespace, file.source_path, file.sha256, file.size_bytes) +
      ' ON CONFLICT (source_namespace, source_path) DO UPDATE SET sha256=excluded.sha256, size_bytes=excluded.size_bytes');
  }

  private async object(hash: string): Promise<StoredObject | undefined> {
    return (await this.query<StoredObject>('SELECT file_id, ready FROM md_sync_objects WHERE sha256=$1', [hash])).rows[0];
  }

  private files<T>(action: string, args: Record<string, unknown>) {
    return this.transport.call<T>('files', { action, circle: this.circle, ...args });
  }

  private async ensureObject(file: VaultFile, bytes: Buffer) {
    const hash = file.sha256;
    const stored = await this.object(hash);
    if (stored?.ready) return;
    const mime = 'application/octet-stream';
    const filename = basename(file.source_path).trim().slice(0, 180) || 'attachment';
    const finalize = (id: string) => this.files<{ sha256: string | null }>('finalize_upload', {
      file_id: id, ...(bytes.length <= 10 * 1024 * 1024 ? { sha256: hash } : {}),
    });
    const matchesHash = async (id: string, finalizedHash?: string | null) =>
      finalizedHash === hash || sha256(await this.download(id)) === hash;
    let fileId = stored?.file_id;
    if (fileId) {
      // A prior process may have stopped after the PUT or after finalize.
      try {
        let verified: boolean;
        try {
          verified = await matchesHash(fileId);
        } catch (error) {
          if (!(error instanceof McpError) || error.details.status !== 409) throw error;
          const finalized = await finalize(fileId);
          verified = await matchesHash(fileId, finalized.sha256);
        }
        if (!verified) fileId = undefined;
      } catch (error) {
        const details = error instanceof McpError ? error.details : undefined;
        const unusable = details?.status === 404 || details?.status === 502 ||
          details?.status === 409 && (details.reason || details.code === 'sha256_mismatch');
        if (!(error instanceof AttachmentDownloadError) && !unusable) throw error;
        fileId = undefined;
      }
    }
    if (!fileId) {
      const upload = await this.files<{ file_id: string; upload_url: string; headers: Record<string, string> }>('request_upload', {
        filename, mime_type: mime, size_bytes: bytes.length,
      });
      fileId = upload.file_id;
      await this.commit('Reserve Markdown attachment upload',
        'INSERT INTO md_sync_objects (sha256, file_id, ready) VALUES ' + tuple(hash, fileId, false) +
        ' ON CONFLICT (sha256) DO UPDATE SET file_id=excluded.file_id, ready=excluded.ready');
      const response = await this.transport.fetch(upload.upload_url, {
        method: 'PUT', headers: upload.headers, body: bytes as Buffer<ArrayBuffer>, redirect: 'error',
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw Error('Attachment upload returned HTTP ' + response.status + ' for ' + file.source_path);
      const finalized = await finalize(fileId);
      if (!await matchesHash(fileId, finalized.sha256)) {
        throw Error('Stored attachment hash mismatch: ' + file.source_path);
      }
    }
    await this.commit('Register Markdown attachment',
      'UPDATE md_sync_objects SET ready=true WHERE sha256=' + literal(hash) + ' AND file_id=' + literal(fileId) +
      ';INSERT INTO files (file_id, title, mime_type) VALUES ' + tuple(fileId, filename, mime) +
      ' ON CONFLICT (file_id) DO NOTHING');
  }

  private async download(id: string) {
    const { download_url } = await this.files<{ download_url: string }>('get_download_url', { file_id: id });
    try {
      const response = await this.transport.fetch(download_url, { redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Error('HTTP ' + response.status);
      }
      const declared = response.headers.get('content-length');
      if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_ATTACHMENT_BYTES) {
        await response.body?.cancel().catch(() => {});
        throw Error('Attachment exceeds ' + MAX_ATTACHMENT_BYTES + ' bytes');
      }
      if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > MAX_ATTACHMENT_BYTES) throw Error('Attachment exceeds ' + MAX_ATTACHMENT_BYTES + ' bytes');
        return buf;
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let finished = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            finished = true;
            break;
          }
          total += value.byteLength;
          if (total > MAX_ATTACHMENT_BYTES) throw Error('Attachment exceeds ' + MAX_ATTACHMENT_BYTES + ' bytes');
          chunks.push(value);
        }
      } finally {
        if (!finished) await reader.cancel().catch(() => {});
        else reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    } catch (error) {
      throw new AttachmentDownloadError('Attachment download failed: ' + String(error), { cause: error });
    }
  }

  async attachmentBytes(file: Attachment) {
    if (!Number(file.size_bytes)) return Buffer.alloc(0);
    const object = await this.object(file.sha256);
    if (!object?.ready) throw Error('Missing stored attachment: ' + file.source_path);
    return this.download(object.file_id);
  }
}
