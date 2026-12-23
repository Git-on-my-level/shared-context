export function sqlError(error: unknown) {
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' ||
      !/^(?:(?:22|23|40|42)[0-9A-Z]{3}|55P03|P0001|57014)$/.test(error.code)) return;

  const sqlstate = error.code;
  // Postgres aborted the transaction on these concurrency errors, so callers can retry it.
  const busy = sqlstate.startsWith('40') || sqlstate === '55P03';
  const conflict = busy || sqlstate.startsWith('23');
  return {
    error: error.message.slice(0, 500),
    status: conflict ? 409 as const : 400 as const,
    code: busy ? 'lock_conflict' : conflict ? 'constraint_violation' : 'invalid_sql',
    ...(busy ? { retryable: true } : {}),
    sqlstate,
    untrusted_content: true,
  };
}
