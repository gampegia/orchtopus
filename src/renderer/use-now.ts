import { useEffect, useState } from 'react';

/**
 * The current time in ms, ticking every `intervalMs` and read again as soon as `refreshKey`
 * changes, so a card that just arrived is measured against the real clock, not the last tick.
 */
export function useNow(intervalMs: number, refreshKey: unknown): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = (): void => {
      setNow(Date.now());
    };
    const soon = setTimeout(tick, 0);
    const timer = setInterval(tick, intervalMs);
    return () => {
      clearTimeout(soon);
      clearInterval(timer);
    };
  }, [intervalMs, refreshKey]);
  return now;
}
