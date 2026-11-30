import { parse } from 'shell-quote';
for (const c of [
  'FOO=1 rm -rf "$(echo x)" && bash -c "git reset --hard"',
  'cat <<EOF\nrm -rf x\nEOF',
  'echo $HOME `id`',
  "r''m -rf x",
]) {
  console.log(JSON.stringify(c), '=>', JSON.stringify(parse(c)));
}
