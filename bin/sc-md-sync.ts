#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util';
import { exportVault, importVault, previewVault } from './md-sync/migration.ts';
import { VaultRootError } from './md-sync/vault.ts';
import { streamableHttp } from './md-sync/mcp.ts';

const help = `Usage:
  sc-md-sync preview --root <path> [--circle <circle> --namespace <name>]
  sc-md-sync import --root <path> --circle <circle> --namespace <name>
  sc-md-sync export --output <path> --circle <circle> --namespace <name>

Remote commands use SHARED_CONTEXT_TOKEN and --url (or SHARED_CONTEXT_URL).
Use a stable namespace for each source vault. Results are JSON.`;

class UsageError extends Error {}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      url: { type: 'string' },
      root: { type: 'string' },
      output: { type: 'string' },
      circle: { type: 'string' },
      namespace: { type: 'string' },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  const [command] = positionals;
  if (positionals.length !== 1 || !['preview', 'import', 'export'].includes(command)) throw new UsageError(help);
  if (command !== 'export' && !values.root) throw new UsageError('--root is required');
  if (command === 'export' && !values.output) throw new UsageError('--output is required');
  if (command === 'preview' && !values.circle && !values.namespace) {
    console.log(JSON.stringify(await previewVault({ root: values.root! }), null, 2));
    return;
  }
  if (!values.circle?.trim() || !values.namespace?.trim())
    throw new UsageError('--circle and --namespace are required for remote operations');
  const url = values.url ?? process.env.SHARED_CONTEXT_URL;
  if (!url) throw new UsageError('Set --url or SHARED_CONTEXT_URL for remote operations');
  let transport;
  try {
    transport = streamableHttp(url, process.env.SHARED_CONTEXT_TOKEN ?? '');
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const scope = { circle: values.circle, namespace: values.namespace, transport };
  const result = command === 'preview' ? await previewVault({ root: values.root!, scope })
    : command === 'import' ? await importVault({ root: values.root!, ...scope })
    : await exportVault({ output: values.output!, ...scope });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error('sc-md-sync: ' + error.message);
  process.exitCode = error instanceof UsageError || error instanceof VaultRootError ||
    (typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')) ? 2 : 1;
});
