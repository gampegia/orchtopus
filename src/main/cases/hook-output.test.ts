// Golden hook outputs against the recorded 2.1.332 fixtures (K3, K5, K7): what the helper prints
// for each decision. Field names follow the fixtures and the Claude Code hook docs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PARK_REASON } from '../../shared/park-record';
import {
  answerOutput,
  DENIED_REASON,
  parkOutput,
  parseRule,
  permissionAllow,
  permissionDeny,
  preToolAllow,
  preToolDeny,
  ruleOfSuggestion,
} from './hook-output';

const FIXTURES = join(process.cwd(), 'tooling', 'fake-claude', 'fixtures', '2.1.332');

interface Fixture {
  tool_name: string;
  tool_input: Record<string, unknown>;
  permission_suggestions?: unknown[];
  tool_use_id?: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as Fixture;
}

describe('PermissionRequest outputs', () => {
  it('allow', () => {
    expect(permissionAllow()).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
    expect(
      answerOutput('permission', fixture('PermissionRequest.bash-interactive').tool_input, {
        kind: 'allow',
      }),
    ).toEqual({ outcome: 'allow', hookOutput: permissionAllow() });
  });

  it('allow with updatedPermissions destination session, from the first addRules suggestion', () => {
    const f = fixture('PermissionRequest.bash-interactive');
    const rule = ruleOfSuggestion(f.permission_suggestions ?? []);
    expect(rule).toBe(`Bash(node -e "console.log('K7_DIALOG')")`);
    expect(
      answerOutput('permission', f.tool_input, { kind: 'allow-always', rule: rule ?? '' }),
    ).toEqual({
      outcome: 'allow',
      hookOutput: {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedPermissions: [
              {
                type: 'addRules',
                rules: [{ toolName: 'Bash', ruleContent: `node -e "console.log('K7_DIALOG')"` }],
                behavior: 'allow',
                destination: 'session',
              },
            ],
          },
        },
      },
    });
  });

  it('a suggestion that is not addRules gives no rule (the Edit fixture suggests setMode)', () => {
    expect(
      ruleOfSuggestion(fixture('PermissionRequest.edit').permission_suggestions ?? []),
    ).toBeNull();
  });

  it('parses rules with and without content', () => {
    expect(parseRule('Bash(git push:*)')).toEqual({ toolName: 'Bash', ruleContent: 'git push:*' });
    expect(parseRule('WebFetch')).toEqual({ toolName: 'WebFetch' });
    expect(parseRule('Bash(echo (a))')).toEqual({ toolName: 'Bash', ruleContent: 'echo (a)' });
  });

  it('deny with interrupt', () => {
    expect(
      answerOutput('permission', {}, { kind: 'deny', note: 'Use the staging bucket.', stop: true }),
    ).toEqual({
      outcome: 'deny',
      hookOutput: {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'deny', message: 'Use the staging bucket.', interrupt: true },
        },
      },
    });
    expect(permissionDeny(DENIED_REASON, false)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: DENIED_REASON },
      },
    });
    expect(DENIED_REASON).toBe('The user denied this call. Do not run it again or work around it.');
    // No note: the shared reason.
    expect(
      answerOutput('permission', {}, { kind: 'deny', note: null, stop: false }).hookOutput,
    ).toEqual(permissionDeny(DENIED_REASON, false));
  });

  it('AskUserQuestion answers go into updatedInput next to the questions', () => {
    const f = fixture('PermissionRequest.ask-user-question');
    expect(
      answerOutput('question', f.tool_input, {
        kind: 'answer',
        answers: { 'Do you prefer red or blue?': 'Blue' },
      }),
    ).toEqual({
      outcome: 'allow',
      hookOutput: {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedInput: {
              questions: f.tool_input['questions'],
              answers: { 'Do you prefer red or blue?': 'Blue' },
            },
          },
        },
      },
    });
  });
});

describe('PreToolUse outputs', () => {
  it('allow', () => {
    expect(preToolAllow()).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    });
    expect(
      answerOutput('danger', fixture('PreToolUse.bash').tool_input, { kind: 'allow' }),
    ).toEqual({ outcome: 'allow', hookOutput: preToolAllow() });
  });

  it('deny with PARK_REASON', () => {
    expect(parkOutput()).toEqual({
      outcome: 'park',
      hookOutput: {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: PARK_REASON,
        },
      },
    });
  });

  it('a user deny carries the note, else the shared reason', () => {
    expect(answerOutput('danger', {}, { kind: 'deny', note: 'Not on main.', stop: false })).toEqual(
      { outcome: 'deny', hookOutput: preToolDeny('Not on main.') },
    );
    expect(
      answerOutput('danger', {}, { kind: 'deny', note: null, stop: false }).hookOutput,
    ).toEqual(preToolDeny(DENIED_REASON));
  });

  it('refuses decisions a danger call cannot take', () => {
    expect(() => answerOutput('danger', {}, { kind: 'allow-always', rule: 'Bash(x)' })).toThrow();
    expect(() => answerOutput('danger', {}, { kind: 'answer', answers: {} })).toThrow();
  });
});
