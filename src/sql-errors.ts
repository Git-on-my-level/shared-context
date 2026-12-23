export function sqlError(error: unknown, callerSql = true) {
  if (!(error instanceof Error)) return;

  const sqlstate = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  const mapped = sqlstate && /^(?:(?:0A|21|22|23|40|42|54)[0-9A-Z]{3}|2BP01|53200|08P01|55P03|P0001|57014)$/.test(sqlstate);
  // PGlite can surface a failed parse as a follow-up error about the unnamed statement.
  const fallback = callerSql && (
    ((!sqlstate || sqlstate === '26000') && error.message === 'unnamed prepared statement does not exist') ||
    (!sqlstate && /^(?:out of memory|stack depth limit exceeded|bind message supplies \d+ parameters?, but prepared statement "" requires \d+)$/.test(error.message))
  );
  if (!mapped && !fallback) return;

  // Postgres aborted the transaction on these concurrency errors, so callers can retry it.
  const busy = sqlstate?.startsWith('40') || sqlstate === '55P03';
  if (sqlstate === '2BP01') return {
    error: 'Remove dependent objects before making this schema change',
    status: 409 as const, code: 'dependent_objects', sqlstate, untrusted_content: true,
  };
  const conflict = busy || sqlstate?.startsWith('23');
  return {
    error: error.message.slice(0, 500),
    status: conflict ? 409 as const : 400 as const,
    code: busy ? 'lock_conflict' : conflict ? 'constraint_violation' : 'invalid_sql',
    ...(busy ? { retryable: true } : {}),
    ...(sqlstate ? { sqlstate } : {}),
    untrusted_content: true,
  };
}
