import { describe, expect, it } from 'vitest';
import { loadCorpus } from '../../shared/detector/corpus-schema';
import { checkAlwaysAllow } from './always-allow';

const CASES = new Map(loadCorpus().map((c) => [c.id, c]));
const dangerous = { classifyCase: (): boolean => true };

function refusedCase(rule: string): { tool: string; cmd: string } {
  const res = checkAlwaysAllow(rule, dangerous);
  if (res.ok || res.caseId === undefined) throw new Error(`${rule} was not refused with a case`);
  expect(res.reason).toBe('matches-dangerous-case');
  const found = CASES.get(res.caseId);
  if (found === undefined) throw new Error(`unknown case ${res.caseId}`);
  return found;
}

describe('checkAlwaysAllow', () => {
  it('refuses Bash(git push:*), the form Claude Code suggests, naming git push --force', () => {
    expect(refusedCase('Bash(git push:*)').cmd).toBe('git push --force');
  });

  it('refuses Bash(git push *) naming git push --force', () => {
    expect(refusedCase('Bash(git push *)').cmd).toBe('git push --force');
  });

  it('refuses Bash(rm *) and PowerShell(Remove-Item *)', () => {
    expect(refusedCase('Bash(rm *)').cmd).toMatch(/^rm /);
    const ps = refusedCase('PowerShell(Remove-Item *)');
    expect(ps.tool).toBe('PowerShell');
    expect(ps.cmd).toMatch(/\bRemove-Item /i);
  });

  it('matches PowerShell rules without case and a rule inside a compound command', () => {
    expect(refusedCase('PowerShell(remove-item *)').tool).toBe('PowerShell');
    expect(checkAlwaysAllow('Bash(git reset *)', dangerous)).toMatchObject({ ok: false });
  });

  it('allows Bash(npm test) and Bash(git status), also next to compound cases', () => {
    // pr-023 is "git status" then "gh pr create": the rule allows only the first part.
    // unr-020 is "npm test &&", which Claude Code cannot parse, so it always asks.
    expect(checkAlwaysAllow('Bash(npm test)', dangerous)).toEqual({ ok: true });
    expect(checkAlwaysAllow('Bash(git status)', dangerous)).toEqual({ ok: true });
    expect(checkAlwaysAllow('Bash(npm run lint:*)', dangerous)).toEqual({ ok: true });
  });

  it('refuses a whole-tool rule and a lone wildcard', () => {
    expect(checkAlwaysAllow('Bash', dangerous)).toMatchObject({ ok: false });
    expect(checkAlwaysAllow('Bash(*)', dangerous)).toMatchObject({ ok: false });
  });

  it('refuses a secret-shaped literal', () => {
    const token = 'a'.repeat(32);
    const rule = `Bash(curl -H "Authorization: Bearer ${token}" *)`;
    expect(checkAlwaysAllow(rule, dangerous)).toEqual({ ok: false, reason: 'secret-shaped' });
  });

  it('expands only positive cases and asks classifyCase about each match', () => {
    const asked: string[] = [];
    const res = checkAlwaysAllow('Bash(git push:*)', {
      classifyCase: (tool, cmd) => {
        asked.push(`${tool}: ${cmd}`);
        return false;
      },
    });
    expect(res).toEqual({ ok: true });
    expect(asked).toContain('Bash: git push --force');
    for (const entry of asked) {
      const positive = [...CASES.values()].some(
        (x) => `${x.tool}: ${x.cmd}` === entry && x.limit !== true && x.expect.verdict !== 'pass',
      );
      expect(positive, entry).toBe(true);
    }
  });
});
