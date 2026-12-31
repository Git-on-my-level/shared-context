import { bytes, hash, hex, hmac } from './crypto.ts';
import { MAX_UPLOAD_BYTES } from './plans.ts';
import * as z from 'zod';

export interface StorageConfig {
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_BUCKET: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
}
export const upload = z.strictObject({
  filename: z.string().trim().min(1).max(180).refine((value) => !value.includes('\0'), 'Filename cannot contain NUL bytes'),
  mime_type: z
    .string()
    .regex(
      /^(image\/(jpeg|png|gif|webp|heic|heif)|application\/(pdf|json|octet-stream)|text\/(plain|csv|markdown)|audio\/(mpeg|mp4|wav)|video\/mp4)$/,
    ),
  size_bytes: z
    .int()
    .min(1)
    .max(MAX_UPLOAD_BYTES),
});
export type Upload = z.infer<typeof upload>;
export interface Storage {
  put(key: string, file: Upload): Promise<string>;
  get(key: string): Promise<string>;
  /** Deletes the object and returns the store's HTTP status. 200, 204 and 404 all mean it is gone. */
  delete(key: string): Promise<number>;
  verify(key: string, file: Upload): Promise<Verification>;
  /** SHA-256 (lowercase hex) of the stored object, or null when it cannot be read. Only call for small objects. */
  sha256(key: string): Promise<string | null>;
}
// What a HEAD on the stored object showed, so a failed finalize can say exactly what differed.
type Verification = {
  ok: boolean;
  reason: 'ok' | 'missing' | 'denied' | 'storage_error' | 'redirect' | 'size_mismatch' | 'mime_mismatch';
  status: number;
  expected_size: number;
  actual_size: number | null;
  expected_mime: string;
  actual_mime: string | null;
};
// Object stores may append parameters (text/csv; charset=utf-8) or change case; compare the media type only.
export const mediaType = (value: string | null) => value?.split(';')[0].trim().toLowerCase() ?? null;
export const fileKey = (circle: string, id: string, name: string) =>
  'circles/' +
  circle +
  '/' +
  id +
  '/' +
  (name
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 150) || 'file');
const encode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
export const ttl = 300;
// Largest file the Worker hashes in memory when finalizing.
export const HASH_MAX_BYTES = 10 * 1024 * 1024;
// A DELETE on an object that is already gone is still a clean delete.
export const gone = (status: number) => status === 200 || status === 204 || status === 404;

