// K8 probe: parses one shell command with unbash (bash) or web-tree-sitter + tree-sitter-powershell (ps).
// Run it from the scratch folder where the three packages are installed (k8-cold-start.mjs copies it there):
//   ELECTRON_RUN_AS_NODE=1 electron.exe k8-probe.cjs <empty|bash|ps> ["<command>"]
// With no command argument it reads `{ "command": "...", "shell": "..." }` from stdin (the guard path).
// Prints one JSON line. The wasm loads lazily, only for `ps`.
'use strict';
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Prints one JSON line. With K8_EXIT=1 the process ends right after the write (no wait for open handles).
function done(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`, () => {
    if (process.env.K8_EXIT) process.exit(0);
  });
}

async function readStdin() {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s;
}

async function main() {
  const mode = process.argv[2] ?? 'empty';
  if (mode === 'empty') return;
  let command = process.argv[3];
  if (command === undefined) {
    const raw = await readStdin();
    try {
      command = JSON.parse(raw).command;
    } catch {
      command = raw;
    }
  }
  if (mode === 'bash') {
    const { parse } = await import('unbash');
    const ast = parse(command);
    done({ mode, type: ast.type, commands: (ast.commands ?? []).length });
    return;
  }
  if (mode === 'ps') {
    const t0 = performance.now();
    const { Parser, Language } = require('web-tree-sitter');
    const t1 = performance.now();
    await Parser.init();
    const t2 = performance.now();
    const wasm = join(
      __dirname,
      'node_modules',
      'tree-sitter-powershell',
      'tree-sitter-powershell.wasm',
    );
    const lang = await Language.load(readFileSync(wasm));
    const t3 = performance.now();
    const parser = new Parser();
    parser.setLanguage(lang);
    const tree = parser.parse(command);
    const t4 = performance.now();
    const timing = process.env.K8_TIMING
      ? {
          requireMs: Math.round(t1 - t0),
          initMs: Math.round(t2 - t1),
          loadMs: Math.round(t3 - t2),
          parseMs: Math.round(t4 - t3),
        }
      : undefined;
    done({ mode, root: tree.rootNode.type, hasError: tree.rootNode.hasError, timing });
    return;
  }
  throw new Error(`unknown mode ${mode}`);
}

main().catch((err) => {
  console.error(String(err?.stack ?? err));
  process.exit(1);
});
