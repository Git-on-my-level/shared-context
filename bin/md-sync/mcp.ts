export class McpError extends Error {
  readonly details: { status?: number; code?: string; sqlstate?: string; reason?: string };

  constructor(message: string, details: McpError['details'] = {}) {
    super(message);
    this.details = details;
  }
}

export type Transport = {
  call<T>(name: 'commit' | 'query' | 'files', args: Record<string, unknown>): Promise<T>;
  fetch: typeof fetch;
};

export function streamableHttp(url: string, credential: string, send = fetch): Transport {
  const endpoint = new URL(url);
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw Error('Expected an HTTP(S) MCP origin or endpoint');
  }
  const path = endpoint.pathname.replace(/\/+$/, '');
  endpoint.pathname = path.endsWith('/mcp') ? path : path + '/mcp';
  const token = credential.trim();
  if (!token) throw Error('Set SHARED_CONTEXT_TOKEN for MCP access');
  let id = 0;
  let session: string | null = null;
  let protocol = '2025-11-25';

  async function rpc(method: string, params?: Record<string, unknown>, notification = false) {
    const requestId = notification ? undefined : ++id;
    const response = await send(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token,
        'MCP-Protocol-Version': protocol,
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new McpError('MCP HTTP ' + response.status, { status: response.status });
    }
    session = response.headers.get('mcp-session-id') ?? session;
    if (notification) {
      await response.body?.cancel();
      return;
    }
    const result = response.headers.get('content-type')?.includes('text/event-stream')
      ? await eventReply(response, requestId!) : await response.json();
    if (result?.id !== requestId) throw Error('MCP reply ID did not match the request');
    if (result.error) throw new McpError(result.error.message);
    return result.result;
  }

  let initialized: Promise<void> | undefined;
  async function initialize() {
    const reply = await rpc('initialize', {
      protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'sc-md-sync', version: '1.0.0' },
    });
    if (typeof reply?.protocolVersion !== 'string') throw Error('Missing MCP protocol version');
    protocol = reply.protocolVersion;
    await rpc('notifications/initialized', undefined, true);
  }

  return {
    fetch: send,
    async call<T>(name: 'commit' | 'query' | 'files', args: Record<string, unknown>) {
      await (initialized ??= initialize());
      const reply = await rpc('tools/call', { name, arguments: args });
      const value = reply?.structuredContent ?? JSON.parse(reply?.content?.[0]?.text ?? 'null');
      if (reply?.isError) throw new McpError(value?.error ?? 'MCP tool failed', value);
      if (value === null) throw Error('Missing result from MCP tool ' + name);
      return value as T;
    },
  };
}

async function eventReply(response: Response, id: number) {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw Error('Missing MCP event stream');
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        const message = JSON.parse(data);
        if (message.id === id) return message;
      }
    }
    throw Error('MCP event stream closed without a reply');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
