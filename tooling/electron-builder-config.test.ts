import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const config = readFileSync(join(import.meta.dirname, '..', 'electron-builder.yml'), 'utf8');

// The fuse block: `electronFuses:` and the indented lines below it.
const fuseBlock = /^electronFuses:\s*\n((?: {2}\S.*\n?)*)/m.exec(config)?.[1] ?? '';

describe('electron-builder.yml', () => {
  it('sets the Electron fuses (EV-I20)', () => {
    expect(fuseBlock).not.toBe('');
    const expected: Record<string, boolean> = {
      runAsNode: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      grantFileProtocolExtraPrivileges: false,
    };
    for (const [key, value] of Object.entries(expected)) {
      expect(fuseBlock, key).toMatch(new RegExp(`^ {2}${key}: ${String(value)}\s*$`, 'm'));
    }
  });

  it('keeps resource editing on, so the asar integrity digest reaches the exe (EV-N7)', () => {
    expect(config).not.toMatch(/signAndEditExecutable:\s*false/);
    expect(config).toMatch(/^ {2}signExecutable: false\s*$/m);
  });
});
