// Wrapper grammars (data plus the small helpers that read it): where the command a wrapper
// runs starts in its arguments. `sudo -u www rm -rf x` runs `rm -rf x`; `ssh host "cmd"` runs
// a command string; package-manager built-ins (`npm install`) run no other program.
import type { NormalCall, ShellKind } from './types';

export interface WrapperSpec {
  /** The wrapper runs its command on this machine: an option it does not know is reported. */
  local?: boolean;
  /** Options that take a value (the next word, `--name=value` or glued `-uvalue`). */
  values?: readonly string[];
  /** Options without a value; short ones may be written together (`-nE`). */
  switches?: readonly string[];
  /** `-5` is an option (`nice -5`). */
  numeric?: boolean;
  /** Words skipped before the command (`env -`, `su -`). */
  skipWords?: readonly string[];
  /** Options whose value is a command string, read as Bash unless `stringShell` says else. */
  stringCommand?: readonly string[];
  /** The shell a `stringCommand` string is read by (`forfiles /c "cmd /c ..."`: cmd.exe). */
  stringShell?: ShellKind;
  /** Options after which the command starts (`wsl -e`, `nix shell -c`). */
  commandAfter?: readonly string[];
  /** `--` starts the command. */
  dashDash?: boolean;
  /** `NAME=value` words before the command. */
  assignments?: boolean;
  /** Positional words before the command (a duration, a host, a lock file). */
  positionals?: number;
  /** Sub-commands that run a program, with the positional words they take first. */
  sub?: Readonly<Record<string, number>>;
  /** Without one of `sub`, nothing is run. */
  subRequired?: boolean;
  /** The command is the rest of the words as one string, read by `restShell`. */
  restShell?: ShellKind;
  /** Only the string options run a command; positional words are not one. */
  stringOnly?: boolean;
  /** Options that mean nothing is run (`command -v`). */
  noRun?: readonly string[];
  /** cmd.exe-style switches (`/user:x`). */
  slashOptions?: boolean;
  /** Options whose value is the folder the command runs in (`env -C dir`). */
  chdir?: readonly string[];
  /** The `chdir` folder is not on this machine's file system (`wsl --cd`). */
  foreignChdir?: boolean;
  /**
   * A window title may come before the command (`start "" cmd /c x`): an empty word or one with
   * whitespace, which the calling shell passes quoted.
   */
  title?: boolean;
}

/** `w('-a -b')` is `['-a', '-b']`: keeps the tables short. */
const w = (words: string): readonly string[] => words.split(' ');

const DOCKER_VALUES = w(
  '-e --env --env-file -v --volume --mount -w --workdir -u --user --name -p --publish ' +
    '--network --entrypoint -l --label --platform --pull --cpus -m --memory -h --hostname ' +
    '--add-host --device --gpus --restart --cap-add --cap-drop --tmpfs --detach-keys',
);
/** `docker compose` and `docker-compose`: global options, then `run` or `exec` (round 4). */
const COMPOSE: WrapperSpec = {
  sub: { run: 1, exec: 1 },
  subRequired: true,
  values: w(
    '-f --file -p --project-name --profile --env-file --project-directory --ansi --progress ' +
      '--parallel -e --env -u --user -w --workdir --index --name --entrypoint -l --label -v ' +
      '--volume --publish --cap-add --cap-drop --pull',
  ),
};
const TIMEOUT: WrapperSpec = {
  local: true,
  values: w('-s -k --signal --kill-after'),
  switches: w('-v --verbose --preserve-status --foreground'),
  positionals: 1,
};
/** npm options that change where packages come from, not which program runs. */
const NPM_SWITCHES =
  '-y --yes --no -q --quiet -s --silent --prefer-offline --prefer-online --offline ' +
  '--no-install --ignore-existing --shell-auto-fallback --ignore-scripts --no-audit --no-fund';
