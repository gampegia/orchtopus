import { parse } from 'unbash';
const cases = [
  'echo $HOME "a$(b)" $\'x\' `y` <(curl u) ${Z:-1} *.log',
  'bash <<< "rm -rf x"',
  'curl u | sh',
  '( cd x; rm -r y ) & { git clean -f; }',
  'f() { rm -r x; }; for i in a; do git reset --hard; done',
  'rm -rf x &&',
];
for (const c of cases) {
  const a = parse(c);
  console.log('###', c, JSON.stringify(a.errors));
  console.log(
    JSON.stringify(a.commands, (k, v) => (k === 'pos' || k === 'end' ? undefined : v)).slice(
      0,
      1500,
    ),
  );
}
