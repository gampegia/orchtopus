// The one place that knows where Orchtopus keeps its files (spec section 8; M2 spec
// Constraints, R4). Two folders:
// - the state folder (`stateRoot`): machine-local and secret, never synced. Its layout comes
//   from the pure src/shared/state-layout.ts, which the guard uses too.
// - the data folder (`root`): shareable content only (project config, project danger rules).
// Defaults: both %APPDATA%\Orchtopus. ORCHTOPUS_DATA_DIR moves the data folder (tests, e2e) and,
// unless ORCHTOPUS_STATE_DIR is set, the state folder with it.
import { join, resolve } from 'node:path';
import {
  backupSegments,
  debugLogSegments,
  hookTokenSegments,
  isSafeId,
  SESSION_FILE_LAYOUT,
  sessionDirSegments,
  STATE_LAYOUT,
  stateJoin,
} from '../shared/state-layout';

export const DATA_DIR_ENV = 'ORCHTOPUS_DATA_DIR';
export const STATE_DIR_ENV = 'ORCHTOPUS_STATE_DIR';

/** Every path in the state folder. The fields equal the keys of `STATE_LAYOUT` plus the root. */
export interface StatePaths {
  stateRoot: string;
  stateDb: string;
  apiFile: string;
  binDir: string;
  launcher: string;
  helper: string;
  decisionKeyFile: string;
  noHooksDir: string;
  modsDir: string;
  guardDir: string;
  secretDir: string;
  backupDir: string;
  debugDir: string;
  logsDir: string;
  spoolDir: string;
  spoolFile: string;
  damagedDir: string;
  parkedDir: string;
  sessionsDir: string;
  electronUserData: string;
  toastRecordFile: string;
  /** Mods a session's debug log showed ahead of the guard; later starts turn them off (2.4). */
  modsAheadFile: string;
}

export interface DataPaths extends StatePaths {
  /** The data folder. */
  root: string;
  projectsDir: string;
  /** The M1 `api-token`; deleted at the first M2 start. */
  tokenFile: string;
}

export interface SessionFiles {
  dir: string;
  settings: string;
  systemPrompt: string;
  context: string;
  modsAllowed: string;
  modsNotice: string;
}

type StateField = Exclude<keyof StatePaths, 'stateRoot'>;
/** Fails to compile when STATE_LAYOUT lacks a field of StatePaths; a test checks the reverse. */
const LAYOUT: Readonly<Record<StateField, readonly string[]>> = STATE_LAYOUT;

/** The state-folder paths under this root. The hook helper calls it with ORCHTOPUS_STATE. */
export function statePaths(stateRoot: string): StatePaths {
  const paths: Record<string, string> = { stateRoot };
  for (const key of Object.keys(LAYOUT) as StateField[]) {
    paths[key] = stateJoin(stateRoot, LAYOUT[key]);
  }
  return paths as unknown as StatePaths;
}

export function resolveDataPaths(input: {
  env: Readonly<Record<string, string | undefined>>;
  appData: string;
}): DataPaths {
  const dataOverride = input.env[DATA_DIR_ENV];
  const stateOverride = input.env[STATE_DIR_ENV];
  const root = dataOverride ? resolve(dataOverride) : join(input.appData, 'Orchtopus');
  const stateRoot = stateOverride ? resolve(stateOverride) : root;
  return {
    ...statePaths(stateRoot),
    root,
    projectsDir: join(root, 'projects'),
    tokenFile: join(root, 'api-token'),
  };
}

/** Ids become folder names; only plain names are allowed so a path can never leave its folder. */
function checkId(kind: string, id: string): string {
  if (!isSafeId(id)) throw new Error(`invalid ${kind} id: ${JSON.stringify(id)}`);
  return id;
}

export function sessionFiles(paths: StatePaths, sessionId: string): SessionFiles {
  const dir = stateJoin(paths.stateRoot, sessionDirSegments(sessionId));
  return {
    dir,
    settings: stateJoin(dir, SESSION_FILE_LAYOUT.settings),
    systemPrompt: stateJoin(dir, SESSION_FILE_LAYOUT.systemPrompt),
    context: stateJoin(dir, SESSION_FILE_LAYOUT.context),
    modsAllowed: stateJoin(dir, SESSION_FILE_LAYOUT.modsAllowed),
    modsNotice: stateJoin(dir, SESSION_FILE_LAYOUT.modsNotice),
  };
}

/** `<state>\secret\hook-<id>`: the session's hook token. */
export function hookTokenFile(paths: StatePaths, sessionId: string): string {
  return stateJoin(paths.stateRoot, hookTokenSegments(sessionId));
}

/** `<state>\secret\debug\<id>.log`: the session's `--debug-file`. */
export function debugLogFile(paths: StatePaths, sessionId: string): string {
  return stateJoin(paths.stateRoot, debugLogSegments(sessionId));
}

/** `<state>\secret\backup\state-v<n>.db`. */
export function backupFile(paths: StatePaths, version: number): string {
  return stateJoin(paths.stateRoot, backupSegments(version));
}

export function projectFile(paths: DataPaths, projectId: string): string {
  return join(paths.projectsDir, checkId('project', projectId), 'project.json');
}

/** `<data>\projects\<id>\danger-rules.json`: the project's own danger rules. */
export function projectRulesFile(paths: DataPaths, projectId: string): string {
  return join(paths.projectsDir, checkId('project', projectId), 'danger-rules.json');
}