const NPX: WrapperSpec = {
  local: true,
  values: w('-p --package --registry --cache --userconfig --loglevel'),
  switches: w(NPM_SWITCHES),
  stringCommand: w('-c --call'),
};
const SU_SWITCHES = w('-l --login -m -p --preserve-environment -P --pty -f --fast');
/** Options of `uvx` (`uv tool run`), which runs a Python tool from a package (round 3). */
const UVX: WrapperSpec = {
  local: true,
  values: w(
    '--from --with --with-editable --with-requirements -p --python --index --index-url ' +
      '--extra-index-url --default-index --cache-dir --directory --env-file -c --constraints ' +
      '--overrides --build-constraints --python-preference',
  ),
  switches: w(
    '-q --quiet -v --verbose --isolated --offline --refresh -n --no-cache --no-env-file ' +
      '--native-tls --no-progress --managed-python --no-python-downloads --no-managed-python',
  ),
};

export const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  env: {
    local: true,
    values: w('-u --unset -C --chdir -a --argv0'),
    switches: w(
      '-i --ignore-environment -0 --null -v --debug --list-signal-handling ' +
        '--default-signal --ignore-signal --block-signal',
    ),
    skipWords: ['-'],
    stringCommand: w('-S --split-string'),
    assignments: true,
    chdir: w('-C --chdir'),
  },
  sudo: {
    local: true,
    values: w(
      '-u -g -C -h -p -U -r -t -T -D -R --user --group --close-from --host --prompt ' +
        '--other-user --role --type --command-timeout --chdir --chroot',
    ),
    switches: w(
      '-A -b -E -e -H -i -K -k -l -n -P -S -s -V -v --askpass --background --preserve-env ' +
        '--edit --set-home --login --remove-timestamp --reset-timestamp --list ' +
        '--non-interactive --preserve-groups --stdin --shell --version --validate',
    ),
    assignments: true,
    chdir: w('-D --chdir'),
  },
  doas: { local: true, values: w('-u -C'), switches: w('-n -s -L') },
  timeout: TIMEOUT,
  gtimeout: TIMEOUT,
  nice: { local: true, values: w('-n --adjustment'), numeric: true },
  nohup: { local: true },
  time: {
    local: true,
    values: w('-f --format -o --output'),
    switches: w('-p -v --verbose -a --append -q --quiet --portability'),
  },
  stdbuf: { local: true, values: w('-i -o -e --input --output --error') },
  command: { local: true, switches: w('-p -v -V'), noRun: w('-v -V') },
  builtin: { local: true },
  exec: { local: true, values: w('-a'), switches: w('-c -l') },
  noglob: { local: true },
  setsid: { local: true, switches: w('-c -f -w --ctty --fork --wait') },
  ionice: {
    local: true,
    values: w('-c -n -p -P -u --class --classdata --pid --pgid --uid'),
    switches: w('-t --ignore'),
  },
  flock: {
    local: true,
    values: w('-w --timeout -E --conflict-exit-code'),
    switches: w(
      '-s --shared -x -e --exclusive -u --unlock -n --nb --nonblock -o --close -F ' +
        '--no-fork --verbose',
    ),
    stringCommand: w('-c --command'),
    positionals: 1,
  },
  chronic: { local: true, switches: w('-e -v') },
  unbuffer: { local: true, switches: w('-p') },
  caffeinate: { local: true, values: w('-t -w'), switches: w('-d -i -m -s -u') },
  xargs: {
    local: true,
    values: w(
      '-I -n -L -P -d -a -E -s --max-args --max-procs --delimiter --arg-file --replace ' +
        '--max-lines --eof --max-chars --process-slot-var',
    ),
    switches: w(
      '-0 --null -o --open-tty -p --interactive -r --no-run-if-empty -t --verbose -x ' +
        '--exit --show-limits -e -i -l',
    ),
  },
  npx: NPX,
  pnpx: NPX,
  bunx: { local: true, values: w('-p --package'), switches: w('--bun') },
  start: {
    local: true,
    values: w('/d'),
    switches: w(
      '/b /wait /min /max /low /normal /high /realtime /abovenormal /belownormal /i ' +
        '/separate /shared',
    ),
    slashOptions: true,
    chdir: w('/d'),
    title: true,
  },
  // Git Bash runs console programs through winpty; shx runs the ShellJS command it names.
  winpty: { local: true, switches: w('-Xallow-non-tty -Xplain -Xcolor --mouse --showkey') },
  shx: { local: true, switches: w('--silent --verbose --negate') },
  call: { local: true },
  // Windows built-ins and tools that run a command (round 2): `forfiles /c "cmd /c ..."` runs
  // its string once per found file, in that file's folder; gsudo runs its command elevated.
  forfiles: {
    local: true,
    values: w('/p /m /d'),
    switches: w('/s'),
    slashOptions: true,
    stringCommand: w('/c'),
    stringShell: 'cmd',
    stringOnly: true,
    chdir: w('/p'),
    foreignChdir: true,
  },
  gsudo: {
    local: true,
    values: w('-i --integrity -u --user'),
    switches: w('-n --new -w --wait -d --direct -s --system --ti -k --reset-timestamp'),
  },
  'cross-env': { local: true, assignments: true },
  dotenv: {
    local: true,
    values: w('-e -v -c -p'),
    switches: w('-o --override --debug --no-expand'),
    dashDash: true,
  },
  direnv: { local: true, sub: { exec: 1 }, subRequired: true },
  devbox: { local: true, sub: { run: 0 }, subRequired: true },
  mise: { local: true, sub: { exec: 0, x: 0 }, subRequired: true, dashDash: true },
  uv: {
    local: true,
    sub: { run: 0 },
    subRequired: true,
    values: w(
      '--with --python -p --directory --project --package --from --extra --group ' +
        '--only-group --no-group --with-requirements --with-editable --env-file --index ' +
        '--default-index --index-url --extra-index-url --cache-dir',
    ),
    chdir: w('--directory'),
    switches: w(
      '-q --quiet -v --verbose --no-sync --frozen --locked --isolated --no-project ' +
        '--all-extras --no-dev --dev --all-groups --no-default-groups --active --exact ' +
        '--no-editable --offline --refresh -n --no-cache --all-packages --no-env-file ' +
        // `uv run -m pytest` runs the module as the command (round 2).
        '-m --module',
    ),
  },
  uvx: UVX,
  pipx: {
    local: true,
    sub: { run: 0 },
    subRequired: true,
    values: w('--spec --python --index-url -i --pip-args --fetch-missing-python'),
    switches: w('--no-cache --verbose -v --quiet -q --system-site-packages --path --pypackages'),
  },
  // watchexec runs its command again on every change; the command is the rest of the words.
  watchexec: {
    local: true,
    dashDash: true,
    values: w(
      '-w --watch -W --watch-non-recursive -e --exts -f --filter -F --filter-file -i --ignore ' +
        '--ignore-file -d --debounce --delay-run -s --signal --stop-signal --stop-timeout ' +
        '--shell -E --env --workdir -o --on-busy-update --project-origin --poll ' +
        '--emit-events-to --log-file --filter-prog --wrap-process --color',
    ),
    switches: w(
      '-r --restart -c --clear -p --postpone -N --notify -n --no-vcs-ignore ' +
        '--no-project-ignore --no-global-ignore --no-default-ignore --no-discover-ignore ' +
        '--print-events -v -vv -vvv --no-meta --no-environment --only-emit-events --bell ' +
        '--timings -q --quiet -1',
    ),
    restShell: 'bash',
  },
  poetry: { local: true, sub: { run: 0 }, subRequired: true },
  pipenv: { local: true, sub: { run: 0 }, subRequired: true },
  bundle: { local: true, sub: { exec: 0 }, subRequired: true },
  npm: {
    local: true,
    sub: { exec: 0, x: 0 },
    subRequired: true,
    values: w('-w --workspace --package --registry --cache --userconfig --loglevel'),
    switches: w(`${NPM_SWITCHES} --ws --workspaces --include-workspace-root`),
    stringCommand: w('-c --call'),
  },
  pnpm: {
    local: true,
    sub: { exec: 0, dlx: 0 },
    values: w('-C --dir -F --filter --workspace-concurrency --reporter'),
    chdir: w('-C --dir'),
    switches: w(
      '-r --recursive -w --workspace-root -s --silent --parallel --stream --if-present ' +
        '--no-bail --sequential --aggregate-output',
    ),
  },
  // `yarn run <bin>` and `bun run <bin>` run a package bin when no script has that name
  // (round 3); a script name read as a program runs nothing the rules know.
  yarn: {
    local: true,
    sub: { exec: 0, dlx: 0, run: 0 },
    values: w('--cwd'),
    switches: w('--silent'),
    chdir: w('--cwd'),
  },
  bun: {
    local: true,
    sub: { x: 0, run: 0 },
    values: w('--cwd --filter -F --env-file --preload -r --conditions --main-fields'),
    switches: w('--bun --silent --watch --hot --smol --if-present --no-clear-screen --elide-lines'),
    chdir: w('--cwd'),
  },
  runas: {
    local: true,
    values: w('/user /trustlevel'),
    switches: w('/noprofile /profile /env /netonly /savecred /smartcard /showtrustlevels'),
    slashOptions: true,
    restShell: 'cmd',
  },
  watch: {
    local: true,
    values: w('-n --interval -q --equexit'),
    switches: w(
      '-b --beep -c --color -C --no-color -d --differences -e --errexit -g --chgexit -t ' +
        '--no-title -w --no-wrap -x --exec -p --precise -r --no-rerun',
    ),
    restShell: 'bash',
  },
  su: {
    local: true,
    values: w('-s --shell -g --group -G --supp-group -w --whitelist-environment'),
    switches: SU_SWITCHES,
    skipWords: ['-'],
    stringCommand: w('-c --command'),
    stringOnly: true,
  },
  runuser: {
    local: true,
    values: w('-u --user -g --group -G --supp-group -s --shell -w --whitelist-environment'),
    switches: SU_SWITCHES,
    skipWords: ['-'],
    stringCommand: w('-c --command'),
    dashDash: true,
    stringOnly: true,
  },
  script: {
    local: true,
    values: w('-t -T -I -O -B -E -m --timing --log-in --log-out'),
    switches: w('-a --append -e --return -f --flush -q --quiet'),
    stringCommand: w('-c --command'),
    stringOnly: true,
  },
  strace: {
    local: true,
    values: w('-e -o -p -s -u -E -O -S -a -b -I -P'),
    switches: w('-f -c -C -d -D -F -h -i -k -n -q -r -t -T -v -V -w -x -y -z -Z'),
  },
  busybox: { local: true },
  // Container, VM and remote wrappers: their command runs elsewhere, so the inner program is a
  // best guess and an option they do not know is not reported.
  docker: { sub: { run: 1, exec: 1 }, subRequired: true, values: DOCKER_VALUES },
  // `docker-compose exec db psql`, `docker compose run --rm web cmd` (round 4): the service,
  // then the command.
  'docker-compose': COMPOSE,
  'podman-compose': COMPOSE,
  podman: { sub: { run: 1, exec: 1 }, subRequired: true, values: DOCKER_VALUES },
  kubectl: { dashDash: true, stringOnly: true },
  nix: { commandAfter: w('-c --command'), stringOnly: true },
  wsl: {
    values: w('-d --distribution -u --user --cd --shell-type'),
    commandAfter: w('-e --exec --'),
    chdir: w('--cd'),
    foreignChdir: true,
  },
  ssh: {
    values: w('-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w'),
    positionals: 1,
    restShell: 'bash',
  },
};

