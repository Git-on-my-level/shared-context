#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util';
import { exportVault, importVault, previewVault } from './md-sync/migration.ts';
import { streamableHttp } from './md-sync/mcp.ts';

const help = `Usage:
  sc-md-sync preview --root <path> [--circle <circle> --namespace <name>]
  sc-md-sync import --root <path> --circle <circle> --namespace <name>
  sc-md-sync export --output <path> --circle <circle> --namespace <name>

Remote commands use SHARED_CONTEXT_TOKEN and --url (or SHARED_CONTEXT_URL).
Use a stable namespace for each source vault. Results are JSON.`;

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
  if (positionals.length !== 1 || !['preview', 'import', 'export'].includes(command)) throw Error(help);
  if (command !== 'export' && !values.root) throw Error('--root is required');
  if (command === 'export' && !values.output) throw Error('--output is required');
  if (command === 'preview' && !values.circle && !values.namespace) {
    console.log(JSON.stringify(await previewVault({ root: values.root! }), null, 2));
    return;
  }
  if (!values.circle || !values.namespace) throw Error('--circle and --namespace are required for remote operations');
  const url = values.url ?? process.env.SHARED_CONTEXT_URL;
  if (!url) throw Error('Set --url or SHARED_CONTEXT_URL for remote operations');
  const scope = {
    circle: values.circle,
    namespace: values.namespace,
    transport: streamableHttp(url, process.env.SHARED_CONTEXT_TOKEN ?? ''),
  };
  const result = command === 'preview' ? await previewVault({ root: values.root!, scope })
    : command === 'import' ? await importVault({ root: values.root!, ...scope })
    : await exportVault({ output: values.output!, ...scope });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error('sc-md-sync: ' + error.message);
  process.exitCode = 1;
});
