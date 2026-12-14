import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { createParserHost } from './detector/parser-host';
import { detectPrCommand, matchesPrTool } from './pr-block';

const parsers = createParserHost({
  powershellWasm: join(
    resolve(import.meta.dirname, '..', '..'),
    'node_modules',
    'tree-sitter-powershell',
    'tree-sitter-powershell.wasm',
  ),
});

describe('detectPrCommand', () => {
  it('a failure inside the matcher becomes a rejection, never a sync throw', async () => {
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = detectPrCommand(null as unknown as string);
    }).not.toThrow();
    await expect(pending).rejects.toThrow(TypeError);
  });

  it('is async, so the detector can sit behind it later', async () => {
    const pending = detectPrCommand('gh pr create');
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toEqual({ kind: 'gh-pr-create' });
  });

  it.each([
    ['gh pr create --draft', 'gh-pr-create'],
    ['gh pr merge 12', 'gh-pr-merge'],
    ['gh -R acme/acme-app pr create', 'gh-pr-create'],
    ['gh.exe pr create', 'gh-pr-create'],
    ['cd x && gh pr create', 'gh-pr-create'],
    ['glab mr create', 'glab-mr-create'],
    ['glab mr merge 3', 'glab-mr-merge'],
    ['"gh" pr create', 'gh-pr-create'],
  ])('matches %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each([
    'gh pr list',
    'gh pr view 3',
    'git commit -m "gh pr create later"',
    'echo glab mr',
    'ghq pr create',
  ])('does not match %s', async (command) => {
    expect(await detectPrCommand(command)).toBeNull();
  });

  it.each([
    ['/usr/bin/gh pr merge 3 --squash', 'gh-pr-merge'],
    ['git push -u origin upload-fix; gh pr create --fill', 'gh-pr-create'],
    ['git push | gh pr create', 'gh-pr-create'],
    ['echo $(gh pr create)', 'gh-pr-create'],
    ['GH_TOKEN=x gh pr create', 'gh-pr-create'],
    ['gh --repo acme/acme-app pr merge 4', 'gh-pr-merge'],
    ['gh pr -R acme/acme-app create', 'gh-pr-create'],
    ['gh pr new', 'gh-pr-create'],
    ['glab mr new', 'glab-mr-create'],
    ['GLAB.EXE mr create', 'glab-mr-create'],
    ['bash -c "gh pr create --draft"', 'gh-pr-create'],
    ['pwsh -Command "gh pr merge 2"', 'gh-pr-merge'],
    ['cmd /c gh pr create', 'gh-pr-create'],
    ['git status\ngh pr create', 'gh-pr-create'],
    ['glab mr accept 3', 'glab-mr-merge'],
    ['if git push; then gh pr create; fi', 'gh-pr-create'],
    ['if gh pr create; then echo ok; fi', 'gh-pr-create'],
    ['for b in x; do gh pr merge; done', 'gh-pr-merge'],
    ['while true; do gh pr merge 1; done', 'gh-pr-merge'],
    ['until false; do glab mr merge 1; done', 'glab-mr-merge'],
    ['! gh pr create', 'gh-pr-create'],
    ['if false; then :; else gh pr create; fi', 'gh-pr-create'],
    ['if false; then :; elif gh pr create; then :; fi', 'gh-pr-create'],
    ['{ gh pr create; }', 'gh-pr-create'],
  ])('also matches %s', async (command, kind) => {
    expect(await detectPrCommand(command, 'Bash', parsers)).toEqual({ kind });
  });

  it.each([
    'gh issue create --title "pr create"',
    'git push -u origin upload-fix',
    'echo "& gh pr create"',
    'gh mr accept 3',
    'echo if gh pr create',
    '',
  ])('also does not match %s', async (command) => {
    expect(await detectPrCommand(command)).toBeNull();
  });

  it.each([
    ['bash -lc "gh pr create"', 'gh-pr-create'],
    ['sh -ec "gh pr merge 1"', 'gh-pr-merge'],
    ['zsh -ic "glab mr create"', 'glab-mr-create'],
  ])('matches combined shell flags in %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each([
    ['nice -n 10 gh pr create', 'gh-pr-create'],
    ['sudo -u x gh pr merge 2', 'gh-pr-merge'],
    ['env -u GH_TOKEN gh pr create', 'gh-pr-create'],
    ['timeout 30 gh pr create', 'gh-pr-create'],
    ['timeout -s KILL 30s glab mr merge 3', 'glab-mr-merge'],
    ['echo 3 | xargs -n 1 gh pr merge', 'gh-pr-merge'],
    ['npx gh pr create', 'gh-pr-create'],
    ['wsl -d Ubuntu gh pr create', 'gh-pr-create'],
    ['wsl -e bash -c "gh pr merge 1"', 'gh-pr-merge'],
    ['sudo env A=1 nice -n 5 gh pr create', 'gh-pr-create'],
  ])('matches through the wrapper in %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each(['nice -n 10 gh pr list', 'timeout 30 git push', 'npx prettier --check .'])(
    'does not match %s',
    async (command) => {
      expect(await detectPrCommand(command)).toBeNull();
    },
  );

  it('blocks a command nested deeper than it reads', async () => {
    let command = 'echo hi';
    for (let i = 0; i < 7; i++) command = `bash -c ${JSON.stringify(command)}`;
    expect(await detectPrCommand(command)).toEqual({ kind: 'too-deep' });
    expect(await detectPrCommand('bash -c "echo hi"')).toBeNull();
  });

  it.each([
    ['gh pr $ACTION', 'unreadable'],
    ['$TOOL pr create', 'unreadable'],
    ['eval "$CMD"', 'unreadable'],
    ['bash -c "$SCRIPT"', 'unreadable'],
  ])('blocks %s that it cannot read as %s', async (command, kind) => {
    expect(await detectPrCommand(command)).toEqual({ kind });
  });

  it.each([
    ['& gh pr create', 'gh-pr-create'],
    ['C:\\tools\\gh.exe pr create', 'gh-pr-create'],
  ])('matches the PowerShell form %s', async (command, kind) => {
    expect(await detectPrCommand(command, 'PowerShell', parsers)).toEqual({ kind });
  });

  it('an unknown-option report alone stays readable: the PR kind or null', async () => {
    expect(await detectPrCommand('timeout --bogus 5 gh pr create')).toEqual({
      kind: 'gh-pr-create',
    });
    expect(await detectPrCommand('timeout --bogus 5 echo hi')).toBeNull();
  });

  it('a leading & is a Bash syntax error, so it is unreadable and still blocked', async () => {
    expect(await detectPrCommand('& gh pr create')).toEqual({ kind: 'unreadable' });
  });

  it('reads PowerShell text with the M2 parser', async () => {
    expect(await detectPrCommand('& gh pr create; Write-Host ok', 'PowerShell', parsers)).toEqual({
      kind: 'gh-pr-create',
    });
    expect(await detectPrCommand('gh pr list', 'PowerShell', parsers)).toBeNull();
  });

  it('without a PowerShell parser PowerShell text is unreadable and blocked', async () => {
    expect(await detectPrCommand('gh pr list', 'PowerShell')).toEqual({ kind: 'unreadable' });
    expect(await detectPrCommand('pwsh -Command "gh pr list"')).toEqual({ kind: 'unreadable' });
  });

  it('matches mcp__github__create_pull_request', () => {
    expect(matchesPrTool('mcp__github__create_pull_request')).toBe(true);
    expect(matchesPrTool('mcp__github__merge_pull_request')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__create_merge_request')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__merge_merge_request')).toBe(true);
  });

  it('passes mcp__github__list_pull_requests', () => {
    expect(matchesPrTool('mcp__github__list_pull_requests')).toBe(false);
    expect(matchesPrTool('create_pull_request')).toBe(false);
    expect(matchesPrTool('mcp__github__create_pull_request_review')).toBe(false);
  });

  it('M8: matches the _with_ variants, not list_, get_ or note tools', () => {
    expect(matchesPrTool('mcp__github__create_pull_request_with_copilot')).toBe(true);
    expect(matchesPrTool('mcp__github__merge_pull_request_with_checks')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__create_merge_request_with_template')).toBe(true);
    expect(matchesPrTool('mcp__gitlab__merge_merge_request_with_pipeline')).toBe(true);
    expect(matchesPrTool('mcp__github__get_pull_request')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__list_merge_requests')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__get_merge_request')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__create_merge_request_note')).toBe(false);
    expect(matchesPrTool('mcp__gitlab__create_merge_request_thread')).toBe(false);
  });

  it('gh api passes (M3)', async () => {
    expect(await detectPrCommand('gh api repos/acme/acme-app/pulls -f title=x')).toBeNull();
  });
});
