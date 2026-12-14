import { describe, expect, it } from 'vitest';
import { hashToolInput, sha256Hex } from './hash';
import { shellFlags, toolInputDigestText } from './tool-input';

describe('toolInputDigestText', () => {
  it('the digest text of a shell call is the tool name, the exact command text and the other fields', () => {
    const command = '  git push --force  origin upload-fix\n';
    expect(toolInputDigestText('Bash', { command, description: 'Push', timeout: 5000 })).toBe(
      `Bash\n${command}\n{"timeout":5000}`,
    );
    expect(toolInputDigestText('PowerShell', { command: 'Remove-Item x' })).toBe(
      'PowerShell\nRemove-Item x\n{}',
    );
  });

  it('an Edit input uses canonical JSON', () => {
    const input = { new_string: 'b', file_path: 'C:\\work\\acme-app\\a.ts', old_string: 'a' };
    expect(toolInputDigestText('Edit', input)).toBe(
      'Edit\n{"file_path":"C:\\\\work\\\\acme-app\\\\a.ts","new_string":"b","old_string":"a"}',
    );
  });

  it('a shell call without a command text throws', () => {
    expect(() => toolInputDigestText('Bash', { description: 'x' })).toThrow();
    expect(() => toolInputDigestText('PowerShell', null)).toThrow();
  });
});

describe('hashToolInput', () => {
  it('the same text as Bash and as PowerShell gives two hashes', () => {
    const input = { command: 'git status' };
    expect(hashToolInput('Bash', input)).not.toBe(hashToolInput('PowerShell', input));
    expect(hashToolInput('Bash', input)).toBe(sha256Hex('Bash\ngit status\n{}'));
    expect(hashToolInput('Bash', input)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the same command with the sandbox off or in the background gives another hash', () => {
    const plain = hashToolInput('Bash', { command: 'npm test' });
    expect(
      hashToolInput('Bash', { command: 'npm test', dangerouslyDisableSandbox: true }),
    ).not.toBe(plain);
    expect(hashToolInput('Bash', { command: 'npm test', run_in_background: true })).not.toBe(plain);
    expect(hashToolInput('PowerShell', { command: 'x', timeout: 1000 })).not.toBe(
      hashToolInput('PowerShell', { command: 'x' }),
    );
  });

  it('a changed description gives the same hash', () => {
    expect(hashToolInput('Bash', { command: 'npm test', description: 'Run tests' })).toBe(
      hashToolInput('Bash', { command: 'npm test', description: 'Something else' }),
    );
    expect(hashToolInput('Bash', { command: 'npm test' })).toBe(
      hashToolInput('Bash', { command: 'npm test', description: 'Run tests' }),
    );
  });

  it("sha256Hex('abc') equals the known vector", () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('shellFlags', () => {
  it('reads the sandbox and background flags of a shell call', () => {
    expect(shellFlags('Bash', { command: 'x' })).toEqual({ sandboxOff: false, background: false });
    expect(
      shellFlags('Bash', {
        command: 'x',
        dangerouslyDisableSandbox: true,
        run_in_background: true,
      }),
    ).toEqual({ sandboxOff: true, background: true });
    expect(shellFlags('PowerShell', { command: 'x', run_in_background: 'yes' })).toEqual({
      sandboxOff: false,
      background: false,
    });
  });

  it('is null for a tool that is not a shell', () => {
    expect(shellFlags('Edit', { dangerouslyDisableSandbox: true })).toBeNull();
  });
});
