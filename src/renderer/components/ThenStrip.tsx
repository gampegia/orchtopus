import type { CaseView } from '../../shared/api-types';
import { THEN_LIMIT } from '../cases/order';
import { kindLook } from '../cases/card-model';
import { CaseLamp } from './CaseWord';

/**
 * What waits next, under the decision card: up to three items (lamp, session, kind word), each a
 * button that opens that session, and one quiet sentence for the rest. Truncates, never wraps.
 */
export function ThenStrip(props: {
  then: readonly CaseView[];
  more: number;
  /** Opens the case: its session is selected and the case shows as the card. */
  onOpen: (caseId: string) => void;
}): React.JSX.Element | null {
  const items = props.then.slice(0, THEN_LIMIT);
  if (items.length === 0 && props.more === 0) return null;
  return (
    <div className="then-strip" role="group" aria-label="Then">
      <span className="then-label">Then</span>
      {items.length > 0 && (
        <ul className="then-items">
          {items.map((item) => {
            const look = kindLook(item.kind);
            return (
              <li key={item.id} className="then-entry">
                <button
                  type="button"
                  className="then-item"
                  data-signal={look.signal}
                  title={`${item.sessionTask}: ${look.label}`}
                  onClick={() => {
                    props.onOpen(item.id);
                  }}
                >
                  <CaseLamp kind={item.kind} />
                  <span className="then-name">{item.sessionTask}</span>
                  <span className="then-word">{look.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {props.more > 0 && (
        <span className="then-more">and {String(props.more)} more in the inbox</span>
      )}
    </div>
  );
}
