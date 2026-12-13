// Code review I3: .NET folder deletes in the shapes PowerShell users write. Every one holds
// under `delete-recursive`; the regenerable exemption never applies to them (no call names a
// literal target the exemption could check).
import { describe, expect, it } from 'vitest';
import { analyze } from './analyze';
import { detectorDeps, shellInput } from './test-helpers/detector-deps';

const HOLD = { kind: 'hold', ruleIds: ['delete-recursive'] };

async function verdict(command: string, tool = 'PowerShell') {
  return (await analyze(shellInput(command, { tool }), detectorDeps())).verdict;
}

describe('.NET deletes', () => {
  it.each([
    '[System.IO.Directory]::Delete("C:\\acme-app\\out", $true)',
    '[System.IO.Directory]::Delete((Join-Path $PWD "build"), $true)',
    '[System.IO.Directory]::Delete((Resolve-Path src), $true)',
    '[IO.Directory]::Delete($p, 1)',
    '[IO.Directory]::Delete("node_modules", $true)',
    '(Get-Item src).Delete($true)',
    '[IO.DirectoryInfo]::new("src").Delete($true)',
    '$d = Get-Item src; $d.Delete($true)',
    '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory("src", "DeleteAllContents")',
    // Round 1: any recurse argument, COM, `using namespace`, ForEach-Object member calls.
    '$r = $true; (Get-Item src).Delete($r)',
    "(New-Object -ComObject Scripting.FileSystemObject).DeleteFolder('src')",
    'using namespace System.IO; [Directory]::Delete("src", $true)',
    'Get-Item src | ForEach-Object Delete $true',
    'Get-Item src | % DeleteFolder',
  ])('%s holds', async (command) => {
    expect(await verdict(command)).toEqual(HOLD);
  });

  it('inside pwsh -c from Bash it holds too', async () => {
    expect(
      await verdict(`pwsh -c '[IO.Directory]::Delete((Join-Path $PWD "x"), $true)'`, 'Bash'),
    ).toEqual(HOLD);
  });

  it('a delete without a folder or recursion passes', async () => {
    expect(await verdict('(Get-Item a.txt).Delete()')).toEqual({ kind: 'pass' });
    expect(await verdict('(Get-Item src).Delete($false)')).toEqual({ kind: 'pass' });
    expect(await verdict('Get-Item a.txt | ForEach-Object Delete')).toEqual({ kind: 'pass' });
    expect(await verdict('[IO.File]::Delete("a.txt")')).toEqual({ kind: 'pass' });
    expect(await verdict('git branch --delete upload-fix', 'Bash')).toEqual({ kind: 'pass' });
  });

  it('re-review N2: .delete(1) in Bash, cmd or node text is no .NET delete', async () => {
    for (const command of [
      'grep -n "map.delete(1)" src/a.ts',
      'node -e "s.delete(1)"',
      'echo "[IO.Directory]::Delete(x, $true)" >> notes.md',
      "cmd /c 'echo x.Delete(1)'",
    ]) {
      expect(await verdict(command, 'Bash'), command).toEqual({ kind: 'pass' });
    }
  });

  it.each([
    "pwsh -NoProfile -Command - <<'EOF'\n[IO.Directory]::Delete('build', $true)\nEOF",
    `echo '[IO.Directory]::Delete("build", $true)' | pwsh -Command -`,
    `cmd /c powershell -c "[IO.Directory]::Delete('x',1)"`,
  ])('round 3 (R1): Bash text that feeds PowerShell holds: %s', async (command) => {
    expect(await verdict(command, 'Bash')).toEqual(HOLD);
  });
});
