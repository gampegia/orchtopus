import { describe, expect, it } from 'vitest';
import { countOf, formatBytes, formatCount } from './format';

describe('formatCount', () => {
  it('groups thousands with commas', () => {
    expect(formatCount(14600)).toBe('14,600');
    expect(formatCount(0)).toBe('0');
    expect(formatCount(999)).toBe('999');
    expect(formatCount(1_234_567)).toBe('1,234,567');
  });
});

describe('formatBytes', () => {
  it('uses binary units, one decimal below 10, none above', () => {
    expect(formatBytes(7 * 1024 * 1024)).toBe('7 MB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(168)).toBe('168 B');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(12.4 * 1024)).toBe('12 KB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3 GB');
    expect(formatBytes(1023 * 1024)).toBe('1,023 KB');
    expect(formatBytes(1023.99 * 1024)).toBe('1 MB');
  });
});

describe('countOf', () => {
  it('says 1 file and 2 files', () => {
    expect(countOf(1, 'file')).toBe('1 file');
    expect(countOf(2, 'file')).toBe('2 files');
    expect(countOf(14600, 'file')).toBe('14,600 files');
    expect(countOf(3, 'commit')).toBe('3 commits');
  });
});
