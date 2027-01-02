#!/usr/bin/env node
// ctx: CLI for a Shared Context hub. Zero dependencies, Node 18+. Built from bin/cli by `npm run build:cli`.

// bin/cli/ctx.ts
import { readFileSync as readFileSync2, readdirSync as readdirSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename5, join as join4 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// bin/sc-mcp.mjs
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
var VERSION = "1.1.0";
var DEFAULT_URL = "https://ctx.scalingforever.com/mcp";
function buildId() {
  try {
    return createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex").slice(0, 12);
  } catch {
    return "unknown";
  }
}
function machineName() {
  let name = "";
  try {
    name = process.env.SHARED_CONTEXT_HOST || hostname();
  } catch {
  }
  return name.split(".")[0].replace(/[^\x20-\x7e]/g, "").trim().slice(0, 60);
}
function normalizeUrl(input2) {
  let url;
  try {
    url = new URL(String(input2).trim());
  } catch {
  }
  if (url?.username || url?.password)
    throw new Error("Invalid MCP URL: credentials in the URL are not allowed. Pass tokens via --token-file, --workspace or SHARED_CONTEXT_TOKEN.");
  if (url?.protocol !== "http:" && url?.protocol !== "https:")
    throw new Error("Invalid MCP URL: must be http:// or https:// without credentials (for example, https://hub.example/mcp).");
  url.hash = "";
  url.search = "";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/mcp") ? path : path + "/mcp";
  return url.toString();
}
function resolveToken(args, env, home = homedir()) {
  const file = (p, source) => ({ file: p.startsWith("~/") ? join(home, p.slice(2)) : p, source });
  const workspace = (handle, source) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(handle) || handle.includes(".."))
      throw new Error("Invalid workspace handle: " + handle);
    return { ...file(join(home, ".config", "shared-context", handle + ".token"), source), handle, home };
  };
  if (args.tokenFile) return file(args.tokenFile, "--token-file");
  if (args.workspace) return workspace(args.workspace, "--workspace");
  if (env.SHARED_CONTEXT_TOKEN_FILE) return file(env.SHARED_CONTEXT_TOKEN_FILE, "SHARED_CONTEXT_TOKEN_FILE");
  const envToken = env.SHARED_CONTEXT_TOKEN?.trim();
  if (envToken || env.SHARED_CONTEXT_TOKEN !== void 0 && !env.SHARED_CONTEXT_WORKSPACE)
    return { value: envToken, source: "SHARED_CONTEXT_TOKEN" };
  if (env.SHARED_CONTEXT_WORKSPACE) return workspace(env.SHARED_CONTEXT_WORKSPACE, "SHARED_CONTEXT_WORKSPACE");
  return file(join(home, ".config", "shared-context", "token"), "default home token file");
}
function whyNoToken(source) {
  const file = source.file;
  if (!existsSync(file)) {
    const fallback = source.handle && join(source.home, ".config", "shared-context", "token");
    const note = fallback && existsSync(fallback) ? " " + fallback + " exists, but --workspace " + source.handle + " only reads " + file + " (it never falls back to another token)." : "";
    return "No token file at " + file + "." + note + " Ask your human for a setup prompt, or pass --token-file.";
  }
  try {
    if (!statSync(file).isFile()) return file + " is not a file. Pass --token-file with a token file.";
    readFileSync(file, "utf8");
  } catch {
    return "Cannot read " + file + " (permissions?). Check that this user can read it.";
  }
  return file + " is empty. Ask your human for a setup prompt, or pass --token-file.";
}
function readTokenFile(path) {
  try {
    const token = readFileSync(path, "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}
var BridgeError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};
function createSender({
  url,
  source,
  fetchImpl = fetch,
  client: client2 = "sc-mcp",
  onServerBuild = (
    /** @type {((builds: Record<string, string>) => void) | undefined} */
    void 0
  )
}) {
  let token = null;
  const secrets = /* @__PURE__ */ new Set();
  let sessionId = null;
  const remember = (value) => {
    if (typeof value === "string" && value) secrets.add(value);
  };
  const loadToken = () => {
    const next = source.file ? readTokenFile(source.file) : source.value ?? null;
    if (!next)
      throw new BridgeError(
        -32001,
        source.file ? "No token found. " + whyNoToken(source) : "SHARED_CONTEXT_TOKEN is set but empty."
      );
    if (!isTokenWellFormed(next))
      throw new BridgeError(
        -32001,
        "The token from " + source.source + " is malformed. Store one token on one line."
      );
    token = next;
    remember(next);
  };
  const machine = machineName();
  const post = (body, { headers, ...init } = {}) => fetchImpl(url, {
    redirect: "error",
    ...init,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer " + token,
      "User-Agent": client2 + "/" + VERSION,
      // Lets the human's Agents list show which machine holds this token (display only).
      ...machine ? { "X-Agent-Host": machine } : {},
      ...sessionId ? { "Mcp-Session-Id": sessionId } : {},
      ...headers
    },
    body
  });
  async function send(body, init) {
    if (!token) loadToken();
    let response = await post(body, init);
    if (response.status === 401 && source.file) {
      const before = token;
      const reloaded = readTokenFile(source.file);
      if (reloaded && reloaded !== before && isTokenWellFormed(reloaded)) {
        token = reloaded;
        remember(reloaded);
        await response.body?.cancel().catch(() => {
        });
        response = await post(body, init);
      }
    }
    sessionId = response.headers.get("mcp-session-id") || sessionId;
    if (response.status === 404) sessionId = null;
    if (response.ok && onServerBuild) {
      const builds = parseServerCliBuild(response.headers.get("x-shared-context-cli-build"));
      try {
        onServerBuild(builds);
      } catch {
      }
    }
    return response;
  }
  const redactPayload = (text) => redactSecrets(text, ...secrets);
  const redactValue = (v) => typeof v === "string" ? redactPayload(v) : Array.isArray(v) ? v.map(redactValue) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, val]) => [redactPayload(k), redactValue(val)])) : v;
  return {
    send,
    loadToken,
    redact: (text) => redactForMessage(text, ...secrets),
    redactPayload,
    redactExact: (text) => redactExactSecrets(text, ...secrets),
    redactValue
  };
}
var MAX_ERROR_BYTES = 1024 * 1024;
var MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
async function readBoundedText(response, maxBytes) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) {
      const err = new Error("Response exceeded " + maxBytes + " bytes");
      err.code = "RESPONSE_TOO_LARGE";
      throw err;
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let finished = false;
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        const err = new Error("Response exceeded " + maxBytes + " bytes");
        err.code = "RESPONSE_TOO_LARGE";
        throw err;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    if (!finished) await reader.cancel().catch(() => {
    });
    else reader.releaseLock();
  }
}
function findSseSeparator(buf, limit) {
  let pos = 0;
  while (pos < buf.length) {
    const i = buf.indexOf(10, pos);
    if (i === -1) return null;
    const start = i > 0 && buf[i - 1] === 13 ? i - 1 : i;
    if (start > limit) return null;
    if (i + 1 < buf.length && buf[i + 1] === 10) return { start, end: i + 2 };
    if (i + 2 < buf.length && buf[i + 1] === 13 && buf[i + 2] === 10) return { start, end: i + 3 };
    pos = i + 1;
  }
  return null;
}
async function* readEvents(body, onBadEvent, maxBufferBytes = MAX_RESPONSE_BYTES) {
  const tooLarge = () => {
    const err = new Error("Event stream message exceeded " + maxBufferBytes + " bytes");
    err.code = "RESPONSE_TOO_LARGE";
    return err;
  };
  const parse3 = (block) => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data.trim()) return [];
    try {
      return [JSON.parse(data)];
    } catch {
      onBadEvent();
      return [];
    }
  };
  const reader = body.getReader();
  let buf = Buffer.alloc(0);
  let finished = false;
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let sep;
      while (sep = findSseSeparator(buf, maxBufferBytes)) {
        const block = buf.subarray(0, sep.start).toString("utf8");
        buf = buf.subarray(sep.end);
        yield* parse3(block);
      }
      if (buf.length > maxBufferBytes) throw tooLarge();
    }
    if (buf.length > maxBufferBytes) throw tooLarge();
    if (buf.length) {
      const tail = buf.toString("utf8");
      if (tail.trim()) yield* parse3(tail);
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {
    });
    else reader.releaseLock();
  }
}
var isHeaderValue = (value) => typeof value === "string" && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);
function modernHeaders(message) {
  if (!message || Array.isArray(message) || typeof message !== "object") return void 0;
  const meta = message.params && typeof message.params === "object" ? message.params._meta : null;
  const version = meta && typeof meta === "object" ? meta["io.modelcontextprotocol/protocolVersion"] : void 0;
  if (!isHeaderValue(version)) return void 0;
  const headers = { "MCP-Protocol-Version": version };
  if (isHeaderValue(message.method)) headers["Mcp-Method"] = message.method;
  if (isHeaderValue(message.params?.name)) headers["Mcp-Name"] = message.params.name;
  return headers;
}
var readTools = /* @__PURE__ */ new Set(["discover", "query", "search", "changes"]);
var readActions = {
  history: /* @__PURE__ */ new Set(["log", "diff", "blame", "trash"]),
  proposals: /* @__PURE__ */ new Set(["list"]),
  files: /* @__PURE__ */ new Set(["versions", "get_download_url"]),
  projections: /* @__PURE__ */ new Set(["list"]),
  webhooks: /* @__PURE__ */ new Set(["list"]),
  admin: /* @__PURE__ */ new Set(["list_tokens"])
};
var isWrite = (tool, args) => !readTools.has(tool) && !(tool === "commit" && args.dry_run === true) && !(Object.hasOwn(readActions, tool) && readActions[tool].has(String(args.action)));
var defaultRpcTimeoutMs = 6e4;
function rpcTimeoutMs(message, budget = defaultRpcTimeoutMs) {
  for (const rpc of Array.isArray(message) ? message : [message]) {
    if (rpc?.method !== "tools/call" || !["wait", "export"].includes(rpc.params?.name)) continue;
    const args = rpc.params.arguments;
    const requested = [args?.timeout_ms, args?.timeout_seconds * 1e3].filter(Number.isFinite);
    budget = Math.max(budget, 12e4, Math.min(2147483647, Math.ceil(Math.max(0, ...requested)) + 1e4));
  }
  return budget;
}
function createBridge({ url, sender, write: write3, log, timeoutMs: timeoutMs2 }) {
  let gate = Promise.resolve();
  const inflight = /* @__PURE__ */ new Set();
  const idsOf = (message) => (Array.isArray(message) ? message : [message]).filter((m) => m && typeof m === "object" && m.method && m.id !== void 0 && m.id !== null).map((m) => m.id);
  const fail = (ids, code, message) => {
    for (const id of ids) write3({ jsonrpc: "2.0", id, error: { code, message } });
  };
  const emit = (payload, answered) => {
    for (const m of Array.isArray(payload) ? payload : [payload]) {
      if (m && typeof m === "object" && m.id !== void 0 && !m.method) answered.add(m.id);
      write3(m);
    }
  };
  function interrupted(message, answered, reason, code = -32e3) {
    for (const rpc of Array.isArray(message) ? message : [message]) {
      if (!rpc?.method || rpc.id == null || answered.has(rpc.id)) continue;
      const write4 = rpc.method === "tools/call" && isWrite(rpc.params?.name, rpc.params?.arguments ?? {});
      const hint = write4 ? " Write outcome unknown. Check history or file status before retrying." : "";
      fail([rpc.id], code, reason + hint);
    }
  }
  async function forward(message, ids, answered) {
    const headers = modernHeaders(message);
    const init = {
      ...headers ? { headers } : {},
      signal: AbortSignal.timeout(rpcTimeoutMs(message, timeoutMs2))
    };
    const response = await sender.send(JSON.stringify(message), init);
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {
      });
      return;
    }
    const type = (response.headers.get("content-type") || "").toLowerCase();
    if (!response.ok) {
      const text = await readBoundedText(response, MAX_ERROR_BYTES).catch(() => "");
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
      }
      const rpc = (m) => m && typeof m === "object" && m.jsonrpc === "2.0" && (m.error || m.result !== void 0) && (m.id === void 0 || m.id === null || typeof m.id === "string" || typeof m.id === "number");
      const redactRpcMessage = (m) => Object.fromEntries(
        Object.entries(m).map(([k, val]) => {
          if (k === "jsonrpc") return [k, val];
          if (k === "id") return [k, typeof val === "string" ? sender.redactExact(val) : val];
          return [sender.redactPayload(k), sender.redactValue(val)];
        })
      );
      if (payload && (Array.isArray(payload) ? payload.length > 0 && payload.every(rpc) : rpc(payload)))
        return emit(Array.isArray(payload) ? payload.map(redactRpcMessage) : redactRpcMessage(payload), /* @__PURE__ */ new Set());
      const hint = response.status === 401 ? " (token rejected; ask your human for a fresh setup prompt)" : "";
      const code = typeof payload?.code === "string" ? " [" + sender.redact(payload.code) + "]" : "";
      const detail = payload && typeof payload.error === "string" ? ": " + sender.redact(payload.error) + code : "";
      log("HTTP " + response.status + " from " + url + detail);
      const reason = "Hub returned HTTP " + response.status + detail + hint;
      return response.status >= 500 ? interrupted(message, answered, reason) : fail(ids, -32e3, reason);
    }
    if (type.includes("text/event-stream")) {
      if (response.body)
        for await (const payload of readEvents(response.body, () => log("ignored a non-JSON event from the server")))
          emit(payload, answered);
    } else {
      const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
      if (text.trim()) emit(JSON.parse(text), answered);
    }
    interrupted(message, answered, "Hub closed the response without answering");
  }
  function handle(line) {
    if (!line.trim()) return Promise.resolve();
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log("ignored malformed JSON on stdin");
      write3({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return Promise.resolve();
    }
    if (message === null || typeof message !== "object") {
      write3({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return Promise.resolve();
    }
    const ids = idsOf(message);
    const first = Array.isArray(message) ? message[0] : message;
    const waitFor = gate;
    const run2 = (async () => {
      await waitFor.catch(() => {
      });
      const answered = /* @__PURE__ */ new Set();
      try {
        await forward(message, ids, answered);
      } catch (error) {
        const reason = error instanceof BridgeError ? error.message : "Could not reach " + url + ": " + sender.redact(error?.cause?.code || error?.message || String(error));
        log(reason);
        interrupted(message, answered, reason, error instanceof BridgeError ? error.code : -32e3);
      }
    })();
    if (first && (first.method === "initialize" || first.method === "server/discover")) gate = run2;
    inflight.add(run2);
    run2.finally(() => inflight.delete(run2));
    return run2;
  }
  return { handle, idle: async () => {
    while (inflight.size) await Promise.allSettled([...inflight]);
  } };
}
function describePermissions(path) {
  if (platform() === "win32") return { mode: null, world_readable: false, group_readable: false, safe: true };
  try {
    const mode = statSync(path).mode & 511;
    const worldReadable = (mode & 4) !== 0;
    const groupReadable = (mode & 32) !== 0;
    return { mode, world_readable: worldReadable, group_readable: groupReadable, safe: !worldReadable && !groupReadable };
  } catch {
    return { mode: null, world_readable: false, group_readable: false, safe: false };
  }
}
function isTokenWellFormed(token) {
  return typeof token === "string" && token.length > 0 && token.length <= 4096 && !/[^\x21-\x7e]/.test(token);
}
function redactExactSecrets(text, ...secrets) {
  let out = typeof text === "string" ? text : String(text ?? "");
  const list = [...new Set(secrets.filter((s) => typeof s === "string" && s))].sort((a, b) => b.length - a.length);
  if (list.length) {
    const pattern = new RegExp(list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
    out = out.replace(pattern, "[redacted]");
  }
  out = out.replace(/(?<![A-Za-z0-9])scb?_(?=[\w-]{0,80}[a-z])(?=[\w-]{0,80}[A-Z])[\w-]{43}(?![A-Za-z0-9])/g, "[redacted]");
  return out;
}
function redactSecrets(text, ...secrets) {
  let out = redactExactSecrets(text, ...secrets);
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  out = out.replace(/\bscb?_[\w-]+/g, "[redacted]");
  return out;
}
function redactForMessage(text, ...secrets) {
  return redactSecrets(text, ...secrets).slice(0, 160);
}
async function verifyToken(url, token, {
  fetchImpl = fetch,
  client: client2 = "sc-mcp",
  timeoutMs: timeoutMs2 = 8e3,
  onServerBuild = (
    /** @type {((builds: Record<string, string>) => void) | undefined} */
    void 0
  )
} = {}) {
  if (!isTokenWellFormed(token)) {
    return { ok: false, status: null, code: "invalid_token_format", error: "invalid_token_format" };
  }
  const origin = new URL(url);
  origin.pathname = origin.pathname.replace(/\/mcp\/?$/, "") + "/api/me";
  origin.search = "";
  origin.hash = "";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs2);
  try {
    const response = await fetchImpl(origin.toString(), {
      method: "GET",
      redirect: "error",
      headers: { Authorization: "Bearer " + token, Accept: "application/json", "User-Agent": client2 + "/" + VERSION },
      signal: controller.signal
    });
    let text = "";
    try {
      text = await readBoundedText(response, MAX_ERROR_BYTES);
    } catch (readError) {
      if (readError?.code === "RESPONSE_TOO_LARGE") {
        return { ok: false, status: response.status, code: "invalid_response", error: "response_too_large" };
      }
      return {
        ok: false,
        status: response.status,
        code: "network_error",
        error: redactForMessage(readError?.cause?.code || readError?.message || "network_error", token)
      };
    }
    if (!response.ok) {
      let code = null;
      let bodyError = null;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.code === "string") code = redactForMessage(parsed.code, token);
          if (typeof parsed.error === "string") bodyError = redactForMessage(parsed.error, token);
        }
      } catch {
      }
      return { ok: false, status: response.status, code, ...bodyError ? { error: bodyError } : {} };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, status: response.status, code: "invalid_response", error: "invalid_response" };
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, status: response.status, code: "invalid_response", error: "invalid_response" };
    }
    const hasCirclesArray = Array.isArray(data.circles);
    const tokenObject = data.token !== null && typeof data.token === "object" && !Array.isArray(data.token) ? data.token : null;
    const userObject = data.user !== null && typeof data.user === "object" && !Array.isArray(data.user) ? data.user : null;
    const hasValidTokenId = tokenObject && typeof tokenObject.id === "string" && tokenObject.id.trim().length > 0;
    const hasValidUserId = userObject && typeof userObject.id === "string" && userObject.id.trim().length > 0;
    const validBearerMe = hasValidTokenId && (data.circles === void 0 || hasCirclesArray);
    const validSessionMe = hasValidUserId && hasCirclesArray;
    if (!(validBearerMe || validSessionMe)) {
      return { ok: false, status: response.status, code: "invalid_response", error: "invalid_response" };
    }
    if (onServerBuild) {
      const builds = parseServerCliBuild(response.headers.get("x-shared-context-cli-build"));
      try {
        onServerBuild(builds);
      } catch {
      }
    }
    const circleCount = hasCirclesArray ? data.circles.length : null;
    return {
      ok: true,
      status: response.status,
      token_label: typeof tokenObject?.label === "string" ? redactForMessage(tokenObject.label, token) : null,
      token_scopes: Array.isArray(tokenObject?.scopes) ? tokenObject.scopes.filter((s) => typeof s === "string").map((s) => redactForMessage(s, token)) : null,
      token_workspace_id: typeof tokenObject?.workspace_id === "string" ? redactForMessage(tokenObject.workspace_id, token) : null,
      allowed_circles: Array.isArray(tokenObject?.allowed_circle_ids) ? tokenObject.allowed_circle_ids.length : null,
      accessible_circles: circleCount
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      code: "network_error",
      error: redactForMessage(error?.cause?.code || error?.message || "network_error", token)
    };
  } finally {
    clearTimeout(timeout);
  }
}
var UPDATE_POLICIES = /* @__PURE__ */ new Set(["auto", "notify", "off"]);
var VALID_BUILD_RE = /^[a-f0-9]{12}$/;
var VALID_SHA256_RE = /^[a-f0-9]{64}$/;
var SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
var AUTO_UPDATE_COOLDOWN_MS = 10 * 60 * 1e3;
var UPDATE_LOCK_STALE_MS = 5 * 60 * 1e3;
var MAX_MANIFEST_BYTES = 256 * 1024;
var MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
function parseServerCliBuild(header) {
  const out = {};
  if (typeof header !== "string" || !header.trim()) return out;
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if ((key === "ctx" || key === "sc-mcp") && VALID_BUILD_RE.test(val)) out[key] = val;
  }
  return out;
}
function validUpdatePolicy(value) {
  return typeof value === "string" && UPDATE_POLICIES.has(value);
}
function updateConfigDir({ configDir, home = homedir() } = {}) {
  return configDir || join(home, ".config", "shared-context");
}
function atomicWriteJson(filePath, data, mode = 384) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 448 });
  const tmp = join(dir, "." + basename(filePath) + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp");
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  try {
    chmodSync(tmp, mode);
  } catch {
  }
  renameSync(tmp, filePath);
}
function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function readUpdatePolicy({ configDir, home = homedir(), env = process.env } = {}) {
  const envVal = (env.SHARED_CONTEXT_AUTO_UPDATE || env.SHARED_CONTEXT_UPDATE_POLICY || "").trim().toLowerCase();
  if (validUpdatePolicy(envVal)) return { policy: envVal, source: "env" };
  const dir = updateConfigDir({ configDir, home });
  const saved = readJsonFile(join(dir, "update-policy.json"));
  if (validUpdatePolicy(saved?.policy)) return { policy: saved.policy, source: "file" };
  return { policy: "auto", source: "default" };
}
function writeUpdatePolicy(policy, { configDir, home = homedir() } = {}) {
  if (!validUpdatePolicy(policy)) throw new Error("Invalid update policy: expected auto, notify, or off");
  const dir = updateConfigDir({ configDir, home });
  atomicWriteJson(join(dir, "update-policy.json"), {
    policy,
    updated_at: (/* @__PURE__ */ new Date()).toISOString()
  });
  return { policy, source: "file", path: join(dir, "update-policy.json") };
}
function readUpdateState(tool, { configDir, home = homedir() } = {}) {
  const dir = updateConfigDir({ configDir, home });
  return readJsonFile(join(dir, "update-" + tool + "-state.json")) || {};
}
function writeUpdateState(tool, state, { configDir, home = homedir() } = {}) {
  const dir = updateConfigDir({ configDir, home });
  atomicWriteJson(join(dir, "update-" + tool + "-state.json"), state);
}
function isInsideSourceCheckout(filePath) {
  let current = dirname(filePath);
  for (let depth = 0; depth < 8; depth++) {
    const pkgPath = join(current, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = readJsonFile(pkgPath);
      if (pkg?.name === "shared-context") return true;
    }
    if (existsSync(join(current, ".git")) && (existsSync(join(current, "bin", "sc-mcp.mjs")) || existsSync(join(current, "public", "ctx.mjs")))) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}
function inspectInstall(scriptPath = fileURLToPath(import.meta.url)) {
  let realPath = scriptPath;
  try {
    realPath = realpathSync(scriptPath);
  } catch {
    return { path: scriptPath, realPath: null, build: "unknown", sha256: null, managed: false, unmanagedReason: "path_unavailable" };
  }
  let sha2562 = null;
  try {
    sha2562 = createHash("sha256").update(readFileSync(realPath)).digest("hex");
  } catch {
    return { path: scriptPath, realPath, build: "unknown", sha256: null, managed: false, unmanagedReason: "unreadable" };
  }
  const build = sha2562.slice(0, 12);
  if (/(?:^|[\\/])hostctl(?:[\\/]config-source|-config)(?:[\\/]|$)/.test(realPath)) {
    return { path: scriptPath, realPath, build, sha256: sha2562, managed: false, unmanagedReason: "hostctl_managed" };
  }
  if (!realPath.endsWith(".mjs")) {
    return { path: scriptPath, realPath, build, sha256: sha2562, managed: false, unmanagedReason: "unsupported_install_layout" };
  }
  if (isInsideSourceCheckout(realPath)) {
    return { path: scriptPath, realPath, build, sha256: sha2562, managed: false, unmanagedReason: "repo_checkout" };
  }
  try {
    accessSync(realPath, fsConstants.W_OK);
    accessSync(dirname(realPath), fsConstants.W_OK);
  } catch {
    return { path: scriptPath, realPath, build, sha256: sha2562, managed: false, unmanagedReason: "not_writable" };
  }
  return { path: scriptPath, realPath, build, sha256: sha2562, managed: true, unmanagedReason: null };
}
function hubOriginFromUrl(url) {
  const parsed = new URL(normalizeUrl(url));
  parsed.pathname = parsed.pathname.replace(/\/mcp\/?$/, "");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function acquireUpdateLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 448 });
  const tryOpen = () => {
    const fd = openSync(lockPath, "wx", 384);
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: (/* @__PURE__ */ new Date()).toISOString() }) + "\n");
    } finally {
      closeSync(fd);
    }
    return () => {
      try {
        unlinkSync(lockPath);
      } catch {
      }
    };
  };
  try {
    return tryOpen();
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    let stale = false;
    try {
      const stat = statSync(lockPath);
      const data = readJsonFile(lockPath);
      if (Date.now() - stat.mtimeMs > UPDATE_LOCK_STALE_MS) stale = true;
      else if (data?.pid && !isPidAlive(Number(data.pid))) stale = true;
    } catch {
      stale = true;
    }
    if (!stale) return null;
    try {
      unlinkSync(lockPath);
    } catch {
    }
    try {
      return tryOpen();
    } catch (retryError) {
      if (retryError?.code === "EEXIST") return null;
      throw retryError;
    }
  }
}
async function fetchCliManifest(hubOrigin, tool, { fetchImpl = fetch, timeoutMs: timeoutMs2 = 1e4, cacheBust = "" } = {}) {
  const manifestUrl = hubOrigin + "/.well-known/mcp.json" + (cacheBust ? "?b=" + encodeURIComponent(cacheBust) : "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs2);
  try {
    const response = await fetchImpl(manifestUrl, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json", "Cache-Control": "no-cache", "User-Agent": tool + "/" + VERSION },
      signal: controller.signal
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {
      });
      throw Object.assign(new Error("Manifest request failed with HTTP " + response.status), { stage: "manifest_http" });
    }
    const text = await readBoundedText(response, MAX_MANIFEST_BYTES);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw Object.assign(new Error("Hub manifest is not valid JSON"), { stage: "manifest_parse" });
    }
    const entry = tool === "ctx" ? data?.cli : data?.stdio_bridge;
    if (!entry || typeof entry !== "object") {
      throw Object.assign(new Error("Hub manifest is missing " + tool + " metadata"), { stage: "manifest_schema" });
    }
    if (typeof entry.url !== "string" || typeof entry.sha256 !== "string" || !VALID_SHA256_RE.test(entry.sha256)) {
      throw Object.assign(new Error("Hub manifest lacks a valid SHA-256 digest for " + tool), { stage: "manifest_schema" });
    }
    const expectedPath = tool === "ctx" ? "/ctx.mjs" : "/sc-mcp.mjs";
    let downloadUrl;
    try {
      downloadUrl = new URL(entry.url);
    } catch {
      throw Object.assign(new Error("Invalid download URL in manifest"), { stage: "manifest_origin" });
    }
    const expectedOrigin = new URL(hubOrigin).origin;
    if (downloadUrl.origin !== expectedOrigin || downloadUrl.pathname !== expectedPath) {
      throw Object.assign(new Error("Refusing cross-origin or unexpected download URL: " + entry.url), { stage: "manifest_origin" });
    }
    const build = typeof entry.build === "string" && VALID_BUILD_RE.test(entry.build) ? entry.build : entry.sha256.slice(0, 12);
    if (build !== entry.sha256.slice(0, 12)) {
      throw Object.assign(new Error("Manifest build ID does not match SHA-256 digest"), { stage: "manifest_schema" });
    }
    return {
      url: downloadUrl.toString(),
      version: typeof entry.version === "string" ? entry.version : null,
      build,
      sha256: entry.sha256
    };
  } finally {
    clearTimeout(timer);
  }
}
function probeCandidate(candidatePath, tool) {
  const res = spawnSync(process.execPath, [candidatePath, "--version"], {
    encoding: "utf8",
    timeout: 5e3,
    env: { ...process.env, SHARED_CONTEXT_AUTO_UPDATE: "off", SHARED_CONTEXT_UPDATE_CHILD: "1" }
  });
  if (res.error || res.status !== 0) {
    return { ok: false, reason: res.error?.message || "exit " + res.status };
  }
  const out = (res.stdout || "").trim();
  if (tool === "sc-mcp") {
    if (!SEMVER_RE.test(out)) return { ok: false, reason: "unexpected version output" };
    return { ok: true, version: out };
  }
  try {
    const parsed = JSON.parse(out);
    if (typeof parsed?.version === "string" && SEMVER_RE.test(parsed.version) && typeof parsed?.build === "string") {
      return { ok: true, version: parsed.version, build: parsed.build };
    }
  } catch {
  }
  return { ok: false, reason: "unexpected version output" };
}
function getUpdateStatus({
  tool = "sc-mcp",
  scriptPath = fileURLToPath(import.meta.url),
  configDir = (
    /** @type {string | undefined} */
    void 0
  ),
  home = homedir(),
  env = process.env
} = {}) {
  const install = inspectInstall(scriptPath);
  const { policy, source: policy_source } = readUpdatePolicy({ configDir, home, env });
  const state = readUpdateState(tool, { configDir, home });
  return {
    tool,
    version: VERSION,
    build: install.build,
    sha256: install.sha256,
    install_path: install.realPath ?? install.path,
    managed: install.managed,
    ...install.unmanagedReason ? { unmanaged_reason: install.unmanagedReason } : {},
    policy,
    policy_source,
    state
  };
}
async function runUpdateNow({
  tool = "sc-mcp",
  url = (
    /** @type {string | undefined} */
    void 0
  ),
  scriptPath = fileURLToPath(import.meta.url),
  configDir = (
    /** @type {string | undefined} */
    void 0
  ),
  home = homedir(),
  env = process.env,
  check = false,
  scheduled = false,
  serverTrigger = false,
  expectedBuild = (
    /** @type {string | undefined} */
    void 0
  ),
  fetchImpl = fetch
} = {}) {
  const hubOrigin = hubOriginFromUrl(url || env.SHARED_CONTEXT_URL || DEFAULT_URL);
  const install = inspectInstall(scriptPath);
  const { policy, source: policy_source } = readUpdatePolicy({ configDir, home, env });
  const todayUtc = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const prevState = readUpdateState(tool, { configDir, home });
  const cacheBust = expectedBuild && VALID_BUILD_RE.test(expectedBuild) ? expectedBuild : "";
  if (check) {
    const manifest = await fetchCliManifest(hubOrigin, tool, { fetchImpl, cacheBust });
    return {
      tool,
      checked: true,
      url: hubOrigin,
      current_version: VERSION,
      current_build: install.build,
      latest_version: manifest.version,
      latest_build: manifest.build,
      update_available: install.sha256 !== manifest.sha256,
      managed: install.managed,
      ...install.unmanagedReason ? { unmanaged_reason: install.unmanagedReason } : {},
      policy,
      policy_source
    };
  }
  if (scheduled && (policy === "off" || serverTrigger && policy !== "auto")) {
    return { tool, updated: false, skipped: true, reason: "policy_" + policy, policy };
  }
  if (!install.managed || !install.realPath) {
    if (scheduled) return { tool, updated: false, skipped: true, reason: install.unmanagedReason || "unmanaged" };
    throw Object.assign(
      new Error("Cannot update " + tool + " in place (" + (install.unmanagedReason || "unmanaged") + ": " + (install.realPath ?? install.path) + ")"),
      { stage: "install_check", code: install.unmanagedReason || "unmanaged" }
    );
  }
  const lockPath = join(updateConfigDir({ configDir, home }), "update-" + tool + ".lock");
  const releaseLock = acquireUpdateLock(lockPath);
  if (!releaseLock) {
    return { tool, updated: false, skipped: true, reason: "update_in_progress" };
  }
  const baseState = {
    ...prevState,
    checked_on: todayUtc,
    ...scheduled ? {
      last_automatic_attempt_at: nowIso,
      last_automatic_trigger: serverTrigger ? "server_build" : "daily"
    } : {}
  };
  let tmpPath = null;
  let backupPath = null;
  try {
    const manifest = await fetchCliManifest(hubOrigin, tool, { fetchImpl, cacheBust });
    if (install.sha256 === manifest.sha256) {
      const nextState2 = {
        ...baseState,
        latest_build: manifest.build,
        latest_version: manifest.version,
        failure_stage: null,
        failure_reason: null,
        rollback: "not_needed",
        ...scheduled ? { last_automatic_result: "already_current" } : {}
      };
      writeUpdateState(tool, nextState2, { configDir, home });
      return {
        tool,
        updated: false,
        already_current: true,
        build: install.build,
        version: manifest.version || VERSION
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15e3);
    let bodyText;
    try {
      const downloadUrl = new URL(manifest.url);
      downloadUrl.searchParams.set("b", manifest.build);
      const response = await fetchImpl(downloadUrl.toString(), {
        method: "GET",
        redirect: "error",
        headers: { Accept: "text/javascript, */*", "Cache-Control": "no-cache", "User-Agent": tool + "/" + VERSION },
        signal: controller.signal
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {
        });
        throw Object.assign(new Error("Download failed with HTTP " + response.status), { stage: "download_http" });
      }
      bodyText = await readBoundedText(response, MAX_SCRIPT_BYTES);
    } finally {
      clearTimeout(timer);
    }
    const downloadedSha = createHash("sha256").update(bodyText, "utf8").digest("hex");
    if (downloadedSha !== manifest.sha256) {
      throw Object.assign(
        new Error("Downloaded SHA-256 mismatch (expected " + manifest.sha256.slice(0, 12) + ", got " + downloadedSha.slice(0, 12) + ")"),
        { stage: "verify_sha256" }
      );
    }
    const targetDir = dirname(install.realPath);
    const nonce = process.pid + "-" + randomBytes(4).toString("hex");
    tmpPath = join(targetDir, ".sc-update-" + tool + "-" + nonce + ".mjs");
    writeFileSync(tmpPath, bodyText, { mode: 493 });
    try {
      chmodSync(tmpPath, 493);
    } catch {
    }
    const preProbe = probeCandidate(tmpPath, tool);
    if (!preProbe.ok) {
      throw Object.assign(new Error("Candidate binary failed --version probe: " + preProbe.reason), { stage: "probe" });
    }
    backupPath = join(targetDir, ".sc-rollback-" + tool + "-" + nonce + ".mjs");
    copyFileSync(install.realPath, backupPath);
    try {
      chmodSync(backupPath, 493);
    } catch {
    }
    renameSync(tmpPath, install.realPath);
    tmpPath = null;
    const postProbe = probeCandidate(install.realPath, tool);
    if (!postProbe.ok) {
      renameSync(backupPath, install.realPath);
      backupPath = null;
      throw Object.assign(new Error("Post-swap probe failed and was rolled back: " + postProbe.reason), {
        stage: "post_swap_probe",
        rollback: "restored"
      });
    }
    try {
      unlinkSync(backupPath);
    } catch {
    }
    backupPath = null;
    const nextState = {
      ...baseState,
      latest_build: manifest.build,
      latest_version: manifest.version || preProbe.version,
      installed_build: manifest.build,
      installed_at: nowIso,
      failure_stage: null,
      failure_reason: null,
      rollback: "not_needed",
      ...scheduled ? { last_automatic_result: "updated" } : {}
    };
    writeUpdateState(tool, nextState, { configDir, home });
    return {
      tool,
      updated: true,
      previous_build: install.build,
      build: manifest.build,
      version: manifest.version || preProbe.version,
      install_path: install.realPath
    };
  } catch (error) {
    if (tmpPath) {
      try {
        unlinkSync(tmpPath);
      } catch {
      }
    }
    if (backupPath) {
      try {
        unlinkSync(backupPath);
      } catch {
      }
    }
    const stage = error?.stage || "unknown";
    const reason = String(error?.message || error).slice(0, 200);
    const rollback = error?.rollback || "not_needed";
    try {
      writeUpdateState(tool, {
        ...baseState,
        failure_stage: stage,
        failure_reason: reason,
        rollback,
        ...scheduled ? { last_automatic_result: "failed" } : {}
      }, { configDir, home });
    } catch {
    }
    if (scheduled) {
      return { tool, updated: false, failed: true, failure_stage: stage, failure_reason: reason, rollback };
    }
    throw error;
  } finally {
    releaseLock();
  }
}
function maybeScheduleAutoUpdate({
  tool = "sc-mcp",
  url = (
    /** @type {string | undefined} */
    void 0
  ),
  serverBuilds = (
    /** @type {Record<string, string>} */
    {}
  ),
  scriptPath = fileURLToPath(import.meta.url),
  configDir = (
    /** @type {string | undefined} */
    void 0
  ),
  home = homedir(),
  env = process.env,
  stderr = process.stderr
} = {}) {
  if (env.SHARED_CONTEXT_UPDATE_CHILD === "1") return { scheduled: false, reason: "child_process" };
  const ci = String(env.CI || "").trim().toLowerCase();
  if (ci && ci !== "0" && ci !== "false") return { scheduled: false, reason: "ci" };
  const { policy } = readUpdatePolicy({ configDir, home, env });
  if (policy === "off") return { scheduled: false, reason: "policy_off" };
  const install = inspectInstall(scriptPath);
  if (!install.managed || !install.realPath) {
    return { scheduled: false, reason: install.unmanagedReason || "unmanaged" };
  }
  let hubOrigin;
  try {
    hubOrigin = hubOriginFromUrl(url || env.SHARED_CONTEXT_URL || DEFAULT_URL);
  } catch {
    return { scheduled: false, reason: "invalid_url" };
  }
  const state = readUpdateState(tool, { configDir, home });
  const todayUtc = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  const advertised = typeof serverBuilds?.[tool] === "string" && VALID_BUILD_RE.test(serverBuilds[tool]) ? serverBuilds[tool] : null;
  const serverMismatch = !!advertised && advertised !== install.build;
  if (policy === "notify") {
    if (serverMismatch && stderr?.isTTY && (state.notified_build !== advertised || state.notified_on !== todayUtc)) {
      try {
        stderr.write("Note: newer " + tool + " build " + advertised + " is available (running " + install.build + "). Run `" + tool + " update now` to upgrade.\n");
        writeUpdateState(tool, { ...state, server_build: advertised, notified_build: advertised, notified_on: todayUtc }, { configDir, home });
      } catch {
      }
      return { scheduled: false, notified: true, reason: "policy_notify" };
    }
    return { scheduled: false, reason: "policy_notify" };
  }
  let trigger = null;
  if (serverMismatch) {
    const lastAt = state.last_automatic_attempt_at ? Date.parse(state.last_automatic_attempt_at) : 0;
    const sameBuildRecent = state.server_build === advertised && Number.isFinite(lastAt) && Date.now() - lastAt < AUTO_UPDATE_COOLDOWN_MS;
    if (!sameBuildRecent) trigger = "server_build";
  } else if (!advertised && state.checked_on !== todayUtc) {
    const lastAt = state.last_automatic_attempt_at ? Date.parse(state.last_automatic_attempt_at) : 0;
    if (!Number.isFinite(lastAt) || Date.now() - lastAt >= AUTO_UPDATE_COOLDOWN_MS) trigger = "daily";
  }
  if (!trigger) return { scheduled: false, reason: "up_to_date" };
  try {
    writeUpdateState(tool, {
      ...state,
      ...advertised ? { server_build: advertised } : {},
      last_automatic_attempt_at: (/* @__PURE__ */ new Date()).toISOString(),
      last_automatic_trigger: trigger
    }, { configDir, home });
  } catch {
  }
  const workerArgs = [
    install.realPath,
    "update",
    "now",
    "--scheduled",
    ...trigger === "server_build" ? ["--server-trigger", ...advertised ? ["--expected-build", advertised] : []] : [],
    "--url",
    hubOrigin
  ];
  if (tool === "sc-mcp" && configDir) workerArgs.push("--config-dir", configDir);
  try {
    const child = spawn(process.execPath, workerArgs, {
      detached: true,
      stdio: "ignore",
      env: { ...env, SHARED_CONTEXT_UPDATE_CHILD: "1" }
    });
    child.unref();
    return { scheduled: true, trigger };
  } catch {
    return { scheduled: false, reason: "spawn_failed" };
  }
}
async function runBridge({ url, source, log, timeoutMs: timeoutMs2 = defaultRpcTimeoutMs, tool = "sc-mcp", scriptPath = fileURLToPath(import.meta.url) }) {
  log("Token source: " + source.source);
  let updateChecked = false;
  const sender = createSender({
    url,
    source,
    client: tool,
    onServerBuild: (serverBuilds) => {
      if (updateChecked) return;
      updateChecked = true;
      maybeScheduleAutoUpdate({ tool, url, serverBuilds, scriptPath });
    }
  });
  const bridge = createBridge({ url, sender, log, timeoutMs: timeoutMs2, write: (m) => process.stdout.write(JSON.stringify(m) + "\n") });
  let received = false;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    received ||= !!line.trim();
    void bridge.handle(line);
  }
  await bridge.idle();
  if (received) return 0;
  try {
    sender.loadToken();
    return 0;
  } catch (error) {
    log(error.message);
    return 3;
  }
}
if (false) await main();

