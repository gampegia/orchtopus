import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveDataPaths, type DataPaths } from '../data-folder';
import { makeTempDir, type TempDir } from '../store/testing';
import { installHookFiles } from './install';
import { renderLauncher } from './launcher';

let temp: TempDir;
let paths: DataPaths;
let bundle: string;
const exePath = 'C:\\Program Files\\Orchtopus\\Orchtopus.exe';
const systemRoot = 'C:\\Windows';

beforeEach(() => {
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.file('data') }, appData: temp.dir });
  bundle = temp.file('hook-helper.js');
  writeFileSync(bundle, "'use strict';\n// helper bundle\n");
});

afterEach(() => {
  temp.remove();
});

describe('installHookFiles', () => {
  it('writes the launcher and the helper into bin', async () => {
    await installHookFiles(paths, { exePath, helperBundle: bundle }, systemRoot);
    expect(readFileSync(paths.launcher, 'utf8')).toBe(
      renderLauncher({ exePath, helperPath: paths.helper, systemRoot }),
    );
    expect(readFileSync(paths.helper, 'utf8')).toBe(readFileSync(bundle, 'utf8'));
    // No temp file is left behind.
    expect(readdirSync(paths.binDir).sort()).toEqual(['hook-helper.js', 'orchtopus-hook.cmd']);
  });

  it('rewrites launcher and helper on every call', async () => {
    await installHookFiles(paths, { exePath, helperBundle: bundle }, systemRoot);
    writeFileSync(paths.launcher, '@echo off\r\nexit /b 1\r\n');
    writeFileSync(paths.helper, 'process.exit(1);\n');
    await installHookFiles(paths, { exePath, helperBundle: bundle }, systemRoot);
    expect(readFileSync(paths.launcher, 'utf8')).toBe(
      renderLauncher({ exePath, helperPath: paths.helper, systemRoot }),
    );
    expect(readFileSync(paths.helper, 'utf8')).toBe(readFileSync(bundle, 'utf8'));
  });

  it('follows a moved executable and a new bundle', async () => {
    await installHookFiles(paths, { exePath, helperBundle: bundle }, systemRoot);
    const moved = 'D:\\Apps\\Orchtopus\\Orchtopus.exe';
    writeFileSync(bundle, "'use strict';\n// helper bundle v2\n");
    await installHookFiles(paths, { exePath: moved, helperBundle: bundle });
    expect(readFileSync(paths.launcher, 'utf8')).toContain(moved);
    expect(readFileSync(paths.helper, 'utf8')).toContain('v2');
  });

  it('names chcp in the given system folder', async () => {
    const accented = 'C:\\Users\\demo é\\Orchtopus\\Orchtopus.exe';
    await installHookFiles(paths, { exePath: accented, helperBundle: bundle }, 'D:\\Win');
    expect(readFileSync(paths.launcher, 'utf8')).toContain('"D:\\Win\\System32\\chcp.com" 65001');
  });

  it('fails when the bundle is missing', async () => {
    await expect(
      installHookFiles(paths, { exePath, helperBundle: temp.file('missing.js') }),
    ).rejects.toThrow();
  });

  it('copies web-tree-sitter.wasm and tree-sitter-powershell.wasm into bin when next to helper', async () => {
    const wasmBytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
    const psBytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 1]);
    writeFileSync(temp.file('web-tree-sitter.wasm'), wasmBytes);
    writeFileSync(temp.file('tree-sitter-powershell.wasm'), psBytes);
    await installHookFiles(paths, { exePath, helperBundle: bundle }, systemRoot);
    expect(readFileSync(temp.file('data/bin/web-tree-sitter.wasm'))).toEqual(wasmBytes);
    expect(readFileSync(temp.file('data/bin/tree-sitter-powershell.wasm'))).toEqual(psBytes);
    expect(readdirSync(paths.binDir).sort()).toEqual([
      'hook-helper.js',
      'orchtopus-hook.cmd',
      'tree-sitter-powershell.wasm',
      'web-tree-sitter.wasm',
    ]);
  });
});
