import { bytes, hash, hex, hmac } from './crypto.ts';
import { z } from 'zod';

export interface StorageConfig {
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_BUCKET: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
}
export const upload = z.strictObject({
  filename: z.string().trim().min(1).max(180),
  mime_type: z
    .string()
    .regex(
      /^(image\/(jpeg|png|gif|webp|heic|heif)|application\/(pdf|json|octet-stream)|text\/(plain|csv|markdown)|audio\/(mpeg|mp4|wav)|video\/mp4)$/,
    ),
  size_bytes: z
    .int()
    .min(1)
    .max(25 * 1024 * 1024),
});
export type Upload = z.infer<typeof upload>;
export interface Storage {
  put(key: string, file: Upload): Promise<string>;
  get(key: string): Promise<string>;
  verify(key: string, file: Upload): Promise<boolean>;
}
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

export function storage(config: StorageConfig, clock = () => new Date(), send = fetch): Storage {
  async function sign(method: 'GET' | 'PUT' | 'HEAD', key: string, file?: Upload) {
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
    async verify(key, file) {
      // Workers reject redirect:'error' without a compat flag. 'manual' leaves a 3xx unfollowed, and r.ok is false for it.
      const r = await send(await sign('HEAD', key), { method: 'HEAD', redirect: 'manual' });
      return (
        r.ok &&
        r.headers.get('content-length') === String(file.size_bytes) &&
        r.headers.get('content-type') === file.mime_type
      );
    },
  };
}
