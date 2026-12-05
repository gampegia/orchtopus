import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import { defaultAclTools, restrictToCurrentUser } from './acl';

let temp: TempDir;

const icaclsExe = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe');

/** The ACEs icacls lists for a file. */
function acesOf(file: string): string[] {
  const output = execFileSync(icaclsExe, [file], { encoding: 'utf8', windowsHide: true });
  // icacls prints "<path> <ace>" and then one indented ACE per line; the summary line
  // after a blank line has no "(".
  return output
    .replace(file, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /:\(/.test(line));
}

/** Adds an explicit (not inherited) ACE that lets Everyone read the file. */
function grantEveryoneRead(file: string): void {
  execFileSync(icaclsExe, [file, '/grant', '*S-1-1-0:R'], { encoding: 'utf8', windowsHide: true });
}

/**
 * Makes a folder whose only ACE is the current user's and is not inheritable. New files in it
 * get the process token's default DACL as explicit ACEs (SYSTEM and Administrators too), as in
 * the temp folder of a CI runner.
 */
function folderWithoutInheritableAces(dir: string, sid: string): void {
  mkdirSync(dir);
  execFileSync(icaclsExe, [dir, '/inheritance:r', '/grant:r', `*${sid}:F`], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
  temp.remove();
});

describe.runIf(process.platform === 'win32')('acl tools', () => {
  it('currentSid reads a user SID', async () => {
    expect(await defaultAclTools().currentSid()).toMatch(/^S-1-5-21-[0-9-]+$/);
  });

  it('readSddl returns the DACL of a folder', async () => {
    const dir = join(temp.dir, 'probe');
    mkdirSync(dir);
    expect(await defaultAclTools().readSddl(dir)).toMatch(/^D:[A-Z]*\(/);
  });

  it('restrictToCurrentUser leaves one ACE for the current user', async () => {
    const file = temp.file('probe');
    writeFileSync(file, 'x');
    await restrictToCurrentUser(file);
    const aces = acesOf(file);
    expect(aces).toHaveLength(1);
    expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
    expect(aces[0]).toContain('(F)');
  });

  it('restrictToCurrentUser removes explicit ACEs of other users', async () => {
    const file = temp.file('probe');
    writeFileSync(file, 'x');
    grantEveryoneRead(file);
    await restrictToCurrentUser(file);
    const aces = acesOf(file);
    expect(aces).toHaveLength(1);
    expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
  }, 30_000);

  it('restrictToCurrentUser removes the default-DACL ACEs a file gets in a folder without inheritable ACEs', async () => {
    const dir = temp.file('no-inherit');
    folderWithoutInheritableAces(dir, await defaultAclTools().currentSid());
    const file = join(dir, 'probe');
    writeFileSync(file, 'x');
    expect(acesOf(file).length).toBeGreaterThan(1);
    await restrictToCurrentUser(file);
    const aces = acesOf(file);
    expect(aces).toHaveLength(1);
    expect(aces[0]?.toLowerCase()).toContain(userInfo().username.toLowerCase());
  }, 30_000);
});
