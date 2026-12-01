import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical-json';

describe('canonicalJson', () => {
  it('sorts keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
    );
  });

  it('keeps array order and non-ASCII as UTF-8', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJson({ name: 'Grüße ✓ 日本' })).toBe('{"name":"Grüße ✓ 日本"}');
    expect(Buffer.from(canonicalJson('é'), 'utf8')).toEqual(Buffer.from([0x22, 0xc3, 0xa9, 0x22]));
    expect(canonicalJson({ s: 'a"b\\c\n' })).toBe('{"s":"a\\"b\\\\c\\n"}');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(true)).toBe('true');
  });

  it('gives the same text for the same value whatever the key order', () => {
    expect(canonicalJson({ x: 1, y: { b: 2, a: 1 } })).toBe(
      canonicalJson({ y: { a: 1, b: 2 }, x: 1 }),
    );
  });

  it('throws on NaN and functions', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow();
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => canonicalJson({ f: () => 1 })).toThrow();
    expect(() => canonicalJson([() => 1])).toThrow();
    expect(() => canonicalJson([undefined])).toThrow();
    expect(() => canonicalJson(undefined)).toThrow();
    expect(() => canonicalJson(10n)).toThrow();
    expect(() => canonicalJson(new Date(0))).toThrow();
  });

  it('throws on a sparse array', () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(() => canonicalJson([, 1])).toThrow();
    const holes: unknown[] = [];
    holes.length = 2;
    expect(() => canonicalJson({ a: holes })).toThrow();
  });

  it('leaves out object fields whose value is undefined, as JSON does', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});
