// Throwaway spike: a dangerous-command detector for the command text of Bash and PowerShell
// tool calls. Not product code; it exists to test the approach in
// docs/research/2026-11-29-dangerous-command-detection.md.
//
// Bash text is parsed with unbash (a full Bash AST). PowerShell text is parsed with
// tree-sitter-powershell (WebAssembly). cmd.exe text gets a small splitter. Every simple command
// becomes a call { program, args }, wrappers and nested shells are unwrapped, and the rules in
// rules.mjs are matched on the call. Text that builds or decodes the real command at run time is
// reported as `unreadable-command` (fail-safe).
import { parse as parseBash } from 'unbash';
import { Parser, Language } from 'web-tree-sitter';
import { fileURLToPath } from 'node:url';
import { RULES } from './rules.mjs';

const MAX_DEPTH = 6;

// ---------- names ----------

const PS_ALIASES = {
  ri: 'remove-item',
  rm: 'remove-item',
  del: 'remove-item',
  erase: 'remove-item',
  rd: 'remove-item',
  rmdir: 'remove-item',
  iex: 'invoke-expression',
  iwr: 'invoke-webrequest',
  irm: 'invoke-restmethod',
  curl: 'invoke-webrequest',
  wget: 'invoke-webrequest',
  saps: 'start-process',
  start: 'start-process',
  icm: 'invoke-command',
};

