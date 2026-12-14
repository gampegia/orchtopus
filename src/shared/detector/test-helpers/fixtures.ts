// Test helpers of the detector readers: the PowerShell grammar, junctions, 8.3 names and
// folder trees. Node-only (it starts cmd.exe), so every test that imports it is a process test.
// Repositories come from src/main/test-helpers/temp-repo.ts, which the tests import directly.
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createParserHost } from '../parser-host';
import { DEFAULT_READER_SETTINGS } from '../read';
import type { ReaderDeps } from '../types';

const ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');

/** The PowerShell grammar from node_modules. */
export function powershellWasmPath(): string {
  return join(ROOT, 'node_modules', 'tree-sitter-powershell', 'tree-sitter-powershell.wasm');
}

/** Reader dependencies with the real PowerShell parser; `overrides` replace single fields. */
export function readerDeps(overrides: Partial<ReaderDeps> = {}): ReaderDeps {
  return {
    parsers: createParserHost({ powershellWasm: powershellWasmPath() }),
    settings: DEFAULT_READER_SETTINGS,
    home: 'C:\\Users\\demo',
    shellInitAllow: [],
    ...overrides,
  };
}

/** A directory junction `link` that points at `target`. */
export function makeJunction(target: string, link: string): void {
  symlinkSync(target, link, 'junction');
}

/** The 8.3 form of `dir`; null when the volume keeps no short names for it. */
export function shortPathOf(dir: string): string | null {
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${dir}") do @echo %~sI"`], {
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  const out = result.status === 0 ? result.stdout.trim() : '';
  if (out === '' || out.toLowerCase() === dir.toLowerCase()) return null;
  return out;
}

/** `fileCount` small files spread over a few sub-folders of `root`. */
export function makeTree(root: string, fileCount: number): void {
  mkdirSync(root, { recursive: true });
  for (let i = 0; i < fileCount; i++) {
    const dir = join(root, `part-${String(i % 4)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `file-${String(i)}.txt`), `demo ${String(i)}\n`);
  }
}
