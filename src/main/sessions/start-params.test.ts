import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../shared/hash';
import type { StartSessionInput } from './session-service';
import { splitStartParams } from './start-params';

const input: StartSessionInput = {
  projectId: 'p1',
  task: 'upload-fix',
  branch: 'orch/upload-fix',
  base: 'remote',
  prompt: 'Fix the upload in acme-app',
  model: null,
  effort: 'medium',
  mode: 'auto',
  requestId: 'request-0001',
};

describe('splitStartParams', () => {
  it('keeps the prompt as hash and length and hands the text back separately', () => {
    const { stored, prompt } = splitStartParams(input);
    expect(prompt).toBe(input.prompt);
    expect(stored).toEqual({
      projectId: 'p1',
      task: 'upload-fix',
      branch: 'orch/upload-fix',
      base: 'remote',
      model: null,
      effort: 'medium',
      mode: 'auto',
      requestId: 'request-0001',
      promptSha256: sha256Hex('Fix the upload in acme-app'),
      promptLength: 'Fix the upload in acme-app'.length,
    });
    expect(JSON.stringify(stored)).not.toContain('Fix the upload');
  });

  it('a start without a prompt stores promptLength 0', () => {
    const { stored, prompt } = splitStartParams({ ...input, prompt: null });
    expect(prompt).toBeNull();
    expect(stored).toMatchObject({ promptSha256: null, promptLength: 0 });
    expect('prompt' in stored).toBe(false);
  });
});
