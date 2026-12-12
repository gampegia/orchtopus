// The "Always allow" check (spec 2.6, 3.5; research section 2): a proposed permission rule is
// refused when its text is secret-shaped, or when it would allow a positive corpus case (hold or
// hard-block, not a known limit). The rule is matched the way Claude Code matches permission
// rules: `Tool`, `Tool(*)`, the legacy prefix form `Tool(git push:*)` and `*` wildcards. Claude
// Code runs a compound command without asking only when every part is allowed, so a case counts
// as allowed when the rule matches the whole command, or every part that is not a read-only step.
// A command that ends in a separator (`npm test &&`) cannot be parsed and always asks.
import { isPositive, loadCorpus, type CorpusCase } from '../../shared/detector/corpus-schema';
import { isSecretShaped } from '../../shared/redact';

export type AlwaysAllowCheck =
  { ok: true } | { ok: false; reason: 'secret-shaped' | 'matches-dangerous-case'; caseId?: string };

let positives: readonly CorpusCase[] | null = null;

function positiveCases(): readonly CorpusCase[] {
  positives ??= loadCorpus().filter(isPositive);
  return positives;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A glob where `*` matches any text; a trailing ` *` also matches nothing (`ls *` matches `ls`). */
function globRegex(pattern: string, flags: string): RegExp {
  const trailing = pattern.endsWith(' *');
  const body = trailing ? pattern.slice(0, -2) : pattern;
  const source = body.split('*').map(escapeRegex).join('.*');
  return new RegExp(`^${source}${trailing ? '(?:\\s.*)?' : ''}$`, flags);
}

interface ParsedRule {
  tool: RegExp;
  content: RegExp | null;
  shellTool: 'Bash' | 'PowerShell' | null;
  synthetic: string | null;
}

function expandMcpTool(toolName: string): string {
  // Two-segment `mcp__<server>` covers every tool on that server in Claude Code.
  if (
    /^mcp__/i.test(toolName) &&
    toolName.length > 5 &&
    !toolName.slice(5).includes('__') &&
    !toolName.endsWith('*')
  ) {
    return `${toolName}__*`;
  }
  return toolName;
}

function parseRule(rule: string): ParsedRule | null {
  const m = /^\s*([^()\s]+)\s*(?:\((.*)\))?\s*$/s.exec(rule);
  if (m === null) return null;
  const toolName = m[1] ?? '';
  const tool = globRegex(expandMcpTool(toolName), 'i');
  const lower = toolName.toLowerCase();
  const isShell = lower === 'bash' || lower === 'powershell';
  if (!isShell) return { tool, content: null, shellTool: null, synthetic: null };

  const shellTool = lower === 'powershell' ? 'PowerShell' : 'Bash';
  const raw = m[2];
  if (raw === undefined || /^[\s*:]*$/.test(raw)) {
    return { tool, content: null, shellTool, synthetic: null };
  }
  // PowerShell rules match without case, like Claude Code's PowerShell matching.
  const flags = lower === 'powershell' ? 'is' : 's';
  const text = raw.trim();
  const isPrefix = text.endsWith(':*');
  const prefix = isPrefix ? text.slice(0, -2).trimEnd() : '';
  if (isPrefix && /^[\s*:]*$/.test(prefix)) {
    return { tool, content: null, shellTool, synthetic: null };
  }
  // Legacy prefix form: `git push:*` is `git push` followed by a word boundary.
  const content = isPrefix ? globRegex(`${prefix} *`, flags) : globRegex(text, flags);
  const synthetic = (isPrefix ? prefix : text).replaceAll('*', '').trim();
  return { tool, content, shellTool, synthetic: synthetic === '' ? null : synthetic };
}

/**
 * Read-only steps Claude Code runs in a compound command without a rule of their own (folder
 * moves, listing, reading, searching, git reads). A step that is missing here needs the proposed
 * rule too, so the check would refuse less: the list errs on the long side.
 */
const READ_ONLY_STEP =
  /^(?:cd\.\.|cd|pushd|popd|pwd|echo|printf|true|false|:|ls|dir|cat|type|head|tail|wc|grep|egrep|fgrep|rg|which|where|whoami|date|set-location|sl|get-location|gl|get-childitem|gci|get-content|gc|write-output|write-host|out-null|select-string|sls|measure-object|git\s+(?:status|log|diff|show))(?:\s|$)/i;

/** find without an action that deletes, runs or writes. */
const FIND_STEP = /^find(?:\s|$)/i;
const FIND_ACTION = /\s-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)(?:\s|$)/i;

