export function isJsonContentType(value?: string) {
  return value?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

/** Strict CSP for every HTML document the Worker serves. The SPA has no inline script, style or handler. */
export const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

export const nulInput = 'Input must not contain NUL bytes';

export function containsNul(value: unknown) {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string' && item.includes('\0')) return true;
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) pending.push(item[i]);
    } else if (item !== null && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        if (key.includes('\0')) return true;
        pending.push(child);
      }
    }
  }
  return false;
}
