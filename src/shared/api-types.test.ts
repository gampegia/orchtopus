import { describe, expect, it } from 'vitest';
import { isWaitEndedError, WAIT_ENDED_TEXT } from './api-types';

describe('wait-ended (M3 wave 1, A7)', () => {
  it('WAIT_ENDED_TEXT is the A7 text', () => {
    expect(WAIT_ENDED_TEXT).toBe(
      'The wait ended before your answer arrived. Answer in the terminal.',
    );
  });

  it('isWaitEndedError is true only for a body with code wait-ended and an error text', () => {
    expect(isWaitEndedError({ error: WAIT_ENDED_TEXT, code: 'wait-ended' })).toBe(true);
    expect(isWaitEndedError({ error: 'Conflict' })).toBe(false);
    expect(isWaitEndedError({ error: 'Conflict', code: 'other' })).toBe(false);
    expect(isWaitEndedError({ code: 'wait-ended' })).toBe(false);
    for (const value of [null, undefined, 'wait-ended', 409, true]) {
      expect(isWaitEndedError(value)).toBe(false);
    }
  });
});
