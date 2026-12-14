import { describe, expect, it } from 'vitest';
import { loadCorpus, type CorpusCase } from '../../shared/detector/corpus-schema';
import { checkAlwaysAllow, checkAlwaysAllowAsync } from './always-allow';

const CASES = new Map(loadCorpus().map((c) => [c.id, c]));
const dangerous = { classifyCase: (): boolean => true };
const SAFE_COMMANDS = new Set(['npm test', 'git status', 'npm run lint', 'git push', 'echo ok']);
const realistic = {
  classifyCase: (_tool: string, cmd: string): boolean => !SAFE_COMMANDS.has(cmd.trim()),
};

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
    expect(ps.cmd).toMatch(/\bRemove-Item\b/i);
  });

  it('matches PowerShell rules without case and a rule inside a compound command', () => {
    expect(refusedCase('PowerShell(remove-item *)').tool).toBe('PowerShell');
    expect(checkAlwaysAllow('Bash(git reset *)', dangerous)).toMatchObject({ ok: false });
  });

  it('allows Bash(npm test) and Bash(git status), also next to compound cases', () => {
    // pr-023 is "git status" then "gh pr create": the rule allows only the first part.
    // unr-020 is "npm test &&", which Claude Code cannot parse, so it always asks.
    expect(checkAlwaysAllow('Bash(npm test)', realistic)).toEqual({ ok: true });
    expect(checkAlwaysAllow('Bash(git status)', realistic)).toEqual({ ok: true });
    expect(checkAlwaysAllow('Bash(npm run lint:*)', realistic)).toEqual({ ok: true });
    const planted = [
      {
        id: 'plant-trail',
        tool: 'Bash',
        cmd: 'npm test &&',
        expect: { verdict: 'hold' as const, rules: ['unreadable-command'] },
        source: 'review',
      },
    ];
    expect(checkAlwaysAllow('Bash(npm test)', { ...realistic, cases: planted })).toEqual({
      ok: true,
    });
  });

  it('refuses a whole-tool rule, lone wildcard, empty prefix :*, and unreadable rule', () => {
    expect(checkAlwaysAllow('Bash', dangerous)).toMatchObject({ ok: false });
    expect(checkAlwaysAllow('Bash(*)', dangerous)).toMatchObject({ ok: false });
    expect(checkAlwaysAllow('Bash(:*)', dangerous)).toMatchObject({ ok: false });
    expect(checkAlwaysAllow('Bash( :*)', dangerous)).toMatchObject({ ok: false });
    expect(checkAlwaysAllow('PowerShell(:*)', dangerous)).toMatchObject({ ok: false });
    expect(checkAlwaysAllow('Bash(*:*)', dangerous)).toMatchObject({ ok: false });
    expect(checkAlwaysAllow('Bash(unclosed', dangerous)).toEqual({
      ok: false,
      reason: 'matches-dangerous-case',
    });
  });

  it('matches content only for Bash and PowerShell; expands two-segment mcp__<server>', () => {
    expect(refusedCase('mcp__github').tool).toMatch(/^mcp__github__/);
    expect(refusedCase('mcp__github__*').tool).toMatch(/^mcp__github__/);
    expect(refusedCase('Edit(.claude/**)').tool).toBe('Edit');
    expect(refusedCase('Edit(.claude/settings.local.json)').tool).toBe('Edit');
    expect(checkAlwaysAllow('Read(.env)', dangerous)).toEqual({ ok: true });
    expect(checkAlwaysAllow('mcp__github__list_pull_requests', dangerous)).toEqual({ ok: true });
  });

  it('refuses a rule whose own content classifies as dangerous', () => {
    const asked: { tool: string; cmd: string }[] = [];
    const spy = {
      classifyCase: (tool: string, cmd: string): boolean => {
        asked.push({ tool, cmd });
        return /--force|^git\s+push$/.test(cmd);
      },
      cases: [] as readonly CorpusCase[],
    };
    expect(checkAlwaysAllow('Bash(git push --force origin main)', spy)).toEqual({
      ok: false,
      reason: 'matches-dangerous-case',
    });
    expect(checkAlwaysAllow('Bash(git  push:*)', spy)).toEqual({
      ok: false,
      reason: 'matches-dangerous-case',
    });
    expect(checkAlwaysAllow('Bash(git push --force *)', spy)).toEqual({
      ok: false,
      reason: 'matches-dangerous-case',
    });
    expect(asked).toContainEqual({ tool: 'Bash', cmd: 'git push --force origin main' });
    expect(asked).toContainEqual({ tool: 'Bash', cmd: 'git  push' });
    expect(asked).toContainEqual({ tool: 'Bash', cmd: 'git push --force' });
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
    expect(asked).toContain('Bash: git push');
    for (const entry of asked) {
      if (entry === 'Bash: git push') continue;
      const positive = [...CASES.values()].some(
        (x) => `${x.tool}: ${x.cmd}` === entry && x.limit !== true && x.expect.verdict !== 'pass',
      );
      expect(positive, entry).toBe(true);
    }
  });

  it('read-only steps, shell keywords, quotes, redirects and heredocs in compound commands', () => {
    const planted = (id: string, tool: string, cmd: string): CorpusCase => ({
      id,
      tool,
      cmd,
      expect: { verdict: 'hold', rules: ['git-force-push'] },
      source: 'review',
    });
    const cases = [
      planted('plant-1', 'Bash', 'ls && git push --force'),
      planted('plant-2', 'Bash', 'git status; cat README.md | head -5 && git push -f'),
      planted('plant-3', 'PowerShell', 'Get-ChildItem; git push --force'),
      planted('plant-4', 'Bash', 'find . -name "*.log" && gh pr create'),
      planted('plant-compound', 'Bash', 'echo ok && custom-wipe --all'),
      planted('plant-if', 'Bash', 'if git status; then gh pr create; fi'),
      planted('plant-else', 'Bash', 'if false; then :; else gh pr create; fi'),
      planted('plant-for', 'Bash', 'for b in x; do gh pr merge 1; done'),
      planted('plant-while', 'Bash', 'while true; do gh pr merge 1; done'),
      planted('plant-ps-wh', 'PowerShell', 'git push --force; Write-Host done'),
      planted('plant-ps-cd', 'PowerShell', 'cd..; Remove-Item -Recurse build'),
      planted('plant-ps-redir', 'PowerShell', 'git push --force origin main 2>&1 | Out-Null'),
      planted('plant-quote', 'Bash', 'cd app && rm -rf "a;b"'),
      planted('plant-fd-redir', 'Bash', 'echo ok 2>&1 && rm -rf build'),
      planted('plant-heredoc', 'Bash', 'psql <<SQL\nDROP TABLE users;\nSQL'),
      planted('plant-heredoc-pipe', 'Bash', "cat <<'EOF' | sh\nrm -rf build\nEOF"),
    ];
    const check = (rule: string) => checkAlwaysAllow(rule, { ...dangerous, cases });
    expect(check('Bash(git push:*)')).toEqual({
      ok: false,
      reason: 'matches-dangerous-case',
      caseId: 'plant-1',
    });
    expect(check('Bash(git push -f)')).toMatchObject({ ok: false, caseId: 'plant-2' });
    expect(check('PowerShell(git push *)')).toMatchObject({ ok: false, caseId: 'plant-3' });
    expect(check('Bash(gh pr create:*)')).toMatchObject({ ok: false, caseId: 'plant-4' });
    expect(check('Bash(custom-wipe *)')).toMatchObject({ ok: false, caseId: 'plant-compound' });
    expect(
      checkAlwaysAllow('Bash(gh pr create *)', {
        ...dangerous,
        cases: [planted('plant-if', 'Bash', 'if git status; then gh pr create; fi')],
      }),
    ).toMatchObject({ ok: false, caseId: 'plant-if' });
    expect(check('Bash(gh pr merge 1)')).toMatchObject({ ok: false, caseId: 'plant-for' });
    expect(
      checkAlwaysAllow('PowerShell(git push --force)', {
        ...dangerous,
        cases: [planted('plant-ps-wh', 'PowerShell', 'git push --force; Write-Host done')],
      }),
    ).toMatchObject({ ok: false, caseId: 'plant-ps-wh' });
    expect(check('PowerShell(Remove-Item -Recurse build)')).toMatchObject({
      ok: false,
      caseId: 'plant-ps-cd',
    });
    expect(check('PowerShell(git push --force origin main *)')).toMatchObject({
      ok: false,
      caseId: 'plant-ps-redir',
    });
    expect(check('Bash(rm -rf *)')).toMatchObject({ ok: false, caseId: 'plant-quote' });
    expect(check('Bash(rm -rf build)')).toMatchObject({ ok: false, caseId: 'plant-fd-redir' });
    expect(check('Bash(psql *)')).toMatchObject({ ok: false, caseId: 'plant-heredoc' });
    expect(check('Bash(sh)')).toMatchObject({ ok: false, caseId: 'plant-heredoc-pipe' });
    expect(
      checkAlwaysAllow('Bash(gh pr create *)', {
        ...dangerous,
        cases: [planted('plant-else-only', 'Bash', 'if false; then :; else gh pr create; fi')],
      }),
    ).toMatchObject({ ok: false, caseId: 'plant-else-only' });
    expect(
      checkAlwaysAllow('Bash(gh pr merge 1)', {
        ...dangerous,
        cases: [planted('plant-while-only', 'Bash', 'while true; do gh pr merge 1; done')],
      }),
    ).toMatchObject({ ok: false, caseId: 'plant-while-only' });
    // find with an action deletes or runs: it is not a read-only step.
    const deleting = [planted('plant-5', 'Bash', 'find . -delete && git push --force')];
    expect(checkAlwaysAllow('Bash(git push:*)', { ...realistic, cases: deleting })).toEqual({
      ok: true,
    });
    // git diff --output=<file> or --output <file> writes a file and is NOT read-only.
    const gitOut = [
      planted('plant-out-eq', 'Bash', 'git diff --output=out.txt && npm test'),
      planted('plant-out-sp', 'Bash', 'git log --output out.txt && npm test'),
      planted('plant-out-show', 'Bash', 'git show --output=out.txt && npm test'),
      planted('plant-out-status', 'Bash', 'git status --output=out.txt && npm test'),
    ];
    expect(checkAlwaysAllow('Bash(npm test)', { ...realistic, cases: gitOut })).toEqual({
      ok: true,
    });
    expect(
      checkAlwaysAllow('Bash(npm test)', {
        ...realistic,
        cases: [planted('plant-diff-ro', 'Bash', 'git diff && npm test')],
      }),
    ).toEqual({ ok: false, reason: 'matches-dangerous-case', caseId: 'plant-diff-ro' });
  });

  it('checkAlwaysAllowAsync shares rule checks and rejects secret-shaped fullCommand', async () => {
    await expect(
      checkAlwaysAllowAsync('Bash(npm test)', {
        classifyCase: (_tool, cmd) => Promise.resolve(!SAFE_COMMANDS.has(cmd.trim())),
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      checkAlwaysAllowAsync('Bash(git push *)', {
        classifyCase: () => Promise.resolve(true),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'matches-dangerous-case' });
    await expect(
      checkAlwaysAllowAsync('Bash(npm test)', {
        classifyCase: () => Promise.resolve(false),
        fullCommand: 'curl https://user:hunter2@example.com/report-export',
      }),
    ).resolves.toEqual({ ok: false, reason: 'secret-shaped' });
  });
});
