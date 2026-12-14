import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  backupFile,
  debugLogFile,
  hookTokenFile,
  projectFile,
  projectRulesFile,
  resolveDataPaths,
  sessionFiles,
  statePaths,
  type DataPaths,
  type StatePaths,
} from './data-folder';

const appData = join('C:', 'Users', 'demo', 'AppData', 'Roaming');

describe('resolveDataPaths', () => {
  it('uses <appData>\\Orchtopus by default', () => {
    const paths = resolveDataPaths({ env: {}, appData });
    expect(paths.root).toBe(join(appData, 'Orchtopus'));
    expect(paths.stateDb).toBe(join(appData, 'Orchtopus', 'state.db'));
  });

  it('uses ORCHTOPUS_DATA_DIR when set', () => {
    const custom = join('D:', 'tmp', 'data dir é');
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: custom }, appData });
    expect(paths.root).toBe(custom);
    expect(paths.spoolFile).toBe(join(custom, 'spool', 'events.jsonl'));
  });

  it('ignores an empty ORCHTOPUS_DATA_DIR', () => {
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: '' }, appData });
    expect(paths.root).toBe(join(appData, 'Orchtopus'));
  });

  it('places every file under root', () => {
    const paths = resolveDataPaths({ env: {}, appData });
    const { root, stateRoot, ...rest } = paths;
    expect(stateRoot).toBe(root);
    for (const value of Object.values(rest)) {
      expect(value.startsWith(root + sep)).toBe(true);
    }
    expect(paths.launcher).toBe(join(root, 'bin', 'orchtopus-hook.cmd'));
    expect(paths.helper).toBe(join(root, 'bin', 'hook-helper.js'));
    expect(paths.damagedDir).toBe(join(root, 'spool', 'damaged'));
    expect(paths.electronUserData).toBe(join(root, 'electron'));
  });
});

describe('sessionFiles and projectFile', () => {
  const paths = resolveDataPaths({ env: {}, appData });

  it('builds the per-session file paths', () => {
    const files = sessionFiles(paths, 'ses-1');
    expect(files.dir).toBe(join(paths.sessionsDir, 'ses-1'));
    expect(files.settings).toBe(join(paths.sessionsDir, 'ses-1', 'settings.json'));
    expect(files.systemPrompt).toBe(join(paths.sessionsDir, 'ses-1', 'system-prompt.md'));
  });

  it('builds the project config path', () => {
    expect(projectFile(paths, 'acme-app')).toBe(
      join(paths.projectsDir, 'acme-app', 'project.json'),
    );
  });

  it('rejects ids that would leave the folder', () => {
    expect(() => sessionFiles(paths, '..')).toThrow();
    expect(() => sessionFiles(paths, 'a\\b')).toThrow();
    expect(() => projectFile(paths, '../x')).toThrow();
    expect(() => projectFile(paths, '')).toThrow();
  });
});

/** The state-folder fields of a DataPaths value, stateRoot included. */
function stateFields(paths: DataPaths): StatePaths {
  const dataOnly = new Set(['root', 'projectsDir', 'tokenFile']);
  return Object.fromEntries(
    Object.entries(paths).filter(([key]) => !dataOnly.has(key)),
  ) as unknown as StatePaths;
}

