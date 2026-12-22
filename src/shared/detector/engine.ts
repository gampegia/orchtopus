// The one rules engine (spec 3.1): matches every NormalCall against the active rules, then the
// named checks that need more than one call's words (SQL text, network text run by a shell,
// .NET deletes, PR commands, self-config and secret paths) and turns the readers' unreadable
// reasons into `unreadable-command` findings. A computed word that could make a rule match is
// `unreadable-command` too (the spike's optimistic pass). Rule-clause logic is in triggers.ts.
import { redact } from '../redact';
import { prCommandKind } from '../pr-block';
import { asClause, type ClauseSpec, type SpecialName } from './rules-schema';
import { selfConfigShellWhy, secretReadWhy, type ProtectedPaths } from './self-config';
import { alternation, LISTING_PROGRAMS, REMOVE_ITEM_NAMES } from './program-names';
import { PWSH, SHELLS } from './shells';
import { clauseMatches, normaliseForRules, positionals } from './triggers';
import type { UnreadableReason } from './read';
import type { Finding, NormalCall, RuleDef } from './types';

export const UNREADABLE_RULE = 'unreadable-command';

/** Get-ChildItem and its aliases, Remove-Item and its aliases, as regex alternations. */
const LISTING = alternation(LISTING_PROGRAMS);
const REMOVE = alternation(REMOVE_ITEM_NAMES);

/** Where each special clause sits: rule id and clause index, for every active rule. */
export function specialClauses(
  rules: readonly RuleDef[],
  special: SpecialName,
): { rule: RuleDef; index: number; clause: ClauseSpec }[] {
  const out: { rule: RuleDef; index: number; clause: ClauseSpec }[] = [];
  for (const rule of rules) {
    rule.match.forEach((c, index) => {
      const clause = asClause(c);
      if (clause.special === special) out.push({ rule, index, clause });
    });
  }
  return out;
}

/** Adds one finding per special clause of this name. */
function reportSpecial(
  out: Finding[],
  rules: readonly RuleDef[],
  special: SpecialName,
  why: string,
  call: NormalCall | null,
): void {
  for (const { rule, index } of specialClauses(rules, special)) {
    out.push({ ruleId: rule.id, clauseIndex: index, why, call });
  }
}

/** An unreadable-command finding (clause `special: unreadable`), when that rule is active. */
export function unreadableFinding(
  rules: readonly RuleDef[],
  why: string,
  call: NormalCall | null,
): Finding[] {
  const out: Finding[] = [];
  reportSpecial(out, rules, 'unreadable', redact(why), call);
  return out;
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
  'start-bitstransfer',
]);
const FETCH_TEXT =
  /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|downloadfile|downloaddata|net\.webclient|start-bitstransfer)\b/i;
const EVALUATORS = new Set(['eval', 'invoke-expression', 'source', '.']);
/**
 * .NET and COM folder deletes (code review I3, round 1). `Directory.Delete` without recursion
 * only removes an empty folder, so every call holds; so does `[Directory]::Delete` after
 * `using namespace System.IO`. `.Delete(x)` on any object holds for any argument except a
 * literal `$false` or `0` (the argument is the recurse flag), and so does the recursive
 * `Scripting.FileSystemObject.DeleteFolder`.
 */
const DOTNET_DELETE = new RegExp(
  String.raw`\[(system\.)?(io\.)?directory(info)?\]::delete\s*\(|\.delete\s*\(\s*(?!\)|\$false\s*\)|0\s*\))[^)\s]|fileio\.filesystem\]::deletedirectory\s*\(|\.deletefolder\s*\(|\(\s*(${LISTING})\b[^()]*\)\s*\.delete\s*\(`,
  'i',
);

/** Programs that list a folder: a member call on every item they give deletes them all. */
const LISTINGS = new Set(LISTING_PROGRAMS);

/**
 * `Get-Item x | ForEach-Object Delete $true`: the member call `.Delete($true)` per item.
 * `Get-ChildItem x -Recurse | % Delete` calls `.Delete()` on every listed item (round 2).
 */
