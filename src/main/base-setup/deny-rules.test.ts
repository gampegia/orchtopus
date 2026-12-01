import { describe, expect, it } from 'vitest';
import { resolveDataPaths } from '../data-folder';
import { denyRules, permissionPath } from './deny-rules';
import { DEFAULT_SSH_DENY } from './settings';

const HOME = 'C:\\Users\\demo';
const APPDATA = 'C:\\Users\\demo\\AppData\\Roaming';

function rules(env: Record<string, string> = {}, home = HOME): string[] {
  const paths = resolveDataPaths({ env, appData: APPDATA });
  return denyRules({ paths, home, denyHomeSsh: DEFAULT_SSH_DENY });
}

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
