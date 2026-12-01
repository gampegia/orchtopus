import { describe, expect, it } from 'vitest';
import { requireSystemRoot, systemRootDir } from './system-root';

describe('system root', () => {
  it('accepts a drive path', () => {
    expect(requireSystemRoot('C:\\Windows')).toBe('C:\\Windows');
    expect(systemRootDir({ SystemRoot: 'D:\\WINNT' })).toBe('D:\\WINNT');
    expect(systemRootDir({})).toBe('C:\\Windows');
  });
  it.each([
    '\\Windows',
    '/Windows',
    '\\\\host\\share',
    '\\\\?\\C:\\Windows',
    'Windows',
    'C:Windows',
  ])('rejects %s', (value) => {
    expect(() => requireSystemRoot(value)).toThrow();
    expect(() => systemRootDir({ SystemRoot: value })).toThrow();
  });
});