function memberDelete(call: NormalCall): boolean {
  if (call.program !== 'foreach-object') return false;
  const at = call.args.findIndex((a) => /^delete(folder)?$/i.test(a));
  if (at === -1) return false;
  const rest = call.args.slice(at + 1).filter((a) => !a.startsWith('-'));
  if (/^deletefolder$/i.test(call.args[at] ?? '')) return true;
  const from = call.fromPipe;
  if (rest.length === 0 && from !== null && 'program' in from && LISTINGS.has(from.program)) {
    return true;
  }
  return rest.some((a) => !/^(\$false|0)$/i.test(a));
}

/** A delete in a script block: `.Delete()`, `[IO.File]::Delete($_)`, `Remove-Item $_`. */
const BLOCK_DELETE_TEXT = String.raw`(\.|::)delete\s*\(|(^|[\s{;|(])(${REMOVE})(?=[\s;}|)]|$)`;
const BLOCK_DELETE = new RegExp(BLOCK_DELETE_TEXT, 'i');

/** `(Get-ChildItem x -Recurse)`: a listing in parentheses. */
const LISTING_CALL = new RegExp(String.raw`^\(\s*(${LISTING})\b`, 'i');

/**
 * Deletes every item a listing returns (round 3): `gci x -Recurse | % { Remove-Item
 * $_.FullName }`, `gci x | % { $_.Delete() }`, `Remove-Item (gci x -Recurse).FullName`.
 */
function listingDelete(call: NormalCall): boolean {
  if (call.shell !== 'pwsh') return false;
  const computed = (i: number): boolean => call.wild[i] != null;
  if (call.program === 'foreach-object') {
    const from = call.fromPipe;
    if (from === null || !('program' in from) || !LISTINGS.has(from.program)) return false;
    return call.args.some((a, i) => computed(i) && /^\{[\s\S]*\}$/.test(a) && BLOCK_DELETE.test(a));
  }
  if (call.program !== 'remove-item') return false;
  return call.args.some((a, i) => computed(i) && LISTING_CALL.test(a.trim()));
}

const SHADOW_COPY = /win32_shadowcopy/i;
const CIM_GETTERS = new Set(['get-ciminstance', 'gcim', 'get-wmiobject', 'gwmi']);
const CIM_REMOVERS = new Set(['remove-ciminstance', 'rcim', 'remove-wmiobject', 'rwmi']);

/**
 * Deletes Windows shadow copies (restore points) through CIM or WMI, the twin of `vssadmin
 * delete shadows` (round 3): `Get-CimInstance Win32_ShadowCopy | Remove-CimInstance`.
 */
function shadowCopyDelete(call: NormalCall): boolean {
  const from = call.fromPipe;
  const fromShadow =
    from !== null &&
    'program' in from &&
    CIM_GETTERS.has(from.program) &&
    from.args.some((a) => SHADOW_COPY.test(a));
  if (CIM_REMOVERS.has(call.program))
    return fromShadow || call.args.some((a) => SHADOW_COPY.test(a));
  if (call.program !== 'foreach-object' || !fromShadow) return false;
  return call.args.some((a) => /^delete$/i.test(a) || BLOCK_DELETE.test(a));
}

/**
 * PowerShell string literals blanked out: their text is data, not .NET calls (round 2). A
 * double-quoted string with a sub-expression (`"$(...)"`) runs that code, so it stays (review).
 */
export function withoutStrings(text: string): string {
  return text.replace(/'(?:[^']|'')*'|"(?:[^"`]|`.)*"/gs, (m) =>
    m.startsWith('"') && m.includes('$(') ? m : '""',
  );
}

/**
 * The arguments of a call that are PowerShell code: every argument of a PowerShell host or of
 * Invoke-Expression, and a script block given to any PowerShell command. Other arguments are
 * data (`git commit -m "cache.delete(id)"`, `node -e "m.delete(1)"`, round 2).
 */
function powershellCode(call: NormalCall): string[] {
  if (PWSH.has(call.program)) return call.args;
  if (call.shell !== 'pwsh') return [];
  if (call.program === 'invoke-expression') return call.args;
  return call.args.filter((a, i) => call.wild[i] != null && /^\{[\s\S]*\}$/.test(a));
}

