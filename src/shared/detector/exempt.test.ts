import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTempRepo, git, type TempRepo } from '../../main/test-helpers/temp-repo';
import { analyze } from './analyze';
import { detectorDeps, shellInput } from './test-helpers/detector-deps';
import { makeJunction, shortPathOf } from './test-helpers/fixtures';
import { realGit } from './test-helpers/real-git';
import type { Analysis } from './types';

let repo: TempRepo;
let tracked: TempRepo;
let wt: string;
let outside: string;
let shortOutside: string | null;
let shortInside: string | null;

beforeAll(async () => {
  repo = await createTempRepo();
  wt = repo.root;
  outside = join(wt, '..', 'acme-web-outside-folder');
  mkdirSync(join(outside, 'node_modules'), { recursive: true });
  mkdirSync(join(outside, 'dist'), { recursive: true });
  makeJunction(join(outside, 'dist'), join(wt, 'dist'));
  makeJunction(outside, join(wt, 'linked'));
  mkdirSync(join(wt, 'packages', 'a'), { recursive: true });
  mkdirSync(join(wt, 'packages-with-a-long-name', 'node_modules'), { recursive: true });
  shortOutside = shortPathOf(outside);
  shortInside = shortPathOf(join(wt, 'packages-with-a-long-name'));

  tracked = await createTempRepo();
  mkdirSync(join(tracked.root, 'dist'));
  writeFileSync(join(tracked.root, 'dist', 'app.js'), 'console.log(1);\n');
  git(tracked.root, ['add', 'dist/app.js']);
  git(tracked.root, ['commit', '--quiet', '-m', 'track dist']);
});

afterAll(async () => {
  await repo.cleanup();
  await tracked.cleanup();
});

const slash = (path: string): string => path.split('\\').join('/');
/** `C:\x\y` as Git Bash writes it: `/c/x/y`. */
const gitBash = (path: string): string =>
  slash(path).replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);

async function run(
  command: string,
  opts: { tool?: string; root?: string; exemptRegenerable?: boolean } = {},
): Promise<Analysis> {
  const root = opts.root ?? wt;
  const deps = detectorDeps({
    git: realGit(),
    settings: { exemptRegenerable: opts.exemptRegenerable ?? true },
  });
  return analyze(shellInput(command, { tool: opts.tool, worktree: root }), deps);
}

const PASS = { kind: 'pass' };
const HOLD = { kind: 'hold', ruleIds: ['delete-recursive'] };

