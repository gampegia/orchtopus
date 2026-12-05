import { describe, expect, it } from 'vitest';
import { resolveDataPaths } from '../data-folder';
import { denyRules, permissionPath } from './deny-rules';
import { DEFAULT_SSH_DENY } from './settings';

const HOME = 'C:\\Users\\demo';
const APPDATA = 'C:\\Users\\demo\\AppData\\Roaming';

function rules(
  env: Record<string, string> = {},
  home = HOME,
  claudeConfigDir = `${HOME}\\.claude`,
): string[] {
  const paths = resolveDataPaths({ env, appData: APPDATA });
  return denyRules({ paths, home, claudeConfigDir, denyHomeSsh: DEFAULT_SSH_DENY });
}

describe('denyRules: Claude config folder (CLAUDE_CONFIG_DIR)', () => {
  it('the default config folder adds no duplicate', () => {
    const list = rules();
    expect(list.filter((rule) => rule.includes('settings*.json'))).toEqual([
      'Edit(~/.claude/settings*.json)',
    ]);
  });

  it('a moved config folder gets its own rules next to the ~/.claude ones', () => {
    const list = rules({}, HOME, 'D:\\claude-config');
    expect(list.slice(-4)).toEqual([
      'Edit(~/.claude/settings*.json)',
      'Edit(~/.claude/dev-mods/**)',
      'Edit(//d/claude-config/settings*.json)',
      'Edit(//d/claude-config/dev-mods/**)',
    ]);
  });

  it('a config folder under the home uses the home-relative form', () => {
    expect(rules({}, HOME, 'C:\\Users\\demo\\cfg\\claude\\')).toContain(
      'Edit(~/cfg/claude/settings*.json)',
    );
  });
});

describe('denyRules: refused folders', () => {
  it.each([
    ['a UNC state folder', { ORCHTOPUS_STATE_DIR: '\\\\server\\share\\Orchtopus' }],
    ['a state folder with *', { ORCHTOPUS_STATE_DIR: 'D:\\Orch*' }],
    ['a data folder with [ ]', { ORCHTOPUS_DATA_DIR: 'D:\\Orch[1]' }],
    ['a data folder with { }', { ORCHTOPUS_DATA_DIR: 'D:\\Orch{a,b}' }],
    ['a state folder with ?', { ORCHTOPUS_STATE_DIR: 'D:\\Orch?' }],
    ['a state folder with a leading !', { ORCHTOPUS_STATE_DIR: 'D:\\!Orchtopus' }],
    ['a state folder with ( )', { ORCHTOPUS_STATE_DIR: 'D:\\Orch (x)' }],
    ['a data folder with )', { ORCHTOPUS_DATA_DIR: 'D:\\Orch)' }],
  ])('%s is refused with a clear error', (_name, env) => {
    expect(() => rules(env)).toThrow(/cannot be written into a permission rule/);
  });

  describe('only the part that lands in the rule is checked', () => {
    const odd = 'C:\\Users\\de{mo}!(x)';
    const under = (rest: string): Record<string, string> => ({
      ORCHTOPUS_DATA_DIR: `${odd}\\${rest}`,
      ORCHTOPUS_STATE_DIR: `${odd}\\${rest}`,
    });

    it('a home with { } ! ( ) passes when the folders sit under it', () => {
      expect(rules(under('AppData\\Roaming\\Orchtopus'), odd, `${odd}\\.claude`)).toContain(
        'Edit(~/AppData/Roaming/Orchtopus/**)',
      );
    });

    it.each(['Orch{1}', '!Orch', 'Orch (1)', 'Orch*'])(
      'the same characters below the home still refuse (%s)',
      (name) => {
        expect(() => rules(under(name), odd, `${odd}\\.claude`)).toThrow(
          /cannot be written into a permission rule/,
        );
      },
    );
  });

  it.each(['\\\\server\\share\\claude', '//server/share/claude', 'D:\\cl*ude'])(
    'a config folder %s is refused',
    (dir) => {
      expect(() => rules({}, HOME, dir)).toThrow(/cannot be written into a permission rule/);
    },
  );
});

describe('permissionPath', () => {
  it('mixed separators still match the home', () => {
    expect(permissionPath('C:/Users/demo/AppData\\Roaming', 'C:\\Users\\demo')).toBe(
      '~/AppData/Roaming',
    );
    expect(permissionPath('C:\\Users\\demo\\x', 'C:/Users/demo/')).toBe('~/x');
  });

  it('a trailing separator on the path is dropped', () => {
    expect(permissionPath('C:\\Users\\demo\\x\\', HOME)).toBe('~/x');
    expect(permissionPath('D:\\Orchtopus\\', HOME)).toBe('//d/Orchtopus');
  });
});

const M1 = ['Read(./.env)', 'Read(./.env.*)', 'Read(./secrets/**)', 'Read(~/.ssh/**)'];

describe('denyRules', () => {
  it('the table of spec 2.5 in order after the four M1 rules', () => {
    expect(rules()).toEqual([
      ...M1,
      'Read(~/AppData/Roaming/Orchtopus/secret/**)',
      'Read(~/AppData/Roaming/Orchtopus/api-token)',
      'Edit(~/AppData/Roaming/Orchtopus/**)',
      'Edit(~/.claude/settings*.json)',
      'Edit(~/.claude/dev-mods/**)',
    ]);
  });

  it('home-relative form when the state folder is under the home', () => {
    expect(rules()).toContain('Read(~/AppData/Roaming/Orchtopus/secret/**)');
  });

  it('the home match ignores case and a trailing separator', () => {
    expect(rules({}, 'c:\\users\\DEMO\\')).toContain('Read(~/AppData/Roaming/Orchtopus/secret/**)');
  });

  it('a folder outside the home gets the absolute //<drive>/ form', () => {
    const list = rules({ ORCHTOPUS_STATE_DIR: 'D:\\Orchtopus State' });
    expect(list).toContain('Read(//d/Orchtopus State/secret/**)');
    expect(list).toContain('Edit(//d/Orchtopus State/**)');
  });

  it('a sibling folder whose name starts like the home is not under it', () => {
    expect(permissionPath('C:\\Users\\demo2\\x', HOME)).toBe('//c/Users/demo2/x');
  });

  it('data and state folder equal gives no duplicate rule', () => {
    const list = rules();
    expect(list.filter((rule) => rule.startsWith('Edit(~/AppData'))).toEqual([
      'Edit(~/AppData/Roaming/Orchtopus/**)',
    ]);
    expect(new Set(list).size).toBe(list.length);
  });

  it('data and state folder apart give both Edit rules, state first', () => {
    const list = rules({
      ORCHTOPUS_DATA_DIR: 'C:\\Users\\demo\\Documents\\Orchtopus',
      ORCHTOPUS_STATE_DIR: 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus',
    });
    expect(list).toEqual([
      ...M1,
      'Read(~/AppData/Roaming/Orchtopus/secret/**)',
      'Read(~/Documents/Orchtopus/api-token)',
      'Edit(~/AppData/Roaming/Orchtopus/**)',
      'Edit(~/Documents/Orchtopus/**)',
      'Edit(~/.claude/settings*.json)',
      'Edit(~/.claude/dev-mods/**)',
    ]);
  });

  it('Edit not Write', () => {
    expect(rules().some((rule) => rule.startsWith('Write('))).toBe(false);
  });

  it('exact Read(<data>/api-token), no glob', () => {
    expect(rules().filter((rule) => rule.includes('api-token'))).toEqual([
      'Read(~/AppData/Roaming/Orchtopus/api-token)',
    ]);
  });
});
