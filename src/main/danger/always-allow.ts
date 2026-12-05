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

/** Separators that split a command into the parts Claude Code matches one by one. */
const SEPARATORS = /&&|\|\||\|&|[;|&\n]/;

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
}

function parseRule(rule: string): ParsedRule | null {
  const m = /^\s*([^()\s]+)\s*(?:\((.*)\))?\s*$/s.exec(rule);
  if (m === null) return null;
  const toolName = m[1] ?? '';
  const tool = globRegex(toolName, 'i');
  const raw = m[2];
  if (raw === undefined || raw.trim() === '' || raw.trim() === '*') return { tool, content: null };
  // PowerShell rules match without case, like Claude Code's PowerShell matching.
  const flags = toolName.toLowerCase() === 'powershell' ? 'is' : 's';
  const text = raw.trim();
  // Legacy prefix form: `git push:*` is `git push` followed by a word boundary.
  const content = text.endsWith(':*')
    ? globRegex(`${text.slice(0, -2)} *`, flags)
    : globRegex(text, flags);
  return { tool, content };
}

/**
 * Read-only steps Claude Code runs in a compound command without a rule of their own (folder
 * moves, listing, reading, searching, git reads). A step that is missing here needs the proposed
 * rule too, so the check would refuse less: the list errs on the long side.
 */
const READ_ONLY_STEP =
  /^(?:cd|pushd|popd|pwd|echo|printf|true|ls|dir|cat|type|head|tail|wc|grep|egrep|fgrep|rg|which|where|whoami|date|set-location|sl|get-location|gl|get-childitem|gci|get-content|gc|write-output|select-string|sls|measure-object|git\s+(?:status|log|diff|show))(?:\s|$)/i;

/** find without an action that deletes, runs or writes. */
const FIND_STEP = /^find(?:\s|$)/i;
const FIND_ACTION = /\s-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)(?:\s|$)/i;

function isReadOnlyStep(part: string): boolean {
  // An output redirect writes a file, whatever the program.
  if (part.includes('>')) return false;
  if (FIND_STEP.test(part)) return !FIND_ACTION.test(part);
  return READ_ONLY_STEP.test(part);
}

/** A trailing separator: Claude Code cannot parse the command and always asks. */
const TRAILING_SEPARATOR = /(?:&&|\|\||[;|&])\s*$/;

/** True when the rule allows the command: the whole text, or each part a rule must allow. */
function allows(content: RegExp, command: string): boolean {
  const text = command.trim();
  if (content.test(text)) return true;
  if (TRAILING_SEPARATOR.test(text)) return false;
  const parts = text
    .split(SEPARATORS)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const needRule = parts.filter((part) => !isReadOnlyStep(part));
  return needRule.length > 0 && needRule.every((part) => content.test(part));
}

export function checkAlwaysAllow(
  rule: string,
  deps: {
    classifyCase(tool: string, cmd: string): boolean;
    /** Cases to expand against; default the positive cases of the shipped corpus. */
    cases?: readonly CorpusCase[];
  },
): AlwaysAllowCheck {
  if (isSecretShaped(rule)) return { ok: false, reason: 'secret-shaped' };
  const parsed = parseRule(rule);
  // A rule Orchtopus cannot read could allow anything.
  if (parsed === null) return { ok: false, reason: 'matches-dangerous-case' };
  for (const c of deps.cases?.filter(isPositive) ?? positiveCases()) {
    if (!parsed.tool.test(c.tool)) continue;
    const content = parsed.content;
    const matches = content === null || allows(content, c.cmd);
    if (matches && deps.classifyCase(c.tool, c.cmd)) {
      return { ok: false, reason: 'matches-dangerous-case', caseId: c.id };
    }
  }
  return { ok: true };
}
