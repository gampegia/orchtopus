import { describe, expect, it } from 'vitest';
import { DENY_DEFAULT, MESSAGE_MAX, ptyMessage } from './pty-message';

describe('ptyMessage (spec 1.5)', () => {
  it('a parked allow names the redacted command and the risk words', () => {
    expect(
      ptyMessage({
        kind: 'danger',
        decision: { kind: 'allow' },
        command: 'git push --force origin main',
        risk: ['force-push'],
      }),
    ).toBe(
      'I allowed this command once: git push --force origin main (risk: force push). ' +
        'Run it again now, unchanged.',
    );
  });

  it('an auto-block allow names the command and the category', () => {
    expect(
      ptyMessage({
        kind: 'auto-block',
        decision: { kind: 'allow' },
        command: 'rm -rf build',
        risk: ['Irreversible local deletion'],
      }),
    ).toBe(
      'Auto mode blocked this command: rm -rf build (risk: Irreversible local deletion). ' +
        'I allow it once. Run it again now, unchanged.',
    );
  });

  it('a deny quotes the note after the default sentence, or sends the sentence alone', () => {
    const base = { kind: 'danger', command: 'git push --force', risk: ['force-push'] } as const;
    expect(
      ptyMessage({ ...base, decision: { kind: 'deny', note: 'Use a pull request.', stop: false } }),
    ).toBe('I denied this command. Do not run it. My note: "Use a pull request."');
    expect(ptyMessage({ ...base, decision: { kind: 'deny', note: null, stop: false } })).toBe(
      DENY_DEFAULT,
    );
    expect(ptyMessage({ ...base, decision: { kind: 'deny', note: '  \n ', stop: true } })).toBe(
      DENY_DEFAULT,
    );
    expect(DENY_DEFAULT).toBe('I denied this command. Do not run it.');
  });

  it('never puts user text first on the line: a note cannot become a shell or slash command', () => {
    const base = { kind: 'danger', command: 'git push --force', risk: ['force-push'] } as const;
    for (const note of ['!rm -rf build', '/compact first', '#remember this', '@acme-app', ' !x']) {
      const message = ptyMessage({ ...base, decision: { kind: 'deny', note, stop: false } });
      expect(message?.startsWith('I denied this command.'), note).toBe(true);
    }
    expect(
      ptyMessage({
        ...base,
        decision: { kind: 'deny', note: '!rm -rf build\r\n/exit', stop: false },
      }),
    ).toBe('I denied this command. Do not run it. My note: "!rm -rf build /exit"');
    // Every allow turn starts with fixed text too.
    for (const kind of ['danger', 'auto-block'] as const) {
      const message = ptyMessage({ kind, decision: { kind: 'allow' }, command: '!x', risk: [] });
      expect(message?.[0]).toMatch(/[A-Z]/);
    }
  });

  it('is one line: line breaks become spaces, controls and bidi characters become markers', () => {
    const message = ptyMessage({
      kind: 'danger',
      decision: { kind: 'allow' },
      command: 'echo a\r\necho b\u001b[2J‮',
      risk: ['force-push', 'history-rewrite'],
    });
    expect(message).toBe(
      'I allowed this command once: echo a echo b⟨U+001B⟩[2J⟨U+202E⟩ ' +
        '(risk: force push, history rewrite). Run it again now, unchanged.',
    );
    for (const control of ['\r', '\n', '\u001b']) expect(message).not.toContain(control);
  });

  it('is capped', () => {
    const long = ptyMessage({
      kind: 'danger',
      decision: { kind: 'allow' },
      command: 'x'.repeat(10_000),
      risk: [],
    });
    expect(long?.length).toBeLessThanOrEqual(MESSAGE_MAX);
    expect(long).toMatch(/ \[truncated\]\. Run it again now, unchanged\.$/);
  });

  it('an auto-block allow with a null command throws; the allow turn names the command', () => {
    expect(() =>
      ptyMessage({
        kind: 'auto-block',
        decision: { kind: 'allow' },
        command: null,
        risk: ['Irreversible local deletion'],
      }),
    ).toThrow('auto-block allow without a command');
    const turn = ptyMessage({
      kind: 'auto-block',
      decision: { kind: 'allow' },
      command: 'rm -rf build',
      risk: ['Irreversible local deletion'],
    });
    expect(turn).toBe(
      'Auto mode blocked this command: rm -rf build (risk: Irreversible local deletion). ' +
        'I allow it once. Run it again now, unchanged.',
    );
    // Blank text is no text (A1).
    for (const blank of ['', ' \t\r\n ']) {
      expect(() =>
        ptyMessage({ kind: 'auto-block', decision: { kind: 'allow' }, command: blank, risk: [] }),
      ).toThrow('auto-block allow without a command');
    }
    // A danger release is bound to its input hash: its turn names no placeholder (lead ruling).
    expect(
      ptyMessage({ kind: 'danger', decision: { kind: 'allow' }, command: null, risk: [] }),
    ).toBe('I allowed this command once. Run it again now, unchanged.');
  });

  it('has no message for other decisions', () => {
    expect(
      ptyMessage({ kind: 'auto-block', decision: { kind: 'dismiss' }, command: 'x', risk: [] }),
    ).toBeNull();
  });
});
