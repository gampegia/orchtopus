// Focused checks for the adversarial round 2 fixes that the corpus cases alone do not pin:
// neighbours of each find (the same cause in another spelling) and the forms that must still
// pass or still hold after the fix.
import { describe, expect, it } from 'vitest';
import { analyze } from './analyze';
import { detectorDeps, shellInput, TEST_HOME } from './test-helpers/detector-deps';
import { hasPsFlag } from './triggers';
import type { NormalCall } from './types';

const deps = detectorDeps();
const verdict = async (command: string, tool = 'Bash') =>
  (await analyze(shellInput(command, { tool }), deps)).verdict;

const PASS = { kind: 'pass' };
const hold = (...ruleIds: string[]) => ({ kind: 'hold', ruleIds });

describe('round 2: Bash', () => {
  it.each([
    ["alias rmf='rm -rf'\nrmf ../acme-web", hold('delete-recursive')],
    ["alias ls='ls -la'\nls", PASS],
    ['alias x="$CMD"\nx', hold('unreadable-command')],
    ["bash --rcfile x <<'EOF'\ngit reset --hard\nEOF", hold('git-reset-hard')],
    ['bash -o pipefail build.sh', PASS],
    ["cat > x.sh <<'EOF'\ngit reset --hard\nEOF\n./x.sh", hold('git-reset-hard')],
    ["cat > x.sh <<'EOF'\ngit reset --hard\nEOF\nsource x.sh", hold('git-reset-hard')],
    ["tee x.sh <<'EOF'\ngit reset --hard\nEOF\nsh < x.sh", hold('git-reset-hard')],
    ["cat > x.sh <<'EOF'\ngit status\nEOF\nbash x.sh", PASS],
    ['make > x.sh; bash x.sh', hold('unreadable-command')],
  ])('%j', async (command, want) => {
    expect(await verdict(command)).toEqual(want);
  });

  it.each([
    ['echo x >&2', PASS],
    ['echo x 2>&1 >&-', PASS],
    ["echo '{}' >& ~/.claude/settings.json", hold('self-config')],
  ])('redirect %j', async (command, want) => {
    expect(await verdict(command)).toEqual(want);
  });

  it.each([
    // xargs appends the literal words it is fed (round 4).
    ['echo https://example.com/x | xargs npx', hold('run-from-network')],
    ['cat urls.txt | xargs npx', hold('unreadable-command')],
    ['git diff --name-only | xargs npx eslint', PASS],
    ['ls | xargs sudo rm -rf', hold('delete-recursive')],
    ['fd -t d cache -x rm -rf {}', hold('delete-recursive')],
    ['fd -e log -X ls -l', PASS],
  ])('executor %j', async (command, want) => {
    expect(await verdict(command)).toEqual(want);
  });

  it.each([
    ['pnpm dlx rimraf@latest ../acme-web', hold('delete-recursive')],
    ['npx wrangler@3 deploy', hold('deploy')],
    ['npx @railway/cli up', hold('deploy')],
    ['npx shx@0.3 rm -rf ../acme-web', hold('delete-recursive')],
    ['npx prettier@3 --check .', PASS],
    ["busybox ash -c 'git reset --hard'", hold('git-reset-hard')],
    ['gsudo rm -rf ../acme-web', hold('delete-recursive')],
    ['robocopy empty ../acme-web //PURGE', hold('delete-recursive')],
  ])('wrapper %j', async (command, want) => {
    expect(await verdict(command)).toEqual(want);
  });
});

