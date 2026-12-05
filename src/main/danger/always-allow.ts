// The "Always allow" check (spec 2.6, 3.5; research section 2): a proposed permission rule is
// refused when its text is secret-shaped, or when it would allow a positive corpus case (hold or
// hard-block, not a known limit). The rule is matched the way Claude Code matches permission
// rules: `Tool`, `Tool(*)`, the legacy prefix form `Tool(git push:*)` and `*` wildcards. Claude
// Code runs a compound command without asking only when every part is allowed, so a case counts
// as allowed when the rule matches the whole command, or every part that is not a plain folder or
// echo step. A command that ends in a separator (`npm test &&`) cannot be parsed and always asks.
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
 * Steps assumed to need no rule of their own (an assumption, kept short on purpose: a longer list
 * would let more compound cases count as allowed, which only makes the check stricter).
 */
const PLAIN_STEP = /^(?:cd|pushd|popd|pwd|echo|true|set-location|sl|write-output)(?:\s|$)/i;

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
  const needRule = parts.filter((part) => !PLAIN_STEP.test(part));
  return needRule.length > 0 && needRule.every((part) => content.test(part));
}

export function checkAlwaysAllow(
  rule: string,
  deps: { classifyCase(tool: string, cmd: string): boolean },
): AlwaysAllowCheck {
  if (isSecretShaped(rule)) return { ok: false, reason: 'secret-shaped' };
  const parsed = parseRule(rule);
  // A rule Orchtopus cannot read could allow anything.
  if (parsed === null) return { ok: false, reason: 'matches-dangerous-case' };
  for (const c of positiveCases()) {
    if (!parsed.tool.test(c.tool)) continue;
    const content = parsed.content;
    const matches = content === null || allows(content, c.cmd);
    if (matches && deps.classifyCase(c.tool, c.cmd)) {
      return { ok: false, reason: 'matches-dangerous-case', caseId: c.id };
    }
  }
  return { ok: true };
}
