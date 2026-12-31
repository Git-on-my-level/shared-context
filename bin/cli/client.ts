// MCP client for the ctx CLI, on top of the token and transport code in ../sc-mcp.mjs.
import { isWrite, createSender, MAX_ERROR_BYTES, MAX_RESPONSE_BYTES, readBoundedText, readEvents, VERSION } from '../sc-mcp.mjs';

type Json = Record<string, unknown>;
export type TokenSource = { value?: string; file?: string; source: string };

/** The hub answered with an error: an HTTP status, a JSON-RPC error or a failed tool result. */
export class McpError extends Error {
  readonly details: { status?: number; code?: string; sqlstate?: string; reason?: string; rpc?: number; head?: number | string; retryable?: boolean; [key: string]: unknown };

  constructor(message: string, details: McpError['details'] = {}) {
    super(message);
    this.details = details;
  }
}

/** No usable answer arrived. */
export class TransportError extends Error {
  readonly timeout: boolean;
  /** True when the request cannot have reached the hub. */
  readonly unsent: boolean;

  constructor(message: string, { timeout = false, unsent = false } = {}) {
    super(message);
    this.timeout = timeout;
    this.unsent = unsent;
  }
}

export type Transport = {
  call<T>(name: string, args: Json): Promise<T>;
  fetch: typeof fetch;
};

export { isWrite };

function serialize(method: string, id: number | undefined, params?: Json) {
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  if (Buffer.byteLength(body) > 1_048_576)
    throw new McpError('Request exceeds 1 MiB including JSON encoding. Split the batch or upload large data as a file.', { rpc: -32602 });
  return body;
}

export function preflight(name: string, args: Json, checkBody = true) {
  const length = (sql: unknown) => typeof sql === 'string' ? sql.length : 0;
  const batch = Array.isArray(args.statements) ? args.statements.reduce((n, item) => n + length(item?.sql), 0) : 0;
  if (Math.max(length(args.sql), length(args.seed_sql), length(args.select_sql), batch) > 250_000)
    throw new McpError('SQL exceeds 250,000 characters. Shorten the SQL or split the batch.', { rpc: -32602 });
  if (checkBody) serialize('tools/call', 1, { name, arguments: args });
}

const unsentCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function transportError(error: unknown, url: string, timeoutMs: number, redact: (text: string) => string) {
  if (error instanceof McpError || error instanceof TransportError) return error;
  const { name, message, cause } = (error && typeof error === 'object' ? error : {}) as Error & { cause?: { code?: string; message?: string } };
  if (name === 'TimeoutError' || name === 'AbortError')
    return new TransportError('No answer from ' + url + ' within ' + timeoutMs / 1000 + 's', { timeout: true });
  return new TransportError('Could not reach ' + url + ': ' + redact(cause?.code || cause?.message || message || String(error)),
    { unsent: unsentCodes.has(cause?.code ?? '') });
}

export function createClient({ url, source, fetchImpl = fetch, timeoutMs = 60_000, onServerBuild }: {
  url: string; source: TokenSource; fetchImpl?: typeof fetch; timeoutMs?: number; onServerBuild?: (builds: Record<string, string>) => void;
}) {
  const sender = createSender({ url, source, fetchImpl, client: 'ctx', onServerBuild });
  let id = 0;
  let protocol = '2025-11-25';
  // Set once a write was applied, or once its outcome is unknown.
  let wrote = false;

  async function rpc(method: string, params?: Json, notification = false) {
    const requestId = notification ? undefined : ++id;
    try {
      const response: Response = await sender.send(serialize(method, requestId, params), {
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'MCP-Protocol-Version': protocol },
      });
      if (!response.ok) {
        const body = parse(await readBoundedText(response, MAX_ERROR_BYTES).catch(() => ''));
        const rawText = typeof body?.error === 'string' ? body.error : body?.error?.message;
        const text = typeof rawText === 'string' ? sender.redactPayload(rawText) : undefined;
        const code = typeof body?.code === 'string' ? sender.redactPayload(body.code) : undefined;
        throw new McpError('Hub returned HTTP ' + response.status + (text ? ': ' + text : ''), {
          status: response.status, ...(code ? { code } : {}),
        });
      }
      if (notification) return void await response.body?.cancel().catch(() => {});
      const reply = await answer(response, requestId!);
      if (reply.error)
        throw new McpError(sender.redactPayload(String(reply.error.message ?? 'MCP error')), {
          ...(typeof reply.error.code === 'number' ? { rpc: reply.error.code } : {}),
        });
      return reply.result;
    } catch (error) {
      throw transportError(error, url, timeoutMs, sender.redactPayload);
    }
  }

  let initialized: Promise<void> | undefined;
  async function initialize() {
    const reply = await rpc('initialize', {
      protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'ctx', version: VERSION },
    });
    if (typeof reply?.protocolVersion !== 'string') throw new TransportError(url + ' did not answer as an MCP server');
    protocol = reply.protocolVersion;
    await rpc('notifications/initialized', undefined, true);
  }

  return {
    fetch: fetchImpl,
    get wrote() { return wrote; },
    redact: sender.redactPayload,
    redactExact: sender.redactExact,
    async call<T>(name: string, args: Json) {
      preflight(name, args, !initialized);
      await (initialized ??= initialize().catch((error) => { initialized = undefined; throw error; }));
      const write = isWrite(name, args);
      let reply;
      try {
        reply = await rpc('tools/call', { name, arguments: args });
      } catch (error) {
        const unknown = error instanceof TransportError ? !error.unsent
          : (error as McpError).details.status! >= 500 || (error as McpError).details.rpc === -32603;
        wrote ||= write && unknown;
        throw error;
      }
      const text = reply?.content?.[0]?.text;
      const value = reply?.structuredContent ?? parse(text) ?? text;
      if (reply?.isError) {
        const details = value && typeof value === 'object' && !Array.isArray(value)
          ? (sender.redactValue(value) as McpError['details'])
          : {};
        const message = typeof details.error === 'string' && details.error
          ? details.error
          : typeof value === 'string' && value
            ? sender.redactPayload(value)
            : 'MCP tool failed';
        // The hub committed the deletion and any unregister audit before contacting S3.
        if (details.code === 'storage_delete_pending') wrote = true;
        throw new McpError(sender.redactPayload(message), details);
      }
      wrote ||= write;
      if (value === undefined) throw Error('Missing result from MCP tool ' + name);
      return value as T;
    },
  };
}
export type Client = ReturnType<typeof createClient>;

function parse(text: unknown) {
  try {
    return JSON.parse(String(text)) ?? undefined;
  } catch {
    return undefined;
  }
}

async function answer(response: Response, id: number) {
  const bad = () => { throw new TransportError('The hub sent a reply that is not JSON'); };
  if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    if (response.body)
      for await (const message of readEvents(response.body, bad)) if (message?.id === id) return message;
    throw new TransportError('The hub closed the event stream without a reply');
  }
  const message = parse(await readBoundedText(response, MAX_RESPONSE_BYTES)) ?? bad();
  if (message.id !== id) throw new TransportError('The hub’s reply ID did not match the request');
  return message;
}
