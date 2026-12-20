export function isJsonContentType(value?: string) {
  return value?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}
