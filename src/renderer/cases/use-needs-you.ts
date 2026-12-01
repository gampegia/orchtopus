import { useMemo } from 'react';
import { useAppStore } from '../state/store';
import { needsYouDisplay, type NeedsYouDisplay } from './needs-you';

/** The one needs-you count as every screen shows it; see `needsYouDisplay`. */
export function useNeedsYou(): NeedsYouDisplay {
  // Separate selectors: a selector that builds an object would make a new value on every read.
  const needsYou = useAppStore((store) => store.state.needsYou);
  const ready = useAppStore((store) => store.state.ready);
  const connection = useAppStore((store) => store.connection);
  return useMemo(
    () => needsYouDisplay({ needsYou, ready, connection }),
    [needsYou, ready, connection],
  );
}
