const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const LIST_BYTES = 32 * 1024;
export const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length;

export function clipText(value: string, limit: number) {
  if (value.length <= limit / 3) return value;
  const bytes = utf8.encode(value);
  if (bytes.length <= limit) return value;
  let end = limit;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end));
}

export function previewText(value: string, limit: number) {
  return clipText(value.replace(/\s+/g, ' ').trim(), limit);
}

export function takeWithin<T>(items: Iterable<T>, budget: number) {
  const kept: T[] = [];
  for (const item of items) {
    budget -= jsonBytes(item) + Number(kept.length > 0);
    if (budget < 0) return { kept, truncated: true };
    kept.push(item);
  }
  return { kept, truncated: false };
}
