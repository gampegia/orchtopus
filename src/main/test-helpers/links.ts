// Test helper for the link cases: creating a junction or symlink needs a privilege on some
// Windows machines. A test that cannot create one is reported as skipped, never as passed.
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

type Skip = (note?: string) => never;

/** Skips the test (vitest's `ctx.skip`) when a link of this type cannot be created in `dir`. */
export function skipUnlessLinksAllowed(
  ctx: { skip: Skip },
  dir: string,
  type: 'junction' | 'dir' = 'junction',
): void {
  const target = join(dir, 'link-probe-target');
  const link = join(dir, 'link-probe');
  mkdirSync(target, { recursive: true });
  try {
    symlinkSync(target, link, type);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      ctx.skip(`this machine does not allow ${type} links`);
    }
    throw error;
  } finally {
    rmSync(link, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
}
