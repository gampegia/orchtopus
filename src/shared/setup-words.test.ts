import { describe, expect, it } from 'vitest';
import type { SetupItem } from './api-types';
import { setupStatusWord } from './setup-words';

describe('setupStatusWord', () => {
  const cases: [SetupItem['status'], string][] = [
    ['ok', 'Ready'],
    ['hint', 'Suggestion'],
    ['problem', 'Needs fixing'],
    ['info', 'Note'],
  ];

  it.each(cases)('says %s as "%s"', (status, word) => {
    expect(setupStatusWord(status)).toBe(word);
  });
});
