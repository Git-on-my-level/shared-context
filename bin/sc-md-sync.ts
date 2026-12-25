#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// Deprecated: a thin wrapper around `ctx sync`, which also resolves workspace tokens and the default hub URL.
console.error('sc-md-sync is deprecated, use: ctx sync');
const args = process.argv.slice(2);
process.argv.splice(2, args.length, 'sync', ...args, ...(args.length ? ['--all'] : []));
await import(new URL('../public/ctx.mjs', import.meta.url).href);
