import { describe, expect, it } from 'vitest';
import { refNameProblem } from './ref-names';

describe('refNameProblem', () => {
  it.each(['branch', 'remote'] as const)(
    'refuses names that git reads as options for %s',
    (kind) => {
      for (const name of ['-u', '--upload-pack=x', '-', '']) {
        expect(refNameProblem(kind, name), name).toEqual(expect.any(String));
      }
    },
  );

  it('names the dash for a name that starts with one', () => {
    expect(refNameProblem('remote', '-u')).toBe('The remote name must not start with a dash.');
    expect(refNameProblem('branch', '--upload-pack=x')).toBe(
      'The branch name must not start with a dash.',
    );
  });

  it('refuses an empty name', () => {
    expect(refNameProblem('branch', '')).toBe('The branch name is empty.');
  });

  it('refuses a control character without echoing the name', () => {
    for (const name of ['main\u0000x', 'ma\nin', 'a\u001bb', 'a\u007fb']) {
      const text = refNameProblem('branch', name);
      expect(text, JSON.stringify(name)).toBe('The branch name contains a control character.');
      expect(text).not.toContain(name);
    }
  });

  it('does not echo a dash name either', () => {
    expect(refNameProblem('remote', '--upload-pack=x')).not.toContain('upload-pack');
  });

  it.each(['origin', 'orch/upload-fix', 'main', 'feature/x-1'])('accepts %s', (name) => {
    expect(refNameProblem('branch', name)).toBeNull();
    expect(refNameProblem('remote', name)).toBeNull();
  });
});
