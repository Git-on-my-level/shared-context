// Builds the two files the hub serves for download: public/ctx.mjs and public/sc-mcp.mjs.
// Run `npm run build:cli` after changing bin/ or the package version. test/ctx.test.ts fails when they are stale.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const path = (name) => join(root, name);

/** The bundled ctx CLI: one file, no dependencies, Node 18+. */
export async function bundleCtx() {
  const { outputFiles } = await build({
    entryPoints: [path('bin/cli/ctx.ts')],
    absWorkingDir: root,
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    define: { CTX_BUNDLE: 'true' },
    banner: { js: '#!/usr/bin/env node\n// ctx: CLI for a Shared Context hub. Zero dependencies, Node 18+. Built from bin/cli by `npm run build:cli`.' },
  });
  return outputFiles[0].text;
}

export function stampScMcp() {
  const { version } = JSON.parse(readFileSync(path('package.json'), 'utf8'));
  return readFileSync(path('bin/sc-mcp.mjs'), 'utf8').replace(/^export const VERSION = .*$/m, "export const VERSION = '" + version + "';");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const bridge = stampScMcp();
  for (const name of ['bin/sc-mcp.mjs', 'public/sc-mcp.mjs']) writeFileSync(path(name), bridge);
  writeFileSync(path('public/ctx.mjs'), await bundleCtx());
  chmodSync(path('public/ctx.mjs'), 0o755);
}
