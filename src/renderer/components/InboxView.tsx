import { TriangleAlert } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { CaseView } from '../../shared/api-types';
import type { CaseActions } from '../cases/case-actions';
import { inboxRows, type InboxData } from '../cases/inbox';
import { isLive } from '../cases/order';
import { CaseCard } from './CaseCard';
import { InboxRow } from './InboxRow';

const MOVES: Readonly<Record<string, (index: number, last: number) => number>> = {
  ArrowDown: (index, last) => Math.min(index + 1, last),
  ArrowUp: (index) => Math.max(index - 1, 0),
  Home: () => 0,
  End: (_index, last) => last,
};

function rowElement(root: HTMLElement | null, caseId: string): HTMLElement | null {
  const rows = root?.querySelectorAll<HTMLElement>('[data-case-id]');
  return Array.from(rows ?? []).find((row) => row.dataset['caseId'] === caseId) ?? null;
}

/**
 * The inbox: on the left what needs you, what is for your information and what was answered
 * recently; on the right the card of the selected case, read-only once it is final. The
 * selection is the caller's and follows the case id, so a case that arrives never moves it.
 */
export function InboxView(props: {
  data: InboxData;
  selectedId: string | null;
  onSelect: (caseId: string) => void;
  actions: CaseActions;
  now: number;
}): React.JSX.Element {
  const { data, now } = props;
  const rows = inboxRows(data);
  const selected: CaseView | null =
    rows.find((row) => row.id === props.selectedId) ?? rows[0] ?? null;
  const selectedId = selected?.id ?? null;
  const listRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const followFocus = useRef(false);
  const { onSelect } = props;
  const firstId = rows[0]?.id ?? null;

  // Nothing selected, or the selection is not in the list: pin the first row once, so a case
  // that arrives later and ranks first never moves the selection or the card.
  useEffect(() => {
    if (firstId !== null && !rows.some((row) => row.id === props.selectedId)) onSelect(firstId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the pin follows the selection and the first row only
  }, [props.selectedId, firstId]);

  // After an arrow key the focus goes with the selection (a click leaves it where it is).
  useEffect(() => {
    if (!followFocus.current || selectedId === null) return;
    followFocus.current = false;
    rowElement(listRef.current, selectedId)?.focus();
  }, [selectedId]);

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'option') {
      return;
    }
    if (event.key === 'Enter') {
      // Into the card, so its keys work; Enter itself decides nothing.
      event.preventDefault();
      paneRef.current?.querySelector<HTMLElement>('.case-card')?.focus();
      return;
    }
    const move = MOVES[event.key];
    if (move === undefined || rows.length === 0) return;
    event.preventDefault();
    const index = Math.max(
      rows.findIndex((row) => row.id === selectedId),
      0,
    );
    const next = rows[move(index, rows.length - 1)];
    if (next === undefined || next.id === selectedId) return;
    followFocus.current = true;
    props.onSelect(next.id);
  };

  // The number counts cases, as the Inbox badge does; notices are listed but not counted.
  const needsCount = data.needsYou.length;
  const empty = rows.length === 0 && data.notices.length === 0;

  const list = (cases: CaseView[]): React.JSX.Element => (
    <ul className="inbox-rows" role="listbox" aria-label="Cases">
      {cases.map((item) => (
        <InboxRow
          key={item.id}
          view={item}
          now={now}
          selected={item.id === selectedId}
          focusable={item.id === selectedId}
          onSelect={() => {
            props.onSelect(item.id);
          }}
        />
      ))}
    </ul>
  );

  return (
    <div className="inbox-body">
      <div className="inbox-list" ref={listRef} onKeyDown={onKeyDown}>
        {empty && <p className="inbox-empty">Nothing needs you</p>}
        {(needsCount > 0 || data.notices.length > 0) && (
          <section className="inbox-section" aria-labelledby="inbox-needs-you">
            <h3 id="inbox-needs-you" className="inbox-heading">
              Needs you · {String(needsCount)}
            </h3>
            {data.notices.length > 0 && (
              <ul className="inbox-notices">
                {data.notices.map((notice) => (
                  <li key={notice.id} className="inbox-notice">
                    <span className="state-word" data-signal="danger">
                      <TriangleAlert
                        className="icon-small"
                        strokeWidth={1.5}
                        data-lamp="alert"
                        aria-hidden="true"
                      />
                      <span>Integrity changed</span>
                    </span>
                    <span className="inbox-notice-text">{notice.text}</span>
                  </li>
                ))}
              </ul>
            )}
            {data.needsYou.length > 0 && list(data.needsYou)}
          </section>
        )}
        {data.fyi.length > 0 && (
          <section className="inbox-section" aria-labelledby="inbox-fyi">
            <h3 id="inbox-fyi" className="inbox-heading">
              For your information
            </h3>
            {list(data.fyi)}
          </section>
        )}
        {data.recent.length > 0 && (
          <section className="inbox-section" aria-labelledby="inbox-recent">
            <h3 id="inbox-recent" className="inbox-heading">
              Recent
            </h3>
            {list(data.recent)}
          </section>
        )}
      </div>
      <section className="inbox-pane" ref={paneRef} aria-label="Selected case">
        {selected === null ? null : (
          <CaseCard
            view={selected}
            now={now}
            actions={props.actions}
            readOnly={!isLive(selected)}
          />
        )}
      </section>
    </div>
  );
}
