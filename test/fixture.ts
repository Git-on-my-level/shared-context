import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import type { Env } from '../src/auth.ts';
import type { Database } from '../src/model.ts';
import { local } from './local.ts';
import { hex } from '../src/crypto.ts';
import { mediaType, type Storage } from '../src/s3.ts';

export const origin = 'https://hub.test';
export const file = { filename: 'bill.png', mime_type: 'image/png', size_bytes: 12 };
export const googleEmail = 'alice@example.test';
export async function json(r: Response, status = 200) {
  const text = await r.text();
  assert.equal(r.status, status, text);
  return JSON.parse(text);
}
export function fixture() {
  const { db, calls, sql } = local();
  return { ...appFixture(db), calls, sql };
}
export function appFixture(db: Database) {
  const objects = new Map<string, number>();
  // Optional real bytes per key, only needed by tests that check sha256.
  const contents = new Map<string, Uint8Array<ArrayBuffer>>();
  // Content-Type the store reports per key; defaults to what the upload declared.
  const mimes = new Map<string, string>();
  // Keys the Worker asked the store to delete, and the HTTP status the store answers with.
  const deleted: string[] = [];
  const deleteStatus = { value: 204 };
  const s3: Storage = {
    async delete(key) {
      deleted.push(key);
      objects.delete(key);
      return deleteStatus.value;
    },
    async get(key) {
      return 'https://storage.test/get/' + key;
    },
    async put(key) {
      return 'https://storage.test/put/' + key;
    },
    async sha256(key) {
      const body = contents.get(key);
      return body ? hex(new Uint8Array(await crypto.subtle.digest('SHA-256', body))) : null;
    },
    async verify(key, file) {
      const actual_size = objects.get(key) ?? null;
      const actual_mime = actual_size === null ? null : (mimes.get(key) ?? file.mime_type);
      const reason =
        actual_size === null
          ? 'missing'
          : actual_size !== file.size_bytes
            ? 'size_mismatch'
            : mediaType(actual_mime) !== mediaType(file.mime_type)
              ? 'mime_mismatch'
              : 'ok';
      return {
        ok: reason === 'ok',
        reason,
        status: actual_size === null ? 404 : 200,
        expected_size: file.size_bytes,
        actual_size,
        expected_mime: file.mime_type,
        actual_mime,
      } as const;
    },
  };
  // Some UI tests still assign ALLOWED_EMAILS. Nothing reads it.
  const env: Env & { ALLOWED_EMAILS?: string } = {
    APP_ORIGIN: origin,
    SESSION_SECRET: crypto.randomUUID(),
    GOOGLE_CLIENT_ID: 'test',
    GOOGLE_CLIENT_SECRET: 'test',
    S3_ENDPOINT: '',
    S3_BUCKET: '',
    S3_REGION: '',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
    ASSETS: {
      // Named files come from public/ as octet-stream (routes must set their own type); the SPA shell otherwise.
      fetch: async (request: Request) => {
        const file = new URL(request.url).pathname;
        const path = join(import.meta.dirname, '..', 'public', file);
        if (/^\/[\w.-]+$/.test(file) && existsSync(path))
          return new Response(readFileSync(path), { headers: { 'content-type': 'application/octet-stream' } });
        return new Response('placeholder', { headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
  };
  // Outbound webhook deliveries are recorded here and never reach the network. Tests swap reply
  // to simulate a slow, failing or throwing receiver.
  const deliveries: { url: string; headers: Record<string, string>; body: string }[] = [];
  const webhook = {
    reply: async (_url: string, _init: RequestInit): Promise<Response> => new Response(null, { status: 204 }),
  };
  const deliver = async (url: string, init: RequestInit) => {
    deliveries.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body: String(init.body) });
    return webhook.reply(url, init);
  };
  const stripe = {
    reply: async (_url: URL, _init?: RequestInit): Promise<Response> => {
      throw new Error('Unexpected Stripe request');
    },
  };
  const profile = { email: googleEmail, email_verified: true };
  const app = createApp(
    () => db,
    () => s3,
    async (url, init) => {
      if (String(url).startsWith('https://api.stripe.com/')) return stripe.reply(new URL(String(url)), init);
      if (url === 'https://oauth2.googleapis.com/token')
        return Response.json({ access_token: 'mock' });
      assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
      return Response.json(profile);
    },
    deliver,
  );
  const request = async (path: string, init: RequestInit = {}) => {
    const pending: Promise<unknown>[] = [];
    const response = await app.request(origin + path, init, env, {
      waitUntil: task => pending.push(task),
      passThroughOnException() {},
      props: {},
    });
    await Promise.all(pending);
    return response;
  };
  async function login(email = googleEmail, status = 302) {
    profile.email = email;
    const start = await request('/auth/google');
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    const callback = await request('/auth/google/callback?code=test&state=' + state, {
      headers: { cookie: start.headers.get('set-cookie')!.split(';')[0] },
    });
    assert.equal(callback.status, status);
    if (status !== 302) return '';
    const session = callback.headers.getSetCookie().find((v) => v.startsWith('__Host-sc='))!;
    assert.match(session, /HttpOnly/);
    assert.match(session, /Secure/);
    return session.split(';')[0];
  }
  function api(cookie: string) {
    return async (path: string, method = 'GET', data?: unknown, status = 200) =>
      json(
        await request('/api' + path, {
          method,
          headers: { cookie, origin, 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        }),
        status,
      );
  }
  function rpc(
    token: string,
    method: string,
    params: unknown = {},
    id: number | string | undefined = 1,
    headers?: Record<string, string>,
  ) {
    return request('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
  }
  const call = async (token: string, name: string, args: unknown = {}, status = 200, headers?: Record<string, string>) => {
    const response = await json(
      await rpc(token, 'tools/call', { name, arguments: args }, 1, headers),
      status === 401 ? 401 : 200,
    );
    if (status === 401) return response;
    assert.ok(response.result, JSON.stringify(response));
    const { isError, structuredContent, content } = response.result;
    assert.equal(isError, status !== 200, JSON.stringify(structuredContent));
    if (isError) assert.equal(structuredContent.status, status);
    // discover answers with a compact text index (unless format json); everything else repeats the JSON.
    if (name === 'discover' && !isError && !(args as { format?: string }).format) {
      assert.equal(typeof content[0].text, 'string');
      assert.match(content[0].text, /^discover \((summary|full)\)/);
    } else assert.deepEqual(JSON.parse(content[0].text), structuredContent);
    return structuredContent;
  };
  return { request, login, api, rpc, call, db, s3, objects, contents, mimes, deleted, deleteStatus, profile, env, deliveries, webhook, stripe };
}
export function setup() {
  return setupAgent(fixture());
}
export async function setupAgent<T extends ReturnType<typeof appFixture>>(f: T) {
  const cookie = await f.login();
  const a = f.api(cookie);
  const { circle } = await a('/circles', 'POST', { name: 'Family', slug: 'family', template: 'starter' }, 201);
  const user = (await a('/me')).user;
  const token = await a(
    '/tokens',
    'POST',
    { label: 'Agent', scopes: ['read', 'write'], allowed_circle_ids: [circle.id] },
    201,
  );
  const run = (name: string, args: unknown = {}, status = 200) =>
    f.call(token.token, name, args, status);
  const commit = (sql: string, message = 'Change data', status = 200) =>
    run('commit', { sql, message }, status);
  return { ...f, cookie, a, circle, user, token, run, commit };
}
