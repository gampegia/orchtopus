// The per-session flags of an Orchtopus session (spec 2.3, 2.4). The guard mod is the first
// --plugin-dir, so it runs ahead of every other user-tier mod (T1); --debug-file writes the
// session's debug log into the secret folder, where the app reads only the chain lines.
import { debugLogFile, type StatePaths } from '../data-folder';

export function sessionLaunchFlags(paths: StatePaths, sessionId: string): string[] {
  return ['--plugin-dir', paths.guardDir, '--debug-file', debugLogFile(paths, sessionId)];
}