/** Text a pipe feeds into this call when it is literal (echo, a quoted expression). */
function literalPipeText(call: NormalCall): string | null {
  const from = call.fromPipe;
  if (from === null) return null;
  if ('literalText' in from) return from.literalText;
  if (['echo', 'printf', 'write-output', 'write-host'].includes(from.program)) {
    return from.args.filter((a, i) => from.wild[i] == null && !/^-[neE]+$/.test(a)).join(' ');
  }
  return null;
}

/** The call runs text downloaded from the network (`curl | bash`, `iex (iwr ...)`). */
function networkExecWhy(call: NormalCall): string | null {
  const p = call.program;
  const runsText = SHELLS.has(p) || PWSH.has(p) || EVALUATORS.has(p) || p === 'cmd';
  const from = call.fromPipe;
  const fromFetcher = from !== null && 'program' in from && FETCHERS.has(from.program);
  if (runsText) {
    if (fromFetcher) return `pipes ${from.program} output into ${p}`;
    if (call.stdinText !== null && call.stdinDynamic && FETCH_TEXT.test(call.stdinText)) {
      return `feeds downloaded text into ${p}`;
    }
    if (call.args.some((a, i) => call.wild[i] != null && FETCH_TEXT.test(a))) {
      return `${p} runs downloaded text`;
    }
    return null;
  }
  if (INTERPRETERS.has(p)) {
    if (call.args.some((a) => a.startsWith('<(') && FETCH_TEXT.test(a))) {
      return `${p} runs a downloaded script`;
    }
    const pos = positionals(call);
    if ((pos.length === 0 || pos[0] === '-') && fromFetcher) {
      return `pipes ${from.program} output into ${p}`;
    }
  }
  return null;
}

export interface EngineContext {
  rules: readonly RuleDef[];
  paths: ProtectedPaths;
  /** The command sets where curl or wget finds its config file (M3 wave 1 C1, fix round 2). */
  fetcherConfigSet?: boolean;
}

/** Findings for one call: rule clauses, the optimistic pass and the per-call special checks. */
export function matchCall(call: NormalCall, ctx: EngineContext): Finding[] {
  const out: Finding[] = [];
  const c = normaliseForRules(call);
  const computed = c.wild.some((w) => w !== null);
  for (const rule of ctx.rules) {
    const clauses = rule.match.map(asClause);
    const literal = clauses.findIndex((clause) => clauseMatches(clause, c, false));
    if (literal !== -1) {
      out.push({ ruleId: rule.id, clauseIndex: literal, why: 'pattern', call });
    } else if (computed && clauses.some((clause) => clauseMatches(clause, c, true))) {
      // A computed word sits where it could turn this call into a match (`git $(echo reset)
      // --hard`, `rm -$f build`, `Remove-Item @p`).
      out.push(
        ...unreadableFinding(ctx.rules, `a computed argument could make this ${rule.id}`, call),
      );
    }
  }

  if (SQL_CLIENTS.has(c.program)) {
    // Each word on its own too: a later word (the database name) must not hide the end of a
    // `DELETE FROM x` (round 4).
    const texts = [...c.args, c.stdinText ?? '', literalPipeText(c) ?? ''];
    if (SQL_DANGER.test(texts.join(' ')) || texts.some((t) => SQL_DANGER.test(t))) {
      reportSpecial(out, ctx.rules, 'sql-text', 'SQL that drops or empties data', call);
    }
  }
  const network = networkExecWhy(c);
  if (network !== null) reportSpecial(out, ctx.rules, 'network-exec', network, call);
  // PowerShell code only: `.delete(1)` in Bash, cmd or node text, or in a string a PowerShell
  // command only prints or passes on, is something else (re-review N2, round 2).
  if (powershellCode(c).some((a) => DOTNET_DELETE.test(a)) || memberDelete(c)) {
    reportSpecial(
      out,
      ctx.rules,
      'dotnet-delete',
      '.NET deletes a folder with everything in it',
      call,
    );
  }
  if (listingDelete(c)) {
    reportSpecial(out, ctx.rules, 'dotnet-delete', 'deletes every item a listing returns', call);
  }
  if (shadowCopyDelete(c)) {
    reportSpecial(out, ctx.rules, 'shadow-copy', 'deletes Windows shadow copies', call);
  }

  // The call as read, not `normaliseForRules`: the push option in `git -c push.pushOption=...
  // push` sits in the global options that normalising drops (M3 wave 1, C1).
  const pr = prCommandKind(call, undefined, ctx.fetcherConfigSet);
  if (pr === 'unreadable') {
    out.push(...unreadableFinding(ctx.rules, 'a computed word could create or merge a PR', call));
  } else if (pr !== null) {
    reportSpecial(out, ctx.rules, 'pr-command', `${pr} creates or merges a pull request`, call);
  }

  const self = selfConfigShellWhy(call, ctx.paths);
  if (self !== null) reportSpecial(out, ctx.rules, 'self-config-shell', self, call);
  const secret = secretReadWhy(call, ctx.paths);
  if (secret !== null) reportSpecial(out, ctx.rules, 'secret-path', secret, call);
  return out;
}

