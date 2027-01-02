import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from './runner.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

test('the repository has no GitHub workflows', async () => {
  assert.equal(existsSync(join(root, '.github/workflows')), false);
});

test('ALLOWED_EMAILS and the Neon driver stay deleted', async () => {
  for (const manifest of ['package.json', 'package-lock.json']) assert.doesNotMatch(read(manifest), /@neondatabase\/serverless/, manifest);
  for (const dir of ['src', 'scripts', 'dev', 'bin'])
    for (const file of readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })) {
      if (!/\.m?[jt]s$/.test(file)) continue;
      const source = read(join(dir, file));
      assert.doesNotMatch(source, /@neondatabase\/serverless/, file);
      if (dir === 'src') assert.doesNotMatch(source, /ALLOWED_EMAILS/, file);
    }
  assert.doesNotMatch(read('wrangler.toml'), /ALLOWED_EMAILS/);
});

test('AGENTS.md states the number of bindings and vars in wrangler.toml', async () => {
  const toml = read('wrangler.toml');
  const vars = /^\[vars\]\n([\s\S]*?)^\[/m.exec(toml)![1].match(/^[A-Z]\w* *=/gm)!;
  const bindings = [...toml.matchAll(/^(?:binding|name) = "([A-Z_0-9]+)"$/gm)].map(match => match[1]);
  assert.deepEqual(bindings.toSorted(), ['ASSETS', 'CF_VERSION_METADATA', 'EMAIL', 'HEAD_CACHE', 'HYPERDRIVE']);
  const stated = /keeps all (\d+) Cloudflare Worker bindings and vars/.exec(read('AGENTS.md'))![1];
  assert.equal(vars.length + bindings.length, Number(stated));
});
