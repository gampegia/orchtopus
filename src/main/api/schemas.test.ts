import { describe, expect, it } from 'vitest';
import { FIRST_PROMPT_MAX } from '../../shared/new-session-form';
import { folderPathSchema, openSessionSchema, startSessionSchema } from './schemas';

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
