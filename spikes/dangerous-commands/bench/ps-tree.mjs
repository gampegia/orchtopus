import { Parser, Language } from 'web-tree-sitter';
await Parser.init();
const p = new Parser();
p.setLanguage(
  await Language.load('node_modules/tree-sitter-powershell/tree-sitter-powershell.wasm'),
);
const show = (n, d = 0) => {
  console.log(
    ' '.repeat(d * 2) + n.type + (n.childCount === 0 ? '  ' + JSON.stringify(n.text) : ''),
  );
  for (const c of n.namedChildren) show(c, d + 1);
};
show(p.parse(process.argv[2]).rootNode);
process.exit(0);
