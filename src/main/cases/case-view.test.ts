import { describe, expect, it } from 'vitest';
import type { OpenCaseRequest } from '../../shared/api-types';
import { TRUNCATED_MARKER } from '../../shared/wire-values';
import type { SessionRow } from '../store/projections';
import {
  LABEL_MAX,
  OPTIONS_MAX,
  QUESTION_TEXT_MAX,
  questionsOf,
  suggestedRuleOf,
} from './case-view';

const session = (mode: string): SessionRow => ({
  id: 'upload-fix',
  projectId: 'acme-app',
  task: 'upload-fix',
  branch: 'upload-fix',
  worktreePath: 'C:\\work\\acme-app',
  type: 'feature',
  claudeSessionId: null,
  shortId: null,
  mode,
  model: null,
  effort: null,
  createdAt: '2026-12-01T09:00:00.000Z',
});

function request(over: Partial<OpenCaseRequest>): OpenCaseRequest {
  return {
    v: 1,
    kind: 'permission',
    sessionId: 'upload-fix',
    via: 'helper',
    toolUseId: null,
    tool: 'Bash',
    input: { command: 'npm run lint' },
    inputHash: '0'.repeat(64),
    cwd: 'C:\\work\\acme-app',
    askerNonce: 'ab'.repeat(16),
    commandFull: 'npm run lint',
    commandRedacted: null,
    description: null,
    ruleIds: [],
    permissionSuggestions: [],
    questions: null,
    deadlineAt: '2026-12-01T09:09:30.000Z',
    lookupOnly: false,
    ...over,
  };
}

describe('suggestedRuleOf (spec 2.6)', () => {
  it('takes the first addRules suggestion', () => {
    const req = request({
      permissionSuggestions: [
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'npm run:*' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ],
    });
    expect(suggestedRuleOf(req, session('manual'))).toBe('Bash(npm run:*)');
  });

  it('falls back to the exact rule for a shell call, none for other tools', () => {
    expect(suggestedRuleOf(request({}), session('manual'))).toBe('Bash(npm run lint)');
    expect(
      suggestedRuleOf(request({ tool: 'Edit', input: { file_path: 'a.js' } }), session('manual')),
    ).toBeNull();
  });

  it('is null in auto mode and for other kinds', () => {
    expect(suggestedRuleOf(request({}), session('auto'))).toBeNull();
    expect(suggestedRuleOf(request({ kind: 'danger' }), session('manual'))).toBeNull();
    expect(suggestedRuleOf(request({ kind: 'question' }), session('manual'))).toBeNull();
  });
});

describe('questionsOf caps (X8)', () => {
  it('cuts every text and the option list', () => {
    const long = 'q'.repeat(QUESTION_TEXT_MAX + 50);
    const label = 'l'.repeat(LABEL_MAX + 50);
    const questions = questionsOf({
      questions: [
        {
          question: long,
          header: label,
          options: Array.from({ length: OPTIONS_MAX + 5 }, () => ({
            label,
            description: long,
          })),
          multiSelect: false,
        },
      ],
    });
    const [q] = questions ?? [];
    expect(q?.question).toHaveLength(QUESTION_TEXT_MAX);
    expect(q?.question.endsWith(TRUNCATED_MARKER)).toBe(true);
    expect(q?.header).toHaveLength(LABEL_MAX);
    expect(q?.options).toHaveLength(OPTIONS_MAX);
    expect(q?.options[0]?.label).toHaveLength(LABEL_MAX);
    expect(q?.options[0]?.description).toHaveLength(QUESTION_TEXT_MAX);
  });

  it('keeps a recorded question as it is', () => {
    expect(
      questionsOf({
        questions: [
          {
            question: 'Do you prefer red or blue?',
            header: 'Color',
            options: [{ label: 'Red', description: 'Choose red' }],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual([
      {
        question: 'Do you prefer red or blue?',
        header: 'Color',
        options: [{ label: 'Red', description: 'Choose red' }],
        multiSelect: false,
      },
    ]);
  });
});