/** Package-manager commands that run no other program. */
const PM_BUILTINS = new Set([
  'install',
  'i',
  'add',
  'remove',
  'rm',
  'uninstall',
  'un',
  'update',
  'up',
  'upgrade',
  'ci',
  'link',
  'info',
  'view',
  'why',
  'ls',
  'list',
  'outdated',
  'audit',
  'init',
  'create',
  'pack',
  'publish',
  'run',
  'run-script',
  'test',
  't',
  'start',
  'config',
  'set',
  'cache',
]);

const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

export type Inner =
  | { kind: 'call'; index: number; end: number }
  | { kind: 'text'; index: number; text: string; shell: ShellKind }
  | null;

/**
 * A wrapper word as its grammar reads it: a cmd.exe-style switch in lower case, and Git Bash's
 * `//x` (which MSYS passes on as `/x`) as `/x`.
 */
export function slashWord(word: string, spec: WrapperSpec, shell: ShellKind): string {
  if (spec.slashOptions !== true || !word.startsWith('/')) return word;
  const one = shell === 'bash' && /^\/\/[^/]/.test(word) ? word.slice(1) : word;
  return one.toLowerCase();
}

const isOption = (word: string, spec: WrapperSpec): boolean =>
  (word.startsWith('-') && word !== '-') || (spec.slashOptions === true && word.startsWith('/'));

