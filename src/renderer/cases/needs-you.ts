// The one needs-you count as the UI shows it (spec 4.3): title note, Inbox badge, status bar and
// the quit sheet read this, so none of them can show a stale 0. Pure.
import type { NeedsYouCount } from '../../shared/api-types';
import type { ConnectionState } from '../../shared/state-words';

export interface NeedsYouDisplay {
  /** The words to show; empty for a known 0. */
  text: string;
  /** A ring lamp: the count is not known. */
  ring: boolean;
  /** Null when the count is not known; never 0 for "not known". */
  count: number | null;
}

export const NOT_KNOWN_TEXT = 'Needs you: not known yet';

/**
 * Before the app is ready, while the stream is not connected, or when the app says the count is
 * not known, the answer is "not known yet" with a ring lamp: never 0.
 */
export function needsYouDisplay(input: {
  needsYou: NeedsYouCount;
  ready: boolean;
  connection: ConnectionState;
}): NeedsYouDisplay {
  const { needsYou, ready, connection } = input;
  if (!ready || connection !== 'connected' || !needsYou.known) {
    return { text: NOT_KNOWN_TEXT, ring: true, count: null };
  }
  const { count } = needsYou;
  if (count === 0) return { text: '', ring: false, count: 0 };
  return {
    text: count === 1 ? '1 session needs you' : `${String(count)} sessions need you`,
    ring: false,
    count,
  };
}
