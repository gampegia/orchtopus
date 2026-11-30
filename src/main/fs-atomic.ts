// Atomic file writes: a temp file with a random name, then a rename. A reader sees the old or the
// new file, never half of one, and two writers in one process never share a temp file.
import { randomBytes } from 'node:crypto';
import { rename as fsRename, rm, writeFile } from 'node:fs/promises';

export const RENAME_TRIES = 20;
const RENAME_WAIT_MS = 25;

type Rename = typeof fsRename;

/** True for the errors Windows gives while another process holds a file for a moment. */
export function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/** rename with retries: a running hook or a virus scanner can hold the target for a moment. */
export async function renameWithRetry(
  from: string,
  to: string,
  rename: Rename = fsRename,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!isBusy(error) || attempt >= RENAME_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_WAIT_MS));
    }
  }
}

export async function writeFileAtomic(
  file: string,
  data: string | Buffer,
  deps: { rename?: Rename } = {},
): Promise<void> {
  const temp = `${file}.${randomBytes(16).toString('hex')}.tmp`;
  try {
    await writeFile(temp, data, { flag: 'wx' });
    await renameWithRetry(temp, file, deps.rename);
  } finally {
    // A failed cleanup must not hide the rename error.
    await rm(temp, { force: true }).catch(() => undefined);
  }
}