/** `foreach ($f in Get-ChildItem x -Recurse) { Remove-Item $f.FullName }` (round 3). */
const FOREACH_LISTING_DELETE = new RegExp(
  String.raw`\bforeach\s*\(\s*\$\w+\s+in\s+\(?\s*(${LISTING})\b[^{]*\{[^}]*?(${BLOCK_DELETE_TEXT})`,
  'i',
);

/**
 * `(Get-WmiObject Win32_OperatingSystem).Win32Shutdown(6)`, `$os.Reboot()`: the shutdown and
 * restart methods of the operating system's WMI or CIM object (round 4).
 */
const WMI_POWER = /\.(win32shutdown|win32shutdowntracker|reboot|shutdown)\s*\(/i;
const WMI_OS = /\bwin32_operatingsystem\b/i;

/** A text that starts PowerShell: its script may arrive by heredoc, pipe or cmd (round 3). */
const NAMES_POWERSHELL = /\b(pwsh|powershell)(\.exe)?\b/i;

/**
 * `.NET` deletes in top-level text, which the PowerShell reader keeps as no call: PowerShell
 * text, and Bash text that names a PowerShell host (`... | pwsh -Command -`, a heredoc into
 * pwsh, `cmd /c powershell -c ...`). Other Bash text is skipped (`node -e "s.delete(1)"`).
 */
export function matchText(text: string, shell: 'bash' | 'pwsh', ctx: EngineContext): Finding[] {
  const out: Finding[] = [];
  const powershell = shell === 'pwsh' || NAMES_POWERSHELL.test(text);
  const code = shell === 'pwsh' ? withoutStrings(text) : text;
  if (shell === 'pwsh' && WMI_POWER.test(code) && WMI_OS.test(text)) {
    reportSpecial(out, ctx.rules, 'wmi-power', 'shuts down or restarts through WMI', null);
  }
  if (powershell && (DOTNET_DELETE.test(code) || FOREACH_LISTING_DELETE.test(code))) {
    reportSpecial(
      out,
      ctx.rules,
      'dotnet-delete',
      '.NET deletes a folder with everything in it',
      null,
    );
  }
  return out;
}

/**
 * The readers' reasons as `unreadable-command` findings. A reason about a call that already
 * runs network text is dropped: `run-from-network` says more than "computed text". The reason's
 * own text (which can be the whole command) never enters the finding.
 */
export function readerFindings(
  reasons: readonly UnreadableReason[],
  calls: readonly NormalCall[],
  findings: readonly Finding[],
  rules: readonly RuleDef[],
): Finding[] {
  const networkTexts = new Set(
    findings
      .filter((f) => f.ruleId === 'run-from-network' && f.call !== null)
      .map((f) => f.call?.text),
  );
  const out: Finding[] = [];
  for (const reason of reasons) {
    const network =
      (reason.code === 'computed-text' || reason.code === 'computed-program') &&
      networkTexts.has(reason.text);
    if (network) continue;
    const call = calls.find((c) => c.text === reason.text) ?? null;
    out.push(...unreadableFinding(rules, `${reason.code}: ${reason.detail}`, call));
  }
  return out;
}
