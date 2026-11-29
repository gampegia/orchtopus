import v8 from 'node:v8';
v8.setFlagsFromString('--liftoff-only');
// Cold start: process start + load parser + parse one command. Usage: node bench/cold.mjs <lib>
const t0 = performance.now();
const cmd = 'FOO=1 timeout 5 rm -rf "$(echo x)" && bash -c "git reset --hard" | xargs rm';
const ps = 'Get-ChildItem -Recurse | Remove-Item -Recurse -Force; git push --force origin main';
const lib = process.argv[2];
let out;
if (lib === 'none') out = cmd.length;
else if (lib === 'shell-quote') {
  const { parse } = await import('shell-quote');
  out = parse(cmd).length;
} else if (lib === 'unbash') {
  const { parse } = await import('unbash');
  out = parse(cmd).commands.length;
} else if (lib === 'bash-parser') {
  const { default: p } = await import('@ericcornelissen/bash-parser');
  out = p(cmd).commands.length;
} else if (lib === 'sh-syntax') {
  const { parse } = await import('sh-syntax');
  out = (await parse(cmd)) ? 1 : 0;
} else if (lib === 'ts-bash' || lib === 'ts-ps') {
  const { Parser, Language } = await import('web-tree-sitter');
  await Parser.init();
  const wasm =
    lib === 'ts-bash'
      ? 'node_modules/tree-sitter-bash/tree-sitter-bash.wasm'
      : 'node_modules/tree-sitter-powershell/tree-sitter-powershell.wasm';
  const lang = await Language.load(wasm);
  const p = new Parser();
  p.setLanguage(lang);
  out = p.parse(lib === 'ts-bash' ? cmd : ps).rootNode.childCount;
}
console.log(JSON.stringify({ lib, out, inProcessMs: +(performance.now() - t0).toFixed(1) }));
process.exit(0);
