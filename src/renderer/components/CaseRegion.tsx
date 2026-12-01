import { useEffect, useMemo, useRef } from 'react';
import { createCaseActions } from '../cases/case-actions';
import { openSessionTerminal } from '../cases/open-terminal';
import { isLive, splitForSession } from '../cases/order';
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
  const openCase = useAppStore((store) => store.openCase);
  const rememberShown = useAppStore((store) => store.rememberShown);
  const selectedCaseId = useAppStore((store) => store.selectedCaseId);
  const shownId = useAppStore((store) => store.shownCases[sessionId] ?? null);
  // The card stays until it is final: a case opened by the user, else the card shown so far.
  const pinned = useMemo(() => {
    const opened = cases.some(
      (item) => item.id === selectedCaseId && item.sessionId === sessionId && isLive(item),
    );
    return opened ? selectedCaseId : shownId;
  }, [cases, selectedCaseId, shownId, sessionId]);
  const { card, then, more } = useMemo(
    () => splitForSession(cases, sessionId, pinned),
    [cases, sessionId, pinned],
  );
  const cardId = card?.id ?? null;
  useEffect(() => {
    if (cardId !== null) rememberShown(sessionId, cardId);
  }, [cardId, sessionId, rememberShown]);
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
      {/* Only the card scrolls inside the region's cap; the Then strip stays in view below it. */}
      {card === null ? null : (
        <div className="case-region-card">
          <CaseCard view={card} now={now} actions={actions} />
        </div>
      )}
      <ThenStrip then={then} more={more} onOpen={openCase} />
    </div>
  );
}