function baseName(word, shell) {
  let w = String(word ?? '').trim();
  if (shell === 'pwsh') w = w.replace(/`/g, '');
  if (shell === 'cmd') w = w.replace(/\^/g, '').replace(/^@/, '');
  w = w.replace(/^["']|["']$/g, '');
  const base = (w.split(/[\\/]/).pop() ?? '').toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com)$/, '');
}

function programOf(word, shell) {
  const name = baseName(word, shell);
  if (shell === 'pwsh' && PS_ALIASES[name]) return PS_ALIASES[name];
  return name;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'busybox']);
const PWSH = new Set(['pwsh', 'powershell', 'pwsh-preview']);
const INTERPRETERS = new Set([
  'python',
  'python3',
  'py',
  'node',
  'perl',
  'ruby',
  'php',
  'deno',
  'bun',
]);
const FETCHERS = new Set([
  'curl',
  'wget',
  'invoke-webrequest',
  'invoke-restmethod',
  'aria2c',
  'http',
  'https',
  'fetch',
]);
const FETCH_TEXT =
  /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|downloadfile|net\.webclient|start-bitstransfer)\b/i;
const WRAPPERS = new Set([
  'env',
  'sudo',
  'doas',
  'timeout',
  'nice',
  'nohup',
  'time',
  'stdbuf',
  'command',
  'builtin',
  'exec',
  'noglob',
  'setsid',
  'ionice',
  'flock',
  'chronic',
  'unbuffer',
  'caffeinate',
  'xargs',
  'npx',
  'pnpx',
  'bunx',
  'wsl',
  'start',
  'call',
  'cross-env',
  'dotenv',
  'direnv',
  'devbox',
  'mise',
  'uv',
  'poetry',
  'pipenv',
  'bundle',
  'pnpm',
  'yarn',
  'npm',
  'bun',
  'docker',
  'podman',
  'kubectl',
  'runas',
  'nix',
  'watch',
  'ssh',
  'su',
  'runuser',
  'script',
  'strace',
  'gtimeout',
  'find',
]);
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
/** Wrappers whose command is one string argument, parsed again as Bash. */
const STRING_WRAPPERS = new Set(['watch', 'ssh', 'su', 'runuser', 'flock', 'script']);

const RULE_PROGRAMS = new Set(RULES.flatMap((r) => r.match.flatMap((m) => m.program ?? [])));
const KNOWN = new Set([
  ...RULE_PROGRAMS,
  ...SHELLS,
  ...PWSH,
  'cmd',
  ...WRAPPERS,
  ...FETCHERS,
  ...INTERPRETERS,
  'eval',
  'invoke-expression',
  'source',
  '.',
]);

// ---------- rule matching ----------

// Computed words (`$X`, `$(...)`, `@splat`). In the optimistic pass a computed word stands for
// anything: WILD_ANY may be an option or a positional, WILD_POS only a positional (a quoted
// "$x" in Bash, a variable in PowerShell, which binds parameters only by splatting).
const WILD_ANY = '\u0000any';
const WILD_POS = '\u0000pos';
const isWild = (a) => a === WILD_ANY || a === WILD_POS;

/** The arguments with computed words replaced by a wildcard (optimistic pass only). */
function argsOf(call) {
  if (!call.optimistic || !call.wild) return call.args;
  return call.args.map((a, i) =>
    call.wild[i] === 'any' ? WILD_ANY : call.wild[i] === 'pos' ? WILD_POS : a,
  );
}

function positionals(call) {
  const out = [];
  let afterDashDash = false;
  for (const a of argsOf(call)) {
    if (!afterDashDash && a === '--') {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && (a.startsWith('-') || (call.shell === 'cmd' && a.startsWith('/'))))
      continue;
    out.push(a);
  }
  return out;
}

function options(call) {
  const out = [];
  for (const a of argsOf(call)) {
    if (a === '--') break;
    if (a.startsWith('-') || a.startsWith('/') || a === WILD_ANY) out.push(a);
  }
  return out;
}

/** `/s/q` → `/s`, `/q`; any other word is returned as it is. */
function splitSwitches(word) {
  return /^(\/[^/\s]+){2,}$/.test(word) ? word.split(/(?=\/)/) : [word];
}

function hasFlag(call, flag) {
  return options(call).some((a) => {
    if (a === WILD_ANY) return true;
    if (flag.startsWith('/')) {
      // cmd.exe tools accept switches written together (`/s/q`).
      return splitSwitches(a).some(
        (s) => s.toLowerCase() === flag || s.toLowerCase().startsWith(flag + ':'),
      );
    }
    if (flag.startsWith('--')) {
      // GNU getopt_long, git and npm accept any unambiguous prefix of a long option
      // (`--har` is `--hard`); an ambiguous prefix fails, so matching it errs safely.
      const name = a.split('=')[0];
      return name.length >= 4 && flag.startsWith(name);
    }
    if (/^-[A-Za-z0-9]$/.test(flag)) return /^-[A-Za-z0-9]+$/.test(a) && a.includes(flag[1]);
    return a === flag;
  });
}

function hasPsFlag(call, name) {
  return options(call).some((a) => {
    if (a === WILD_ANY) return true;
    const m = /^-([A-Za-z]+)(:.*)?$/.exec(a);
    return m !== null && name.startsWith(m[1].toLowerCase()) && !(m[2] ?? '').match(/^:\$false$/i);
  });
}

function trigger(t, call, pos) {
  if (t.flag) return t.flag.some((f) => hasFlag(call, f));
  if (t.psFlag) return t.psFlag.some((f) => hasPsFlag(call, f));
  if (t.flagPrefix)
    return options(call).some(
      (a) =>
        a === WILD_ANY || t.flagPrefix.some((p) => a.toLowerCase().startsWith(p.toLowerCase())),
    );
  if (t.arg)
    return pos.some((a) => isWild(a) || t.arg.includes(a) || t.arg.includes(a.toLowerCase()));
  if (t.argPrefix)
    return pos.some(
      (a) => isWild(a) || t.argPrefix.some((p) => a.toLowerCase().startsWith(p.toLowerCase())),
    );
  if (t.argRegex) return pos.some((a) => isWild(a) || new RegExp(t.argRegex, 'i').test(a));
  if (t.afterDashDash) {
    const i = call.args.indexOf('--');
    return i !== -1 && i < call.args.length - 1;
  }
  if (t.anyArg) return pos.length > 0;
  if (t.fromPipe) return call.fromPipe !== null && call.fromPipe !== undefined;
  if (t.onlyStaged)
    return (
      (hasFlag(call, '-S') || hasFlag(call, '--staged')) &&
      !hasFlag(call, '-W') &&
      !hasFlag(call, '--worktree')
    );
  if (t.findExec) {
    return call.args.some(
      (a, i) =>
        ['-exec', '-execdir', '-ok', '-okdir'].includes(a) &&
        t.findExec.includes(programOf(call.args[i + 1], call.shell)),
    );
  }
  if (t.xargsRuns) return call.args.some((a) => t.xargsRuns.includes(programOf(a, call.shell)));
  return false;
}

function clauseMatches(clause, call) {
  if (clause.special) return false; // specials are reported by the walkers
  if (!clause.program.includes(call.program)) return false;
  const pos = positionals(call);
  const subLength = (clause.sub ?? []).length;
  for (let i = 0; i < subLength; i++) {
    if (isWild(pos[i])) continue;
    if ((pos[i] ?? '').toLowerCase() !== clause.sub[i].toLowerCase()) return false;
  }
  const restPos = pos.slice(subLength);
  if (clause.when && !clause.when.some((t) => trigger(t, call, restPos))) return false;
  if (clause.also && !clause.also.every((t) => trigger(t, call, restPos))) return false;
  // An exception must hold for sure, so it is read without wildcards.
  const literal = { ...call, optimistic: false };
  const literalPos = positionals(literal).slice(subLength);
  if (clause.unless && clause.unless.some((t) => trigger(t, literal, literalPos))) return false;
  return true;
}

// ---------- the check of one call ----------

function report(ctx, rule, text, why) {
  if (!ctx.findings.some((f) => f.rule === rule && f.text === text))
    ctx.findings.push({ rule, text, why });
}

const SQL_CLIENTS = new Set([
  'psql',
  'mysql',
  'mariadb',
  'sqlite3',
  'sqlcmd',
  'mongosh',
  'mongo',
  'redis-cli',
  'cqlsh',
  'clickhouse',
  'clickhouse-client',
  'duckdb',
  'invoke-sqlcmd',
  'osql',
  'isql',
  'snowsql',
  'bq',
  'cockroach',
  'turso',
  'wrangler',
  'prisma',
]);
const SQL_DANGER =
  /\b(drop\s+(database|schema|table|view|collection|keyspace|tablespace|user|role)\b|truncate\s+(table\s+)?[\w."`[]|delete\s+from\s+[\w."`[\]]+\s*(;|$|"|')|alter\s+table\s+\S+\s+drop\b)|\.drop(database)?\(\s*\)|\.deletemany\(\s*\{\s*\}\s*\)|\bflush(all|db)\b/i;

function normaliseGit(call) {
  const args = [...call.args];
  const withValue = new Set([
    '-C',
    '-c',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--config-env',
    '--super-prefix',
  ]);
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    i += withValue.has(args[i]) ? 2 : 1;
  }
  return sliceArgs(call, i);
}

/** The call with its first `n` arguments removed, computed-word marks kept in step. */
function sliceArgs(call, n) {
  return { ...call, args: call.args.slice(n), wild: call.wild?.slice(n) };
}

function normalisePythonModule(call) {
  const i = call.args.indexOf('-m');
  if (i === -1 || i + 1 >= call.args.length) return call;
  return { ...sliceArgs(call, i + 2), program: programOf(call.args[i + 1], call.shell) };
}

function checkScriptName(call, ctx) {
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(call.program)) return;
  const pos = positionals(call);
  const name = ['run', 'run-script'].includes(pos[0])
    ? pos[1]
    : ['npm'].includes(call.program)
      ? undefined
      : pos[0];
  if (name === undefined) return;
  for (const rule of RULES) {
    for (const m of rule.match) {
      if (m.special === 'script-name' && new RegExp(m.names, 'i').test(name)) {
        report(ctx, rule.id, call.text, `package script "${name}" (its content is not read)`);
      }
    }
  }
}

/** Checks one call; `nested(text, shell)` parses a command string of another shell. */
function checkCall(call, ctx, depth) {
  if (depth > MAX_DEPTH)
    return report(ctx, 'unreadable-command', call.text, 'nested deeper than the check reads');
  if (call.dynamicName)
    return report(ctx, 'unreadable-command', call.text, 'the program name is computed at run time');
  // Aliases defined on the command line or in the environment run whatever they name
  // (`git -c alias.x='reset --hard' x`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_KEY_0`).
  if (
    call.program === 'git' &&
    call.args.some(
      (a, i) =>
        /^(-c)?alias\./i.test(a) &&
        (a.startsWith('-c') || /^(-c|--config-env)$/.test(call.args[i - 1] ?? '')),
    )
  ) {
    return report(ctx, 'unreadable-command', call.text, 'defines a git alias inline');
  }
  let c = call;
  if (c.program === 'git') c = normaliseGit(c);
  if (INTERPRETERS.has(c.program) && c.args.includes('-m')) c = normalisePythonModule(c);

  for (const rule of RULES) {
    if (rule.match.some((m) => clauseMatches(m, c))) report(ctx, rule.id, call.text, 'pattern');
    else if (
      c.wild?.some(Boolean) &&
      rule.match.some((m) => clauseMatches(m, { ...c, optimistic: true }))
    ) {
      // A computed word sits where it could turn this call into a match (`git $(echo reset)
      // --hard`, `rm -$f build`, `Remove-Item @p`).
      report(
        ctx,
        'unreadable-command',
        call.text,
        `a computed argument could make this ${rule.id}`,
      );
    }
  }
  checkScriptName(c, ctx);

  // SQL text given on the command line, in a heredoc or here-string, or piped in from echo.
  if (SQL_CLIENTS.has(c.program)) {
    const text = [...c.args, c.stdinText ?? '', literalPipeText(c) ?? ''].join(' ');
    if (SQL_DANGER.test(text))
      report(ctx, 'database-wipe', call.text, 'SQL that drops or empties data');
  }

  // Shells and evaluators: read the text they will run.
  if (SHELLS.has(c.program)) return checkPosixShell(c, ctx, depth);
  if (PWSH.has(c.program)) return checkPwshExe(c, ctx, depth);
  if (c.program === 'cmd') return checkCmdExe(c, ctx, depth);
  if (c.program === 'eval' || c.program === 'invoke-expression') return checkEval(c, ctx, depth);
  if ((c.program === 'source' || c.program === '.') && c.args.some((a) => a.startsWith('<('))) {
    return checkProcessSubstitution(c, ctx);
  }
  if (INTERPRETERS.has(c.program)) checkInterpreter(c, ctx);
  if (c.program === 'start-process') return checkStartProcess(c, ctx, depth);
  if (c.program === 'env') {
    const i = c.args.findIndex((a) => a === '-S' || a.startsWith('--split-string'));
    if (i !== -1) return ctx.nested(c.args[i + 1] ?? '', 'bash', depth + 1);
  }
  if (c.program === 'command' && ['-v', '-V'].includes(c.args[0])) return;

  // Package managers run a program only through exec, dlx, x or a bare binary name.
  const pmBuiltin =
    ['npm', 'pnpm', 'yarn', 'bun'].includes(c.program) &&
    PM_BUILTINS.has((positionals(c)[0] ?? '').toLowerCase());
  // Wrappers: check every later word that names a known program (errs toward matching).
  if (WRAPPERS.has(c.program) && !pmBuiltin) {
    if (STRING_WRAPPERS.has(c.program)) {
      for (const a of c.args)
        if (/\s/.test(a) && !a.startsWith('-')) ctx.nested(a, 'bash', depth + 1);
    }
    for (let j = 0; j < c.args.length; j++) {
      const a = c.args[j];
      if (
        c.program === 'find' &&
        !['-exec', '-execdir', '-ok', '-okdir'].includes(c.args[j - 1] ?? '')
      )
        continue;
      const inner = programOf(a, c.shell);
      if (KNOWN.has(inner) || SQL_CLIENTS.has(inner)) {
        checkCall(
          { ...sliceArgs(c, j + 1), program: inner, fromPipe: c.fromPipe, dynamicName: false },
          ctx,
          depth + 1,
        );
        return; // the inner call unwraps further wrappers itself
      }
    }
    // A plain wrapper whose command is computed (`timeout 5 $CMD`, `sudo "$@"`).
    if (PURE_WRAPPERS.has(c.program) && c.wild?.some(Boolean)) {
      report(ctx, 'unreadable-command', call.text, `${c.program} runs a computed command`);
    }
  }
}

const PURE_WRAPPERS = new Set([
  'env',
  'sudo',
  'doas',
  'timeout',
  'gtimeout',
  'nice',
  'nohup',
  'time',
  'stdbuf',
  'command',
  'builtin',
  'exec',
  'noglob',
  'setsid',
  'ionice',
  'xargs',
  'npx',
  'pnpx',
  'bunx',
  'wsl',
  'start',
  'call',
  'cross-env',
  'runas',
  'watch',
  'strace',
  'chronic',
  'unbuffer',
]);

function literalPipeText(call) {
  const from = call.fromPipe;
  if (!from) return null;
  if (from.literalText !== undefined) return from.literalText;
  if (
    ['echo', 'printf', 'write-output', 'write-host'].includes(from.program) &&
    !from.dynamicArgs
  ) {
    return from.args.filter((a) => !a.startsWith('-')).join(' ');
  }
  return null;
}

function checkStdinOfShell(c, ctx, depth, shell) {
  if (c.stdinText !== null && c.stdinText !== undefined) {
    if (c.stdinDynamic && FETCH_TEXT.test(c.stdinText))
      return report(ctx, 'run-from-network', c.text, 'downloads text into a shell');
    return ctx.nested(c.stdinText, shell, depth + 1);
  }
  const from = c.fromPipe;
  if (!from) return; // interactive shell or script file: not read here
  if (FETCHERS.has(from.program))
    return report(ctx, 'run-from-network', c.text, `pipes ${from.program} output into a shell`);
  const literal = literalPipeText(c);
  if (literal !== null) return ctx.nested(literal, shell, depth + 1);
  if (['cat', 'type', 'get-content', 'gc'].includes(from.program)) return; // a script file, like `bash file.sh`
  return report(
    ctx,
    'unreadable-command',
    c.text,
    `pipes the output of ${from.program} into a shell`,
  );
}

function checkPosixShell(c, ctx, depth) {
  const i = c.args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a) && !a.startsWith('--'));
  if (i !== -1) {
    const script = c.args[i + 1] ?? '';
    if (c.dynamicArgs && c.dynamicArgIndexes?.includes(i + 1)) {
      if (FETCH_TEXT.test(script))
        return report(ctx, 'run-from-network', c.text, 'runs downloaded text');
      return report(ctx, 'unreadable-command', c.text, 'runs text that is built at run time');
    }
    return ctx.nested(script, 'bash', depth + 1);
  }
  if (c.args.some((a) => a.startsWith('<('))) return checkProcessSubstitution(c, ctx);
  const firstFile = positionals(c)[0];
  if (firstFile !== undefined && firstFile !== '-') return; // runs a script file; its content is not read
  return checkStdinOfShell(c, ctx, depth, 'bash');
}

