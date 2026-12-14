import { describe, expect, it } from 'vitest';
import { resolveDataPaths } from '../data-folder';
import { sessionLaunchFlags } from './launch-flags';

const paths = resolveDataPaths({ env: {}, appData: 'C:\\Users\\demo\\AppData\\Roaming' });

describe('sessionLaunchFlags', () => {
  it('--plugin-dir comes first, then --debug-file under <state>\\secret\\debug', () => {
    expect(sessionLaunchFlags(paths, 'sess-1')).toEqual([
      '--plugin-dir',
      'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus\\mods\\orchtopus-guard',
      '--debug-file',
      'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus\\secret\\debug\\sess-1.log',
    ]);
  });

  it('refuses an unsafe session id', () => {
    expect(() => sessionLaunchFlags(paths, '..\\x')).toThrow(/session id/);
  });
});
