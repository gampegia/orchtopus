// A `.claude` that is a symlink or junction is refused (spec 5.2): the deny paths, the worktree
// placement and the "is it pushed" check all assume the real folder. A missing `.claude` is
// fine. One `lstat` of the folder itself; nothing is followed.
import { join } from 'node:path';
import { isLinkLike } from '../paths/links';

/** A plain reason when `<folder>/.claude` is a link, or null when it is a folder or missing. */
export function checkDotClaudeFolder(
  folder: string,
  label: 'repository' | 'worktree',
): Promise<string | null> {
  try {
    if (!isLinkLike(join(folder, '.claude'))) return Promise.resolve(null);
  } catch {
    // A path that cannot be read has no link to refuse; the step that needs it fails on its own.
    return Promise.resolve(null);
  }
  return Promise.resolve(
    `.claude in the ${label} is a link (symlink or junction). Orchtopus needs a real folder there. ` +
      'Remove the link and create a normal .claude folder, then try again.',
  );
}
