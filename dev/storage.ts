// Local-only S3 stand-in for `npm run dev:local`. It implements exactly the Storage
// interface the Worker uses (presigned PUT and GET URLs plus a HEAD-style verify) and
// serves those URLs under /__dev/s3/. Objects live in memory or in DEV_S3_DIR.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { mediaType, ttl, upload, type Storage, type Upload } from '../src/s3.ts';

type StoredObject = { body: Uint8Array; type: string };
export const s3Prefix = '/__dev/s3/';

function objects(dir?: string) {
  const memory = new Map<string, StoredObject>();
  const base = dir && resolve(dir);
  const path = (key: string) => {
    const target = resolve(base!, key);
    if (!target.startsWith(base + '/')) throw Error('Invalid key');
    return target;
  };
  return {
    get(key: string): StoredObject | undefined {
      if (!base) return memory.get(key);
      const file = path(key);
      if (!existsSync(file)) return;
      const meta = JSON.parse(readFileSync(file + '.meta.json', 'utf8'));
      return { body: readFileSync(file), type: meta.type };
    },
    put(key: string, value: StoredObject) {
      if (!base) return void memory.set(key, value);
      const file = path(key);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, value.body);
      writeFileSync(file + '.meta.json', JSON.stringify({ type: value.type }));
    },
    delete(key: string) {
      if (!base) return void memory.delete(key);
      const file = path(key);
      rmSync(file, { force: true });
      rmSync(file + '.meta.json', { force: true });
    },
  };
}

export function devStorage(origin: string, secret: string, dir?: string) {
  const store = objects(dir);
  const sign = (method: string, key: string, expires: number, type = '', length = '') =>
    createHmac('sha256', secret).update([method, key, expires, type, length].join('\n')).digest('hex');
  function url(method: 'PUT' | 'GET', key: string, file?: Upload) {
    const expires = Math.floor(Date.now() / 1000) + ttl;
    const u = new URL(s3Prefix + key.split('/').map(encodeURIComponent).join('/'), origin);
    u.searchParams.set('expires', String(expires));
    u.searchParams.set(
      'signature',
      sign(method, key, expires, file?.mime_type, file ? String(file.size_bytes) : ''),
    );
    return u.toString();
  }
  const storage: Storage = {
    async put(key, file) {
      return url('PUT', key, upload.parse({ filename: file.filename, mime_type: file.mime_type, size_bytes: file.size_bytes }));
    },
    async get(key) {
      return url('GET', key);
    },
    async delete(key) {
      const existed = store.get(key) !== undefined;
      store.delete(key);
      return existed ? 204 : 404;
    },
    async sha256(key) {
      const object = store.get(key);
      return object ? createHash('sha256').update(object.body).digest('hex') : null;
    },
    async verify(key, file) {
      const object = store.get(key);
      const actual_size = object ? object.body.byteLength : null;
      const actual_mime = object ? object.type : null;
      const reason = !object
        ? 'missing'
        : actual_size !== file.size_bytes
          ? 'size_mismatch'
          : mediaType(actual_mime) !== mediaType(file.mime_type)
            ? 'mime_mismatch'
            : 'ok';
      return {
        ok: reason === 'ok',
        reason,
        status: object ? 200 : 404,
        expected_size: file.size_bytes,
        actual_size,
        expected_mime: file.mime_type,
        actual_mime,
      } as const;
    },
  };

  /** Serves presigned PUT, GET and HEAD requests. Returns undefined for other paths. */
  async function handle(request: Request): Promise<Response | undefined> {
    const u = new URL(request.url);
    if (!u.pathname.startsWith(s3Prefix)) return;
    const key = u.pathname.slice(s3Prefix.length).split('/').map(decodeURIComponent).join('/');
    const expires = Number(u.searchParams.get('expires'));
    const given = u.searchParams.get('signature') ?? '';
    const method = request.method === 'HEAD' ? 'GET' : request.method;
    if (!['PUT', 'GET'].includes(method)) return new Response('Method not allowed', { status: 405 });
    const type = method === 'PUT' ? (request.headers.get('content-type') ?? '') : '';
    const length = method === 'PUT' ? (request.headers.get('content-length') ?? '') : '';
    const expected = sign(method, key, expires, type, length);
    if (
      !(expires * 1000 > Date.now()) ||
      given.length !== expected.length ||
      !timingSafeEqual(Buffer.from(given), Buffer.from(expected))
    )
      return new Response('SignatureDoesNotMatch or expired', { status: 403 });
    if (method === 'PUT') {
      const body = new Uint8Array(await request.arrayBuffer());
      if (String(body.byteLength) !== length)
        return new Response('Content-Length mismatch', { status: 400 });
      store.put(key, { body, type });
      return new Response(null, { status: 200 });
    }
    const object = store.get(key);
    if (!object) return new Response('NoSuchKey', { status: 404 });
    const headers = {
      'content-type': object.type,
      'content-length': String(object.body.byteLength),
      'cache-control': 'no-store',
    };
    return new Response(request.method === 'HEAD' ? null : new Blob([object.body as Uint8Array<ArrayBuffer>]), { headers });
  }
  return { storage, handle };
}