/** How the wrapper reads an option word: known or not, and whether the next word is its value. */
export function readOption(
  word: string,
  spec: WrapperSpec,
): { known: boolean; takesNext: boolean } {
  const values = spec.values ?? [];
  const switches = spec.switches ?? [];
  if (spec.slashOptions === true && word.startsWith('/')) {
    const colon = word.indexOf(':');
    const name = (colon === -1 ? word : word.slice(0, colon)).toLowerCase();
    if (values.includes(name)) return { known: true, takesNext: colon === -1 };
    return { known: switches.includes(name), takesNext: false };
  }
  if (word === '--') return { known: true, takesNext: false };
  if (word.startsWith('--')) {
    const eq = word.indexOf('=');
    const name = eq === -1 ? word : word.slice(0, eq);
    if (values.includes(name)) return { known: true, takesNext: eq === -1 };
    return { known: switches.includes(name), takesNext: false };
  }
  if (spec.numeric === true && /^-\d+$/.test(word)) return { known: true, takesNext: false };
  // Short options may be written together (`-nE`); a value option ends the group (`-uwww`).
  for (let k = 1; k < word.length; k++) {
    const option = `-${word[k] ?? ''}`;
    if (values.includes(option)) return { known: true, takesNext: k === word.length - 1 };
    if (!switches.includes(option)) return { known: false, takesNext: false };
  }
  return { known: true, takesNext: false };
}