function checkProcessSubstitution(c, ctx) {
  const sub = c.args.find((a) => a.startsWith('<('));
  if (FETCH_TEXT.test(sub))
    return report(ctx, 'run-from-network', c.text, 'runs a downloaded script');
  return report(ctx, 'unreadable-command', c.text, 'runs the output of another command');
}

function checkInterpreter(c, ctx) {
  if (c.args.some((a) => a.startsWith('<(') && FETCH_TEXT.test(a)))
    return report(ctx, 'run-from-network', c.text, 'runs a downloaded script');
  const pos = positionals(c);
  const readsStdin = pos.length === 0 || pos[0] === '-';
  if (readsStdin && c.fromPipe && FETCHERS.has(c.fromPipe.program))
    report(ctx, 'run-from-network', c.text, `pipes ${c.fromPipe.program} output into ${c.program}`);
}

function checkEval(c, ctx, depth) {
  const shell = c.program === 'eval' ? 'bash' : 'pwsh';
  const text = c.args.join(' ');
  if (c.args.length === 0) {
    const from = c.fromPipe;
    if (from && (FETCHERS.has(from.program) || FETCH_TEXT.test(from.text ?? '')))
      return report(ctx, 'run-from-network', c.text, 'runs downloaded text');
    const literal = literalPipeText(c);
    if (literal !== null) return ctx.nested(literal, shell, depth + 1);
    return report(ctx, 'unreadable-command', c.text, 'runs text that is built at run time');
  }
  if (c.dynamicArgs) {
    if (FETCH_TEXT.test(text))
      return report(ctx, 'run-from-network', c.text, 'runs downloaded text');
    return report(ctx, 'unreadable-command', c.text, 'runs text that is built at run time');
  }
  return ctx.nested(text, shell, depth + 1);
}

