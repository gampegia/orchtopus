import { describe, expect, it } from 'vitest';
import type { NeedsYouCount } from '../../shared/api-types';
import type { ConnectionState } from '../../shared/state-words';
import { needsYouDisplay } from './needs-you';

function display(
  needsYou: NeedsYouCount,
  ready = true,
  connection: ConnectionState = 'connected',
): ReturnType<typeof needsYouDisplay> {
  return needsYouDisplay({ needsYou, ready, connection });
}

const NOT_KNOWN = { text: 'Needs you: not known yet', ring: true, count: null };

describe('needsYouDisplay', () => {
  // Spec 4.3: before ready the count is not known, and the UI never shows 0 for it.
  it('is not known yet before ready, even when the count says 0', () => {
    expect(display({ known: true, count: 0 }, false)).toEqual(NOT_KNOWN);
    expect(display({ known: true, count: 4 }, false)).toEqual(NOT_KNOWN);
  });

  it('is not known yet while the connection is lost', () => {
    expect(display({ known: true, count: 2 }, true, 'lost')).toEqual(NOT_KNOWN);
  });

  it('is not known yet while the first connection is still being made', () => {
    expect(display({ known: true, count: 2 }, true, 'connecting')).toEqual(NOT_KNOWN);
  });

  it('is not known yet when the app says the count is not known', () => {
    expect(display({ known: false, count: 0 })).toEqual(NOT_KNOWN);
  });

  it('shows no text for a known 0', () => {
    expect(display({ known: true, count: 0 })).toEqual({ text: '', ring: false, count: 0 });
  });

  it('says "1 session needs you" for 1', () => {
    expect(display({ known: true, count: 1 })).toEqual({
      text: '1 session needs you',
      ring: false,
      count: 1,
    });
  });

  it('says "3 sessions need you" for 3', () => {
    expect(display({ known: true, count: 3 })).toEqual({
      text: '3 sessions need you',
      ring: false,
      count: 3,
    });
  });
});
