import { useEffect, useMemo, useRef } from 'react';
import { createCaseActions } from '../cases/case-actions';
import { openSessionTerminal } from '../cases/open-terminal';
import { splitForSession } from '../cases/order';
import { apiClient, useAppStore } from '../state/store';
import { useNow } from '../use-now';
import { CaseCard } from './CaseCard';
import { ThenStrip } from './ThenStrip';

/** The wait text on a card counts minutes; half a minute keeps it within one tick. */
const CLOCK_TICK_MS = 30_000;

/**
 * Above the session: the selected session's first case as the one decision card, and under it
 * the Then strip. Nothing renders when nothing waits, so the terminal takes the space.
 */
export function CaseRegion({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const cases = useAppStore((store) => store.state.cases);
  const select = useAppStore((store) => store.select);
  const { card, then, more } = useMemo(() => splitForSession(cases, sessionId), [cases, sessionId]);
  const cardId = card?.id ?? null;
  const now = useNow(CLOCK_TICK_MS, cardId);
  const actions = useMemo(
    () => createCaseActions(apiClient(), { openTerminal: openSessionTerminal }),
    [],
  );
  const region = useRef<HTMLDivElement>(null);

  // A new card takes the keyboard so its keys work, but only when nobody is using it: focus on
  // the page body or inside this region. Typing in the terminal or another field is never
  // interrupted, and a case of another session never changes `cardId`.
  useEffect(() => {
    if (cardId === null) return;
    const active = document.activeElement;
    const free =
      active === null || active === document.body || (region.current?.contains(active) ?? false);
    if (free) region.current?.querySelector<HTMLElement>('.case-card')?.focus();
  }, [cardId]);

  if (card === null && then.length === 0) return null;
  return (
    <div className="case-region" ref={region}>
      {card === null ? null : <CaseCard view={card} now={now} actions={actions} />}
      <ThenStrip then={then} more={more} onSelect={select} />
    </div>
  );
}