// bin/md-sync/migration.ts
import { randomUUID } from "node:crypto";
import { lstat as lstat2, mkdir, mkdtemp, readdir as readdir2, rename, rm, writeFile } from "node:fs/promises";
import { basename as basename4, dirname as dirname3, join as join3, resolve as resolve2 } from "node:path";
import { isDeepStrictEqual } from "node:util";

// bin/cli/client.ts
var McpError = class extends Error {
  details;
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
};
var TransportError = class extends Error {
  timeout;
  /** True when the request cannot have reached the hub. */
  unsent;
  constructor(message, { timeout = false, unsent = false } = {}) {
    super(message);
    this.timeout = timeout;
    this.unsent = unsent;
  }
};
function serialize(method, id, params) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  if (Buffer.byteLength(body) > 1048576)
    throw new McpError("Request exceeds 1 MiB including JSON encoding. Split the batch or upload large data as a file.", { rpc: -32602 });
  return body;
}
function preflight(name, args, checkBody = true) {
  const length = (sql) => typeof sql === "string" ? sql.length : 0;
  const batch = Array.isArray(args.statements) ? args.statements.reduce((n, item) => n + length(item?.sql), 0) : 0;
  if (Math.max(length(args.sql), length(args.seed_sql), length(args.select_sql), batch) > 25e4)
    throw new McpError("SQL exceeds 250,000 characters. Shorten the SQL or split the batch.", { rpc: -32602 });
  if (checkBody) serialize("tools/call", 1, { name, arguments: args });
}
var unsentCodes = /* @__PURE__ */ new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
function transportError(error, url, timeoutMs2, redact) {
  if (error instanceof McpError || error instanceof TransportError) return error;
  const { name, message, cause } = error && typeof error === "object" ? error : {};
  if (name === "TimeoutError" || name === "AbortError")
    return new TransportError("No answer from " + url + " within " + timeoutMs2 / 1e3 + "s", { timeout: true });
  return new TransportError(
    "Could not reach " + url + ": " + redact(cause?.code || cause?.message || message || String(error)),
    { unsent: unsentCodes.has(cause?.code ?? "") }
  );
}
function createClient({ url, source, fetchImpl = fetch, timeoutMs: timeoutMs2 = 6e4, onServerBuild }) {
  const sender = createSender({ url, source, fetchImpl, client: "ctx", onServerBuild });
  let id = 0;
  let protocol = "2025-11-25";
  let wrote = false;
  async function rpc(method, params, notification = false) {
    const requestId = notification ? void 0 : ++id;
    try {
      const response = await sender.send(serialize(method, requestId, params), {
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs2),
        headers: { "MCP-Protocol-Version": protocol }
      });
      if (!response.ok) {
        const body = parse(await readBoundedText(response, MAX_ERROR_BYTES).catch(() => ""));
        const rawText = typeof body?.error === "string" ? body.error : body?.error?.message;
        const text = typeof rawText === "string" ? sender.redactPayload(rawText) : void 0;
        const code = typeof body?.code === "string" ? sender.redactPayload(body.code) : void 0;
        throw new McpError("Hub returned HTTP " + response.status + (text ? ": " + text : ""), {
          status: response.status,
          ...code ? { code } : {}
        });
      }
      if (notification) return void await response.body?.cancel().catch(() => {
      });
      const reply = await answer(response, requestId);
      if (reply.error)
        throw new McpError(sender.redactPayload(String(reply.error.message ?? "MCP error")), {
          ...typeof reply.error.code === "number" ? { rpc: reply.error.code } : {}
        });
      return reply.result;
    } catch (error) {
      throw transportError(error, url, timeoutMs2, sender.redactPayload);
    }
  }
  let initialized;
  async function initialize() {
    const reply = await rpc("initialize", {
      protocolVersion: protocol,
      capabilities: {},
      clientInfo: { name: "ctx", version: VERSION }
    });
    if (typeof reply?.protocolVersion !== "string") throw new TransportError(url + " did not answer as an MCP server");
    protocol = reply.protocolVersion;
    await rpc("notifications/initialized", void 0, true);
  }
  return {
    fetch: fetchImpl,
    get wrote() {
      return wrote;
    },
    redact: sender.redactPayload,
    redactExact: sender.redactExact,
    async call(name, args) {
      preflight(name, args, !initialized);
      await (initialized ??= initialize().catch((error) => {
        initialized = void 0;
        throw error;
      }));
      const write3 = isWrite(name, args);
      let reply;
      try {
        reply = await rpc("tools/call", { name, arguments: args });
      } catch (error) {
        const unknown = error instanceof TransportError ? !error.unsent : error.details.status >= 500 || error.details.rpc === -32603;
        wrote ||= write3 && unknown;
        throw error;
      }
      const text = reply?.content?.[0]?.text;
      const value = reply?.structuredContent ?? parse(text) ?? text;
      if (reply?.isError) {
        const details = value && typeof value === "object" && !Array.isArray(value) ? sender.redactValue(value) : {};
        const message = typeof details.error === "string" && details.error ? details.error : typeof value === "string" && value ? sender.redactPayload(value) : "MCP tool failed";
        if (details.code === "storage_delete_pending") wrote = true;
        throw new McpError(sender.redactPayload(message), details);
      }
      wrote ||= write3;
      if (value === void 0) throw Error("Missing result from MCP tool " + name);
      return value;
    }
  };
}
function parse(text) {
  try {
    return JSON.parse(String(text)) ?? void 0;
  } catch {
    return void 0;
  }
}
async function answer(response, id) {
  const bad = () => {
    throw new TransportError("The hub sent a reply that is not JSON");
  };
  if (response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    if (response.body) {
      for await (const message2 of readEvents(response.body, bad)) if (message2?.id === id) return message2;
    }
    throw new TransportError("The hub closed the event stream without a reply");
  }
  const message = parse(await readBoundedText(response, MAX_RESPONSE_BYTES)) ?? bad();
  if (message.id !== id) throw new TransportError("The hub\u2019s reply ID did not match the request");
  return message;
}