/** A short option group (`-lc`) of known switches whose last letter is a string option. */
function groupEndsInString(word: string, spec: WrapperSpec): boolean {
  if (!/^-[A-Za-z]{2,}$/.test(word) || spec.stringCommand === undefined) return false;
  const switches = spec.switches ?? [];
  const head = word
    .slice(1, -1)
    .split(/(?=.)/u)
    .every((ch) => switches.includes(`-${ch}`));
  return head && spec.stringCommand.includes(`-${word.slice(-1)}`);
}

export interface InnerRead {
  inner: Inner;
  /** Option words the wrapper's grammar does not know, in order. */
  unknownOptions: string[];
}

/** Where the wrapped command starts, by the wrapper's option grammar. */
export function innerOf(program: string, spec: WrapperSpec, call: NormalCall): InnerRead {
  const unknownOptions: string[] = [];
  return { inner: findInner(program, spec, call, unknownOptions), unknownOptions };
}

function findInner(
  program: string,
  spec: WrapperSpec,
  call: NormalCall,
  unknownOptions: string[],
): Inner {
  const args = call.args;
  if (spec.noRun?.some((o) => args.includes(o))) return null;
  let skip = spec.positionals ?? 0;
  let subSeen = spec.sub === undefined;
  let titleSeen = false;
  for (let i = 0; i < args.length; i++) {
    const a = slashWord(args[i] ?? '', spec, call.shell);
    if (spec.dashDash === true && a === '--') {
      return i + 1 < args.length ? { kind: 'call', index: i + 1, end: args.length } : null;
    }
    if (spec.commandAfter?.includes(a)) {
      return i + 1 < args.length ? { kind: 'call', index: i + 1, end: args.length } : null;
    }
    const stringOpt = spec.stringCommand?.find((o) => a === o || a.startsWith(`${o}=`));
    if (stringOpt === undefined && groupEndsInString(a, spec)) {
      // `su -lc 'cmd'`, `script -qec 'cmd'`: switches written together, the last one takes the
      // command string (round 4).
      return {
        kind: 'text',
        index: i + 1,
        text: args[i + 1] ?? '',
        shell: spec.stringShell ?? 'bash',
      };
    }
    if (stringOpt !== undefined) {
      const glued = a.startsWith(`${stringOpt}=`);
      const index = glued ? i : i + 1;
      const text = glued ? a.slice(stringOpt.length + 1) : (args[i + 1] ?? '');
      return { kind: 'text', index, text, shell: spec.stringShell ?? 'bash' };
    }
    if (isOption(a, spec)) {
      const option = readOption(a, spec);
      if (!option.known) unknownOptions.push(a);
      if (option.takesNext) i++;
      continue;
    }
    if (spec.skipWords?.includes(a)) continue;
    if (spec.assignments === true && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue;
    if (spec.title === true && !titleSeen && (a === '' || /\s/.test(a))) {
      titleSeen = true;
      continue;
    }
    if (!subSeen) {
      const lower = a.toLowerCase();
      if (spec.sub !== undefined && lower in spec.sub) {
        subSeen = true;
        skip = spec.sub[lower] ?? 0;
        continue;
      }
      if (['npm', 'pnpm', 'yarn', 'bun'].includes(program) && PM_BUILTINS.has(lower)) return null;
      if (spec.subRequired === true) return null;
      subSeen = true;
    }
    if (skip > 0) {
      skip--;
      continue;
    }
    // Only a string option runs a command: a positional word (`su user -c x`, `kubectl exec
    // pod -- x`) is skipped, and the options after it still count (round 4).
    if (spec.stringOnly === true) continue;
    if (spec.restShell !== undefined) {
      return { kind: 'text', index: i, text: args.slice(i).join(' '), shell: spec.restShell };
    }
    return { kind: 'call', index: i, end: args.length };
  }
  return null;
}

/** `find ... -exec rm {} \;`: one inner call per `-exec`, up to `;` or `+`. */
export function findInners(call: NormalCall): Inner[] {
  const out: Inner[] = [];
  for (let i = 0; i < call.args.length; i++) {
    if (!FIND_EXEC.has(call.args[i] ?? '')) continue;
    let end = i + 1;
    while (end < call.args.length && call.args[end] !== ';' && call.args[end] !== '+') end++;
    if (end > i + 1) out.push({ kind: 'call', index: i + 1, end });
    i = end;
  }
  return out;
}

/**
 * The argument indexes that belong to the command a wrapper runs (`xargs grep -n x`, `find
 * -exec grep x {} ;`, `sudo cat x`). That command is checked as a call of its own; the
 * wrapper's path checks skip its words (round 3: a grep pattern is no file of `xargs`).
 */
export function innerWords(call: NormalCall): Set<number> {
  const out = new Set<number>();
  const add = (from: number, to: number): void => {
    for (let i = from; i < to; i++) out.add(i);
  };
  if (call.program === 'find') {
    for (const inner of findInners(call)) if (inner?.kind === 'call') add(inner.index, inner.end);
    return out;
  }
  const spec = WRAPPERS[call.program];
  if (spec === undefined) return out;
  const inner = innerOf(call.program, spec, call).inner;
  if (inner === null) return out;
  if (inner.kind === 'call') add(inner.index, inner.end);
  else add(inner.index, spec.restShell === undefined ? inner.index + 1 : call.args.length);
  return out;
}
