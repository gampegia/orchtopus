import { describe, expect, it } from 'vitest';
import type { OpenCaseRequest } from '../../shared/api-types';
import { FIRST_PROMPT_MAX } from '../../shared/new-session-form';
import {
  answerQuerySchema,
  classifyRequestSchema,
  decisionBodySchema,
  folderPathSchema,
  openCaseSchema,
  openSessionSchema,
  redeliverBodySchema,
  startSessionSchema,
} from './schemas';

describe('folderPathSchema', () => {
  it('accepts local drive paths', () => {
    for (const path of [
      String.raw`C:\repos\acme-app`,
      'C:/repos/acme-app',
      String.raw`d:\acme-web`,
    ]) {
      expect(folderPathSchema.safeParse(path).success, path).toBe(true);
    }
  });

  it('refuses UNC, device, drive-less and relative paths', () => {
    for (const path of [
      String.raw`\\host\share\acme-app`,
      '//host/share/acme-app',
      String.raw`\\?\C:\acme-app`,
      '//./C:/acme-app',
      String.raw`\acme-app`,
      '/acme-app',
      'C:acme-app',
      'acme-app',
      'C:\\acme\0app',
    ]) {
      expect(folderPathSchema.safeParse(path).success, path).toBe(false);
    }
  });
});

describe('startSessionSchema first prompt', () => {
  const base = {
    projectId: 'acme-app',
    task: 'upload-fix',
    branch: 'orch/upload-fix',
    base: 'local',
    model: null,
    effort: null,
    mode: 'auto',
    requestId: '00000000-0000-4000-8000-000000000001',
  };
  const ok = (prompt: string): boolean => startSessionSchema.safeParse({ ...base, prompt }).success;

  it('accepts 16,000 code units and refuses 16,001', () => {
    expect(FIRST_PROMPT_MAX).toBe(16_000);
    expect(ok('a'.repeat(16_000))).toBe(true);
    expect(ok('a'.repeat(16_001))).toBe(false);
  });

  it('names the prompt field and says what to do when it is too long', () => {
    const result = startSessionSchema.safeParse({ ...base, prompt: 'a'.repeat(16_001) });
    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(['prompt']);
    expect(issue?.message).toBe(
      'The first prompt is too long. Shorten it, or paste it after the session starts.',
    );
  });

  it('refuses a NUL character with a plain message', () => {
    const result = startSessionSchema.safeParse({ ...base, prompt: 'fix\0upload' });
    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(['prompt']);
    expect(issue?.message).toBe('The first prompt cannot contain a NUL character.');
  });

  it('counts an emoji as two code units', () => {
    expect(ok('\u{1F600}'.repeat(8_000))).toBe(true);
    expect(ok('\u{1F600}'.repeat(8_000) + 'a')).toBe(false);
  });
});

describe('openSessionSchema', () => {
  it('openSessionSchema accepts resume: true and rejects resume: "yes"', () => {
    const size = { cols: 120, rows: 30 };
    expect(openSessionSchema.parse({ ...size, resume: true })).toEqual({ ...size, resume: true });
    expect(openSessionSchema.parse(size)).toEqual(size);
    expect(openSessionSchema.safeParse({ ...size, resume: 'yes' }).success).toBe(false);
  });
});

describe('case schemas', () => {
  const nonce = 'ab'.repeat(16);
  const open = {
    v: 1,
    kind: 'danger',
    sessionId: 'upload-fix',
    via: 'helper',
    toolUseId: 'toolu_demo',
    tool: 'Bash',
    input: { command: 'git push --force' },
    inputHash: '0'.repeat(64),
    cwd: 'C:\\work\\acme-app',
    askerNonce: nonce,
    commandFull: 'git push --force',
    commandRedacted: null,
    description: null,
    ruleIds: ['force-push'],
    permissionSuggestions: [],
    questions: null,
    deadlineAt: '2026-12-01T09:09:30.000Z',
    lookupOnly: false,
  };

  it('accepts an open request and refuses unknown fields, a bad hash or nonce, and no input', () => {
    // The parsed body is the shared wire type the service takes.
    const parsed: OpenCaseRequest = openCaseSchema.parse(open);
    expect(parsed.askerNonce).toBe(nonce);
    expect(openCaseSchema.safeParse({ ...open, extra: 1 }).success).toBe(false);
    expect(openCaseSchema.safeParse({ ...open, inputHash: 'A'.repeat(64) }).success).toBe(false);
    expect(openCaseSchema.safeParse({ ...open, askerNonce: 'short' }).success).toBe(false);
    expect(openCaseSchema.safeParse({ ...open, input: undefined }).success).toBe(false);
    expect(openCaseSchema.safeParse({ ...open, kind: 'stalled' }).success).toBe(false);
  });

  it('reads the answer query from strings and caps waitSeconds at the poll time', () => {
    expect(answerQuerySchema.parse({ nonce, waitSeconds: '20' })).toEqual({
      nonce,
      waitSeconds: 20,
    });
    expect(answerQuerySchema.safeParse({ nonce, waitSeconds: '21' }).success).toBe(false);
    expect(answerQuerySchema.safeParse({ nonce, waitSeconds: '-1' }).success).toBe(false);
  });

  it('accepts every decision shape with a hold time or null', () => {
    for (const decision of [
      { kind: 'allow' },
      { kind: 'allow-always', rule: 'Bash(npm test)' },
      { kind: 'deny', note: null, stop: true },
      { kind: 'answer', answers: { 'Do you prefer red or blue?': 'Blue' } },
      { kind: 'dismiss' },
    ]) {
      expect(decisionBodySchema.safeParse({ decision, holdMs: 1000 }).success).toBe(true);
    }
    expect(
      decisionBodySchema.safeParse({ decision: { kind: 'maybe' }, holdMs: null }).success,
    ).toBe(false);
    expect(redeliverBodySchema.safeParse({ holdMs: null }).success).toBe(true);
    expect(redeliverBodySchema.safeParse({ holdMs: -1 }).success).toBe(false);
  });

  it('accepts a classify request', () => {
    const { v, sessionId, tool, input, cwd, askerNonce } = open;
    expect(
      classifyRequestSchema.safeParse({ v, sessionId, tool, input, cwd, askerNonce }).success,
    ).toBe(true);
  });
});
