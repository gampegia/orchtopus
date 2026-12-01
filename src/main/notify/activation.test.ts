import { describe, expect, it } from 'vitest';
import type { NotificationTarget } from '../../shared/preload-api';
import { createActivationRouter, parseActivation } from './activation';

const INBOX: NotificationTarget = { kind: 'inbox' };

describe('parseActivation', () => {
  it('opens the card for case=<id> of type click', () => {
    expect(parseActivation({ type: 'click', arguments: 'case=c-42' })).toEqual({
      kind: 'open-case',
      caseId: 'c-42',
    });
  });

  it('opens the inbox for the action and reply types, whatever the arguments', () => {
    for (const type of ['action', 'reply', 'protocol', '', 'CLICK', 'click ']) {
      expect(parseActivation({ type, arguments: 'case=c-42' }), type).toEqual(INBOX);
    }
  });

  it('opens the inbox for anything but the exact pattern', () => {
    const bad = [
      '',
      'case=',
      'case=c-42&x=1',
      'case=c-42 ',
      ' case=c-42',
      'case=c-42\n',
      'case=c 42',
      'Case=c-42',
      'case=c-42;case=c-43',
      `case=${'x'.repeat(65)}`,
      'orchtopus-case=c-42',
      'type=action&action=0&tag=c-42',
      'case=c-42%00',
    ];
    for (const args of bad) {
      expect(parseActivation({ type: 'click', arguments: args }), JSON.stringify(args)).toEqual(
        INBOX,
      );
    }
  });

  it('accepts the longest id and nothing longer', () => {
    const id = 'x'.repeat(64);
    expect(parseActivation({ type: 'click', arguments: `case=${id}` })).toEqual({
      kind: 'open-case',
      caseId: id,
    });
  });

  it('never throws and opens a card only for the exact pattern (200 seeded strings)', () => {
    let seed = 20261201;
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const alphabet = [
      'a',
      'Z',
      '0',
      '-',
      '_',
      '.',
      ':',
      '=',
      '&',
      '"',
      "'",
      '<',
      '>',
      '\u0000',
      ' ',
    ];
    for (let i = 0; i < 200; i++) {
      const length = i === 0 ? 10_000 : Math.floor(next() * 90);
      let text = i % 2 === 0 ? 'case=' : '';
      for (let j = 0; j < length; j++) text += alphabet[Math.floor(next() * alphabet.length)] ?? '';
      const result = parseActivation({ type: 'click', arguments: text });
      const exact = /^case=([A-Za-z0-9._:-]{1,64})$/.exec(text);
      if (exact === null) expect(result).toEqual(INBOX);
      else expect(result).toEqual({ kind: 'open-case', caseId: exact[1] });
    }
  });

  it('never throws for values that are not strings', () => {
    for (const value of [undefined, null, 5, {}, [], Symbol.iterator]) {
      const details = { type: value, arguments: value } as unknown as {
        type: string;
        arguments: string;
      };
      expect(() => parseActivation(details)).not.toThrow();
      expect(parseActivation(details)).toEqual(INBOX);
    }
  });

  it('has no effect except the returned value', () => {
    const details = Object.freeze({ type: 'click', arguments: 'case=c-42' });
    const before = JSON.stringify(details);
    parseActivation(details);
    expect(JSON.stringify(details)).toBe(before);
  });
});

describe('createActivationRouter', () => {
  function setup() {
    const log: string[] = [];
    const shown: number[] = [];
    const pokes: number[] = [];
    const router = createActivationRouter({
      showWindow: () => shown.push(1),
      notifyRenderer: () => pokes.push(1),
      log: (message) => log.push(message),
    });
    return { router, log, shown, pokes };
  }

  it('shows the window and queues the case for a valid click', () => {
    const { router, log, shown, pokes } = setup();
    router.handle({ type: 'click', arguments: 'case=c-42' });
    expect(shown).toHaveLength(1);
    expect(pokes).toHaveLength(1);
    expect(router.takePending()).toEqual({ kind: 'open-case', caseId: 'c-42' });
    expect(log).toEqual([]);
  });

  it('keeps one slot: a newer activation replaces an older one, and taking empties it', () => {
    const { router } = setup();
    router.handle({ type: 'click', arguments: 'case=c-1' });
    router.handle({ type: 'click', arguments: 'case=c-2' });
    expect(router.takePending()).toEqual({ kind: 'open-case', caseId: 'c-2' });
    expect(router.takePending()).toBeNull();
  });

  it('shows the window and opens the inbox for anything else, with a truncated redacted log line', () => {
    const { router, log, shown } = setup();
    const secret = 'ghp_' + 'a'.repeat(36);
    router.handle({ type: 'action', arguments: `token=${secret}&${'x'.repeat(500)}\u0000` });
    expect(shown).toHaveLength(1);
    expect(router.takePending()).toEqual(INBOX);
    expect(log).toHaveLength(1);
    expect(log[0]).not.toContain(secret);
    expect(log[0]).not.toContain('\u0000');
    // The arguments part is cut at 80 characters.
    const quoted = /arguments "(.*)"$/.exec(log[0] ?? '');
    expect(quoted?.[1]?.length).toBeLessThanOrEqual(80);
  });

  it('does not throw when the window or the renderer fails', () => {
    const router = createActivationRouter({
      showWindow: () => {
        throw new Error('gone');
      },
      notifyRenderer: () => {
        throw new Error('gone');
      },
      log: () => undefined,
    });
    expect(() => {
      router.handle({ type: 'click', arguments: 'case=c-42' });
    }).not.toThrow();
    expect(router.takePending()).toEqual({ kind: 'open-case', caseId: 'c-42' });
  });
});
