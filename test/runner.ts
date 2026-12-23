// Share the HTTP suite with Node's native runner for offline diagnostics.
// Vitest remains the default runner and owns test registration under Vitest.
type Register = {
  (name: string, fn: () => Promise<void>): void;
  (name: string, options: { timeout: number }, fn: () => Promise<void>): void;
};
export const test: Register =
  process.env.SHARED_CONTEXT_NODE_TEST === '1'
    ? (await import('node:test')).test
    : (await import('vitest')).test;
