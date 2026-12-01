import { describe, expect, it } from 'vitest';
import { findExeOnPath, pathOf } from './exe-on-path';

describe('findExeOnPath', () => {
  const present = new Set(['C:\\Tools\\Git\\cmd\\git.exe', 'D:\\other\\git.exe']);
  const exists = (file: string): boolean => present.has(file);

  it('returns the first <name>.exe in an absolute PATH entry', () => {
    expect(findExeOnPath('git', 'C:\\Windows;C:\\Tools\\Git\\cmd;D:\\other', exists)).toBe(
      'C:\\Tools\\Git\\cmd\\git.exe',
    );
  });

  it('skips empty, "." and relative entries', () => {
    const relative = new Set(['.\\git.exe', 'bin\\git.exe', 'git.exe', 'D:\\other\\git.exe']);
    expect(findExeOnPath('git', ';.;bin;D:\\other', (file) => relative.has(file))).toBe(
      'D:\\other\\git.exe',
    );
  });

  it('skips relative, empty and quoted-relative entries', () => {
    const planted = new Set([
      'claude.exe',
      '.\\claude.exe',
      'tools\\claude.exe',
      '..\\claude.exe',
      '\\tools\\claude.exe',
      '/tools\\claude.exe',
      'C:tools\\claude.exe',
      'C:\\Tools\\claude.exe',
    ]);
    expect(
      findExeOnPath('claude', ' ;"";".";"tools";"..";\\tools;/tools;C:tools;C:\\Tools', (file) =>
        planted.has(file),
      ),
    ).toBe('C:\\Tools\\claude.exe');
  });

  it('accepts drive and UNC entries', () => {
    const present = new Set(['\\\\server\\share\\bin\\claude.exe', 'D:\\bin\\claude.exe']);
    expect(findExeOnPath('claude', '\\\\server\\share\\bin', (f) => present.has(f))).toBe(
      '\\\\server\\share\\bin\\claude.exe',
    );
    expect(findExeOnPath('claude', 'D:/bin', (f) => present.has(f))).toBe('D:\\bin\\claude.exe');
  });

  it('accepts quoted entries', () => {
    expect(findExeOnPath('git', '"C:\\Tools\\Git\\cmd"', exists)).toBe(
      'C:\\Tools\\Git\\cmd\\git.exe',
    );
  });

  it('returns null when no entry has <name>.exe', () => {
    expect(findExeOnPath('git', 'C:\\Windows;.', exists)).toBeNull();
  });

  it('ignores claude.cmd', () => {
    const npmShim = new Set(['C:\\npm\\claude.cmd', 'C:\\npm\\claude']);
    expect(findExeOnPath('claude', 'C:\\npm', (file) => npmShim.has(file))).toBeNull();
  });
});

describe('pathOf', () => {
  it('reads Path case-insensitively', () => {
    expect(pathOf({ Path: 'C:\\Tools' })).toBe('C:\\Tools');
    expect(pathOf({ PATH: 'D:\\bin' })).toBe('D:\\bin');
    expect(pathOf({ path: 'E:\\x' })).toBe('E:\\x');
  });

  it('returns an empty string when no PATH key is set', () => {
    expect(pathOf({})).toBe('');
    expect(pathOf({ PATHEXT: '.EXE' })).toBe('');
  });
});
