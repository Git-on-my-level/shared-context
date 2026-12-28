import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliBuildHeader, cliManifest } from '../src/cli-manifest.ts';
import { inspectInstall, parseServerCliBuild } from '../bin/sc-mcp.mjs';
import { origin, setup } from './fixture.ts';
import { test } from './runner.ts';

const root = join(import.meta.dirname, '..');
const ctxDist = join(root, 'public', 'ctx.mjs');
const scMcpDist = join(root, 'public', 'sc-mcp.mjs');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

async function runBin(
  script: string,
  args: string[],
  { env = {}, home, stdin = '' }: { env?: Record<string, string>; home: string; stdin?: string },
) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { code, stdout, stderr };
}

async function startUpdateHub(opts: {
  ctxBody: string;
  scMcpBody: string;
  manifestOverrides?: {
    ctxSha?: string;
    scMcpSha?: string;
    ctxUrl?: string;
    scMcpUrl?: string;
  };
  advertiseHeader?: string;
}) {
  const ctxSha = opts.manifestOverrides?.ctxSha ?? sha256(opts.ctxBody);
  const scMcpSha = opts.manifestOverrides?.scMcpSha ?? sha256(opts.scMcpBody);
  const header = opts.advertiseHeader ?? `ctx=${ctxSha.slice(0, 12)},sc-mcp=${scMcpSha.slice(0, 12)}`;
  const requests: string[] = [];

  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? '/';
    requests.push(rawUrl);
    const parsedReq = new URL(rawUrl, 'http://127.0.0.1');
    const url = parsedReq.pathname;
    const addr = server.address() as { port: number };
    const hubOrigin = `http://127.0.0.1:${addr.port}`;

    if (url === '/.well-known/mcp.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'shared-context',
          cli: {
            url: opts.manifestOverrides?.ctxUrl ?? `${hubOrigin}/ctx.mjs`,
            version: '1.1.0',
            build: ctxSha.slice(0, 12),
            sha256: ctxSha,
            runtime: 'node>=18',
          },
          stdio_bridge: {
            url: opts.manifestOverrides?.scMcpUrl ?? `${hubOrigin}/sc-mcp.mjs`,
            version: '1.1.0',
            build: scMcpSha.slice(0, 12),
            sha256: scMcpSha,
            runtime: 'node>=18',
          },
        }),
      );
      return;
    }
    if (url === '/ctx.mjs') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(opts.ctxBody);
      return;
    }
    if (url === '/sc-mcp.mjs') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(opts.scMcpBody);
      return;
    }
    if (url === '/api/me') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-shared-context-cli-build': header,
      });
      res.end(JSON.stringify({ user: { id: 'u1' }, token: { id: 't1', label: 'Bot', scopes: ['read'] }, circles: [] }));
      return;
    }
    if (url === '/mcp') {
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-shared-context-cli-build': header,
      });
      if (body.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25' } }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    ctxSha,
    scMcpSha,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function makeManagedInstall() {
  const dir = mkdtempSync(join(tmpdir(), 'sc-update-test-'));
  const binDir = join(dir, 'bin');
  const home = join(dir, 'home');
  const configDir = join(home, '.config', 'shared-context');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const ctxFile = join(binDir, 'ctx.mjs');
  const ctxLink = join(binDir, 'ctx');
  copyFileSync(ctxDist, ctxFile);
  chmodSync(ctxFile, 0o755);
  symlinkSync('ctx.mjs', ctxLink);

  const scMcpFile = join(binDir, 'sc-mcp.mjs');
  const scMcpLink = join(binDir, 'sc-mcp');
  copyFileSync(scMcpDist, scMcpFile);
  chmodSync(scMcpFile, 0o755);
  symlinkSync('sc-mcp.mjs', scMcpLink);

  writeFileSync(join(configDir, 'team.token'), 'sc_' + 'a'.repeat(43) + '\n', { mode: 0o600 });

  return {
    dir,
    home,
    configDir,
    ctxFile,
    ctxLink,
    scMcpFile,
    scMcpLink,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

async function waitFor(fn: () => boolean, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return fn();
}

test('hub publishes CLI SHA-256 digests in /.well-known/mcp.json and X-Shared-Context-Cli-Build headers', async () => {
  const f = await setup();
  const meta = await (await f.request('/.well-known/mcp.json')).json() as any;
  assert.equal(meta.cli.url, origin + '/ctx.mjs');
  assert.equal(meta.cli.build, cliManifest.ctx.build);
  assert.equal(meta.cli.sha256, cliManifest.ctx.sha256);
  assert.equal(meta.stdio_bridge.url, origin + '/sc-mcp.mjs');
  assert.equal(meta.stdio_bridge.build, cliManifest.scMcp.build);
  assert.equal(meta.stdio_bridge.sha256, cliManifest.scMcp.sha256);

  const health = await f.request('/api/health');
  assert.equal(health.headers.get('x-shared-context-cli-build'), cliBuildHeader);
  const me = await f.request('/api/me', { headers: { authorization: 'Bearer ' + f.token.token } });
  assert.equal(me.headers.get('x-shared-context-cli-build'), cliBuildHeader);
  const mcpRes = await f.rpc(f.token.token, 'initialize');
  assert.equal(mcpRes.headers.get('x-shared-context-cli-build'), cliBuildHeader);

  const ctxDownload = await f.request('/ctx.mjs');
  assert.equal(ctxDownload.headers.get('x-shared-context-cli-sha256'), cliManifest.ctx.sha256);
  assert.equal(ctxDownload.headers.get('cache-control'), 'public, no-cache');
  const scMcpDownload = await f.request('/sc-mcp.mjs');
  assert.equal(scMcpDownload.headers.get('x-shared-context-cli-sha256'), cliManifest.scMcp.sha256);
  assert.equal(scMcpDownload.headers.get('cache-control'), 'public, no-cache');

  assert.deepEqual(parseServerCliBuild(cliBuildHeader), {
    ctx: cliManifest.ctx.build,
    'sc-mcp': cliManifest.scMcp.build,
  });
  assert.deepEqual(parseServerCliBuild('ctx=bad,sc-mcp=0123456789ab,other=ffffffffffff'), {
    'sc-mcp': '0123456789ab',
  });
});

test('repo checkouts report unmanaged (repo_checkout) and refuse in-place update', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sc-repo-home-'));
  try {
    const ctxStatus = await runBin(join(root, 'bin', 'ctx'), ['update', 'status'], { home });
    assert.equal(ctxStatus.code, 0, ctxStatus.stderr);
    const parsedCtx = JSON.parse(ctxStatus.stdout);
    assert.equal(parsedCtx.managed, false);
    assert.equal(parsedCtx.unmanaged_reason, 'repo_checkout');

    const scStatus = await runBin(join(root, 'bin', 'sc-mcp.mjs'), ['update', 'status', '--json'], { home });
    assert.equal(scStatus.code, 0, scStatus.stderr);
    const parsedSc = JSON.parse(scStatus.stdout);
    assert.equal(parsedSc.managed, false);
    assert.equal(parsedSc.unmanaged_reason, 'repo_checkout');

    const refused = await runBin(join(root, 'bin', 'ctx'), ['update', 'now'], { home });
    assert.equal(refused.code, 4);
    assert.equal(JSON.parse(refused.stderr).code, 'repo_checkout');

    // hostctl-managed checkouts report hostctl_managed explicitly.
    const hostctlDir = join(home, 'hostctl', 'config-source', 'checkout', 'shared', 'shared-context');
    mkdirSync(hostctlDir, { recursive: true });
    const hostctlCtx = join(hostctlDir, 'ctx');
    copyFileSync(ctxDist, hostctlCtx);
    const hostctlInfo = inspectInstall(hostctlCtx);
    assert.equal(hostctlInfo.managed, false);
    assert.equal(hostctlInfo.unmanagedReason, 'hostctl_managed');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('managed ctx and sc-mcp update now: check, upgrade atomically preserving symlink, and idempotent re-run', { timeout: 30_000 }, async () => {
  const inst = makeManagedInstall();
  const newCtx = readFileSync(ctxDist, 'utf8') + '\n// release-v2-ctx\n';
  const newScMcp = readFileSync(scMcpDist, 'utf8') + '\n// release-v2-sc-mcp\n';
  const hub = await startUpdateHub({ ctxBody: newCtx, scMcpBody: newScMcp });

  try {
    // Policy persistence and env override.
    const setOff = await runBin(inst.ctxLink, ['update', 'policy', 'notify'], { home: inst.home });
    assert.equal(setOff.code, 0, setOff.stderr);
    assert.equal(JSON.parse(setOff.stdout).policy, 'notify');

    const envOverride = await runBin(inst.ctxLink, ['update', 'status'], {
      home: inst.home,
      env: { SHARED_CONTEXT_AUTO_UPDATE: 'off' },
    });
    assert.equal(JSON.parse(envOverride.stdout).policy, 'off');
    assert.equal(JSON.parse(envOverride.stdout).policy_source, 'env');

    // Read-only --check sees update without mutating.
    const check = await runBin(inst.ctxLink, ['update', 'now', '--check', '--url', hub.origin], { home: inst.home });
    assert.equal(check.code, 0, check.stderr);
    const checkData = JSON.parse(check.stdout);
    assert.equal(checkData.update_available, true);
    assert.equal(checkData.latest_build, hub.ctxSha.slice(0, 12));
    assert.equal(sha256(readFileSync(inst.ctxFile, 'utf8')), cliManifest.ctx.sha256);

    // Explicit update now upgrades ctx atomically and preserves symlink.
    const upgraded = await runBin(inst.ctxLink, ['update', 'now', '--url', hub.origin], { home: inst.home });
    assert.equal(upgraded.code, 0, upgraded.stderr);
    const upgradedData = JSON.parse(upgraded.stdout);
    assert.equal(upgradedData.updated, true);
    assert.equal(upgradedData.build, hub.ctxSha.slice(0, 12));
    assert.equal(lstatSync(inst.ctxLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(inst.ctxLink), 'ctx.mjs');
    assert.equal(sha256(readFileSync(inst.ctxFile, 'utf8')), hub.ctxSha);

    // Second run is a clean idempotent no-op.
    const repeat = await runBin(inst.ctxLink, ['update', 'now', '--url', hub.origin], { home: inst.home });
    assert.equal(repeat.code, 0, repeat.stderr);
    assert.equal(JSON.parse(repeat.stdout).already_current, true);

    // Same for sc-mcp.
    const scUp = await runBin(inst.scMcpLink, ['update', 'now', '--json', '--url', hub.origin], { home: inst.home });
    assert.equal(scUp.code, 0, scUp.stderr);
    assert.equal(JSON.parse(scUp.stdout).updated, true);
    assert.equal(sha256(readFileSync(inst.scMcpFile, 'utf8')), hub.scMcpSha);
    assert.equal(lstatSync(inst.scMcpLink).isSymbolicLink(), true);
  } finally {
    await hub.close();
    inst.cleanup();
  }
});

test('security and integrity guards: SHA-256 mismatch, broken probe, and cross-origin URL abort safely', { timeout: 30_000 }, async () => {
  const inst = makeManagedInstall();
  const originalCtx = readFileSync(inst.ctxFile, 'utf8');

  // 1. SHA-256 mismatch aborts before touching the binary.
  const badShaHub = await startUpdateHub({
    ctxBody: originalCtx + '\n// tampered\n',
    scMcpBody: readFileSync(scMcpDist, 'utf8'),
    manifestOverrides: { ctxSha: 'f'.repeat(64) },
  });
  try {
    const res = await runBin(inst.ctxLink, ['update', 'now', '--url', badShaHub.origin], { home: inst.home });
    assert.equal(res.code, 6);
    assert.equal(JSON.parse(res.stderr).code, 'verify_sha256');
    assert.equal(readFileSync(inst.ctxFile, 'utf8'), originalCtx);
  } finally {
    await badShaHub.close();
  }

  // 2. Candidate with syntax error fails --version probe before swap.
  const brokenCandidate = '#!/usr/bin/env node\nthrow new Error("broken");\n';
  const badProbeHub = await startUpdateHub({
    ctxBody: brokenCandidate,
    scMcpBody: readFileSync(scMcpDist, 'utf8'),
  });
  try {
    const res = await runBin(inst.ctxLink, ['update', 'now', '--url', badProbeHub.origin], { home: inst.home });
    assert.equal(res.code, 6);
    assert.equal(JSON.parse(res.stderr).code, 'probe');
    assert.equal(readFileSync(inst.ctxFile, 'utf8'), originalCtx);
  } finally {
    await badProbeHub.close();
  }

  // 3. Cross-origin download URL in manifest is refused.
  const crossOriginHub = await startUpdateHub({
    ctxBody: originalCtx + '\n// other\n',
    scMcpBody: readFileSync(scMcpDist, 'utf8'),
    manifestOverrides: { ctxUrl: 'https://evil.example/ctx.mjs' },
  });
  try {
    const res = await runBin(inst.ctxLink, ['update', 'now', '--url', crossOriginHub.origin], { home: inst.home });
    assert.equal(res.code, 6);
    assert.equal(JSON.parse(res.stderr).code, 'manifest_origin');
    assert.equal(readFileSync(inst.ctxFile, 'utf8'), originalCtx);
  } finally {
    await crossOriginHub.close();
    inst.cleanup();
  }
});

test('invocation-triggered background auto-update runs detached for managed ctx and sc-mcp and respects CI/off', { timeout: 30_000 }, async () => {
  const inst = makeManagedInstall();
  const newCtx = readFileSync(ctxDist, 'utf8') + '\n// bg-update-ctx\n';
  const newScMcp = readFileSync(scMcpDist, 'utf8') + '\n// bg-update-sc-mcp\n';
  const hub = await startUpdateHub({ ctxBody: newCtx, scMcpBody: newScMcp });

  try {
    // Under CI=1, doctor succeeds cleanly and does NOT trigger background update.
    const ciDoc = await runBin(inst.ctxLink, ['doctor', '--workspace', 'team', '--url', hub.origin], {
      home: inst.home,
      env: { CI: '1' },
    });
    assert.equal(ciDoc.code, 0, ciDoc.stderr);
    assert.equal(ciDoc.stderr, '');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(sha256(readFileSync(inst.ctxFile, 'utf8')), cliManifest.ctx.sha256);

    // Without CI, default policy=auto triggers detached background update on X-Shared-Context-Cli-Build mismatch.
    const liveDoc = await runBin(inst.ctxLink, ['doctor', '--workspace', 'team', '--url', hub.origin], {
      home: inst.home,
    });
    assert.equal(liveDoc.code, 0, liveDoc.stderr);
    assert.equal(liveDoc.stderr, '');
    assert.equal(JSON.parse(liveDoc.stdout).ok, true);

    const ctxUpdated = await waitFor(
      () =>
        sha256(readFileSync(inst.ctxFile, 'utf8')) === hub.ctxSha &&
        !existsSync(join(inst.configDir, 'update-ctx.lock')),
    );
    assert.equal(ctxUpdated, true, 'detached worker should update managed ctx.mjs and release lock');
    assert.ok(
      hub.requests.some((r) => r === `/.well-known/mcp.json?b=${hub.ctxSha.slice(0, 12)}`),
      'server-triggered manifest fetch should bust edge cache with ?b=<build>',
    );
    assert.ok(
      hub.requests.some((r) => r === `/ctx.mjs?b=${hub.ctxSha.slice(0, 12)}`),
      'download fetch should bust edge cache with ?b=<build>',
    );

    // Managed sc-mcp bridge also triggers detached background update on successful /mcp reply without disrupting stdio.
    const bridgeRun = await runBin(
      inst.scMcpLink,
      ['--workspace', 'team', '--url', hub.origin],
      {
        home: inst.home,
        stdin: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n',
      },
    );
    assert.equal(bridgeRun.code, 0, bridgeRun.stderr);
    const rpcReply = JSON.parse(bridgeRun.stdout.trim());
    assert.equal(rpcReply.result.protocolVersion, '2025-11-25');

    const scUpdated = await waitFor(
      () =>
        sha256(readFileSync(inst.scMcpFile, 'utf8')) === hub.scMcpSha &&
        !existsSync(join(inst.configDir, 'update-sc-mcp.lock')),
    );
    assert.equal(scUpdated, true, 'detached worker should update managed sc-mcp.mjs and release lock');
  } finally {
    await hub.close();
    inst.cleanup();
  }
});
