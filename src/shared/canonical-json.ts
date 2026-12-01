// Canonical JSON for hashes and signatures: keys sorted at every depth (UTF-16 code unit order),
// no whitespace, strings as JSON.stringify writes them. The caller encodes the text as UTF-8.
// Pure: the guard bundle inlines it, so it imports nothing.

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Throws for anything JSON cannot carry exactly: NaN, infinities, functions, symbols, bigints,
 * sparse arrays,
 * `undefined` outside an object field, and objects that are not plain (Date, Map, class
 * instances). An object field whose value is `undefined` is left out, as in JSON.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: number is not finite');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        if (Object.keys(value).length !== value.length) {
          throw new TypeError('canonicalJson: sparse array');
        }
        return `[${value.map((item: unknown) => canonicalJson(item)).join(',')}]`;
      }
      if (!isPlainObject(value)) throw new TypeError('canonicalJson: not a plain object');
      const record = value as Record<string, unknown>;
      const fields = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
      return `{${fields.join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: ${typeof value} has no JSON form`);
  }
}
