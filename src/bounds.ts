const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const LIST_BYTES = 32 * 1024;
export const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length;

// JSON.parse rounds integers past 2^53, so distinct bigint keys can collapse into one. Keep those as their exact text.
// Postgres prints float8 values this large with an exponent, and they stay numbers.
export function parseExact(text: string) {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER && context?.source && !/e/i.test(context.source)
      ? context.source : value);
}

// Largest n in [0, max] that fits, assuming 0 does.
export function largestFit(max: number, fits: (n: number) => boolean) {
  let low = 0,
    high = max + 1;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
}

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