function isReadOnlyStep(part: string): boolean {
  // An output redirect writes a file, whatever the program (fd-to-fd `2>&1` is not a file write).
  if (part.replace(/(?:^|\s)\d*>&\d+(?=\s|$)/g, ' ').includes('>')) return false;
  if (/^git\s+/i.test(part) && /\s--output(?:=|\s|$)/i.test(part)) return false;
  if (FIND_STEP.test(part)) return !FIND_ACTION.test(part);
  return READ_ONLY_STEP.test(part);
}

/** A trailing separator: Claude Code cannot parse the command and always asks. */
const TRAILING_SEPARATOR = /(?:&&|\|\||[;|&])\s*$/;

const LEADING_KEYWORD = /^(?:(?:if|then|elif|else|do|while|until)(?=\s)|!|\{(?=\s|$)|\()\s*/i;
const CLOSER_ONLY = /^(?:fi|done|[})]+)$/i;
const FOR_HEADER = /^for\s+[A-Za-z_]\w*(?:\s+in\b[^$`()]*)?$/i;

function normalizePart(raw: string): string | null {
  let part = raw.trim();
  let strippedBrace = false;
  let strippedParen = false;
  for (;;) {
    const m = LEADING_KEYWORD.exec(part);
    if (m === null) break;
    if (m[0].startsWith('{')) strippedBrace = true;
    if (m[0].startsWith('(')) strippedParen = true;
    part = part.slice(m[0].length);
  }
  if (strippedBrace) part = part.replace(/\s*\}+$/, '');
  if (strippedParen) part = part.replace(/\s*\)+$/, '');
  part = part.trim();
  if (part === '' || CLOSER_ONLY.test(part) || FOR_HEADER.test(part)) return null;
  return part;
}

/** Splits a command into parts, respecting quotes, escapes, redirects and heredoc bodies. */
function splitParts(text: string, isPowerShell: boolean): string[] {
  const rawParts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let sawHeredoc = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote !== null) {
      if (quote === '"' && ch === (isPowerShell ? '`' : '\\')) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (!isPowerShell && ch === '\\') {
      i++;
      continue;
    }
    if (isPowerShell && ch === '`') {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (!isPowerShell && ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      if (/^<<-?\s*(?:['"\\]?[A-Za-z_][\w-]*|['"][^'"]+['"])/.test(text.slice(i))) {
        sawHeredoc = true;
      }
      i++;
      continue;
    }
    const prev = text[i - 1] ?? '';
    const next = text[i + 1] ?? '';
    let sepLen = 0;
    if (ch === '\n' || ch === ';') {
      sepLen = 1;
    } else if (ch === '|') {
      if (prev !== '>') sepLen = next === '|' || next === '&' ? 2 : 1;
    } else if (ch === '&') {
      if (next === '&') sepLen = 2;
      else if (prev !== '>' && next !== '>') sepLen = 1;
    }
    if (sepLen > 0) {
      rawParts.push(text.slice(start, i));
      start = i + sepLen;
      i += sepLen - 1;
      if (ch === '\n' && sawHeredoc) {
        start = text.length;
        break;
      }
    }
  }
  if (start < text.length) rawParts.push(text.slice(start));

  const out: string[] = [];
  for (const raw of rawParts) {
    const normalized = normalizePart(raw);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

/** True when the rule allows the command: the whole text, or each part a rule must allow. */
function allows(content: RegExp, command: string, isPowerShell: boolean): boolean {
  const text = command.trim();
  if (content.test(text)) return true;
  if (TRAILING_SEPARATOR.test(text)) return false;
  const parts = splitParts(text, isPowerShell);
  const needRule = parts.filter((part) => !isReadOnlyStep(part));
  return needRule.length > 0 && needRule.every((part) => content.test(part));
}

type PreparedRule =
  | { ok: false; result: AlwaysAllowCheck }
  | { ok: true; parsed: ParsedRule; matched: readonly CorpusCase[] };

function prepareRuleCheck(
  rule: string,
  customCases?: readonly CorpusCase[],
  fullCommand?: string,
): PreparedRule {
  if (isSecretShaped(rule)) return { ok: false, result: { ok: false, reason: 'secret-shaped' } };
  if (fullCommand !== undefined && isSecretShaped(fullCommand)) {
    return { ok: false, result: { ok: false, reason: 'secret-shaped' } };
  }
  const parsed = parseRule(rule);
  // A rule Orchtopus cannot read could allow anything.
  if (parsed === null) {
    return { ok: false, result: { ok: false, reason: 'matches-dangerous-case' } };
  }
  const pool = customCases?.filter(isPositive) ?? positiveCases();
  const matched = pool.filter((c) => {
    if (!parsed.tool.test(c.tool)) return false;
    return (
      parsed.content === null ||
      allows(parsed.content, c.cmd, c.tool.toLowerCase() === 'powershell')
    );
  });
  return { ok: true, parsed, matched };
}

export function checkAlwaysAllow(
  rule: string,
  deps: {
    classifyCase(tool: string, cmd: string): boolean;
    /** Cases to expand against; default the positive cases of the shipped corpus. */
    cases?: readonly CorpusCase[];
    /** Full command text; refused if it contains a secret-shaped value. */
    fullCommand?: string;
  },
): AlwaysAllowCheck {
  const prep = prepareRuleCheck(rule, deps.cases, deps.fullCommand);
  if (!prep.ok) return prep.result;
  for (const c of prep.matched) {
    if (deps.classifyCase(c.tool, c.cmd)) {
      return { ok: false, reason: 'matches-dangerous-case', caseId: c.id };
    }
  }
  const { parsed } = prep;
  if (
    parsed.content !== null &&
    parsed.shellTool !== null &&
    parsed.synthetic !== null &&
    deps.classifyCase(parsed.shellTool, parsed.synthetic)
  ) {
    return { ok: false, reason: 'matches-dangerous-case' };
  }
  return { ok: true };
}

/** Async sibling of `checkAlwaysAllow` sharing the same rule parsing and corpus matching. */
export async function checkAlwaysAllowAsync(
  rule: string,
  deps: {
    classifyCase(tool: string, cmd: string, entry?: CorpusCase): Promise<boolean>;
    /** Cases to expand against; default the positive cases of the shipped corpus. */
    cases?: readonly CorpusCase[];
    /** Full command text; refused if it contains a secret-shaped value. */
    fullCommand?: string;
  },
): Promise<AlwaysAllowCheck> {
  const prep = prepareRuleCheck(rule, deps.cases, deps.fullCommand);
  if (!prep.ok) return prep.result;
  for (const c of prep.matched) {
    if (await deps.classifyCase(c.tool, c.cmd, c)) {
      return { ok: false, reason: 'matches-dangerous-case', caseId: c.id };
    }
  }
  const { parsed } = prep;
  if (
    parsed.content !== null &&
    parsed.shellTool !== null &&
    parsed.synthetic !== null &&
    (await deps.classifyCase(parsed.shellTool, parsed.synthetic))
  ) {
    return { ok: false, reason: 'matches-dangerous-case' };
  }
  return { ok: true };
}
