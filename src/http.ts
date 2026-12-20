export function isJsonContentType(value?: string) {
  return value?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

/** Strict CSP for every HTML document the Worker serves. The SPA has no inline script, style or handler. */
export const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
