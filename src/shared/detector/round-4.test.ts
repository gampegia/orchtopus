// Focused checks for the adversarial round 4 fixes that the corpus cases alone do not pin:
// neighbours of each find (the same cause in another spelling) and the forms that must still
// pass or still hold after the fix.
import { describe, expect, it } from 'vitest';
import { analyze } from './analyze';
import { expandBraces } from './bash-words';
import { detectorDeps, shellInput } from './test-helpers/detector-deps';
import { hasFlag } from './triggers';
import type { NormalCall } from './types';

const deps = detectorDeps();
const verdict = async (command: string, tool = 'Bash') =>
  (await analyze(shellInput(command, { tool }), deps)).verdict;
const ps = (command: string) => verdict(command, 'PowerShell');

const PASS = { kind: 'pass' };
const hold = (...ruleIds: string[]) => ({ kind: 'hold', ruleIds });

describe('round 4: Bash variables, loops and brace expansion', () => {
  it.each([
    ['f=.env; cat "$f"', hold('secret-read')],
    ['f=.env; cat $f', hold('secret-read')],
    ['f=README.md; cat "$f"', PASS],
    ['export ENV_FILE=.env.local && grep KEY "$ENV_FILE"', hold('secret-read')],
    ['S=~/.claude/settings.json; echo "{}" > "$S"', hold('self-config')],
    ['x=rm; $x -rf ../acme-web', hold('delete-recursive')],
    ['for f in .env .env.local; do cat "$f"; done', hold('secret-read')],
    ['for f in a.ts b.ts; do cat "$f"; done', PASS],
    ['for f in ~/.claude/settings.json; do echo \'{}\' > "$f"; done', hold('self-config')],
    // Not sure to run, or read at run time: the word stays computed.
    ['if true; then f=.env; fi; cat "$f"', PASS],
    ['read -r f; cat "$f"', PASS],
    ['cat {.env,README.md}', hold('secret-read')],
    ['cat src/{a,b}.ts', PASS],
    // Options built by brace expansion stay unreadable (corpus unr-043).
    ['rm -{r,f} build', hold('unreadable-command')],
  ])('%j', async (command, want) => {
    expect(await verdict(command)).toEqual(want);
  });

  it('expands braces like Bash', () => {
    expect(expandBraces('.{env,gitignore}')).toEqual(['.env', '.gitignore']);
    expect(expandBraces('a{b,{c,d}}e')).toEqual(['abe', 'ace', 'ade']);
    expect(expandBraces('f{1..3}')).toEqual(['f1', 'f2', 'f3']);
    expect(expandBraces('{a}')).toEqual(['{a}']);
    expect(expandBraces('{$x,y}')).toBeNull();
    expect(expandBraces('{1..1000}')).toBeNull();
  });
});

describe('round 4: wrappers and runners', () => {
  it.each([
    ['docker compose exec -T web npm publish', hold('package-publish')],
    ['docker compose -f dev.yml exec db psql -c "DROP TABLE users"', hold('database-wipe')],
    ['docker compose run --rm api npx prisma migrate reset --force', hold('database-wipe')],
    ['docker compose exec web npm test', PASS],
    ['docker compose up -d', PASS],
    ['podman-compose down --volumes', hold('database-wipe')],
    ['kubectl exec pod-1 -- ls', PASS],
    ['kubectl logs pod-1', PASS],
    ['nix shell nixpkgs#hello -c rm -rf ../acme-web', hold('delete-recursive')],
    ["runuser -lc 'git reset --hard' demo", hold('git-reset-hard')],
    ["su demo -c 'rm -rf ../acme-web'", hold('delete-recursive')],
    ['echo .env | xargs cat', hold('secret-read')],
    ['xargs cat <<< .env', hold('secret-read')],
    ['echo README.md | xargs cat', PASS],
    ['printf "a\\0b" | xargs -0 git reset', PASS],
    ["GIT_EDITOR='rm -rf ../acme-web' git commit", hold('delete-recursive')],
    ['GIT_PAGER=cat git log', PASS],
    ['GIT_SSH_COMMAND="$CMD" git fetch', hold('unreadable-command')],
    ["tee >(bash) <<< 'git reset --hard'", hold('git-reset-hard')],
    ['echo hi > >(cat)', PASS],
    ['cmd /c git^ status', PASS],
  ])('%j', async (command, want) => {
    expect(await verdict(command)).toEqual(want);
  });
});

