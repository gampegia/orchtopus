// The Windows folder (%SystemRoot%), checked once for every caller that builds a path into
// System32. A relative, rooted-without-drive, UNC or device path could make a system tool
// resolve from the working folder or a network share, so only `X:\...` passes.
import { win32 } from 'node:path';

const DRIVE_PATH = /^[A-Za-z]:\\/;
const DEFAULT_SYSTEM_ROOT = 'C:\\Windows';

/** Returns the normalised drive path, or throws. */
export function requireSystemRoot(value: string): string {
  const normal = win32.normalize(value);
  if (!DRIVE_PATH.test(normal) || /["\r\n\0]/.test(normal)) {
    throw new Error('The system folder must be a drive path such as C:\\Windows.');
  }
  return normal;
}

/** %SystemRoot% of the given environment (C:\Windows when unset), checked. */
export function systemRootDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireSystemRoot(env['SystemRoot'] ?? DEFAULT_SYSTEM_ROOT);
}
