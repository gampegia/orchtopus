import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import { defaultAclTools, type AclTools } from './acl';
import { isRestrictedSddl, prepareSecretFolder } from './secret-folder';

const SID = 'S-1-5-21-1-2-3-1001';
const RESTRICTED = `D:PAI(A;OICI;FA;;;${SID})`;

let temp: TempDir;

beforeEach(() => {
  temp = makeTempDir();
});

afterEach(() => {
  temp.remove();
});

/** Fake ACL tools that record every call and whether the folder held files at that moment. */
function fakeTools(sddl: string): { tools: AclTools; calls: string[] } {
  const calls: string[] = [];
  const contents = (dir: string): string => (existsSync(dir) ? readdirSync(dir).join(',') : '-');
  const tools: AclTools = {
    currentSid: () => Promise.resolve(SID),
    readSddl: (dir) => {
      calls.push(`read ${contents(dir)}`);
      return Promise.resolve(sddl);
    },
    reset: (dir) => {
      calls.push(`reset ${contents(dir)}`);
      return Promise.resolve();
    },
    grant: (dir, sid) => {
      calls.push(`grant ${sid} ${contents(dir)}`);
      return Promise.resolve();
    },
    remove: (dir) => {
      calls.push('remove');
      rmSync(dir, { recursive: true, force: true });
      return Promise.resolve();
    },
  };
  return { tools, calls };
}

describe('isRestrictedSddl', () => {
  it('accepts one protected full-control ACE for the SID', () => {
    expect(isRestrictedSddl(RESTRICTED, SID)).toBe(true);
    expect(isRestrictedSddl(`D:P(A;OICI;FA;;;${SID})`, SID)).toBe(true);
  });

  it('ignores a SACL part (an elevated icacls /save adds one); the DACL stays strict', () => {
    expect(isRestrictedSddl(`${RESTRICTED}S:AI`, SID)).toBe(true);
    expect(isRestrictedSddl(`${RESTRICTED}S:PAI(AU;SA;FA;;;WD)`, SID)).toBe(true);
    expect(isRestrictedSddl(`D:PAI(A;OICI;FA;;;${SID})(A;OICI;FA;;;BA)S:AI`, SID)).toBe(false);
    expect(isRestrictedSddl(`D:AI(A;OICI;FA;;;${SID})S:PAI`, SID)).toBe(false);
  });

  it('refuses a SACL with any ACE other than audit, a planted integrity label included', () => {
    // A low label would let a low-integrity process of the same user write into the folder.
    expect(isRestrictedSddl(`${RESTRICTED}S:(ML;OICI;NW;;;LW)`, SID)).toBe(false);
    expect(isRestrictedSddl(`${RESTRICTED}S:AI(AU;SA;FA;;;WD)(ML;OICI;NW;;;LW)`, SID)).toBe(false);
    expect(isRestrictedSddl(`${RESTRICTED}S:(A;OICI;FA;;;WD)`, SID)).toBe(false);
    expect(isRestrictedSddl(`${RESTRICTED}S:AI(AU;SAFA;FA;;;WD)(AU;FA;FR;;;BA)`, SID)).toBe(true);
  });

  it('accepts the SDDL alias Windows writes for the current SID, and no other alias', () => {
    // The CI runner is the built-in Administrator: icacls /save writes LA instead of its SID.
    const admin = 'S-1-5-21-1-2-3-500';
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;LA)', admin)).toBe(true);
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;LG)', 'S-1-5-21-1-2-3-501')).toBe(true);
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;SY)', 'S-1-5-18')).toBe(true);
    // An alias that does not stand for the current SID.
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;LA)', SID)).toBe(false);
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;LG)', admin)).toBe(false);
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;SY)', admin)).toBe(false);
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;LA)', 'S-1-5-21-1-2-3-1500')).toBe(false);
    // An extra ACE next to the alias ACE.
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;BA)', admin)).toBe(false);
    expect(isRestrictedSddl(`D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;${admin})`, admin)).toBe(false);
    // Group aliases are never the trustee of the one ACE.
    for (const alias of ['BA', 'BU', 'WD', 'AU']) {
      expect(isRestrictedSddl(`D:PAI(A;OICI;FA;;;${alias})`, admin), alias).toBe(false);
      expect(isRestrictedSddl(`D:PAI(A;OICI;FA;;;${alias})`, SID), alias).toBe(false);
    }
  });

  it('refuses a second ACE', () => {
    expect(isRestrictedSddl(`D:PAI(A;OICI;FA;;;${SID})(A;OICI;FA;;;SY)`, SID)).toBe(false);
  });

  it('refuses a missing P flag', () => {
    expect(isRestrictedSddl(`D:AI(A;OICI;FA;;;${SID})`, SID)).toBe(false);
  });

  it('refuses another SID', () => {
    expect(isRestrictedSddl('D:PAI(A;OICI;FA;;;S-1-5-21-1-2-3-1002)', SID)).toBe(false);
  });

  it('refuses a narrower or not inheritable ACE and garbage', () => {
    expect(isRestrictedSddl(`D:PAI(A;;FA;;;${SID})`, SID)).toBe(false);
    expect(isRestrictedSddl(`D:PAI(A;OICI;FR;;;${SID})`, SID)).toBe(false);
    expect(isRestrictedSddl(`D:PAI(D;OICI;FA;;;${SID})`, SID)).toBe(false);
    expect(isRestrictedSddl('', SID)).toBe(false);
    expect(isRestrictedSddl('D:PAI', SID)).toBe(false);
  });
});

describe('prepareSecretFolder', () => {
  it('creates a missing folder, resets it and grants the one ACE', async () => {
    const dir = join(temp.dir, 'secret');
    const { tools, calls } = fakeTools(RESTRICTED);
    await expect(prepareSecretFolder(dir, tools)).resolves.toEqual({ recreated: false });
    expect(existsSync(dir)).toBe(true);
    // Both run on the empty folder, reset first.
    expect(calls).toEqual(['reset ', `grant ${SID} `]);
  });

  it('recreates a folder whose SDDL is wider and reports recreated: true', async () => {
    const dir = join(temp.dir, 'secret');
    mkdirSync(dir);
    writeFileSync(join(dir, 'hook-upload-fix'), 'old');
    const wide = `D:AI(A;OICI;FA;;;${SID})(A;OICI;FA;;;BA)`;
    const { tools, calls } = fakeTools(wide);
    await expect(prepareSecretFolder(dir, tools)).resolves.toEqual({ recreated: true });
    // The old files go with the old folder; the new one is empty while its ACL is set.
    expect(calls).toEqual(['read hook-upload-fix', 'remove', 'reset ', `grant ${SID} `]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('leaves a correct folder untouched', async () => {
    const dir = join(temp.dir, 'secret');
    mkdirSync(dir);
    const { tools, calls } = fakeTools(RESTRICTED);
    await expect(prepareSecretFolder(dir, tools)).resolves.toEqual({ recreated: false });
    expect(calls).toEqual(['read ']);
  });

  it.runIf(process.platform === 'win32')(
    'a real temp folder ends with one ACE for the current user',
    async () => {
      const dir = join(temp.dir, 'secret');
      await prepareSecretFolder(dir);
      const tools = defaultAclTools();
      const sid = await tools.currentSid();
      const sddl = await tools.readSddl(dir);
      // The SDDL and SID in the message let a CI log show why (a runner SID is not private).
      expect(isRestrictedSddl(sddl, sid), `SDDL ${sddl} for SID ${sid}`).toBe(true);
      // A second start finds it correct.
      await expect(prepareSecretFolder(dir)).resolves.toEqual({ recreated: false });
    },
  );
});