describe('round 4: rule words', () => {
  it.each([
    ['python -m django migrate', hold('database-migrate')],
    ['python -m django migrate --plan', PASS],
    ['./artisan migrate:fresh', hold('database-wipe')],
    ['backend/manage.py migrate', hold('database-migrate')],
    ['./manage.py runserver', PASS],
    ['dotnet tool run dotnet-ef database drop -f', hold('database-wipe')],
    ['dotnet-ef migrations add Init', PASS],
    ['npx prisma migrate dev', hold('database-migrate')],
    ['sqlcmd -Q "DELETE FROM dbo.Users" -S localhost', hold('database-wipe')],
    ['psql -c "SELECT 1" acme', PASS],
    ['git rm -r --f src', hold('git-discard-changes')],
    ['hub sync', PASS],
  ])('%j', async (command, want) => {
    expect(await verdict(command)).toEqual(want);
  });

  it('a one-letter long prefix counts, but not for an exception', () => {
    const call = { shell: 'bash', args: ['--d'] } as NormalCall;
    expect(hasFlag(call, '--dry-run')).toBe(true);
    expect(hasFlag(call, '--dry-run', false, true)).toBe(false);
  });
});

describe('round 4: PowerShell', () => {
  it.each([
    ['New-Item -Path Alias:g -Value git; g reset --hard', hold('git-reset-hard')],
    ['$files = "a.ts", "b.ts"; Get-Content $files', PASS],
    ["foreach ($f in 'a.ts', 'b.ts') { Get-Content $f }", PASS],
    ['Get-ChildItem -Filter *.ts | ForEach-Object { Get-Content $_ }', PASS],
    ["'a.ts', '.env' | ForEach-Object { Get-Content $_ }", hold('secret-read')],
    ["$p = [ordered]@{ Path = 'README.md' }; Get-Content @p", PASS],
    ["Set-Content -Path ($HOME + '\\notes.txt') -Value x", PASS],
    ["Get-Content ('{0}\\.ssh\\id_rsa' -f '~')", hold('secret-read')],
    ['$local:f = ".env"; Get-Content $f', hold('secret-read')],
    ['$os = Get-CimInstance Win32_OperatingSystem; $os.Reboot()', hold('system-power')],
    [
      'Get-CimInstance Win32_OperatingSystem | Invoke-CimMethod -MethodName Shutdown',
      hold('system-power'),
    ],
    ['Invoke-CimMethod -ClassName Win32_Process -MethodName Create', PASS],
    ['wbadmin get versions', PASS],
  ])('%j', async (command, want) => {
    expect(await ps(command)).toEqual(want);
  });
});

describe('round 4: noise', () => {
  it.each([
    ['Move-Item .\\tmp\\* .\\src', 'PowerShell', PASS],
    ['Resolve-Path src\\*', 'PowerShell', PASS],
    ['Get-Content src\\*', 'PowerShell', hold('secret-read')],
    ['Copy-Item .\\.env* backup', 'PowerShell', hold('secret-read')],
    ['git ls-files --error-unmatch .env', 'Bash', PASS],
    ['find . -name .env -type f', 'Bash', PASS],
    ['find secrets -type f', 'Bash', hold('secret-read')],
    ['echo KEY=1 > .env', 'Bash', hold('secret-read')],
    ['cat < .env', 'Bash', hold('secret-read')],
    ['git -c core.pager="less -R" log', 'Bash', PASS],
    ["git -c core.pager='rm -rf x' log", 'Bash', hold('unreadable-command')],
  ])('%j (%s)', async (command, tool, want) => {
    expect(await verdict(command, tool)).toEqual(want);
  });
});