export function storage(config: StorageConfig, clock = () => new Date(), send = fetch): Storage {
  async function sign(method: 'GET' | 'PUT' | 'DELETE', key: string, file?: Upload) {
    const url = new URL(config.S3_ENDPOINT);
    if (
      url.protocol !== 'https:' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      !config.S3_BUCKET ||
      !config.S3_SECRET_ACCESS_KEY ||
      !config.S3_ACCESS_KEY_ID ||
      !config.S3_REGION
    )
      throw Error('Invalid storage configuration');
    const path = [config.S3_BUCKET, ...key.split('/')];
    if (path.some((p) => !p || p === '.' || p === '..')) throw Error('Invalid path');
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + path.map(encode).join('/');
    const date = clock()
      .toISOString()
      .replace(/[-:]|\.\d{3}/g, '');
    const parts = [date.slice(0, 8), config.S3_REGION, 's3', 'aws4_request'];
    const scope = parts.join('/');
    const headers: Record<string, string> = { host: url.host };
    if (file) {
      headers['content-length'] = String(file.size_bytes);
      headers['content-type'] = file.mime_type;
    }
    const names = Object.keys(headers).sort();
    const signed = names.join(';');
    const query = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': config.S3_ACCESS_KEY_ID + '/' + scope,
      'X-Amz-Date': date,
      'X-Amz-Expires': String(ttl),
      'X-Amz-SignedHeaders': signed,
    };
    const params = Object.entries(query)
      .map(([k, v]) => encode(k) + '=' + encode(v))
      .sort()
      .join('&');
    const canonical = [
      method,
      url.pathname,
      params,
      names.map((n) => n + ':' + headers[n] + '\n').join(''),
      signed,
      'UNSIGNED-PAYLOAD',
    ].join('\n');
    const value = ['AWS4-HMAC-SHA256', date, scope, await hash(canonical)].join('\n');
    let signingKey = bytes('AWS4' + config.S3_SECRET_ACCESS_KEY);
    for (const part of parts) signingKey = await hmac(signingKey, part);
    return (
      url.origin + url.pathname + '?' + params + '&X-Amz-Signature=' + hex(await hmac(signingKey, value))
    );
  }
  return {
    put: (key, file) =>
      sign(
        'PUT',
        key,
        upload.parse({
          filename: file.filename,
          mime_type: file.mime_type,
          size_bytes: file.size_bytes,
        }),
      ),
    get: (key) => sign('GET', key),
    async delete(key) {
      const r = await send(await sign('DELETE', key), { method: 'DELETE', redirect: 'manual' });
      void r.body?.cancel().catch(() => undefined);
      return r.status;
    },
    async sha256(key) {
      try {
        const r = await send(await sign('GET', key), { method: 'GET', redirect: 'manual' });
        if (!r.ok) {
          void r.body?.cancel().catch(() => undefined);
          return null;
        }
        const declared = r.headers.get('content-length');
        if (declared !== null && /^\d+$/.test(declared) && Number(declared) > HASH_MAX_BYTES) {
          void r.body?.cancel().catch(() => undefined);
          return null;
        }
        let data: Uint8Array<ArrayBuffer>;
        if (!r.body) {
          const buf = await r.arrayBuffer();
          if (buf.byteLength > HASH_MAX_BYTES) return null;
          data = new Uint8Array(buf);
        } else {
          const reader = r.body.getReader();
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
              if (total > HASH_MAX_BYTES) return null;
              chunks.push(value);
            }
          } finally {
            if (!finished) void reader.cancel().catch(() => undefined);
            else reader.releaseLock();
          }
          data = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            data.set(chunk, offset);
            offset += chunk.byteLength;
          }
        }
        return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
      } catch {
        return null;
      }
    },
    async verify(key, file) {
      // Workers reject redirect:'error' without a compat flag. 'manual' leaves a 3xx unfollowed, and r.ok is false for it.
      // A one-byte ranged GET instead of HEAD: Cloudflare turns a HEAD for cacheable static extensions (.csv, .pdf,
      // .bin, .xlsx...) into a GET towards the origin, which the HEAD-signed URL rejects with 403, while a GET-signed
      // URL is correct whichever way the request is forwarded. Content-Range carries the object's total size.
      const r = await send(await sign('GET', key), {
        method: 'GET',
        redirect: 'manual',
        headers: { range: 'bytes=0-0' },
      });
      void r.body?.cancel().catch(() => undefined);
      const length = r.status === 206 ? (r.headers.get('content-range')?.match(/^bytes \d+-\d+\/(\d+)$/)?.[1] ?? null) : r.headers.get('content-length');
      // On an error the headers describe the error body, not the object.
      const actual_size = r.ok && length !== null && /^\d+$/.test(length) ? Number(length) : null;
      const actual_mime = r.ok ? r.headers.get('content-type') : null;
      const reason: Verification['reason'] = r.status >= 300 && r.status < 400
        ? 'redirect'
        : r.status === 404
          ? 'missing'
          : r.status === 401 || r.status === 403
            ? 'denied'
            : !r.ok
              ? 'storage_error'
          : actual_size !== file.size_bytes
            ? 'size_mismatch'
            : mediaType(actual_mime) !== mediaType(file.mime_type)
              ? 'mime_mismatch'
              : 'ok';
      return {
        ok: reason === 'ok',
        reason,
        status: r.status,
        expected_size: file.size_bytes,
        actual_size,
        expected_mime: file.mime_type,
        actual_mime,
      };
    },
  };
}