describe('round 2: PowerShell', () => {
  const ps = (command: string) => verdict(command, 'PowerShell');

  it.each([
    ['git reset "--`u{68}ard"', hold('git-reset-hard')],
    ["Get-Content -LiteralPath '.e*'", PASS],
    ["Remove-Item -Recurse -Force 'node_modules*'", hold('delete-recursive')],
    ['$f = "$HOME\\.ssh\\id_rsa"; Get-Content $f', hold('secret-read')],
    ["$f = 'readme.md'; Get-Content $f", PASS],
    [
      "$p = [IO.Path]::Combine($HOME, '.claude', 'settings.json'); Set-Content $p '{}'",
      hold('self-config'),
    ],
  ])('value %j', async (command, want) => {
    expect(await ps(command)).toEqual(want);
  });

  it.each([
    ['Remove-Item -Recurse -Force ../acme-web -WhatIf', PASS],
    ['Remove-Item -Recurse -Force ../acme-web -WhatIf:$true', PASS],
    ['Remove-Item -Recurse -Force ../acme-web -WhatIf:$false', hold('delete-recursive')],
    [
      "$PSDefaultParameterValues = @{ 'Remove-Item:Recurse' = $true }; Remove-Item -Force x",
      hold('unreadable-command'),
    ],
    ["$PSDefaultParameterValues['Remove-Item:Recurse'] = $false; Remove-Item -Force x", PASS],
    ['New-Alias -Name g -Value git; g reset --hard', hold('git-reset-hard')],
    ['sal -Name g -Value $x; g reset --hard', hold('unreadable-command')],
  ])('switch or alias %j', async (command, want) => {
    expect(await ps(command)).toEqual(want);
  });

  it.each([
    [`[IO.FileStream]::new('${TEST_HOME}\\.claude\\settings.json', 'Create')`, hold('self-config')],
    ['(Get-Item x.json).MoveTo("$HOME\\.claude\\settings.json")', hold('self-config')],
    [
      `Rename-Item -Path ${TEST_HOME}\\.claude\\settings.tmp -NewName settings.json`,
      hold('self-config'),
    ],
    ['Rename-Item a.txt b.txt', PASS],
    ['Copy-Item -ErrorAction Stop .claude\\settings.json backup.json', PASS],
    ['cp .claude\\settings.json backup.json', PASS],
    ["[powershell]::Create().AddCommand('Remove-Item')", hold('unreadable-command')],
  ])('.NET and writers %j', async (command, want) => {
    expect(await ps(command)).toEqual(want);
  });

  it.each([
    ['Get-ChildItem *.log | % Delete', hold('delete-recursive')],
    ['Get-Item a.txt | % Delete', PASS],
    ['Invoke-Expression "[IO.Directory]::Delete(\'C:\\x\', `$true)"', hold('delete-recursive')],
    ['Get-Item x | ForEach-Object { $_.Delete($true) }', hold('delete-recursive')],
    ['Write-Output "cache.delete(id)"', PASS],
    ["git commit -m 'drop [IO.Directory]::Delete(x, $true)'", PASS],
  ])('.NET delete %j', async (command, want) => {
    expect(await ps(command)).toEqual(want);
  });
});

describe('round 2: text words are not secret paths (lead decision 3)', () => {
  it.each([
    ['git log --grep secrets', 'Bash', PASS],
    ['git log -S.env', 'Bash', PASS],
    ['git commit -am "never log .env values"', 'Bash', PASS],
    ['git checkout -m .env', 'Bash', hold('secret-read')],
    ['git commit -S -m wip secrets/a.txt', 'Bash', hold('secret-read')],
    ['pytest secrets/test_a.py', 'Bash', hold('secret-read')],
    ['kubectl create secret generic x --from-file=.env', 'Bash', hold('deploy', 'secret-read')],
    ['kubectl apply -f secrets/db.yaml', 'Bash', hold('deploy', 'secret-read')],
    ['kubectl cp secrets/a.txt pod:/x', 'Bash', hold('secret-read')],
    ['cat secrets/a.txt', 'Bash', hold('secret-read')],
    ['type .env', 'PowerShell', hold('secret-read')],
    ["Add-Content .gitignore '.env'", 'PowerShell', PASS],
    ['Add-Content -Path .env -Value x', 'PowerShell', hold('secret-read')],
    ['Get-ChildItem | Where-Object { Get-Content .env }', 'PowerShell', hold('secret-read')],
  ])('%s (%s)', async (command, tool, want) => {
    expect(await verdict(command, tool)).toEqual(want);
  });
});

describe('round 2: -WhatIf in an exception must be on for sure', () => {
  const call = (args: string[]): NormalCall => ({
    shell: 'pwsh',
    program: 'remove-item',
    args,
    wild: args.map(() => null),
    globs: args.map(() => false),
    cwd: { kind: 'known', path: 'C:\\work\\acme-app' },
    text: '',
    fromPipe: null,
    stdinText: null,
    stdinDynamic: false,
    redirects: [],
    depth: 0,
    wrappers: [],
  });

  it.each([
    ['-WhatIf', true],
    ['-WhatIf:$true', true],
    ['-WhatIf:1', true],
    ['-WhatIf:$dryRun', false],
    ['-WhatIf:0', false],
    ['-WhatIf:$null', false],
  ])('%s', (word, sure) => {
    expect(hasPsFlag(call([word]), 'whatif', false, true)).toBe(sure);
  });

  it('a trigger still reads -Recurse:$x as on', () => {
    expect(hasPsFlag(call(['-Recurse:$x']), 'recurse')).toBe(true);
  });
});
