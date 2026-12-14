import type { CaseView } from '../../shared/api-types';
import { kindLook } from '../cases/card-model';
import { ageText, closedLabel } from '../cases/inbox';
import { isLive } from '../cases/order';
import { CaseWord } from './CaseWord';

/**
 * One case in the inbox. A case that waits shows its lamp and word, and how long it has waited;
 * a final one shows the kind as plain text and how it ended, so Recent stays quiet.
 */
export function InboxRow(props: {
  view: CaseView;
  now: number;
  selected: boolean;
  focusable: boolean;
  onSelect: () => void;
}): React.JSX.Element {
  const { view } = props;
  const waiting = isLive(view);
  const when = waiting ? ageText(view.openedAt, props.now) : closedLabel(view);
  return (
    <li
      role="option"
      aria-selected={props.selected}
      tabIndex={props.focusable ? 0 : -1}
      data-case-id={view.id}
      className={props.selected ? 'inbox-row selected' : 'inbox-row'}
      onClick={props.onSelect}
    >
      <span className="inbox-row-head">
        {waiting ? (
          <CaseWord kind={view.kind} />
        ) : (
          <span className="inbox-kind">{kindLook(view.kind).label}</span>
        )}
        <span className="inbox-when" title={when}>
          {when}
        </span>
      </span>
      <span className="inbox-row-line">
        <span className="inbox-session">{view.sessionTask}</span>
        <span className="inbox-project">{view.projectName}</span>
      </span>
    </li>
  );
}