describe('state folder', () => {
  const stateDir = join('E:', 'state é');
  const dataDir = join('D:', 'data');

  it('stateRoot is ORCHTOPUS_STATE_DIR when set', () => {
    const paths = resolveDataPaths({
      env: { ORCHTOPUS_STATE_DIR: stateDir, ORCHTOPUS_DATA_DIR: dataDir },
      appData,
    });
    expect(paths.stateRoot).toBe(stateDir);
    expect(paths.root).toBe(dataDir);
  });

  it('stateRoot is the data root when only ORCHTOPUS_DATA_DIR is set', () => {
    const paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: dataDir }, appData });
    expect(paths.stateRoot).toBe(dataDir);
  });

  it('stateRoot is <appData>\\Orchtopus when neither is set', () => {
    const paths = resolveDataPaths({ env: { ORCHTOPUS_STATE_DIR: '' }, appData });
    expect(paths.stateRoot).toBe(join(appData, 'Orchtopus'));
  });

  it('every state path starts under stateRoot', () => {
    const paths = resolveDataPaths({
      env: { ORCHTOPUS_STATE_DIR: stateDir, ORCHTOPUS_DATA_DIR: dataDir },
      appData,
    });
    const { stateRoot, ...rest } = stateFields(paths);
    for (const [name, value] of Object.entries(rest)) {
      expect(value.startsWith(stateRoot + sep), name).toBe(true);
    }
    expect(paths.stateDb).toBe(join(stateDir, 'state.db'));
    expect(paths.apiFile).toBe(join(stateDir, 'api.json'));
    expect(paths.launcher).toBe(join(stateDir, 'bin', 'orchtopus-hook.cmd'));
    expect(paths.helper).toBe(join(stateDir, 'bin', 'hook-helper.js'));
    expect(paths.spoolFile).toBe(join(stateDir, 'spool', 'events.jsonl'));
    expect(paths.damagedDir).toBe(join(stateDir, 'spool', 'damaged'));
    expect(paths.sessionsDir).toBe(join(stateDir, 'sessions'));
    expect(paths.electronUserData).toBe(join(stateDir, 'electron'));
    expect(paths.decisionKeyFile).toBe(join(stateDir, 'bin', 'decision-key.pub'));
    expect(paths.noHooksDir).toBe(join(stateDir, 'bin', 'no-hooks'));
    expect(paths.modsDir).toBe(join(stateDir, 'mods'));
    expect(paths.guardDir).toBe(join(stateDir, 'mods', 'orchtopus-guard'));
    expect(paths.secretDir).toBe(join(stateDir, 'secret'));
    expect(paths.backupDir).toBe(join(stateDir, 'secret', 'backup'));
    expect(paths.debugDir).toBe(join(stateDir, 'secret', 'debug'));
    expect(paths.logsDir).toBe(join(stateDir, 'logs'));
    expect(paths.parkedDir).toBe(join(stateDir, 'spool', 'parked'));
    expect(paths.toastRecordFile).toBe(join(stateDir, 'toasts.json'));
  });

  it('projectsDir and tokenFile start under root', () => {
    const paths = resolveDataPaths({
      env: { ORCHTOPUS_STATE_DIR: stateDir, ORCHTOPUS_DATA_DIR: dataDir },
      appData,
    });
    expect(paths.projectsDir).toBe(join(dataDir, 'projects'));
    expect(paths.tokenFile).toBe(join(dataDir, 'api-token'));
  });

  it('statePaths(root) equals the state fields of resolveDataPaths', () => {
    for (const env of [{}, { ORCHTOPUS_DATA_DIR: dataDir }, { ORCHTOPUS_STATE_DIR: stateDir }]) {
      const paths = resolveDataPaths({ env, appData });
      expect(statePaths(paths.stateRoot)).toEqual(stateFields(paths));
    }
  });
});

describe('state file helpers', () => {
  const paths = resolveDataPaths({ env: {}, appData });

  it('builds the hook token, debug log, backup and project rules paths', () => {
    expect(hookTokenFile(paths, 'ses-1')).toBe(join(paths.secretDir, 'hook-ses-1'));
    expect(debugLogFile(paths, 'ses-1')).toBe(join(paths.debugDir, 'ses-1.log'));
    expect(backupFile(paths, 3)).toBe(join(paths.backupDir, 'state-v3.db'));
    expect(projectRulesFile(paths, 'acme-app')).toBe(
      join(paths.projectsDir, 'acme-app', 'danger-rules.json'),
    );
  });

  it('sessionFiles gains context and modsAllowed', () => {
    const files = sessionFiles(paths, 'ses-1');
    expect(files.context).toBe(join(paths.sessionsDir, 'ses-1', 'context.json'));
    expect(files.modsAllowed).toBe(join(paths.sessionsDir, 'ses-1', 'mods-allowed.json'));
  });

  it('hookTokenFile refuses an unsafe id', () => {
    for (const id of ['..', '../x', 'a\\b', 'a/b', '', '.hidden', 'a..b']) {
      expect(() => hookTokenFile(paths, id), id).toThrow();
      expect(() => debugLogFile(paths, id), id).toThrow();
      expect(() => projectRulesFile(paths, id), id).toThrow();
    }
  });

  it('backupFile refuses a version that is not a whole number', () => {
    for (const version of [-1, 1.5, Number.NaN]) {
      expect(() => backupFile(paths, version)).toThrow();
    }
  });
});
