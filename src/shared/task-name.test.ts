import { describe, expect, it } from 'vitest';
import { DEFAULT_BRANCH_PREFIX, deriveBranch, validateTaskName } from './task-name';

describe('validateTaskName', () => {
  it.each(['upload-fix', 'i18n-de', 'a', 'x'.repeat(48)])('accepts %s', (name) => {
    expect(validateTaskName(name)).toBeNull();
  });

  it.each(['Upload-Fix', 'upload_fix', '-x', 'x-', 'a--b', '', 'x'.repeat(49), 'a b', 'a/b'])(
    'rejects %j',
    (name) => {
      expect(validateTaskName(name)).toEqual(expect.any(String));
    },
  );
});

describe('validateTaskName and Windows device names', () => {
  it.each(['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9', 'con.txt'])(
    'refuses %s as a reserved Windows name',
    (name) => {
      expect(validateTaskName(name)).toMatch(/reserved Windows name/);
    },
  );

  it.each(['com0', 'com10', 'console', 'con-x', 'nul-1', 'lpt0', 'auxiliary'])(
    'accepts %s',
    (name) => {
      expect(validateTaskName(name)).toBeNull();
    },
  );

  it('an upper-case device name still gets the lower-case message', () => {
    expect(validateTaskName('CON')).toMatch(/lower-case/);
    expect(validateTaskName('Com1')).toMatch(/lower-case/);
  });
});

describe('deriveBranch', () => {
  it('prefixes the task name', () => {
    expect(DEFAULT_BRANCH_PREFIX).toBe('orch/');
    expect(deriveBranch(DEFAULT_BRANCH_PREFIX, 'upload-fix')).toBe('orch/upload-fix');
    expect(deriveBranch('', 'upload-fix')).toBe('upload-fix');
  });
});
