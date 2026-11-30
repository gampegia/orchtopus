// Finds a Windows executable on PATH in-process, without running `where`.
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

/**
 * The first `<name>.exe` in an absolute PATH entry. Empty, "." and relative entries (quoted or
 * not) are skipped: a bare name would let libuv run an .exe from the child's working folder (it
 * searches the cwd before PATH), and a relative entry would do the same. Only `.exe` counts, so
 * an npm `.cmd` shim is never picked.
 */
export function findExeOnPath(
  name: string,
  pathValue: string,
  exists: (file: string) => boolean = existsSync,
): string | null {
  for (const raw of pathValue.split(win32.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (dir === '' || !win32.isAbsolute(dir)) continue;
    const file = win32.join(dir, `${name}.exe`);
    if (exists(file)) return file;
  }
  return null;
}

/** The PATH value of an environment, matching the key case-insensitively (a copy may hold `Path`). */
export function pathOf(env: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'PATH' && value !== undefined) return value;
  }
  return '';
}