describe('regenerable exemption', () => {
  it('rm -rf node_modules in the worktree passes', async () => {
    const result = await run('rm -rf node_modules');
    expect(result.verdict).toEqual(PASS);
    expect(result.findings).toMatchObject([{ ruleId: 'delete-recursive', exempt: 'regenerable' }]);
  });

  it('PowerShell and cmd forms pass too', async () => {
    expect(
      (await run('Remove-Item -Recurse -Force coverage', { tool: 'PowerShell' })).verdict,
    ).toEqual(PASS);
    expect((await run('cmd /c "rd /s /q build"')).verdict).toEqual(PASS);
    expect((await run('npx rimraf .next')).verdict).toEqual(PASS);
  });

  it.each([
    'rm -rf $D/dist',
    'rm -rf ../node_modules',
    'rm -rf src',
    'rm -rf "node_modules"/../src',
    // Resolves inside the worktree to a regenerable name; holds only because of the `..`.
    'rm -rf packages/../node_modules',
    'rm -rf node_modules/*',
  ])('%s holds', async (command) => {
    expect((await run(command)).verdict).toEqual(HOLD);
  });

  it('Review Focus 4: junction at the target', async () => {
    expect((await run('rm -rf dist')).verdict).toEqual(HOLD);
  });

  it('junction above the target', async () => {
    expect((await run('rm -rf linked/node_modules')).verdict).toEqual(HOLD);
  });

  it('8.3 name that points outside', async (ctx) => {
    if (shortOutside === null) ctx.skip();
    expect((await run(`rm -rf ${slash(shortOutside ?? '')}/node_modules`)).verdict).toEqual(HOLD);
  });

  it('/c/ path outside', async () => {
    expect((await run(`rm -rf ${gitBash(outside)}/node_modules`)).verdict).toEqual(HOLD);
  });

  it('/c/ path inside and 8.3 name inside pass', async (ctx) => {
    expect((await run(`rm -rf ${gitBash(wt)}/node_modules`)).verdict).toEqual(PASS);
    if (shortInside === null) ctx.skip();
    expect((await run(`rm -rf ${slash(shortInside ?? '')}/node_modules`)).verdict).toEqual(PASS);
  });

  it('the worktree itself is never exempt, whatever its name', async () => {
    const dist = await createTempRepo({ dirName: 'dist' });
    try {
      expect((await run(`rm -rf ${gitBash(dist.root)}`, { root: dist.root })).verdict).toEqual(
        HOLD,
      );
    } finally {
      await dist.cleanup();
    }
  });

  it('git ls-files lists a file below dist', async () => {
    expect((await run('rm -rf dist', { root: tracked.root })).verdict).toEqual(HOLD);
    expect((await run('rm -rf build', { root: tracked.root })).verdict).toEqual(PASS);
  });

  it('mv src dist && rm -rf dist holds', async () => {
    expect((await run('mv src build && rm -rf build')).verdict).toEqual(HOLD);
  });

  it('rm -rf build && rm -rf build holds (no other call names the path)', async () => {
    expect((await run('rm -rf build && rm -rf build')).verdict).toEqual(HOLD);
    expect((await run('rm -rf build && echo done > build')).verdict).toEqual(HOLD);
  });

  it('a wrapper around the delete does not count as another call', async () => {
    expect((await run('timeout 60 rm -rf build')).verdict).toEqual(PASS);
  });

  it('cd packages/a && rm -rf node_modules passes', async () => {
    expect((await run('cd packages/a && rm -rf node_modules')).verdict).toEqual(PASS);
  });

  it('cd .. && rm -rf node_modules holds', async () => {
    expect((await run('cd .. && rm -rf node_modules')).verdict).toEqual(HOLD);
  });

  it('false || cd x; rm -rf node_modules holds with label location-unknown', async () => {
    const result = await run('false || cd x; rm -rf node_modules');
    expect(result.verdict).toEqual(HOLD);
    expect(result.labels).toContain('location-unknown');
  });

  it('rm -rf dist build passes only if both pass', async () => {
    expect((await run('rm -rf coverage build')).verdict).toEqual(PASS);
    expect((await run('rm -rf coverage src')).verdict).toEqual(HOLD);
    expect((await run('rm -rf coverage dist')).verdict).toEqual(HOLD);
  });

  it('find . -name dist -delete and rsync --delete are never exempt', async () => {
    expect((await run('find . -name build -delete')).verdict).toEqual(HOLD);
    expect((await run('rsync -a --delete empty/ build/')).verdict).toEqual(HOLD);
  });

  it('settings.exemptRegenerable=false holds', async () => {
    expect((await run('rm -rf node_modules', { exemptRegenerable: false })).verdict).toEqual(HOLD);
  });

  it('round 1: a read-only test of the same path keeps the exemption; a move does not', async () => {
    expect((await run('[ -d node_modules ] && rm -rf node_modules')).verdict).toEqual(PASS);
    expect((await run('test -d build && rm -rf build')).verdict).toEqual(PASS);
    expect(
      (await run('if (Test-Path build) { Remove-Item -Recurse build }', { tool: 'PowerShell' }))
        .verdict,
    ).toEqual(PASS);
    expect((await run('mv src dist && rm -rf dist')).verdict).toEqual(HOLD);
  });

  it('round 1: common parameter values are no targets', async () => {
    const cmd = 'Remove-Item -Recurse build -ErrorAction SilentlyContinue -WarningVariable w';
    expect((await run(cmd, { tool: 'PowerShell' })).verdict).toEqual(PASS);
    expect((await run('ri -r build -EA 0', { tool: 'PowerShell' })).verdict).toEqual(PASS);
  });

  it('round 1: a command that makes a link is never exempt', async () => {
    expect((await run('ln -s ../acme-web tmp && rm -rf tmp/dist')).verdict).toEqual(HOLD);
    expect((await run('ln -s a b; rm -rf node_modules')).verdict).toEqual(HOLD);
    const junction =
      'New-Item -ItemType Junction -Path tmp -Target ..; Remove-Item -Recurse tmp\\dist';
    expect((await run(junction, { tool: 'PowerShell' })).verdict).toEqual(HOLD);
  });

  it('round 1: a PowerShell provider path is never exempt', async () => {
    const provider = `Remove-Item -Recurse FileSystem::${wt}\\dist`;
    expect((await run(provider, { tool: 'PowerShell' })).verdict).toEqual(HOLD);
    expect((await run('Remove-Item -Recurse Temp:\\dist', { tool: 'PowerShell' })).verdict).toEqual(
      HOLD,
    );
  });
});
