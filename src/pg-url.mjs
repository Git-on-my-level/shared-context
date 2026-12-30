// libpq understands "system". node-postgres treats it as a file path.
// Keep verify-full and every other option, including explicit CA paths.
export function sanitizePgConnectionString(connectionString) {
  const url = new URL(connectionString);
  if (!url.searchParams.has('sslrootcert', 'system')) return connectionString;
  url.searchParams.delete('sslrootcert', 'system');
  return url.href;
}
