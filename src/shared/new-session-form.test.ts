import { describe, expect, it } from 'vitest';
import { FIRST_PROMPT_COUNT_FROM, FIRST_PROMPT_MAX, newSessionFormState } from './new-session-form';

describe('newSessionFormState', () => {
  it('derives the branch from the task until the branch is edited', () => {
    const state = newSessionFormState({
      task: 'upload-fix',
      branchEdited: false,
      branch: 'orch/upload',
      prefix: 'orch/',
    });
    expect(state).toEqual({
      branch: 'orch/upload-fix',
      taskError: null,
      promptCount: null,
      promptError: null,
      canSubmit: true,
    });
  });

  it('keeps an edited branch', () => {
    const state = newSessionFormState({
      task: 'upload-fix',
      branchEdited: true,
      branch: 'fix/uploads',
      prefix: 'orch/',
    });
    expect(state.branch).toBe('fix/uploads');
    expect(state.canSubmit).toBe(true);
  });

  it('blocks submit for an invalid task and names the problem', () => {
    const state = newSessionFormState({
      task: 'Upload Fix',
      branchEdited: false,
      branch: '',
      prefix: 'orch/',
    });
    expect(state.taskError).toEqual(expect.any(String));
    expect(state.canSubmit).toBe(false);
  });

  it('blocks submit for an empty task', () => {
    const state = newSessionFormState({
      task: '',
      branchEdited: false,
      branch: '',
      prefix: 'orch/',
    });
    expect(state.taskError).toEqual(expect.any(String));
    expect(state.canSubmit).toBe(false);
  });

  it('blocks submit for an edited branch left blank', () => {
    const state = newSessionFormState({
      task: 'upload-fix',
      branchEdited: true,
      branch: '  ',
      prefix: 'orch/',
    });
    expect(state.taskError).toBeNull();
    expect(state.canSubmit).toBe(false);
  });
});

describe('newSessionFormState first prompt', () => {
  const form = (prompt: string) =>
    newSessionFormState({
      task: 'upload-fix',
      branchEdited: false,
      branch: '',
      prefix: 'orch/',
      prompt,
    });

  it('shows no count up to 15,000 code units', () => {
    expect(FIRST_PROMPT_COUNT_FROM).toBe(15_000);
    expect(form('a'.repeat(15_000))).toMatchObject({ promptCount: null, promptError: null });
  });

  it('shows the count above 15,000 and allows up to 16,000', () => {
    const state = form('a'.repeat(15_001));
    expect(state.promptCount).toEqual({ used: 15_001, max: FIRST_PROMPT_MAX });
    expect(state.canSubmit).toBe(true);
    expect(form('a'.repeat(16_000)).canSubmit).toBe(true);
  });

  it('blocks above 16,000 with a plain message', () => {
    const state = form('a'.repeat(16_001));
    expect(state.canSubmit).toBe(false);
    expect(state.promptError).toBe(
      'The first prompt is 1 character too long. Shorten it to 16,000 characters, or paste it after the session starts.',
    );
  });

  it('counts an emoji as two units', () => {
    expect(form('\u{1F600}'.repeat(8_000)).canSubmit).toBe(true);
    expect(form('\u{1F600}'.repeat(8_000) + 'a').canSubmit).toBe(false);
  });
});
