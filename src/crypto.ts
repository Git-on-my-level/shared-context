const encoder = new TextEncoder();
export const bytes = (s: string) => encoder.encode(s);
export const hex = (b: Uint8Array) => Array.from(b, (n) => n.toString(16).padStart(2, '0')).join('');
export const base64 = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
export const random = () => base64(crypto.getRandomValues(new Uint8Array(32)));
export const digest = async (s: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(s)));
export const hash = async (s: string) => hex(await digest(s));
export const hmacKey = (key: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
export const hmac = async (key: Uint8Array<ArrayBuffer>, s: string) =>
  new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(key), bytes(s)));
export const unbase64 = (s: string) =>
  Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (ch) => ch.charCodeAt(0));
