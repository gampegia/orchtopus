// Value checks shared by the wire formats (envelopes, signed bodies, park records).
// Pure: the guard bundle inlines it, so it imports nothing.

/** A non-empty string. */
export function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Only the `toISOString()` form: the app compares times as text, so an offset or a missing
 * fraction would sort wrong.
 */
export function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

/** What a cut text ends with. */
export const TRUNCATED_MARKER = ' [truncated]';

/**
 * The text cut to at most `max` UTF-16 code units, the marker included; a surrogate pair is
 * never cut in half. Text that fits stays as it is.
 */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - TRUNCATED_MARKER.length);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}${TRUNCATED_MARKER}`;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A SHA-256 digest as 64 lowercase hex characters. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}
