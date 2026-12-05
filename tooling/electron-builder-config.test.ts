import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const config = readFileSync(join(import.meta.dirname, '..', 'electron-builder.yml'), 'utf8');

/** The lines of the `electronFuses:` block as [key, value] pairs, duplicates kept. */
function fusePairs(text: string): [string, string][] {
  const block = /^electronFuses:[ \t]*\r?\n((?:[ \t]+\S.*(?:\r?\n|$))*)/m.exec(text)?.[1] ?? '';
  return block
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line): [string, string] => {
      const match = /^ {2}(\w+):\s*(\S+)\s*$/.exec(line);
      return match ? [match[1] ?? '', match[2] ?? ''] : [line, '<unparsed>'];
    });
}

describe('electron-builder.yml', () => {
  it('sets exactly the six Electron fuses, each once (EV-I20)', () => {
    const pairs = fusePairs(config);
    expect(pairs.map(([key]) => key).sort()).toEqual(
      [
        'enableEmbeddedAsarIntegrityValidation',
        'enableNodeCliInspectArguments',
        'enableNodeOptionsEnvironmentVariable',
        'grantFileProtocolExtraPrivileges',
        'onlyLoadAppFromAsar',
        'runAsNode',
      ].sort(),
    );
    expect(Object.fromEntries(pairs)).toEqual({
      runAsNode: 'true',
      enableNodeOptionsEnvironmentVariable: 'false',
      enableNodeCliInspectArguments: 'false',
      enableEmbeddedAsarIntegrityValidation: 'true',
      onlyLoadAppFromAsar: 'true',
      grantFileProtocolExtraPrivileges: 'false',
    });
  });

  it('rejects a duplicate or an extra fuse key', () => {
    const base = 'electronFuses:\n  runAsNode: true\n';
    expect(fusePairs(`${base}  runAsNode: false\n`)).toHaveLength(2);
    expect(fusePairs(`${base}  enableCookieEncryption: true\n`).map(([key]) => key)).toContain(
      'enableCookieEncryption',
    );
  });

  it('skips only signing, so icon and metadata editing stay on (EV-N7)', () => {
    expect(config).not.toMatch(/signAndEditExecutable:\s*false/);
    expect(config).toMatch(/^ {2}signExecutable: false\s*$/m);
  });
});