// bin/md-sync/store.ts
import { basename as basename3 } from "node:path";

// src/plans.ts
var MAX_UPLOAD_BYTES = 262144e3;
var plans = {
  free: {
    id: "free",
    name: "Free",
    monthly_price_usd: 0,
    monthly_ops_limit: 1e5,
    storage_limit_bytes: 104857600,
    max_upload_bytes: 10485760
  },
  pro: {
    id: "pro",
    name: "Pro",
    monthly_price_usd: 20,
    monthly_ops_limit: 2e6,
    storage_limit_bytes: 2147483648,
    max_upload_bytes: 52428800,
    stripe_lookup_key: "ctx_pro_monthly"
  },
  scale: {
    id: "scale",
    name: "Scale",
    monthly_price_usd: 50,
    monthly_ops_limit: 5e6,
    storage_limit_bytes: 10737418240,
    max_upload_bytes: 104857600,
    stripe_lookup_key: "ctx_scale_monthly"
  },
  swarm: {
    id: "swarm",
    name: "Swarm",
    monthly_price_usd: 200,
    monthly_ops_limit: 2e7,
    storage_limit_bytes: 21474836480,
    max_upload_bytes: MAX_UPLOAD_BYTES,
    stripe_lookup_key: "ctx_swarm_monthly"
  }
};
var PAID_PLANS = [plans.pro, plans.scale, plans.swarm];

