// The guard's local PR lexer against the reader-based PR check of the app and the helper. The
// test may import src/shared/pr-block.ts: tests are not bundled into the guard.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  detectPrCommand as lexPrCommand,
  LAUNCHER_SCAN_LIMIT,
  PR_BLOCK_REASON as GUARD_REASON,
} from '../../guard-mod/pr-lexer';
import type { CorpusCase } from '../../shared/detector/corpus-schema';
import { createParserHost } from '../../shared/detector/parser-host';
import { DEFAULT_READER_SETTINGS } from '../../shared/detector/read';
import { detectPrCommand, PR_BLOCK_REASON } from '../../shared/pr-block';

const ROOT = resolve(import.meta.dirname, '../../..');
const parsers = createParserHost({
  powershellWasm: join(
    ROOT,
    'node_modules',
    'tree-sitter-powershell',
    'tree-sitter-powershell.wasm',
  ),
});
const CREATE_OR_MERGE = new Set(['gh-pr-create', 'gh-pr-merge', 'glab-mr-create', 'glab-mr-merge']);

type Shell = 'Bash' | 'PowerShell';

const corpus: { tool: Shell; cmd: string }[] = (
  JSON.parse(
    readFileSync(join(ROOT, 'src', 'shared', 'detector', 'corpus', 'pr-block.json'), 'utf8'),
  ) as CorpusCase[]
).flatMap((c) =>
  c.tool === 'Bash' || c.tool === 'PowerShell' ? [{ tool: c.tool, cmd: c.cmd }] : [],
);

/** Forms of the pr-block tests beyond the corpus: wrappers, keywords and nesting. */
const EXTRA: { tool: Shell; cmd: string }[] = [
  'nice -n 10 gh pr create',
  'sudo -u x gh pr merge 2',
  'timeout -s KILL 30s glab mr merge 3',
  'echo 3 | xargs -n 1 gh pr merge',
  'if false; then :; elif gh pr create; then :; fi',
  '{ gh pr create; }',
  'bash -lc "gh pr create"',
  'pwsh -Command "gh pr merge 2"',
  'cmd /c gh pr create',
].map((cmd) => ({ tool: 'Bash', cmd }));

/**
 * Create or merge commands the reader-based check finds and the lexer does not. Nested forms
 * may land here; the app's classify and the helper's PreToolUse `check` still block them.
 * Empty today: the lexer reads every case of the corpus and the extra list.
 */
const KNOWN_MISSES: readonly string[] = [];

