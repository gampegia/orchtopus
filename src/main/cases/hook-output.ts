// What the hook helper prints for a decision (spec 1.5, 2.1), checked against the 2.1.332
// fixtures (K3: `updatedPermissions` destination `session`; K5: `updatedInput.answers`).
// Permission and question cases answer a `PermissionRequest`; danger cases a `PreToolUse`
// (the guard reads only the outcome). The output is part of the signed answer body.
import type { CaseKind, Decision } from '../../shared/cases';
import { PARK_REASON } from '../../shared/park-record';
import type { AnswerOutcome } from '../../shared/signed-types';

/** The deny reason when the user gave no note (or the note was lost to a restart). */
export const DENIED_REASON = 'The user denied this call. Do not run it again or work around it.';

export interface PermissionRule {
  toolName: string;
  ruleContent?: string;
}

/** One `updatedPermissions` entry: always the session, never a settings file (spec 2.6). */
export interface PermissionUpdate {
  type: 'addRules';
  rules: PermissionRule[];
  behavior: 'allow';
  destination: 'session';
}

export interface HookAnswer {
  outcome: AnswerOutcome;
  hookOutput: unknown;
}

/** `Tool(content)` → tool and content; a bare `Tool` has no content. */
export function parseRule(rule: string): PermissionRule {
  const open = rule.indexOf('(');
  if (open <= 0 || !rule.endsWith(')')) return { toolName: rule };
  return { toolName: rule.slice(0, open), ruleContent: rule.slice(open + 1, -1) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The rule of the first `addRules` entry of Claude Code's `permission_suggestions`, as
 * `Tool(ruleContent)` (spec 2.6), or null when there is none.
 */
export function ruleOfSuggestion(suggestions: readonly unknown[]): string | null {
  for (const suggestion of suggestions) {
    if (!isRecord(suggestion) || suggestion['type'] !== 'addRules') continue;
    const rules = suggestion['rules'];
    const first: unknown = Array.isArray(rules) ? rules[0] : undefined;
    if (!isRecord(first) || typeof first['toolName'] !== 'string') continue;
    const content = first['ruleContent'];
    return typeof content === 'string' ? `${first['toolName']}(${content})` : first['toolName'];
  }
  return null;
}

export function permissionAllow(
  extra: { updatedPermissions?: PermissionUpdate[]; updatedInput?: Record<string, unknown> } = {},
): unknown {
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow', ...extra },
    },
  };
}

export function permissionDeny(message: string, interrupt: boolean): unknown {
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message, ...(interrupt ? { interrupt: true } : {}) },
    },
  };
}

export function preToolAllow(): unknown {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
}

export function preToolDeny(reason: string): unknown {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/** The park answer: a held call that nobody decided (spec 2.2, 3.5). */
export function parkOutput(): HookAnswer {
  return { outcome: 'park', hookOutput: preToolDeny(PARK_REASON) };
}

/** The answer for a decision; throws for a decision this kind cannot take. */
export function answerOutput(kind: CaseKind, toolInput: unknown, decision: Decision): HookAnswer {
  if (kind === 'danger') {
    if (decision.kind === 'allow') return { outcome: 'allow', hookOutput: preToolAllow() };
    if (decision.kind === 'deny') {
      return { outcome: 'deny', hookOutput: preToolDeny(decision.note ?? DENIED_REASON) };
    }
    throw new Error(`A danger case cannot answer ${decision.kind}`);
  }
  switch (decision.kind) {
    case 'allow':
      return { outcome: 'allow', hookOutput: permissionAllow() };
    case 'allow-always':
      return {
        outcome: 'allow',
        hookOutput: permissionAllow({
          updatedPermissions: [
            {
              type: 'addRules',
              rules: [parseRule(decision.rule)],
              behavior: 'allow',
              destination: 'session',
            },
          ],
        }),
      };
    case 'deny':
      return {
        outcome: 'deny',
        hookOutput: permissionDeny(decision.note ?? DENIED_REASON, decision.stop),
      };
    case 'answer':
      return {
        outcome: 'allow',
        hookOutput: permissionAllow({
          updatedInput: { ...(isRecord(toolInput) ? toolInput : {}), answers: decision.answers },
        }),
      };
    case 'dismiss':
      throw new Error('A dismissed case has no hook answer');
  }
}
