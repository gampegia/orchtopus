import { parse } from 'unbash';
for (const c of [
  '{rm,-rf,build}',
  '/bin/r? -rf build',
  'rm -{r,f} x',
  'r[m] -rf x',
  'rm -rf *.log',
]) {
  const cmd = parse(c).commands[0].command;
  const show = (w) => ({ text: w.text, value: w.value, parts: (w.parts ?? []).map((p) => p.type) });
  console.log(c, JSON.stringify({ name: show(cmd.name), args: (cmd.suffix ?? []).map(show) }));
}
