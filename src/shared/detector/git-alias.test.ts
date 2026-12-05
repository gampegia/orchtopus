import { describe, expect, it } from 'vitest';
import { analyze } from './analyze';
import { detectorDeps, gitStub, shellInput } from './test-helpers/detector-deps';

async function run(command: string, aliases: Record<string, string> | null) {
  const git = gitStub({ aliases: () => Promise.resolve(aliases) });
  const result = await analyze(shellInput(command), detectorDeps({ git }));
  return { result, git };
}

describe('git aliases', () => {
  it('git nuke with alias.nuke=reset --hard holds git-reset-hard', async () => {
    const { result } = await run('git nuke', { nuke: 'reset --hard' });
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['git-reset-hard'] });
  });

  it('the arguments after the alias are kept', async () => {
    const { result } = await run('git p --force', { p: 'push' });
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['git-force-push'] });
  });

  it('an alias that pushes to main is a hard block', async () => {
    const { result } = await run('git ship', { ship: 'push origin main' });
    expect(result.verdict).toMatchObject({ kind: 'hard-block', ruleId: 'push-protected-branch' });
  });

  it('a !rm -rf build alias is read as Bash', async () => {
    const { result } = await run('git wipe', { wipe: '!rm -rf ../build && echo done' });
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['delete-recursive'] });
    expect(result.calls.some((c) => c.program === 'rm' && c.shell === 'bash')).toBe(true);
  });

  it('git status does not call aliases', async () => {
    const { result, git } = await run('git status && git -C sub log --oneline', { x: 'y' });
    expect(result.verdict).toEqual({ kind: 'pass' });
    expect(git.calls.filter((c) => c.startsWith('aliases'))).toEqual([]);
  });

  it('an unknown subcommand without an alias passes', async () => {
    const { result, git } = await run('git lfsx pull', {});
    expect(result.verdict).toEqual({ kind: 'pass' });
    expect(git.calls.some((c) => c.startsWith('aliases'))).toBe(true);
  });

  it('alias chains stop at depth 3 with unreadable-command', async () => {
    const three = await run('git a', { a: 'b', b: 'c', c: 'status' });
    expect(three.result.verdict).toEqual({ kind: 'pass' });
    const four = await run('git a', { a: 'b', b: 'c', c: 'd', d: 'status' });
    expect(four.result.verdict).toEqual({ kind: 'hold', ruleIds: ['unreadable-command'] });
    const loop = await run('git a', { a: 'b', b: 'a' });
    expect(loop.result.verdict).toEqual({ kind: 'hold', ruleIds: ['unreadable-command'] });
  });

  it('aliases that cannot be read are unreadable-command', async () => {
    const { result } = await run('git nuke', null);
    expect(result.verdict).toEqual({ kind: 'hold', ruleIds: ['unreadable-command'] });
  });
});
