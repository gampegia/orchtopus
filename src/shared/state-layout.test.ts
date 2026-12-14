import { describe, expect, it } from 'vitest';
import { statePaths } from '../main/data-folder';
import {
  backupSegments,
  debugLogSegments,
  hookTokenSegments,
  isSafeId,
  SESSION_FILE_LAYOUT,
  sessionDirSegments,
  STATE_LAYOUT,
  stateJoin,
} from './state-layout';

const ROOT = 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus';

// That this file imports nothing is checked by tooling/pure-modules.test.ts.
describe('state-layout', () => {
  it('isSafeId refuses a trailing dot or space, Windows device names and long ids', () => {
    for (const id of [
      'abc.',
      'abc ',
      'CON',
      'con',
      'Nul',
      'PRN.txt',
      'aux.log',
      'COM1',
      'com9.json',
      'LPT1',
      'lpt9',
      'COM0',
      'a'.repeat(129),
    ]) {
      expect(isSafeId(id), id).toBe(false);
    }
    for (const id of ['CONSOLE', 'com10', 'nul-x', 'a'.repeat(128), 'v1.2']) {
      expect(isSafeId(id), id).toBe(true);
    }
  });

  it('statePaths(root) equals STATE_LAYOUT joined with backslashes', () => {
    const paths = statePaths(ROOT);
    const expected: Record<string, string> = { stateRoot: ROOT };
    for (const [key, segments] of Object.entries(STATE_LAYOUT)) {
      expected[key] = [ROOT, ...segments].join('\\');
    }
    expect(paths).toEqual(expected);
  });

  it('the keys of STATE_LAYOUT equal the state field names of StatePaths', () => {
    const fields = Object.keys(statePaths(ROOT)).filter((key) => key !== 'stateRoot');
    expect(Object.keys(STATE_LAYOUT).sort()).toEqual(fields.sort());
  });

  it('holds the segments of the per-session files and the hook token file', () => {
    expect(SESSION_FILE_LAYOUT).toEqual({
      settings: ['settings.json'],
      systemPrompt: ['system-prompt.md'],
      context: ['context.json'],
      modsAllowed: ['mods-allowed.json'],
      modsNotice: ['mods-notice.json'],
    });
    expect(sessionDirSegments('ses-1')).toEqual(['sessions', 'ses-1']);
    expect(hookTokenSegments('ses-1')).toEqual(['secret', 'hook-ses-1']);
    expect(debugLogSegments('ses-1')).toEqual(['secret', 'debug', 'ses-1.log']);
    expect(backupSegments(4)).toEqual(['secret', 'backup', 'state-v4.db']);
    expect(stateJoin(ROOT, hookTokenSegments('ses-1'))).toBe(`${ROOT}\\secret\\hook-ses-1`);
  });

  it('isSafeId refuses .. and a separator', () => {
    for (const id of ['ses-1', 'acme-app', 'a.b_c-9', '11111111-1111-4111-8111-111111111111']) {
      expect(isSafeId(id), id).toBe(true);
    }
    for (const id of [
      '..',
      'a..b',
      '../x',
      'a\\b',
      'a/b',
      'C:x',
      '',
      '.x',
      '-x',
      'a b',
      'a\u0000',
    ]) {
      expect(isSafeId(id), JSON.stringify(id)).toBe(false);
    }
    expect(() => hookTokenSegments('..')).toThrow();
    expect(() => sessionDirSegments('a\\b')).toThrow();
    expect(() => debugLogSegments('a/b')).toThrow();
  });

  it('stateJoin strips a trailing backslash or slash of root', () => {
    expect(stateJoin('C:\\state\\', ['api.json'])).toBe('C:\\state\\api.json');
    expect(stateJoin('C:\\state/', ['api.json'])).toBe('C:\\state\\api.json');
    expect(stateJoin('C:\\state', ['bin', 'hook-helper.js'])).toBe(
      'C:\\state\\bin\\hook-helper.js',
    );
  });
});