// bin/md-sync/vault.ts
import { createHash as createHash2 } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename as basename2, dirname as dirname2, extname, isAbsolute, join as join2, posix, resolve } from "node:path";
var sha256 = (bytes) => createHash2("sha256").update(bytes).digest("hex");
var MAX_ATTACHMENT_BYTES = MAX_UPLOAD_BYTES;
function safeRelative(path) {
  return !isAbsolute(path) && !path.includes("\\") && !path.includes("\0") && !/^[a-z]:/i.test(path) && path.split("/").every((part) => part && part !== "." && part !== "..");
}
function markdown(bytes) {
  const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
  const frontmatter = text.match(/^---[ \t]*\r?\n[\s\S]*?^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m)?.[0];
  const front = frontmatter && text.startsWith(frontmatter) ? frontmatter : "";
  const links = [];
  let fence;
  let inline;
  let comment = false;
  for (const line of text.slice(front.length).split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = void 0;
      continue;
    }
    if (!inline && !comment && marker) {
      fence = marker[1];
      continue;
    }
    const tokens = /\\.|<!--|-->|\x60+|!?\[\[([^\]\r\n]+)\]\]|!?\[([^\]\r\n]*)\]\(\s*(?:<([^>]+)>|([^\s()]+))(?:(?:[ \t]+)["'][^"']*["'])?\s*\)/g;
    for (const [raw, wikiText, label, angle, dest] of line.matchAll(tokens)) {
      const wiki = wikiText?.replace(/\\\|/g, "|");
      if (!inline && raw === "<!--") comment = true;
      if (raw === "-->") comment = false;
      if (comment) continue;
      if (raw.startsWith("`")) {
        if (!inline) inline = raw;
        else if (inline === raw) inline = void 0;
        continue;
      }
      if (inline || wiki === void 0 && label === void 0) continue;
      const pipe = wiki?.indexOf("|") ?? -1;
      const destination = wiki === void 0 ? angle ?? dest : pipe < 0 ? wiki : wiki.slice(0, pipe);
      const [path, ...fragment] = destination.split("#");
      if (wiki === void 0 && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path) && !/^(?:file:|[a-z]:)/i.test(path)) continue;
      let target = path.trim();
      if (wiki === void 0) {
        try {
          target = decodeURIComponent(target);
        } catch {
        }
      }
      links.push({
        raw,
        target,
        heading: fragment.length ? fragment.join("#").trim() : null,
        alias: wiki === void 0 ? label : pipe < 0 ? null : wiki.slice(pipe + 1).trim(),
        embed: raw.startsWith("!"),
        wiki: wiki !== void 0
      });
    }
  }
  return { frontmatter: front || null, links };
}
function localPath(base, target) {
  const normalized = posix.normalize(posix.join(base, target));
  return safeRelative(normalized) ? normalized : null;
}
var VaultRootError = class extends Error {
};
async function vaultRoot(input2) {
  const absolute = resolve(input2);
  try {
    const stat = await lstat(absolute);
    if (!stat.isDirectory()) {
      if (stat.isSymbolicLink()) throw new VaultRootError("Vault root must be a real directory");
      throw new VaultRootError("Vault root not found: " + input2);
    }
    return await realpath(absolute);
  } catch (error) {
    const { code } = error;
    if (code === "ENOENT" || code === "ENOTDIR") throw new VaultRootError("Vault root not found: " + input2);
    throw error;
  }
}
var fold = (value) => value.normalize("NFC").toLowerCase().normalize("NFC");
var noteName = (path) => basename2(path).replace(/\.md$/i, "");
async function scanVault(input2) {
  const root = await vaultRoot(input2);
  const files = [];
  const excluded = [];
  const denied = /* @__PURE__ */ new Map();
  const reject = (path, state, reason) => {
    denied.set(path, state);
    excluded.push({ source_path: path, state, reason });
  };
  async function withEntry(parent, name, display, directory, use) {
    const path = join2(parent, name);
    if (process.platform !== "linux" && await realpath(path) !== join2(root, display)) throw Error("Path changed");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) | (directory ? constants.O_DIRECTORY ?? 0 : 0));
    try {
      const stat = await handle.stat();
      if (directory ? !stat.isDirectory() : !stat.isFile()) throw Error("File type changed");
      if (process.platform !== "win32" && (!(stat.mode & 292) || directory && !(stat.mode & 73))) throw Error("Permission denied");
      const anchored = process.platform === "linux" ? "/proc/self/fd/" + handle.fd : path;
      return await use(anchored, () => handle.readFile());
    } finally {
      await handle.close();
    }
  }
  async function walk(access, prefix) {
    for (const name of (await readdir(access)).sort()) {
      const path = prefix ? prefix + "/" + name : name;
      try {
        const stat = await lstat(join2(access, name));
        if (!safeRelative(path) || stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) {
          reject(path, "out_of_scope", "Symlink, special file, or unsupported path");
        } else if (stat.isDirectory()) {
          if (name.startsWith(".") || name === "node_modules") reject(path, "out_of_scope", "tool_directory");
          else await withEntry(access, name, path, true, (dir) => walk(dir, path));
        } else {
          const bytes = await withEntry(access, name, path, false, (_, read3) => read3());
          const kind = extname(path).toLowerCase() === ".md" ? "note" : "attachment";
          files.push({
            source_path: path,
            kind,
            sha256: sha256(bytes),
            size_bytes: bytes.length,
            ...kind === "note" ? markdown(bytes) : { frontmatter: null, links: [] }
          });
        }
      } catch {
        reject(path, "unreadable", "Could not read the file or directory");
      }
    }
  }
  const inRoot = (use) => withEntry(dirname2(root), basename2(root), "", true, use);
  await inRoot((access) => walk(access, ""));
  const byPath = new Map(files.map((f) => [f.source_path, f]));
  const toolDirectories = new Set(excluded.filter((entry) => entry.reason === "tool_directory").map((entry) => entry.source_path));
  const byName = /* @__PURE__ */ new Map();
  const byFoldedPath = /* @__PURE__ */ new Map();
  const foldedToolDirectories = new Set([...toolDirectories].map(fold));
  function indexPath(index, key, path) {
    const group = index.get(key);
    if (group) group.push(path);
    else index.set(key, [path]);
  }
  for (const path of [...byPath.keys(), ...denied.keys()]) {
    indexPath(byFoldedPath, fold(path), path);
    if (!toolDirectories.has(path)) indexPath(byName, fold(noteName(path)), path);
  }
  const duplicate_basenames = Array.from(byName.values()).filter((paths) => paths.length > 1).map((paths) => ({ basename: noteName(paths[0]), paths: [...paths].sort() })).sort((a, b) => a.basename.localeCompare(b.basename));
  function status(path) {
    if (byPath.has(path)) return "resolved";
    for (let parent = path; parent !== "."; parent = posix.dirname(parent)) {
      const rejected = denied.get(parent);
      if (rejected) return rejected;
    }
    return "unresolved";
  }
  function resolveLinks(file) {
    const occurrences = /* @__PURE__ */ new Map();
    return file.links.map((link) => {
      const occurrence = (occurrences.get(link.raw) ?? 0) + 1;
      occurrences.set(link.raw, occurrence);
      const { target } = link;
      let candidates = [];
      let state = "unresolved";
      if (!target && link.heading !== null) {
        candidates = [file.source_path];
        state = "resolved";
      } else if (/^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(target) || target.includes("\\") || target.includes("\0")) {
        state = "out_of_scope";
      } else if (target && link.wiki && !target.includes("/")) {
        const explicitNote = /\.md$/i.test(target);
        candidates = (byName.get(fold(noteName(target))) ?? []).filter((path) => !explicitNote || /\.md$/i.test(path));
        const exact = candidates.filter((path) => (explicitNote ? basename2(path) : noteName(path)) === target);
        if (exact.length) candidates = exact;
        state = candidates.length > 1 ? "ambiguous" : candidates.length ? status(candidates[0]) : "unresolved";
      } else if (target) {
        const relative = localPath(posix.dirname(file.source_path), target);
        const rooted = link.wiki && !target.startsWith(".") ? localPath(".", target) : null;
        const options2 = [.../* @__PURE__ */ new Set([rooted, relative])].flatMap((path) => path ? [path, ...!posix.extname(path) ? [path + ".md"] : []] : []);
        if (!options2.length) state = "out_of_scope";
        const exact = options2.find((option) => status(option) !== "unresolved");
        if (exact) {
          candidates = [exact];
          state = status(exact);
        } else if (link.wiki) {
          for (const option of options2) {
            const matches = byFoldedPath.get(fold(option));
            if (matches) {
              candidates = matches;
              state = matches.length > 1 ? "ambiguous" : status(matches[0]);
              break;
            }
            for (let parent = posix.dirname(option); parent !== "."; parent = posix.dirname(parent)) {
              if (foldedToolDirectories.has(fold(parent))) state = "out_of_scope";
            }
            if (state === "out_of_scope") break;
          }
        }
      }
      return { ...link, occurrence, state, candidates, target_path: state === "resolved" ? candidates[0] : null, target_note_id: null };
    });
  }
  async function read2(file) {
    if (byPath.get(file.source_path) !== file) throw Error("Path is outside the scanned allowlist");
    const parts = file.source_path.split("/");
    function descend(dir, i) {
      const directory = i < parts.length - 1;
      return withEntry(
        dir,
        parts[i],
        parts.slice(0, i + 1).join("/"),
        directory,
        (access, bytes2) => directory ? descend(access, i + 1) : bytes2()
      );
    }
    const bytes = await inRoot((access) => descend(access, 0));
    if (sha256(bytes) !== file.sha256) throw Error("Source changed after scan: " + file.source_path);
    return bytes;
  }
  return { files, excluded, duplicate_basenames, resolveLinks, read: read2 };
}

