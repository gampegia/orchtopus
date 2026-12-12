// Writes the launcher and the helper bundle to <data>\bin\ on every start (spec section 5,
// "Stable paths"). Sessions keep these fixed paths for their whole life, so an update or a move
// of the app only changes the files' contents. Each file goes through a temp file and a rename,
// so a hook that runs at that moment sees the old or the new file, never half of one.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';
import { systemRootDir } from '../system-root';
import { renderLauncher } from './launcher';

export const HELPER_WASM_FILES = ['web-tree-sitter.wasm', 'tree-sitter-powershell.wasm'] as const;

export interface HookFileSource {
  /** The Orchtopus executable (process.execPath). */
  exePath: string;
  /** The built helper, out/main/hook-helper.js. */
  helperBundle: string;
  /** Paths to web-tree-sitter.wasm and tree-sitter-powershell.wasm; defaults to helperBundle siblings if present. */
  wasmFiles?: { treeSitter: string; powershell: string };
}

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch {
    return null;
  }
}

async function replaceFile(file: string, content: Buffer): Promise<void> {
  const current = await readOrNull(file);
  if (current?.equals(content)) return;
  await writeFileAtomic(file, content);
}

export async function installHookFiles(
  paths: DataPaths,
  source: HookFileSource,
  systemRoot: string = systemRootDir(),
): Promise<void> {
  const bundle = await readFile(source.helperBundle);
  const helperDir = dirname(source.helperBundle);
  const wasmEntries: readonly [string, Buffer | null][] =
    source.wasmFiles !== undefined
      ? [
          ['web-tree-sitter.wasm', await readFile(source.wasmFiles.treeSitter)],
          ['tree-sitter-powershell.wasm', await readFile(source.wasmFiles.powershell)],
        ]
      : await Promise.all(
          HELPER_WASM_FILES.map(
            async (name) => [name, await readOrNull(join(helperDir, name))] as const,
          ),
        );
  await mkdir(paths.binDir, { recursive: true });
  // The helper and wasm files first: a new launcher never points at missing files.
  await replaceFile(paths.helper, bundle);
  for (const [name, bytes] of wasmEntries) {
    if (bytes !== null) await replaceFile(join(paths.binDir, name), bytes);
  }
  const launcher = renderLauncher({
    exePath: source.exePath,
    helperPath: paths.helper,
    systemRoot,
  });
  await replaceFile(paths.launcher, Buffer.from(launcher, 'utf8'));
}
