// Writes the launcher and the helper bundle to <data>\bin\ on every start (spec section 5,
// "Stable paths"). Sessions keep these fixed paths for their whole life, so an update or a move
// of the app only changes the files' contents. Each file goes through a temp file and a rename,
// so a hook that runs at that moment sees the old or the new file, never half of one.
import { mkdir, readFile } from 'node:fs/promises';
import type { DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';
import { systemRootDir } from '../system-root';
import { renderLauncher } from './launcher';

export interface HookFileSource {
  /** The Orchtopus executable (process.execPath). */
  exePath: string;
  /** The built helper, out/main/hook-helper.js. */
  helperBundle: string;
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
  await mkdir(paths.binDir, { recursive: true });
  // The helper first: a new launcher never points at a missing helper.
  await replaceFile(paths.helper, bundle);
  const launcher = renderLauncher({
    exePath: source.exePath,
    helperPath: paths.helper,
    systemRoot,
  });
  await replaceFile(paths.launcher, Buffer.from(launcher, 'utf8'));
}