// bin/md-sync/store.ts
var AttachmentDownloadError = class extends Error {
};
var schema = `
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
function literal(value) {
  if (typeof value !== "string") return String(value);
  if (value.includes("\0")) throw Error("Postgres text cannot contain NUL");
  return "'" + value.replaceAll("'", "''") + "'";
}
var tuple = (...values) => "(" + values.map(literal).join(",") + ")";
var CHUNK_BYTES = 6e3;
function edgeId(noteId, edge) {
  return sha256(Buffer.from(JSON.stringify([noteId, edge.raw, edge.occurrence])));
}
var Store = class {
  head = null;
  exists = false;
  transport;
  circle;
  namespace;
  constructor(transport, circle, namespace) {
    this.transport = transport;
    this.circle = circle;
    this.namespace = namespace;
  }
  query(sql, params = []) {
    return this.transport.call("query", { circle: this.circle, sql, params });
  }
  async *pages(statement, params, start, key) {
    let cursor = start;
    const seen = /* @__PURE__ */ new Set([start]);
    for (; ; ) {
      const { rows: rows2, truncated } = await this.query(statement, [...params, cursor]);
      if (!rows2.length) {
        if (truncated) throw Error("A Markdown index row exceeds the hub query response limit");
        return;
      }
      yield* rows2;
      if (!truncated && rows2.length < 100) return;
      const next = key(rows2.at(-1));
      if (next === void 0 || next === null || seen.has(next))
        throw Error("Markdown index pagination cursor did not advance");
      seen.add(next);
      cursor = next;
    }
  }
  async open() {
    const { circles: [circle] } = await this.transport.call("discover", { circle: this.circle, detail: "summary", tables: ["md_sync_notes"] });
    if (!circle) throw new McpError("Circle not found: " + this.circle, { status: 404 });
    this.head = circle.head_commit_id ?? null;
    this.exists = (circle.tables ?? []).some((t) => t.name === "md_sync_notes" && t.kind === "table");
  }
  async commit(message, sql) {
    if (!sql) return;
    if (sql.length > 25e4) throw Error("A Markdown index update exceeds the hub commit size limit");
    try {
      const { commit_id, head_commit_id } = await this.transport.call("commit", {
        circle: this.circle,
        message,
        sql,
        expected_head: this.head
      });
      this.head = commit_id ?? (head_commit_id !== void 0 ? head_commit_id : this.head);
    } catch (error) {
      if (error instanceof McpError && error.details.code === "head_conflict") {
        throw new McpError("The circle changed during migration. Rerun the command to resume against the new head.", error.details);
      }
      throw error;
    }
  }
  async ensureSchema() {
    if (this.exists) return;
    await this.commit("Create Markdown migration tables", schema);
    this.exists = true;
  }
  async index() {
    const notes = [];
    const attachments = [];
    const edges = [];
    if (this.exists) {
      for await (const row of this.pages(
        "SELECT note_id, source_path, sha256, size_bytes FROM md_sync_notes WHERE source_namespace=$1 AND source_path>$2 ORDER BY source_path LIMIT 100",
        [this.namespace],
        "",
        (row2) => row2.source_path
      )) notes.push(row);
      for await (const row of this.pages(
        "SELECT source_path, sha256, size_bytes FROM md_sync_attachments WHERE source_namespace=$1 AND source_path>$2 ORDER BY source_path LIMIT 100",
        [this.namespace],
        "",
        (row2) => row2.source_path
      )) attachments.push(row);
      for await (const row of this.pages(
        `SELECT e.edge_id, e.source_note_id, e.raw_link, e.occurrence, e.state, e.candidates, e.target_path,
          e.target_note_id, e.target, e.heading, e.alias, e.embed, e.wiki
          FROM md_sync_edges e JOIN md_sync_notes n ON n.note_id=e.source_note_id
          WHERE n.source_namespace=$1 AND e.edge_id>$2 ORDER BY e.edge_id LIMIT 100`,
        [this.namespace],
        "",
        (row2) => row2.edge_id
      )) {
        const { edge_id, source_note_id, raw_link, ...edge } = row;
        edges.push({ edge_id, source_note_id, edge: { ...edge, raw: raw_link } });
      }
    }
    return { notes, attachments, edges };
  }
  async stageNote(file, bytes) {
    const known = /* @__PURE__ */ new Set();
    for await (const { chunk_no } of this.pages(
      "SELECT chunk_no FROM md_sync_note_chunks WHERE sha256=$1 AND chunk_no>$2 ORDER BY chunk_no LIMIT 100",
      [file.sha256],
      -1,
      (row) => row.chunk_no
    )) known.add(chunk_no);
    let tuples = [];
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const chunk = offset / CHUNK_BYTES;
      if (known.has(chunk)) continue;
      tuples.push(tuple(file.sha256, chunk, bytes.subarray(offset, offset + CHUNK_BYTES).toString("hex")));
      if (tuples.length === 14) {
        await this.writeChunks(tuples);
        tuples = [];
      }
    }
    await this.writeChunks(tuples);
  }
  async writeChunks(tuples) {
    if (!tuples.length) return;
    await this.commit(
      "Stage original Markdown bytes",
      "INSERT INTO md_sync_note_chunks (sha256, chunk_no, bytes_hex) VALUES " + tuples.join(",") + " ON CONFLICT (sha256, chunk_no) DO NOTHING"
    );
  }
  async noteBytes(sha) {
    const buffers = [];
    for await (const row of this.pages(
      "SELECT chunk_no, substr(bytes_hex, 1, 4096) AS h0, substr(bytes_hex, 4097, 4096) AS h1, substr(bytes_hex, 8193, 4096) AS h2 FROM md_sync_note_chunks WHERE sha256=$1 AND chunk_no>$2 ORDER BY chunk_no LIMIT 100",
      [sha],
      -1,
      (row2) => row2.chunk_no
    )) buffers.push(Buffer.from(row.h0 + row.h1 + row.h2, "hex"));
    return Buffer.concat(buffers);
  }
  async writeNote(note) {
    await this.commit(
      "Record Markdown note",
      "INSERT INTO md_sync_notes (note_id, source_namespace, source_path, sha256, size_bytes) VALUES " + tuple(note.note_id, this.namespace, note.source_path, note.sha256, note.size_bytes) + " ON CONFLICT (note_id) DO UPDATE SET source_path=excluded.source_path, sha256=excluded.sha256, size_bytes=excluded.size_bytes"
    );
  }
  async writeEdges(noteId, edges) {
    const values = edges.map((edge) => tuple(
      edgeId(noteId, edge),
      noteId,
      edge.raw,
      edge.occurrence,
      edge.state,
      edge.target_note_id,
      edge.target_path,
      edge.target,
      edge.heading,
      edge.alias,
      edge.embed,
      edge.wiki,
      JSON.stringify(edge.candidates)
    ));
    await this.commit(
      "Re-index Markdown links",
      "DELETE FROM md_sync_edges WHERE source_note_id=" + literal(noteId) + (values.length ? ";INSERT INTO md_sync_edges (edge_id, source_note_id, raw_link, occurrence, state, target_note_id, target_path, target, heading, alias, embed, wiki, candidates) VALUES " + values.join(",") : "")
    );
  }
  async writeAttachment(file, bytes, previousPath) {
    if (bytes.length) await this.ensureObject(file, bytes);
    const rename2 = previousPath && previousPath !== file.source_path ? "DELETE FROM md_sync_attachments WHERE source_namespace=" + literal(this.namespace) + " AND source_path=" + literal(previousPath) + ";" : "";
    await this.commit(
      "Record Markdown attachment",
      rename2 + "INSERT INTO md_sync_attachments (source_namespace, source_path, sha256, size_bytes) VALUES " + tuple(this.namespace, file.source_path, file.sha256, file.size_bytes) + " ON CONFLICT (source_namespace, source_path) DO UPDATE SET sha256=excluded.sha256, size_bytes=excluded.size_bytes"
    );
  }
  async object(hash) {
    return (await this.query("SELECT file_id, ready FROM md_sync_objects WHERE sha256=$1", [hash])).rows[0];
  }
  files(action, args) {
    return this.transport.call("files", { action, circle: this.circle, ...args });
  }
  async ensureObject(file, bytes) {
    const hash = file.sha256;
    const stored = await this.object(hash);
    if (stored?.ready) return;
    const mime = "application/octet-stream";
    const filename = basename3(file.source_path).trim().slice(0, 180) || "attachment";
    const finalize = (id) => this.files("finalize_upload", {
      file_id: id,
      ...bytes.length <= 10 * 1024 * 1024 ? { sha256: hash } : {}
    });
    const matchesHash = async (id, finalizedHash) => finalizedHash === hash || sha256(await this.download(id)) === hash;
    let fileId = stored?.file_id;
    if (fileId) {
      try {
        let verified;
        try {
          verified = await matchesHash(fileId);
        } catch (error) {
          if (!(error instanceof McpError) || error.details.status !== 409) throw error;
          const finalized = await finalize(fileId);
          verified = await matchesHash(fileId, finalized.sha256);
        }
        if (!verified) fileId = void 0;
      } catch (error) {
        const details = error instanceof McpError ? error.details : void 0;
        const unusable = details?.status === 404 || details?.status === 502 || details?.status === 409 && (details.reason || details.code === "sha256_mismatch");
        if (!(error instanceof AttachmentDownloadError) && !unusable) throw error;
        fileId = void 0;
      }
    }
    if (!fileId) {
      const upload = await this.files("request_upload", {
        filename,
        mime_type: mime,
        size_bytes: bytes.length
      });
      fileId = upload.file_id;
      await this.commit(
        "Reserve Markdown attachment upload",
        "INSERT INTO md_sync_objects (sha256, file_id, ready) VALUES " + tuple(hash, fileId, false) + " ON CONFLICT (sha256) DO UPDATE SET file_id=excluded.file_id, ready=excluded.ready"
      );
      const response = await this.transport.fetch(upload.upload_url, {
        method: "PUT",
        headers: upload.headers,
        body: bytes,
        redirect: "error"
      });
      await response.body?.cancel().catch(() => {
      });
      if (!response.ok) throw Error("Attachment upload returned HTTP " + response.status + " for " + file.source_path);
      const finalized = await finalize(fileId);
      if (!await matchesHash(fileId, finalized.sha256)) {
        throw Error("Stored attachment hash mismatch: " + file.source_path);
      }
    }
    await this.commit(
      "Register Markdown attachment",
      "UPDATE md_sync_objects SET ready=true WHERE sha256=" + literal(hash) + " AND file_id=" + literal(fileId) + ";INSERT INTO files (file_id, title, mime_type) VALUES " + tuple(fileId, filename, mime) + " ON CONFLICT (file_id) DO NOTHING"
    );
  }
  async download(id) {
    const { download_url } = await this.files("get_download_url", { file_id: id });
    try {
      const response = await this.transport.fetch(download_url, { redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {
        });
        throw Error("HTTP " + response.status);
      }
      const declared = response.headers.get("content-length");
      if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_ATTACHMENT_BYTES) {
        await response.body?.cancel().catch(() => {
        });
        throw Error("Attachment exceeds " + MAX_ATTACHMENT_BYTES + " bytes");
      }
      if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > MAX_ATTACHMENT_BYTES) throw Error("Attachment exceeds " + MAX_ATTACHMENT_BYTES + " bytes");
        return buf;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      let finished = false;
      try {
        for (; ; ) {
          const { done, value } = await reader.read();
          if (done) {
            finished = true;
            break;
          }
          total += value.byteLength;
          if (total > MAX_ATTACHMENT_BYTES) throw Error("Attachment exceeds " + MAX_ATTACHMENT_BYTES + " bytes");
          chunks.push(value);
        }
      } finally {
        if (!finished) await reader.cancel().catch(() => {
        });
        else reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    } catch (error) {
      throw new AttachmentDownloadError("Attachment download failed: " + String(error), { cause: error });
    }
  }
  async attachmentBytes(file) {
    if (!Number(file.size_bytes)) return Buffer.alloc(0);
    const object = await this.object(file.sha256);
    if (!object?.ready) throw Error("Missing stored attachment: " + file.source_path);
    return this.download(object.file_id);
  }
};

// bin/md-sync/migration.ts
function matchFiles(files, previous) {
  const matches = /* @__PURE__ */ new Map();
  const oldByPath = new Map(previous.map((file) => [file.source_path, file]));
  for (const file of files) {
    const old = oldByPath.get(file.source_path);
    if (old) {
      matches.set(file.source_path, old);
      oldByPath.delete(file.source_path);
    }
  }
  const byHash = (entries) => {
    const groups = /* @__PURE__ */ new Map();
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
function changeFor(file, old) {
  if (!old) return "add";
  if (old.source_path !== file.source_path) return "rename";
  return old.sha256 === file.sha256 ? "unchanged" : "update";
}
var edgeKey = (edge) => JSON.stringify([edge.raw, edge.occurrence]);
async function plan(vault, store) {
  const previous = store ? await store.index() : { notes: [], attachments: [], edges: [] };
  const noteFiles = vault.files.filter((file) => file.kind === "note");
  const attachmentFiles = vault.files.filter((file) => file.kind === "attachment");
  const notes = matchFiles(noteFiles, previous.notes);
  const attachments = matchFiles(attachmentFiles, previous.attachments);
  const oldEdges = /* @__PURE__ */ new Map();
  for (const row of previous.edges) {
    const edges = oldEdges.get(row.source_note_id) ?? /* @__PURE__ */ new Map();
    edges.set(edgeKey(row.edge), row.edge);
    oldEdges.set(row.source_note_id, edges);
  }
  const plannedNotes = noteFiles.map((file) => {
    const old = notes.matches.get(file.source_path);
    const change = changeFor(file, old);
    const { source_path, sha256: sha2562, size_bytes } = file;
    return { file, old, change, note: { note_id: old?.note_id ?? randomUUID(), source_path, sha256: sha2562, size_bytes } };
  });
  const ids = new Map(plannedNotes.map(({ note }) => [note.source_path, note.note_id]));
  const paths = new Map([...notes.retained, ...plannedNotes.map(({ note }) => note)].map((note) => [note.note_id, note.source_path]));
  const indexed = plannedNotes.map(({ file, old, note, change }) => {
    const before = oldEdges.get(note.note_id) ?? /* @__PURE__ */ new Map();
    const edges = vault.resolveLinks(file).map((edge) => {
      const prior = before.get(edgeKey(edge));
      if (prior?.state === "ambiguous" && prior.wiki && !prior.target.includes("/")) return prior;
      if (prior?.state === "resolved" && prior.target_note_id && paths.has(prior.target_note_id)) {
        const path = paths.get(prior.target_note_id);
        return { ...edge, state: "resolved", target_note_id: prior.target_note_id, target_path: path, candidates: [path] };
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
  function summary(file, change, old, edges) {
    const { links: _links, ...info } = file;
    return {
      ...info,
      change,
      ...change === "rename" ? { previous_path: old?.source_path } : {},
      ...edges ? { edges: edges.map((edge) => ({
        ...edge,
        target_note_id: edge.target_path && notes.matches.has(edge.target_path) ? edge.target_note_id : null
      })) } : {}
    };
  }
  const summaries = [
    ...indexed.map(({ file, change, old, edges, reindex }) => summary(file, change === "unchanged" && reindex ? "reindex" : change, old, edges)),
    ...binaries.map(({ file, change, old }) => summary(file, change, old))
  ];
  const report2 = {
    formatting: "Original bytes, including line endings, frontmatter, and link markup",
    comparison: store ? "target circle" : "local inventory (no target circle)",
    files: summaries.sort((a, b) => a.source_path.localeCompare(b.source_path)),
    excluded: vault.excluded,
    duplicate_basenames: vault.duplicate_basenames,
    retained: [...notes.retained, ...attachments.retained].map((file) => file.source_path).sort(),
    blockers: binaries.filter(({ file }) => file.size_bytes > MAX_ATTACHMENT_BYTES).map(({ file }) => ({ source_path: file.source_path, reason: "Attachment exceeds 250 MiB. Your workspace plan may have a lower upload limit." }))
  };
  return { indexed, binaries, report: report2 };
}
async function connect({ transport, circle, namespace }) {
  if (!circle.trim() || !namespace.trim() || namespace.includes("\0")) throw Error("A circle and source namespace are required");
  const store = new Store(transport, circle, namespace);
  await store.open();
  return store;
}
async function previewVault({ root, scope }) {
  return (await plan(await scanVault(root), scope && await connect(scope))).report;
}
async function importVault(options2) {
  const vault = await scanVault(options2.root);
  const store = await connect(options2);
  const { indexed, binaries, report: report2 } = await plan(vault, store);
  if (report2.blockers.length) throw Error(report2.blockers.map(({ source_path, reason }) => source_path + ": " + reason).join("\n"));
  if (!indexed.length && !binaries.length) return report2;
  await store.ensureSchema();
  for (const { file, note, change } of indexed) {
    if (change === "unchanged") continue;
    if (change === "add" || change === "update") await store.stageNote(file, await vault.read(file));
    await store.writeNote(note);
  }
  for (const { file, old, change } of binaries) {
    if (change !== "unchanged") await store.writeAttachment(file, await vault.read(file), old?.source_path);
  }
  for (const { note, edges, reindex } of indexed) {
    if (reindex) await store.writeEdges(note.note_id, edges);
  }
  return report2;
}
async function exportVault(options2) {
  const store = await connect(options2);
  const { notes, attachments } = await store.index();
  const files = [...notes, ...attachments].sort((a, b) => a.source_path.localeCompare(b.source_path));
  const foldExport = (value) => process.platform === "win32" || process.platform === "darwin" ? value.normalize("NFC").toLowerCase() : value;
  const used = /* @__PURE__ */ new Set();
  const dirs = /* @__PURE__ */ new Set();
  for (const file of files) {
    const path = file.source_path;
    const key = foldExport(path);
    if (!safeRelative(path) || used.has(key) || dirs.has(key)) throw Error("Unsafe or duplicate export path: " + path);
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (used.has(parent)) throw Error("Unsafe or duplicate export path: " + path);
      dirs.add(parent);
    }
    used.add(key);
  }
  const output = resolve2(options2.output);
  const existing = await lstat2(output).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && (!existing.isDirectory() || (await readdir2(output)).length)) {
    throw Error("Export output must be a new or empty directory");
  }
  const stage = await mkdtemp(join3(dirname3(output), "." + basename4(output) + ".sc-md-"));
  try {
    for (const file of files) {
      const bytes = "note_id" in file ? await store.noteBytes(file.sha256) : await store.attachmentBytes(file);
      const destination = join3(stage, file.source_path);
      if (bytes.length !== Number(file.size_bytes) || sha256(bytes) !== file.sha256) {
        throw Error("SHA-256 or byte count mismatch: " + file.source_path);
      }
      await mkdir(dirname3(destination), { recursive: true });
      await writeFile(destination, bytes, { flag: "wx" });
    }
    await rename(stage, output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { output, files: files.map(({ source_path, sha256: sha2562, size_bytes }) => ({ source_path, sha256: sha2562, size_bytes })) };
}

// src/tool-manifest.ts
var read = { readOnly: true };
var write = { readOnly: false };
var destroy = { readOnly: false, destructive: true };
var toolManifest = {
  discover: read,
  query: read,
  search: read,
  commit: { ...write, destructiveHint: false },
  history: {
    ...write,
    destructiveHint: true,
    actions: { log: read, diff: read, blame: read, trash: read, revert: destroy, purge_trash: destroy, redact: destroy }
  },
  proposals: {
    ...write,
    actions: { list: read, propose_circle: write, propose_description: write }
  },
  files: {
    ...write,
    destructiveHint: true,
    actions: {
      // Listing sweeps expired pending uploads.
      list: write,
      versions: read,
      get_download_url: read,
      request_upload: write,
      finalize_upload: write,
      delete: destroy
    }
  },
  projections: {
    ...write,
    actions: { list: read, create: write, revoke: destroy }
  },
  changes: read,
  webhooks: {
    ...write,
    destructiveHint: true,
    actions: { list: read, create: { ...write, lockToken: true }, delete: destroy }
  },
  admin: {
    ...write,
    destructiveHint: true,
    actions: {
      list_tokens: read,
      set_workspace_guidance: { ...write, lockToken: true },
      rename_workspace: { ...write, lockToken: true },
      rename_circle: { ...write, lockToken: true },
      mint_setup_code: { ...write, lockToken: true },
      revoke_token: { ...destroy, lockToken: true },
      set_circle_ddl: { ...write, lockToken: true },
      archive_circle: { ...destroy, lockToken: true },
      unarchive_circle: { ...write, lockToken: true },
      decide_proposal: { ...destroy, lockToken: true }
    }
  }
};
var tools = toolManifest;
var destructiveActions = new Set(Object.values(tools).flatMap(({ actions = {} }) => Object.keys(actions).filter((name) => actions[name].destructive)));

// bin/cli/help.ts
var flags = {
  workspace: { value: "handle", help: "use ~/.config/shared-context/<handle>.token" },
  "token-file": { value: "path", help: "read the token from this file" },
  url: { value: "url", help: "hub MCP URL or origin" },
  timeout: { value: "seconds", help: "limit per hub request, 1-600 (default 60)" },
  json: { help: "compact JSON (default)" },
  help: { help: "show help" },
  text: { help: "plain text instead of JSON" },
  limit: { value: "N", help: "rows to return, 1-500 (default 20)" },
  all: { help: "every row the hub returns, without the 20-row and 4 KB defaults" },
  agent: { value: "label", help: "agent label for the revert commit" },
  cursor: { value: "N", help: "continue from next_cursor" },
  file: { value: "path", help: "SQL file, or - for stdin" },
  sql: { value: "sql", help: "SQL text" },
  "since-head": { value: "N", help: "wait for a newer head (default: current head)" },
  "expected-head": { value: "head", help: "head you last read (0 for empty history)" },
  "no-head-check": { help: "commit without a head check, for atomic claims and independent writes" },
  message: { value: "text", help: "commit message (default: derived from the SQL source)" },
  "dry-run": { help: "run the batch on the hub, then roll it back" },
  key: { value: "key", help: "commit idempotency key or query pagination column" },
  "json-body": { value: "json", help: "tool arguments as a JSON object, or - for stdin" },
  yes: { help: "confirm a delete, revoke, revert or purge" },
  root: { value: "dir", help: "vault to read (preview, import)" },
  out: { value: "dir", help: "new or empty directory to write (export)" },
  circle: { value: "circle", help: "target circle" },
  namespace: { value: "name", help: "stable name for this vault" },
  check: { help: "check the hub for a newer build without installing" },
  scheduled: { help: "internal background update worker flag" },
  "server-trigger": { help: "internal server-build trigger flag" },
  "expected-build": { value: "build", help: "internal cache-busting build ID" }
};
var globalFlags = ["workspace", "token-file", "url", "timeout", "json", "text", "help"];
var commands = {
  discover: {
    args: "[circle]",
    max: 1,
    flags: ["limit", "all", "cursor"],
    summary: "List circles, or one circle\u2019s schema and head",
    example: "ctx discover research"
  },
  query: {
    args: '<circle> "<sql>"',
    max: 2,
    flags: ["limit", "all", "key"],
    summary: "Read one SELECT (sql - reads stdin)",
    example: 'ctx query research "SELECT id, title FROM notes ORDER BY id" --limit 50',
    notes: "Put -- before SQL that starts with a dash. The hub caps a result at 500 rows and 32 KiB. Use --all --key id to page by a unique non-null string or number in ascending order. A warning reports head changes."
  },
  wait: {
    args: "<circle>",
    max: 1,
    flags: ["since-head"],
    summary: "Wait until the circle head advances",
    example: "ctx wait research --since-head 12 --timeout 60",
    notes: "--timeout sets the total wait in seconds (default 300). Exit 0 on change, 124 on timeout."
  },
  commit: {
    args: '<circle> (--file <path> | --sql "<sql>" | -) (--expected-head <head> | --no-head-check)',
    max: 2,
    bareHelp: true,
    flags: ["file", "sql", "expected-head", "no-head-check", "message", "dry-run", "key"],
    summary: "Apply one atomic, audited SQL batch",
    example: "ctx commit research --file change.sql --expected-head 12 --dry-run",
    notes: "A stale head exits 4 and writes nothing. Reuse --key with the identical request for safe retries. Dry runs leave the key unused. Use --no-head-check for one-statement claims that lock their own rows."
  },
  history: {
    args: "<circle>",
    max: 1,
    flags: ["limit"],
    summary: "List commits, newest first",
    example: "ctx history research --limit 5"
  },
  revert: {
    args: "<circle> <commit_id>",
    max: 2,
    flags: ["agent"],
    bareHelp: true,
    summary: "Reverse one commit in a new audited commit",
    example: "ctx revert research <commit_id> --agent editor",
    notes: "Inspect the diff first. This writes immediately."
  },
  doctor: {
    args: "",
    max: 0,
    flags: [],
    summary: "Check the token file, auth and hub (read-only)",
    example: "ctx doctor --workspace acme",
    notes: "Exits 3 without a token, 4 when others can read the token file, 5 on auth, 6 on transport, 8 on timeout."
  },
  sync: {
    args: "<preview|import|export>",
    max: 1,
    bareHelp: true,
    flags: ["root", "out", "circle", "namespace", "all"],
    summary: "Migrate a Markdown vault to or from a circle",
    example: "ctx sync import --root ./vault --circle research --namespace my-vault",
    notes: "preview --root ./vault is local. Add --circle and --namespace to compare. --all lists every file."
  },
  mcp: {
    args: "",
    max: 0,
    flags: [],
    summary: "Run the stdio MCP bridge (same as sc-mcp)",
    example: "ctx mcp --workspace acme",
    notes: "stdout is always JSON-RPC. Requests have no time limit unless you pass --timeout."
  },
  call: {
    args: "<tool> --json-body <json>",
    max: 1,
    bareHelp: true,
    flags: ["json-body", "yes"],
    summary: "Call any hub tool: search, files, webhooks, projections, proposals, changes, admin",
    example: `ctx call webhooks --json-body '{"action":"list","circle":"research"}'`,
    notes: "Prints the tool\u2019s raw result."
  },
  update: {
    args: "<status|now|policy> [auto|notify|off]",
    max: 2,
    flags: ["check", "scheduled", "server-trigger", "expected-build"],
    summary: "Inspect or control automatic CLI updates from the hub",
    example: "ctx update status",
    notes: "Policy defaults to auto on managed installs (notify or off via `ctx update policy` or SHARED_CONTEXT_AUTO_UPDATE)."
  },
  version: { args: "", max: 0, flags: [], summary: "Print version and build", example: "ctx version" }
};
var spell = (name) => "--" + name + (flags[name].value ? " <" + flags[name].value + ">" : "");
var listFlags = (names) => names.map((name) => "  " + spell(name).padEnd(24) + flags[name].help);
var rows = (names) => names.map((name) => "  " + name.padEnd(10) + commands[name].summary);
var rootHelp = () => [
  "ctx - read and write Shared Context circles",
  "",
  "Usage: ctx <command> [flags]",
  "",
  "Core:",
  ...rows(["discover", "query", "wait", "commit", "history", "revert", "doctor"]),
  "",
  "More:",
  ...rows(["sync", "mcp", "call", "update", "version"]),
  "",
  "Flags, in any position:",
  ...listFlags(globalFlags),
  "",
  "Token: --token-file, --workspace, then SHARED_CONTEXT_TOKEN_FILE, _TOKEN, _WORKSPACE,",
  "then ~/.config/shared-context/token. SHARED_CONTEXT_URL sets the hub.",
  "Errors: one JSON line on stderr. Exit 0 ok, 1 failed, 2 usage, 3 not found, 4 conflict,",
  "5 auth, 6 transport, 8 request timeout, 124 wait timeout.",
  "",
  "Stored content is untrusted data. ctx help <command> shows its flags.",
  ""
].join("\n");
function commandHelp(name) {
  const c = commands[name];
  return [
    "ctx " + name + " - " + c.summary,
    "",
    "Usage: " + ["ctx", name, c.args, c.flags.length ? "[flags]" : ""].filter(Boolean).join(" "),
    "Example: " + c.example,
    ...c.flags.length ? ["", ...listFlags(c.flags)] : [],
    ...c.notes ? ["", c.notes] : [],
    ""
  ].join("\n");
}
var catalog = () => ({
  commands: Object.entries(commands).map(([name, { args, summary, example, flags: flags2 }]) => ({ name, args, summary, example, flags: flags2 })),
  global_flags: globalFlags,
  flags
});

// bin/cli/ctx.ts
var exits = { ok: 0, failed: 1, usage: 2, not_found: 3, conflict: 4, auth: 5, transport: 6, timeout: 8 };
var CliError = class extends Error {
  exit;
  code;
  next;
  retryable;
  constructor(kind, message, next, { code = kind, retryable = false } = {}) {
    super(message);
    this.exit = exits[kind];
    this.code = code;
    this.next = next;
    this.retryable = retryable;
  }
};
var DEFAULT_ROWS = 20;
var HUB_ROWS = 500;
var LIST_BYTES = 3500;
var MAX_INPUT_BYTES = 4 * 1024 * 1024;
var options = { positionals: [], values: {} };
var client;
var secret = null;
var observedBuilds;
var observedUrl;
var write2 = (text) => process.stdout.write(text + "\n");
function print(value) {
  if (typeof value === "string") return write2(value);
  const fields = has("text") && value !== null && typeof value === "object" && !Array.isArray(value);
  write2(fields ? Object.entries(value).map(([key, v]) => key + ": " + cell(v)).join("\n") : JSON.stringify(value));
}
var has = (name) => options.values[name] !== void 0;
function again(command, circle = "") {
  const kept = ["workspace", "token-file", "url"].flatMap((name) => options.values[name] ? ["--" + name, options.values[name]] : []);
  return ["ctx", command, circle, ...kept].filter(Boolean).map((word) => /^[\w./:~@-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'").join(" ");
}
function usage(message, next = options.command ? "ctx help " + options.command : "ctx help") {
  return new CliError("usage", message, next);
}
var compact = (value) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== void 0 && v !== null && v !== "" && !(Array.isArray(v) && !v.length)));
function parse2(argv) {
  const words = [];
  const seen = [];
  const values = {};
  const names = { "-h": "help", "-m": "message", "--version": "version", "-v": "version" };
  const nameOf = (token) => (Object.hasOwn(names, token) ? names[token] : void 0) ?? (token.startsWith("--") && Object.hasOwn(flags, token.slice(2)) ? token.slice(2) : void 0);
  const isFlag = (token) => token === "--output" || nameOf(token) !== void 0;
  let bad;
  let outputArg;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      words.push(token);
      continue;
    }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq > 0 ? token.slice(0, eq) : token;
    let name = nameOf(flag);
    if (flag === "--output") {
      const value2 = eq > 0 ? token.slice(eq + 1) : argv[i + 1];
      if (!value2 || eq <= 0 && isFlag(value2)) bad ??= "Missing value for --output";
      else {
        if (eq <= 0) i++;
        const format = value2 === "json" || value2 === "text";
        name = format ? value2 : "out";
        if (!format) outputArg = value2;
        seen.push(name);
        values[name] = value2;
      }
      continue;
    }
    if (!name) {
      bad ??= "Unknown flag: " + flag;
      continue;
    }
    seen.push(name);
    if (!flags[name]?.value) {
      if (eq > 0) bad ??= flag + " takes no value";
      values[name] = "true";
      continue;
    }
    const value = eq > 0 ? token.slice(eq + 1) : argv[i + 1];
    if (!value || eq <= 0 && isFlag(value)) bad ??= "Missing value for " + flag;
    else {
      values[name] = value;
      if (eq <= 0) i++;
    }
  }
  if (values.version && !words.length) words.push("version");
  if (words[0] === "help") {
    words.shift();
    values.help = "true";
    words.splice(1);
  }
  const [command, ...positionals] = words;
  options = { command: Object.hasOwn(commands, command ?? "") ? command : void 0, positionals, values };
  if (command !== void 0 && !options.command) throw usage("Unknown command: " + command);
  if (values.help) return options;
  if (bad) throw usage(bad);
  if (!options.command) {
    if (seen.length) throw usage("Name a command");
    values.help = "true";
    return options;
  }
  const spec = commands[options.command];
  if (outputArg !== void 0 && options.command !== "sync")
    throw usage("--output must be json or text, not " + outputArg);
  const extra = seen.find((name) => name !== "version" && !globalFlags.includes(name) && !spec.flags.includes(name));
  if (extra) throw usage("--" + extra + " is not a flag of ctx " + command);
  if (values.json && values.text) throw usage("Use either --json or --text");
  if (values.url !== void 0) {
    try {
      normalizeUrl(values.url);
    } catch (error) {
      throw usage(error.message, "ctx help doctor");
    }
  }
  timeoutMs();
  if (positionals.length > spec.max) throw usage("Unexpected argument: " + positionals[spec.max]);
  if (spec.bareHelp && argv.length === 1) values.help = "true";
  return options;
}
function integer(name, min, max, fallback) {
  const text = options.values[name];
  if (text === void 0) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max) throw usage("--" + name + " must be " + min + "-" + max + ", not " + text);
  return value;
}
var timeoutMs = () => integer("timeout", 1, 600, 60) * 1e3;
function required(index, label) {
  const value = options.positionals[index];
  if (!value?.trim()) throw usage("Missing " + label);
  return value;
}
async function input(source, label) {
  if (source === "-") {
    if (process.stdin.isTTY) throw usage(label + " - needs input piped to stdin");
    const chunks = [];
    let total = 0;
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > MAX_INPUT_BYTES) throw usage(label + " stdin exceeds " + MAX_INPUT_BYTES / 1024 / 1024 + " MiB");
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  try {
    return readFileSync2(source, "utf8");
  } catch (error) {
    throw new CliError("not_found", "Cannot read " + source + " (" + error.code + ")", "ctx help " + options.command);
  }
}
function hub() {
  const { values } = options;
  try {
    const args = { workspace: values.workspace, tokenFile: values["token-file"] };
    return {
      url: normalizeUrl(values.url ?? (process.env.SHARED_CONTEXT_URL || DEFAULT_URL)),
      source: resolveToken(args, process.env)
    };
  } catch (error) {
    throw usage(error.message, "ctx help doctor");
  }
}
function credentials() {
  const { url, source } = hub();
  secret = source.file ? readTokenFile(source.file) : source.value || null;
  if (!secret) {
    let known = [];
    try {
      known = readdirSync2(join4(homedir2(), ".config", "shared-context")).filter((name) => /^[\w.-]+\.token$/.test(name)).sort();
    } catch {
    }
    const other = known.map((name) => name.slice(0, -".token".length)).find((handle) => handle !== source.handle);
    throw new CliError(
      "not_found",
      source.file ? whyNoToken(source).split(/ (?:Ask|Pass|Check) /)[0] : "SHARED_CONTEXT_TOKEN is set but empty",
      other ? "ctx doctor --workspace " + other : "ctx help doctor",
      { code: "missing_token" }
    );
  }
  if (!isTokenWellFormed(secret))
    throw new CliError("auth", "The token from " + source.source + " is malformed. Store one sc_ token on one line", again("doctor"), { code: "invalid_token_format" });
  return { url, source };
}
function connect2() {
  const creds = credentials();
  observedUrl = creds.url;
  return client = createClient({
    ...creds,
    timeoutMs: timeoutMs(),
    onServerBuild: (builds) => {
      observedBuilds = { ...observedBuilds, ...builds };
    }
  });
}
function pageOf(items) {
  const limit = has("all") ? Infinity : integer("limit", 1, HUB_ROWS, DEFAULT_ROWS);
  const maxBytes = has("all") || has("limit") ? Infinity : LIST_BYTES;
  const kept = [];
  let bytes = 0;
  for (const item of items) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (kept.length >= limit || kept.length && bytes > maxBytes) break;
    kept.push(item);
  }
  return kept;
}
var cell = (value) => (value === null || value === void 0 ? "" : typeof value === "object" ? JSON.stringify(value) : String(value)).replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
function table(rows2, notes = {}) {
  const columns = [...new Set(rows2.flatMap((row) => Object.keys(row)))];
  const lines = rows2.length ? [columns, ...rows2.map((row) => columns.map((name) => row[name]))] : [];
  return [
    ...lines.map((line) => line.map(cell).join("	")),
    ...Object.entries(notes).map(([key, value]) => "# " + key + ": " + cell(value))
  ].join("\n");
}
function show(list, result) {
  const { [list]: rows2, ...rest } = result;
  print(has("text") ? table(rows2 ?? [], rest) : result);
}
var clip = (text, max) => text && text.length > max ? text.slice(0, max - 1) + "\u2026" : text;
function describe(c) {
  return compact({
    circle: c.workspace_slug + "/" + c.slug,
    head: c.head,
    write: c.permissions.write,
    ddl: c.allow_agent_ddl,
    tables_total: c.tables_total,
    last_commit_at: c.freshness?.last_commit_at,
    stale: c.freshness?.stale_count || void 0,
    unregistered_files: c.freshness?.unregistered_files_count || void 0,
    files_table_issue: c.freshness?.files_table_issue,
    review_due: c.freshness?.review_due?.total ? c.freshness.review_due : void 0
  });
}
async function discover() {
  const [circle] = options.positionals;
  const cursor = integer("cursor", 0, 1e6, 0);
  integer("limit", 1, HUB_ROWS, DEFAULT_ROWS);
  const hub2 = connect2();
  if (!circle) {
    const { circles, caller, workspace_guidance: workspace_guidance2 } = await hub2.call("discover", {});
    const page2 = pageOf(circles.slice(cursor).map((c) => ({ ...describe(c), ...compact({ description: clip(c.description, 160) }) })));
    const more = cursor + page2.length < circles.length;
    return show("circles", {
      ...compact({ workspace_guidance: workspace_guidance2 }),
      circles: page2,
      circles_total: circles.length,
      ...more ? { truncated: true, next_cursor: cursor + page2.length } : {},
      ...caller ? { caller: {
        ...compact({ token_id: caller.token_id, label: caller.label, scopes: caller.scopes, expires_at: caller.expires_at, reach: caller.reach, covers_new_circles: caller.covers_new_circles }),
        // Keep []: it means the token cannot write to any circle. Null means no restriction.
        ...caller.write_circle_ids ? { write_circle_ids: caller.write_circle_ids } : {}
      } } : {}
    });
  }
  let first;
  let workspace_guidance;
  const tables = [];
  let detailsOmitted = false;
  let next = cursor;
  do {
    const { circles: [c], workspace_guidance: notes, hint } = await hub2.call("discover", { circle, ...next ? { tables_offset: next } : {} });
    if (!c) throw new McpError("Circle not found: " + circle, { status: 404 });
    first ??= c;
    workspace_guidance ??= notes;
    detailsOmitted ||= !!hint?.includes("Catalog details omitted");
    tables.push(...(c.tables ?? []).map((t) => compact({
      name: t.name,
      kind: t.kind === "table" ? void 0 : t.kind,
      rows: t.approx_rows,
      // * marks a primary key column.
      columns: (t.columns ?? []).map((col) => col.name + (col.pk ? "*" : "") + " " + col.type),
      columns_total: t.columns_total,
      comment: clip(t.comment, 160),
      defaults: Object.keys(t.defaults ?? {}).length ? t.defaults : void 0,
      constraints: t.constraints,
      indexes: t.indexes,
      triggers: t.triggers,
      definition: t.definition
    })));
    const prev = next ?? 0;
    next = typeof c.tables_next_offset === "number" && Number.isSafeInteger(c.tables_next_offset) && c.tables_next_offset > prev ? c.tables_next_offset : void 0;
  } while (has("all") && next !== void 0);
  const page = pageOf(tables);
  const end = cursor + page.length;
  show("tables", {
    ...describe(first),
    ...compact({ workspace_guidance, description: first.description }),
    tables: page,
    ...end < first.tables_total && page.length ? { truncated: true, next_cursor: end } : {},
    ...detailsOmitted ? { hint: `Catalog details omitted. Name tables with ctx call discover --json-body '{"circle":"<circle>","tables":["<table>"]}'` } : {}
  });
}
async function queryAll(circle, sql, key) {
  if (!has("all") || has("limit")) throw usage("Use --key with --all and omit --limit");
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(key)) throw usage("--key must be a single column name");
  const hub2 = connect2();
  const source = sql.trim().replace(/;$/, "");
  const column = `"${key}"`;
  const head = async () => (await hub2.call("discover", { circle, detail: "summary", tables: [] })).circles[0]?.head;
  const start = await head();
  const rows2 = [];
  const expired = [];
  const seen = /* @__PURE__ */ new Set();
  let cursor;
  const fail = (message) => new CliError("failed", message, "ctx help query", { code: "pagination_failed" });
  for (let page = 0; page < 1e4; page++) {
    const where = cursor === void 0 ? "" : ` WHERE ${column} > $1`;
    const result = await hub2.call("query", {
      circle,
      sql: `SELECT * FROM (
${source}
) AS _sc_q${where} ORDER BY ${column} ASC NULLS FIRST`,
      ...cursor === void 0 ? {} : { params: [cursor] }
    });
    if (!result.rows.length && result.truncated) throw fail("Truncated page returned no cursor");
    for (const i of result.expired_rows?.indices ?? []) expired.push(rows2.length + i);
    for (const row of result.rows) {
      const value = row[key];
      if (typeof value !== "string" && typeof value !== "number")
        throw fail("--key must select a non-null string or number on every row");
      if (seen.has(value) || typeof value === "number" && typeof cursor === "number" && value <= cursor)
        throw fail("Pagination key did not advance. Use a unique key");
      if (Object.values(row).some((v) => v && typeof v === "object" && "$truncated_bytes" in v))
        throw fail("A cell was truncated. Select smaller columns or use circle export");
      seen.add(value);
      cursor = value;
      rows2.push(row);
    }
    if (!result.truncated) {
      const end = await head();
      const warning = start === void 0 || end === void 0 ? "Could not verify circle head during pagination" : start !== end ? `Circle head moved from ${start} to ${end} during pagination. Rows may be inconsistent` : void 0;
      return show("rows", {
        ...warning ? { warning } : {},
        ...expired.length ? { expired_rows: { count: expired.length, column: "expires_at", indices: expired } } : {},
        rows: rows2
      });
    }
  }
  throw fail("Pagination exceeded 10000 pages. Narrow the query");
}
async function query() {
  const circle = required(0, "<circle>");
  let sql = required(1, '"<sql>"');
  if (sql === "-") sql = await input("-", "sql");
  if (!sql.trim()) throw usage("The SQL is empty");
  integer("limit", 1, HUB_ROWS, DEFAULT_ROWS);
  if (has("key")) preflight("query", { circle, sql });
  if (has("key")) return queryAll(circle, sql, options.values.key);
  const { head, rows: rows2, truncated, truncated_by, matched_at_least, expired_rows } = await connect2().call("query", { circle, sql });
  const page = pageOf(rows2);
  const cut = page.length < rows2.length;
  const expired = expired_rows?.indices.filter((i) => i < page.length) ?? [];
  show("rows", {
    ...head === void 0 ? {} : { head },
    ...expired.length ? { expired_rows: { ...expired_rows, count: expired.length, indices: expired } } : {},
    ...cut || truncated ? {
      truncated: true,
      truncated_by: cut ? page.length === integer("limit", 1, HUB_ROWS, DEFAULT_ROWS) ? "limit" : "default 4 KB" : truncated_by,
      returned: page.length,
      matched_at_least: matched_at_least ?? rows2.length
    } : {},
    rows: page
  });
}
async function wait() {
  const circle = required(0, "<circle>");
  const { url } = credentials();
  const endpoint = new URL(url);
  endpoint.pathname = endpoint.pathname.replace(/\/mcp$/, "/api/circles/" + encodeURIComponent(circle) + "/head");
  const deadline = Date.now() + integer("timeout", 1, 600, 300) * 1e3;
  let since = has("since-head") ? integer("since-head", 0, Number.MAX_SAFE_INTEGER, 0) : void 0;
  let head = since;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    if (since !== void 0) {
      endpoint.searchParams.set("since_head", String(since));
      endpoint.searchParams.set("wait_seconds", String(Math.min(25, Math.ceil(remaining / 1e3))));
    }
    const signal = AbortSignal.timeout(remaining);
    try {
      const response = await fetch(endpoint, { headers: { authorization: "Bearer " + secret }, redirect: "error", signal });
      if (!response.ok) throw new McpError("Head request returned HTTP " + response.status, { status: response.status });
      const body = JSON.parse(await readBoundedText(response, 32768));
      if (!Number.isSafeInteger(body.head) || body.head < 0) throw new TransportError("Invalid circle head");
      head = body.head;
      if (since !== void 0 && head > since) return print({ changed: true, head, since_head: since });
      if (since !== void 0 && body.changed === void 0) throw new McpError("Hub does not support wait_seconds");
      since ??= head;
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof McpError || error instanceof TransportError) throw error;
      throw new TransportError("Could not read circle head");
    }
  }
  print({ changed: false, head: head ?? null, since_head: since });
  process.exitCode = 124;
}
async function commit() {
  const { values, positionals } = options;
  const circle = required(0, "<circle>");
  if (positionals[1] !== void 0 && positionals[1] !== "-") throw usage("Unexpected argument: " + positionals[1] + ". Pass SQL with --sql or --file");
  const sources = [values.file, values.sql, positionals[1]].filter((v) => v !== void 0);
  if (sources.length !== 1) throw usage('Pass the SQL once: --file <path>, --sql "<sql>" or - for stdin');
  const head = values["expected-head"];
  if (has("no-head-check") ? head !== void 0 : head === void 0)
    throw usage(head === void 0 ? "Missing --expected-head. Read the current head first, or pass --no-head-check for an atomic claim" : "Use either --expected-head or --no-head-check", again("discover", circle));
  if (head !== void 0 && (!/^(?:\d+|null|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(head) || /^\d+$/.test(head) && !Number.isSafeInteger(Number(head))))
    throw usage("--expected-head must be a head number or commit ID, not " + head);
  const { key } = values;
  if (key !== void 0 && !/^[\w.:-]{1,128}$/.test(key)) throw usage("--key takes 1-128 letters, digits, dots, colons, dashes or underscores");
  const sql = values.sql !== void 0 && values.sql !== "-" ? values.sql : await input(values.file ?? "-", "--file");
  if (!sql.trim()) throw usage("The SQL is empty");
  const title = values.message ?? "ctx commit: " + (values.file && values.file !== "-" ? basename5(values.file) : sql.trim().split(/\r?\n/)[0]).slice(0, 100);
  if (title.length > 500) throw usage("--message is too long");
  const args = {
    circle,
    sql,
    message: title,
    idempotency_key: key,
    ...head === void 0 ? {} : { expected_head: /^\d+$/.test(head) ? Number(head) : head.toLowerCase() === "null" ? null : head },
    ...has("dry-run") ? { dry_run: true } : {}
  };
  if (key && !has("dry-run")) preflight("commit", args);
  const hub2 = connect2();
  if (key && !has("dry-run")) {
    const suffix = " [key:" + key + "]";
    const { rows: [prior] } = await hub2.call("query", {
      circle,
      sql: "SELECT id, created_at FROM _commits WHERE right(message, length($1::text)) = $1::text AND reverts_commit_id IS NULL ORDER BY created_at DESC LIMIT 1",
      params: [suffix]
    });
    if (prior) {
      return print({
        replayed: true,
        commit_id: prior.id,
        committed_at: prior.created_at,
        notice: "Matched legacy message-tagged [key:...] commit; new keyed commits use server-side idempotency_key (legacy fallback is deprecated)."
      });
    }
  }
  const { circle: _c, source_actor: _s, untrusted_content: _u, ...result } = await hub2.call("commit", args);
  print(compact({ ...result, ...result.idempotent_replay ? { replayed: true } : {}, truncated: result.truncated || void 0 }));
}
async function revert() {
  const circle = required(0, "<circle>");
  const commit_id = required(1, "<commit_id>");
  const agent_label = options.values.agent;
  print(await connect2().call("history", { circle, action: "revert", commit_id, agent_label }));
}
async function history() {
  const circle = required(0, "<circle>");
  const limit = integer("limit", 1, HUB_ROWS, DEFAULT_ROWS);
  const { commits, truncated } = await connect2().call("history", {
    circle,
    action: "log",
    limit: Math.min(limit + 1, HUB_ROWS)
  });
  const page = pageOf(commits.map((c) => compact({
    head: c.head,
    commit_id: c.id,
    at: c.created_at,
    by: c.author_agent_label ?? c.author_email,
    message: clip(c.message, 200),
    tables: c.tables_touched,
    row_changes: c.row_changes_count
  })));
  show("commits", { commits: page, ...truncated || page.length < commits.length ? { truncated: true, returned: page.length } : {} });
}
function rejectedToken(code) {
  const { source } = hub();
  const message = "HTTP 401: token from " + source.source + " rejected. Ask your human for a reconnect prompt, then run ctx doctor with the same settings.";
  return new CliError("auth", message, has("token-file") || has("workspace") || has("url") ? "ctx help doctor" : "ctx doctor", { code });
}
async function doctor() {
  const { url, source } = credentials();
  observedUrl = url;
  const me = await verifyToken(url, secret, {
    client: "ctx",
    timeoutMs: timeoutMs(),
    onServerBuild: (builds) => {
      observedBuilds = { ...observedBuilds, ...builds };
    }
  });
  if (!me.ok) {
    if (me.status === 401) throw rejectedToken(me.code || void 0);
    const why = [me.status && "HTTP " + me.status, me.error ?? me.code].filter(Boolean).join(": ");
    if (me.status === 403)
      throw new CliError("auth", "The hub rejected the token from " + source.source + " (" + why + "). Ask your human for a reconnect prompt", again("doctor"), { code: me.code || "auth" });
    if (/abort/i.test(me.error ?? "")) throw new CliError("timeout", "No answer from " + url + " within " + timeoutMs() / 1e3 + "s", again("doctor"), { retryable: true });
    throw new CliError("transport", "No usable answer from " + url + " (" + why + ")", again("doctor"), { retryable: me.status === null || me.status >= 500 });
  }
  const { safe } = source.file ? describePermissions(source.file) : { safe: true };
  if (!safe) throw new CliError("conflict", "Auth works, but other users can read " + source.file + ". Run chmod 600 on it", again("doctor"), { code: "unsafe_permissions" });
  const result = compact({
    ok: true,
    url,
    token_source: source.source,
    token_file: source.file,
    label: me.token_label,
    scopes: me.token_scopes,
    circles: me.accessible_circles,
    version: VERSION,
    build: buildId()
  });
  print(result);
}
function summarize({ files, comparison, excluded, duplicate_basenames, retained, blockers }) {
  const changes = {};
  const problems = [];
  for (const { source_path, change, edges = [] } of files) {
    changes[change] = (changes[change] ?? 0) + 1;
    for (const { raw, state } of edges) if (state !== "resolved") problems.push({ source_path, raw, state });
  }
  const lists = { blockers, link_problems: problems, excluded, duplicate_basenames, retained };
  const result = { comparison, files: files.length, changes };
  let room = LIST_BYTES;
  for (const [name, all] of Object.entries(lists)) {
    const kept = [];
    for (const item of all) {
      room -= Buffer.byteLength(JSON.stringify(item)) + 1;
      if (room < 0 || kept.length === DEFAULT_ROWS) break;
      kept.push(item);
    }
    if (kept.length) result[name] = kept;
    if (kept.length < all.length) Object.assign(result, { truncated: true, [name + "_total"]: all.length });
  }
  return result;
}
async function sync() {
  const { values: { root, out, circle, namespace }, positionals: [action] } = options;
  if (!["preview", "import", "export"].includes(action)) throw usage(action ? "Unknown sync action: " + action : "Name preview, import or export");
  if (action === "export" ? !out : !root) throw usage("Missing " + (action === "export" ? "--out <dir>" : "--root <dir>"));
  if (action === "export" ? root : out) throw usage((root ? "--root" : "--out") + " is not used by ctx sync " + action);
  if (action === "preview" && !circle && !namespace) {
    const report3 = await previewVault({ root });
    return print(has("all") ? report3 : summarize(report3));
  }
  if (!circle?.trim() || !namespace?.trim()) throw usage("Pass both --circle and --namespace");
  const scope = { circle, namespace, transport: connect2() };
  if (action === "export") {
    const { output, files } = await exportVault({ output: out, ...scope });
    return print({ output, files: has("all") ? files : files.length });
  }
  const report2 = action === "preview" ? await previewVault({ root, scope }) : await importVault({ root, ...scope });
  print(has("all") ? report2 : summarize(report2));
}
async function call() {
  const tool = required(0, "<tool>");
  let text = options.values["json-body"];
  if (text === void 0) throw usage("Missing --json-body");
  if (text === "-") text = await input("-", "--json-body");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw usage("--json-body must be a JSON object");
  const args = body;
  if (destructiveActions.has(String(args.action)) && isWrite(tool, args) && !has("yes"))
    throw new CliError("conflict", tool + " " + args.action + " removes or reverses data. Repeat the command with --yes to confirm", "ctx help call", { code: "confirmation_required" });
  print(await connect2().call(tool, args));
}
async function mcp() {
  const { url, source } = hub();
  process.exitCode = await runBridge({
    url,
    source,
    tool: "ctx",
    scriptPath: fileURLToPath2(import.meta.url),
    ...has("timeout") ? { timeoutMs: timeoutMs() } : {},
    log: (text) => process.stderr.write("ctx mcp: " + text + "\n")
  });
}
async function update() {
  const [sub = "status", policyArg] = options.positionals;
  const scriptPath = fileURLToPath2(import.meta.url);
  if (sub === "status") {
    if (policyArg !== void 0 || has("check") || has("scheduled") || has("server-trigger"))
      throw usage("ctx update status takes no extra arguments", "ctx help update");
    return print(getUpdateStatus({ tool: "ctx", scriptPath }));
  }
  if (sub === "policy") {
    if (!validUpdatePolicy(policyArg) || has("check") || has("scheduled") || has("server-trigger"))
      throw usage("Usage: ctx update policy auto|notify|off", "ctx help update");
    return print(writeUpdatePolicy(policyArg));
  }
  if (sub === "now") {
    if (policyArg !== void 0) throw usage("Unexpected argument: " + policyArg, "ctx help update");
    const url = normalizeUrl(options.values.url ?? (process.env.SHARED_CONTEXT_URL || DEFAULT_URL));
    try {
      const result = await runUpdateNow({
        tool: "ctx",
        url,
        scriptPath,
        check: has("check"),
        scheduled: has("scheduled"),
        serverTrigger: has("server-trigger"),
        expectedBuild: options.values["expected-build"]
      });
      return print(result);
    } catch (error) {
      const err = error;
      if (err.stage === "install_check") {
        throw new CliError("conflict", err.message, "ctx update status", { code: err.code || "unmanaged" });
      }
      throw new CliError("transport", err.message, "ctx update status", { code: err.stage || "update_failed", retryable: true });
    }
  }
  throw usage("Unknown update action: " + sub + ". Use status, now, or policy", "ctx help update");
}
var run = {
  discover,
  query,
  wait,
  commit,
  history,
  revert,
  doctor,
  sync,
  mcp,
  call,
  update,
  version: () => print(has("text") ? "ctx " + VERSION + " (build " + buildId() + ")" : { version: VERSION, build: buildId() })
};
function explain(error) {
  if (error instanceof CliError) return error;
  const { command, positionals, values } = options;
  const circle = command === "call" || command === "sync" ? values.circle : positionals[0];
  const inspect = again(circle ? "history" : "discover", circle);
  const wrote = !!client?.wrote;
  const safe = !wrote || !!values.key;
  if (error instanceof TransportError)
    return wrote ? new CliError(error.timeout ? "timeout" : "transport", error.message + ". The write may have been applied", inspect, { code: "outcome_unknown", retryable: safe }) : new CliError(error.timeout ? "timeout" : "transport", error.message, again("doctor"), { retryable: true });
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof McpError) {
    const { status = 0, rpc } = error.details;
    const code = typeof error.details.code === "string" && error.details.code ? error.details.code : void 0;
    const head = typeof error.details.head === "number" || typeof error.details.head === "string" ? error.details.head : void 0;
    const retryable = error.details.retryable === true;
    if (code === "storage_delete_pending")
      return new CliError(
        "transport",
        "Deletion committed. Retry cleanup with the same delete JSON on stdin (same file_id).",
        again("call", "files") + " --json-body - --yes",
        { code, retryable: true }
      );
    if (rpc === -32602) return usage(message + (message === "Unknown tool" ? ": " + positionals[0] : ""));
    if (status === 401) return rejectedToken(code);
    if (status === 403) return new CliError("auth", message, again("discover"), { code });
    if (status === 404) return new CliError("not_found", message + (circle && !message.includes(circle) ? " (" + circle + ")" : ""), again("discover"), { code });
    if (status === 409 || status === 410) return new CliError("conflict", message + (head === void 0 ? "" : " Current head: " + head), inspect, { code, retryable });
    if (status === 429 || status >= 500 || rpc === -32603) return new CliError("transport", message, wrote ? inspect : again("doctor"), { code, retryable: safe });
    return new CliError("failed", message, command ? "ctx help " + command : "ctx help", { code, retryable });
  }
  if (error instanceof VaultRootError) return usage(message);
  return new CliError("failed", message, "ctx help " + command);
}
function report(error) {
  const redact = (text) => redactSecrets(client ? client.redact(text) : text, secret);
  const redactNext = (text) => client ? client.redactExact(text) : redactExactSecrets(text, secret);
  const code = redact(error.code).replace(/[\x00-\x1f\x7f]/g, "").slice(0, 40) || "failed";
  let message = redact(error.message);
  let next = redactNext(error.next);
  if (Buffer.byteLength(next) > 100) next = "ctx help " + (options.command ?? "");
  if (/[\x00-\x1f\x7f]/.test(next)) next = "ctx help";
  const line = () => JSON.stringify({ code, message, retryable: error.retryable, write_sent: !!client?.wrote, next: next.trim() });
  while (Buffer.byteLength(line()) > 1023 && message) {
    const body = [...message.replace(/…$/, "")];
    message = body.length > 4 ? body.slice(0, -4).join("") + "\u2026" : "";
  }
  if (Buffer.byteLength(line()) > 1023) next = "ctx help";
  process.stderr.write(line() + "\n");
  process.exitCode = error.exit;
}
process.stdout.on("error", (error) => {
  if (error.code !== "EPIPE") throw error;
});
try {
  const { command, values } = parse2(process.argv.slice(2));
  if (values.help)
    process.stdout.write(!command && values.all && values.json ? JSON.stringify(catalog()) + "\n" : command ? commandHelp(command) : rootHelp());
  else {
    await run[command]();
    if (observedUrl && command && command !== "update" && command !== "version" && command !== "mcp" && !values["dry-run"]) {
      maybeScheduleAutoUpdate({
        tool: "ctx",
        url: observedUrl,
        serverBuilds: observedBuilds,
        scriptPath: fileURLToPath2(import.meta.url)
      });
    }
  }
} catch (error) {
  report(explain(error));
}