describe('the guard PR lexer', () => {
  it('denies with the same reason as the shared PR block', () => {
    expect(GUARD_REASON).toBe(PR_BLOCK_REASON);
  });

  it('flags every create or merge the reader-based check flags', async () => {
    let checked = 0;
    const misses: string[] = [];
    for (const c of [...corpus, ...EXTRA]) {
      const shared = await detectPrCommand(c.cmd, c.tool, parsers);
      if (shared === null || !CREATE_OR_MERGE.has(shared.kind)) continue;
      checked += 1;
      if ((await lexPrCommand(c.cmd)) === null) misses.push(c.cmd);
    }
    expect(checked).toBeGreaterThan(20);
    expect(misses).toEqual(KNOWN_MISSES);
  });

  it('flags PR commands started through Start-Process or Process.Start', async () => {
    const cases: [string, string][] = [
      ['Start-Process gh -ArgumentList pr,merge,12 -NoNewWindow -Wait', 'gh-pr-merge'],
      ["Start-Process gh -ArgumentList 'pr','create'", 'gh-pr-create'],
      ["Start-Process gh -ArgumentList 'pr', 'create', '--fill'", 'gh-pr-create'],
      ["Start-Process gh -ArgumentList @('pr','merge')", 'gh-pr-merge'],
      ["Start-Process -FilePath gh -ArgumentList 'pr merge 1'", 'gh-pr-merge'],
      ["Start-Process -ArgumentList 'mr','create' -FilePath glab.exe", 'glab-mr-create'],
      ['saps glab -ArgumentList mr,merge,3', 'glab-mr-merge'],
      ["Start-Process pwsh -ArgumentList '-Command','gh pr merge 1'", 'gh-pr-merge'],
      ["[Diagnostics.Process]::Start('gh', 'pr create --fill')", 'gh-pr-create'],
      ['[System.Diagnostics.Process]::Start("gh", "pr merge 1")', 'gh-pr-merge'],
      ["$p = [System.Diagnostics.Process]::Start('gh','pr merge 1')", 'gh-pr-merge'],
      ["[Diagnostics.Process]::Start ('C:\\tools\\gh.exe', 'pr create')", 'gh-pr-create'],
    ];
    for (const [cmd, kind] of cases) {
      expect(await lexPrCommand(cmd), cmd).toEqual({ kind });
    }
  });

  it('passes PR reads started through Start-Process or Process.Start', async () => {
    for (const cmd of [
      'Start-Process gh -ArgumentList pr,list',
      "[Diagnostics.Process]::Start('gh','pr view 1')",
      "Start-Process notepad -ArgumentList 'pr','merge'",
      'Start-Process gh -ArgumentList @(pr,view,12); Get-Date',
    ]) {
      expect(await lexPrCommand(cmd), cmd).toBeNull();
    }
  });

  it('skips the launcher scan for a text longer than the limit, blocking a PR tool launcher', async () => {
    const padding = 'Get-Date '.repeat(100_000 / 9);
    expect(padding.length).toBeGreaterThan(LAUNCHER_SCAN_LIMIT);
    expect(LAUNCHER_SCAN_LIMIT).toBe(DEFAULT_READER_SETTINGS.maxTextLength);
    // A launcher of a PR tool in a long text is blocked without the scan.
    const launch = 'Start-Process gh -ArgumentList pr,merge';
    expect(await lexPrCommand(`# ${'x'.repeat(10_100)}\n${launch}`)).toEqual({ kind: 'too-deep' });
    expect(await lexPrCommand(`${launch}; ${padding}`)).toEqual({ kind: 'too-deep' });
    // A launcher of anything else, or no launcher, passes the long text on (100 KB, no scan).
    expect(await lexPrCommand(`Start-Process notepad; ${padding}`)).toBeNull();
    expect(await lexPrCommand(padding)).toBeNull();
    // A plain call still counts in a long text.
    expect(await lexPrCommand(`gh pr create; ${padding}`)).toEqual({ kind: 'gh-pr-create' });
  });

  it('fix round 2: an unquoted variable beside a literal PR call is held, not denied', async () => {
    const url = 'https://api.github.com/repos/acme/acme-app/pulls';
    const held = [
      `curl -X POST ${url} $EXTRA`,
      `curl $OPTS -X POST ${url}`,
      `curl -X POST ${url} \`cat extra\``,
      `curl -X POST ${url} $(cat extra)`,
      'gh api -X POST repos/acme/acme-app/pulls $FLAGS',
      'gh api repos/acme/acme-app/pulls -f title=x $MORE',
      'sudo -u x gh api -X POST repos/acme/acme-app/pulls $FLAGS',
      "bash -c 'gh api -X POST repos/acme/acme-app/pulls $FLAGS'",
      `curl -X POST ${url} "$@"`,
      `curl -X POST ${url} "\${ARGS[@]}"`,
      `cmd /c "curl -X POST ${url} %EXTRA%"`,
    ];
    for (const cmd of held) {
      expect(await detectPrCommand(cmd, 'Bash', parsers), cmd).toEqual({ kind: 'unreadable' });
      expect(await lexPrCommand(cmd), cmd).toBeNull();
    }
    const denied = [
      `curl -X POST ${url} "$EXTRA"`,
      `curl -X POST ${url} \\$EXTRA`,
      `curl -X POST ${url} -d "$BODY"`,
      'gh api repos/acme/acme-app/pulls -f title=$TITLE',
      'gh pr create --title $TITLE',
      '`gh pr create`',
    ];
    for (const cmd of denied) {
      const shared = await detectPrCommand(cmd, 'Bash', parsers);
      expect(CREATE_OR_MERGE.has(shared?.kind ?? ''), cmd).toBe(true);
      expect(await lexPrCommand(cmd), cmd).toEqual(shared);
    }
  });

  /**
   * On purpose: the lexer does not know the shell, so it reads an unquoted `$x` as Bash does
   * (maybe more options) and hands the call over. PowerShell passes `$x` as one argument, so the
   * helper and the app hard-block the same call; null here is never a pass.
   */
  it('PowerShell: a literal PR call beside an unquoted $x is left to the helper and the app', async () => {
    for (const cmd of [
      'gh api -X POST repos/acme/acme-app/pulls $x',
      'curl.exe $x -X POST https://api.github.com/repos/acme/acme-app/pulls',
      'irm https://api.github.com/repos/acme/acme-app/pulls $x -Method Post',
    ]) {
      expect(await detectPrCommand(cmd, 'PowerShell', parsers), cmd).toEqual({
        kind: 'gh-pr-create',
      });
      expect(await lexPrCommand(cmd), cmd).toBeNull();
    }
    // A sub-command the variable cannot change is still denied here.
    expect(await lexPrCommand('gh pr create --title $x')).toEqual({ kind: 'gh-pr-create' });
  });

  it('passes ordinary commands', async () => {
    for (const cmd of ['gh pr list', 'git push -u origin upload-fix', 'echo glab mr']) {
      expect(await lexPrCommand(cmd)).toBeNull();
    }
  });
});
