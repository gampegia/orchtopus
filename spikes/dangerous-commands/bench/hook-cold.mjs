// Hook-like cold start: read one PreToolUse-shaped input, detect, print, exit.
const t0 = performance.now();
const { detect } = await import('../detect.mjs');
const tool = process.argv[2];
const cmd =
  tool === 'PowerShell'
    ? 'Get-ChildItem | Remove-Item -Recurse -Force; git push --force'
    : 'cd sub && timeout 5 rm -rf build && git status';
const r = await detect(cmd, tool);
process.stdout.write(
  JSON.stringify({
    tool,
    rules: r.findings.map((f) => f.rule),
    inProcessMs: +(performance.now() - t0).toFixed(1),
  }) + '\n',
);
process.exit(0);