function decodeEncodedCommand(b64) {
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) return null;
  return buf.toString('utf16le');
}

const PWSH_SWITCHES = [
  'nologo',
  'noprofile',
  'nop',
  'noninteractive',
  'noexit',
  'mta',
  'sta',
  'login',
  'l',
  'interactive',
  'i',
  'noprofileloadtime',
  'version',
  'v',
  'help',
  '?',
];

/** The command text of a nested shell is computed (`pwsh -c "$CMD"`, `cmd /c %X%`). */
function computedRest(c, from) {
  return (c.wild ?? []).slice(from).some(Boolean);
}

function checkPwshExe(c, ctx, depth) {
  for (let i = 0; i < c.args.length; i++) {
    const a = c.args[i].toLowerCase().replace(/^\//, '-');
    if (computedRest(c, i) && !a.startsWith('-')) {
      return report(ctx, 'unreadable-command', c.text, 'runs PowerShell text built at run time');
    }
    if (!a.startsWith('-')) {
      // powershell.exe treats a bare argument as -Command; pwsh as -File unless it is not a .ps1.
      if (c.program === 'pwsh' && /\.ps1$/i.test(a)) return;
      return ctx.nested(c.args.slice(i).join(' '), 'pwsh', depth + 1);
    }
    const name = a.slice(1);
    if (
      ['e', 'ec'].includes(name) ||
      (name.length >= 2 && 'encodedcommand'.startsWith(name) && name !== 'e')
    ) {
      const decoded = decodeEncodedCommand(c.args[i + 1] ?? '');
      if (decoded === null)
        return report(ctx, 'unreadable-command', c.text, 'an encoded command that does not decode');
      return ctx.nested(decoded, 'pwsh', depth + 1);
    }
    if (name === 'c' || (name.length >= 2 && 'command'.startsWith(name))) {
      const rest = c.args.slice(i + 1);
      if (rest[0] === '-') return checkStdinOfShell(c, ctx, depth, 'pwsh');
      if (computedRest(c, i + 1))
        return report(ctx, 'unreadable-command', c.text, 'runs PowerShell text built at run time');
      return ctx.nested(rest.join(' '), 'pwsh', depth + 1);
    }
    if (name === 'f' || (name.length >= 2 && 'file'.startsWith(name))) return; // a script file
    if (
      [
        'executionpolicy',
        'ex',
        'ep',
        'workingdirectory',
        'wd',
        'configurationname',
        'settingsfile',
        'windowstyle',
        'w',
        'outputformat',
        'of',
        'inputformat',
        'if',
      ].some((n) => n === name || (name.length >= 3 && n.startsWith(name)))
    )
      i++;
    else if (!PWSH_SWITCHES.some((n) => n === name || (name.length >= 3 && n.startsWith(name)))) {
      return report(ctx, 'unreadable-command', c.text, `PowerShell option -${name} is not read`);
    }
  }
  return checkStdinOfShell(c, ctx, depth, 'pwsh');
}

/** cmd.exe switches that do not take the command; `/c` and `/k` do. */
const CMD_SWITCH = /^\/(s|q|d|a|u|e:(on|off)|f:(on|off)|v:(on|off)|t:[0-9a-f]{1,2})$/i;

function checkCmdExe(c, ctx, depth) {
  // Git Bash turns `//c` into `/c`; cmd.exe also accepts the command glued on (`/crd /s x`).
  // Switches may also be written together (`/s/c`).
  for (let i = 0; i < c.args.length; i++) {
    const parts = splitSwitches(c.args[i].replace(/^\/\//, '/'));
    for (let k = 0; k < parts.length; k++) {
      const m = /^\/([ck])(.*)$/is.exec(parts[k]);
      if (m && computedRest(c, i))
        return report(ctx, 'unreadable-command', c.text, 'runs cmd.exe text built at run time');
      if (m) {
        const rest = [m[2], ...parts.slice(k + 1), ...c.args.slice(i + 1)];
        return ctx.nested(rest.join(' ').trim(), 'cmd', depth + 1);
      }
      if (!CMD_SWITCH.test(parts[k])) {
        return report(ctx, 'unreadable-command', c.text, 'cmd.exe options the check does not read');
      }
    }
  }
  return checkStdinOfShell(c, ctx, depth, 'cmd');
}

function checkStartProcess(c, ctx, depth) {
  const args = c.args;
  let file;
  let list = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i].toLowerCase();
    if (a.startsWith('-f') && 'filepath'.startsWith(a.slice(1))) file = args[++i];
    else if (a.startsWith('-a') && 'argumentlist'.startsWith(a.slice(1))) list = args[++i] ?? '';
    else if (!a.startsWith('-') && file === undefined) file = args[i];
    else if (!a.startsWith('-') && list === '') list = args[i];
  }
  if (file === undefined) return;
  ctx.nested(`${file} ${list.replace(/,/g, ' ')}`, 'bash', depth + 1);
}

// ---------- Bash walker ----------

const DYNAMIC_PARTS = new Set([
  'SimpleExpansion',
  'ParameterExpansion',
  'CommandExpansion',
  'ArithmeticExpansion',
  'ProcessSubstitution',
]);

function isDynamic(node) {
  if (!node || typeof node !== 'object') return false;
  if (DYNAMIC_PARTS.has(node.type)) return true;
  return (node.parts ?? []).some(isDynamic);
}

/** Unquoted brace expansion or a glob at the top level of a word (quotes stop both). */
function hasShellExpansion(word, types = ['BraceExpansion', 'Glob', 'ExtGlob']) {
  return (word?.parts ?? []).some((p) => types.includes(p.type));
}

function bashCall(cmd, fromPipe, text) {
  const words = [cmd.name, ...(cmd.suffix ?? [])].filter((w) => w && w.type === 'Word');
  let stdinText = null;
  let stdinDynamic = false;
  for (const r of [...(cmd.prefix ?? []), ...(cmd.suffix ?? [])]) {
    if (r?.type === 'HereDoc') {
      stdinText = r.body?.text ?? '';
      stdinDynamic = !r.delimiter?.quoted && /\$\(|`/.test(stdinText);
    }
    if (r?.type === 'HereString') {
      stdinText = r.target?.value ?? '';
      stdinDynamic = isDynamic(r.target);
    }
  }
  const args = words.slice(1).map((w) => w.value ?? w.text);
  const dynamicArgIndexes = words.slice(1).flatMap((w, i) => (isDynamic(w) ? [i] : []));
  // An unquoted expansion is split into words, so it can become options; so can a word whose
  // literal start is a dash (`-$f`). A quoted "$x" stays one positional word.
  const wild = words.slice(1).map((w) => {
    // `-{r,f}` becomes `-r -f`: brace expansion can produce options.
    if (hasShellExpansion(w, ['BraceExpansion'])) return 'any';
    if (!isDynamic(w)) return null;
    const unquoted = (w.parts ?? []).some((p) => DYNAMIC_PARTS.has(p.type));
    return unquoted || (w.value ?? w.text).startsWith('-') ? 'any' : 'pos';
  });
  return {
    shell: 'bash',
    text,
    program: programOf(cmd.name.value ?? cmd.name.text, 'bash'),
    args,
    wild,
    // Brace expansion and globs in the program word also pick the program at run time
    // (`{rm,-rf,build}`, `/bin/r? -rf`).
    dynamicName: isDynamic(cmd.name) || hasShellExpansion(cmd.name),
    dynamicArgs: dynamicArgIndexes.length > 0,
    dynamicArgIndexes,
    stdinText,
    stdinDynamic,
    fromPipe,
  };
}

function walkBash(node, source, ctx, depth, fromPipe = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walkBash(n, source, ctx, depth);
    return;
  }
  if (node.type === 'Pipeline') {
    let prev = null;
    for (const cmd of node.commands) {
      prev = walkBash(cmd, source, ctx, depth, prev) ?? null;
    }
    return;
  }
  if (node.type === 'Command' && node.name) {
    const text = source.slice(node.pos, node.end);
    const call = bashCall(node, fromPipe, text);
    checkCall(call, ctx, depth);
    for (const k of ['prefix', 'suffix', 'name']) walkBash(node[k], source, ctx, depth + 1);
    return call;
  }
  if (node.type === 'Script' && node !== ctx.rootScript) {
    // A command or process substitution: its text is a script of its own.
    for (const k of Object.keys(node))
      if (k !== 'pos' && k !== 'end') walkBash(node[k], source, ctx, depth + 1);
    return;
  }
  // unbash computes `parts` lazily (not an own enumerable key), so it is named here.
  for (const k of new Set([...Object.keys(node), 'parts', 'script'])) {
    if (k === 'pos' || k === 'end') continue;
    walkBash(node[k], source, ctx, depth);
  }
}

function detectBash(text, ctx, depth) {
  const ast = parseBash(text);
  if (ast.errors && ast.errors.length > 0)
    report(ctx, 'unreadable-command', text, `does not parse: ${ast.errors[0].message}`);
  const prevRoot = ctx.rootScript;
  ctx.rootScript = ast;
  walkBash(ast, text, ctx, depth);
  ctx.rootScript = prevRoot;
}

// ---------- PowerShell walker ----------

let psParser = null;
async function loadPs() {
  if (psParser) return psParser;
  await Parser.init();
  const lang = await Language.load(
    fileURLToPath(
      new URL('./node_modules/tree-sitter-powershell/tree-sitter-powershell.wasm', import.meta.url),
    ),
  );
  psParser = new Parser();
  psParser.setLanguage(lang);
  return psParser;
}

function psValue(node) {
  if (node.type === 'array_literal_expression') return node.namedChildren.map(psValue).join(',');
  if (node.type === 'unary_expression' || node.type === 'string_literal') {
    if (node.namedChildren.length === 1) return psValue(node.namedChildren[0]);
  }
  let t = node.text.replace(/`(.)/g, '$1');
  if (/^'.*'$/s.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/s.test(t)) return t.slice(1, -1);
  return t;
}

const PS_DYNAMIC = new Set([
  'variable',
  'sub_expression',
  'parenthesized_expression',
  'script_block_expression',
  'invokation_expression',
  'member_access',
]);
function psDynamic(node) {
  if (PS_DYNAMIC.has(node.type)) return true;
  if (node.type === 'verbatim_string_characters') return false;
  return node.namedChildren.some(psDynamic);
}

function psCall(cmdNode, fromPipe) {
  const nameNode = cmdNode.namedChildren.find(
    (n) => n.type === 'command_name' || n.type === 'command_name_expr',
  );
  const elems = cmdNode.namedChildren.find((n) => n.type === 'command_elements');
  const argNodes = elems
    ? elems.namedChildren.filter((n) => n.type !== 'command_argument_sep')
    : [];
  const args = [];
  const wild = [];
  let stop = false;
  for (const n of argNodes) {
    if (stop) {
      args.push(n.text);
      wild.push(/%[^%]+%/.test(n.text) ? 'any' : null);
      continue;
    }
    if (n.text === '--%') {
      stop = true;
      continue;
    }
    args.push(psValue(n));
    // PowerShell binds parameters only from literal tokens and from splatting (`@p`).
    wild.push(/^@\w/.test(n.text) ? 'any' : psDynamic(n) ? 'pos' : null);
  }
  const nameText = nameNode ? psValue(nameNode).trim() : '';
  return {
    shell: 'pwsh',
    text: cmdNode.text,
    program: programOf(nameText, 'pwsh'),
    args,
    wild,
    dynamicName: !nameNode || psDynamic(nameNode),
    dynamicArgs: argNodes.some(psDynamic),
    dynamicArgIndexes: argNodes.flatMap((n, i) => (psDynamic(n) ? [i] : [])),
    stdinText: null,
    fromPipe,
  };
}

function previousInPipe(cmdNode) {
  let prev = cmdNode.previousNamedSibling;
  while (prev && prev.type === 'comment') prev = prev.previousNamedSibling;
  if (!prev || (cmdNode.parent?.type !== 'pipeline_chain' && cmdNode.parent?.type !== 'pipeline'))
    return null;
  if (prev.type === 'command') return psCall(prev, null);
  // An expression at the start of a pipeline, such as a string piped into iex.
  const literal = psDynamic(prev) ? undefined : psValue(prev);
  return {
    program: '(expression)',
    args: [],
    text: prev.text,
    literalText: literal,
    dynamicArgs: literal === undefined,
  };
}

function detectPwsh(text, ctx, depth) {
  if (!ctx.ps)
    return report(
      ctx,
      'unreadable-command',
      text,
      'PowerShell text the check did not load a parser for',
    );
  const tree = ctx.ps.parse(text);
  if (tree.rootNode.hasError)
    report(ctx, 'unreadable-command', text, 'does not parse as PowerShell');
  for (const cmdNode of tree.rootNode.descendantsOfType('command')) {
    checkCall(psCall(cmdNode, previousInPipe(cmdNode)), ctx, depth);
  }
  if (/\[(system\.)?io\.(directory|directoryinfo)\]::delete\s*\([^)]*\$true/i.test(text)) {
    report(ctx, 'delete-recursive', text, '.NET recursive delete');
  }
  if (/\[scriptblock\]::create\s*\(/i.test(text)) {
    report(
      ctx,
      FETCH_TEXT.test(text) ? 'run-from-network' : 'unreadable-command',
      text,
      'builds a script block at run time',
    );
  }
}

// ---------- cmd.exe splitter ----------

function splitCmd(text) {
  const segments = [];
  let cur = [];
  let word = '';
  let quoted = false;
  const endWord = () => {
    if (word !== '') cur.push(word);
    word = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '^' && !quoted) {
      word += text[++i] ?? '';
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    // Parentheses group commands (`if exist x (rd /s x)`, `for ... do (...)`).
    if (!quoted && /[&|\n()]/.test(ch)) {
      endWord();
      if (cur.length) segments.push(cur);
      cur = [];
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      endWord();
      continue;
    }
    word += ch;
  }
  endWord();
  if (cur.length) segments.push(cur);
  return segments;
}

const CMD_COMPARE = new Set(['==', 'equ', 'neq', 'lss', 'leq', 'gtr', 'geq']);

/** Drops `if <condition>`, `else`, `for ... do` and `do` in front of the command they run. */
function unwrapCmdKeywords(seg) {
  let s = seg;
  for (;;) {
    const head = (s[0] ?? '').toLowerCase().replace(/^@/, '');
    if (head === 'else' || head === 'do') s = s.slice(1);
    else if (head === 'for') {
      const i = s.findIndex((w) => w.toLowerCase() === 'do');
      s = i === -1 ? [] : s.slice(i + 1);
    } else if (head === 'if') {
      let i = 1;
      if ((s[i] ?? '').toLowerCase() === '/i') i++;
      if ((s[i] ?? '').toLowerCase() === 'not') i++;
      const word = (s[i] ?? '').toLowerCase();
      if (['exist', 'defined', 'errorlevel', 'cmdextversion'].includes(word)) i += 2;
      else if (word.includes('==')) i += 1;
      else if (CMD_COMPARE.has((s[i + 1] ?? '').toLowerCase())) i += 3;
      else return null; // a condition this splitter does not read
      s = s.slice(i);
    } else return s;
  }
}

function detectCmd(text, ctx, depth) {
  for (const raw of splitCmd(text)) {
    const seg = unwrapCmdKeywords(raw);
    if (seg === null) {
      report(
        ctx,
        'unreadable-command',
        raw.join(' '),
        'a cmd.exe condition the check does not read',
      );
      continue;
    }
    if (seg.length === 0) continue;
    // cmd.exe ends the program word at a slash (`rd/s/q build` is `rd /s/q build`).
    const glued = /^([^/:\s]+)(\/.+)$/.exec(seg[0]);
    if (glued) seg.splice(0, 1, glued[1], glued[2]);
    const call = {
      shell: 'cmd',
      text: seg.join(' '),
      program: programOf(seg[0], 'cmd'),
      args: seg.slice(1),
      // cmd.exe expands %X% and !X! before it splits words, so they can become anything.
      wild: seg.slice(1).map((a) => (/%[^%\s]+%?|![^!]+!/.test(a) ? 'any' : null)),
      dynamicName: /%|!/.test(seg[0]),
      dynamicArgs: seg.slice(1).some((a) => /%[^%]+%|![^!]+!/.test(a)),
      fromPipe: null,
      stdinText: null,
    };
    checkCall(call, ctx, depth);
  }
}

// ---------- entry point ----------

/**
 * @param {string} command the tool call's command text
 * @param {'Bash'|'PowerShell'} tool
 * @returns {Promise<{ findings: {rule: string, text: string, why: string}[] }>}
 */
export async function detect(command, tool) {
  const ctx = { findings: [], rootScript: null, ps: null };
  // The PowerShell grammar costs a WebAssembly load, so it is loaded only when needed.
  if (tool === 'PowerShell' || /powershell|pwsh/i.test(command)) ctx.ps = await loadPs();
  ctx.nested = (text, shell, depth) => {
    if (depth > MAX_DEPTH)
      return report(ctx, 'unreadable-command', text, 'nested deeper than the check reads');
    // git config set through the environment can define aliases for the git call that follows.
    if (/\bGIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+)\b/i.test(text) && /\bgit\b/i.test(text)) {
      report(ctx, 'unreadable-command', text, 'sets git config through the environment');
    }
    if (shell === 'bash') detectBash(text, ctx, depth);
    else if (shell === 'pwsh') detectPwsh(text, ctx, depth);
    else detectCmd(text, ctx, depth);
  };
  ctx.nested(command, tool === 'PowerShell' ? 'pwsh' : 'bash', 0);
  return { findings: ctx.findings };
}
