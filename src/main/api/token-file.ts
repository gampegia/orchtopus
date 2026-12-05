// The M1 per-installation token file `<data>\api-token`. M2 keeps the `ui` token in memory and
// gives each session its own hook token, so the file is deleted at the first M2 start (spec 5.1).
// `restrictToCurrentUser` moved to acl.ts.
import { rm } from 'node:fs/promises';

/** Deletes the legacy token file; true when there was one. */
export async function removeLegacyTokenFile(file: string): Promise<boolean> {
  try {
    await rm(file);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return false;
    throw error;
  }
}
