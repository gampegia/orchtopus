import { Check } from 'lucide-react';
import { useId } from 'react';
import type { Question } from '../../shared/api-types';
import { showHidden } from '../../shared/hidden-chars';
import type { QuestionPick } from '../cases/answers';

/** The questions of a question card: options, multi-select and a free "Other" field. */
export function QuestionForm(props: {
  questions: readonly Question[];
  picks: readonly QuestionPick[];
  /** The question the number keys act on. */
  active: number;
  disabled: boolean;
  onPick: (index: number, label: string) => void;
  onOther: (index: number, text: string) => void;
  onActivate: (index: number) => void;
  /** Enter in an Other field. */
  onSubmit: () => void;
}): React.JSX.Element {
  const id = useId();
  return (
    <div className="question-form">
      {props.questions.map((question, index) => {
        const pick = props.picks[index];
        const isActive = index === props.active;
        const heading = `${id}-q${String(index)}`;
        return (
          <div
            key={question.question}
            className="question"
            role="group"
            aria-labelledby={heading}
            data-active={isActive}
            onFocusCapture={() => {
              props.onActivate(index);
            }}
          >
            <p className="question-text" id={heading}>
              <span className="question-header">{showHidden(question.header).text}</span>
              {showHidden(question.question).text}
              {question.multiSelect ? <span className="muted"> (choose any)</span> : null}
            </p>
            <ul className="question-options">
              {question.options.map((option, optionIndex) => {
                const chosen = pick?.selected.includes(option.label) === true;
                return (
                  <li key={option.label}>
                    <button
                      type="button"
                      className="question-option"
                      aria-pressed={chosen}
                      disabled={props.disabled}
                      onClick={() => {
                        props.onPick(index, option.label);
                      }}
                    >
                      <Check
                        className="icon-small option-check"
                        strokeWidth={1.5}
                        aria-hidden="true"
                      />
                      <span className="option-text">
                        <span className="option-label">{showHidden(option.label).text}</span>
                        {option.description === '' ? null : (
                          <span className="option-description">
                            {showHidden(option.description).text}
                          </span>
                        )}
                      </span>
                      {isActive && optionIndex < 9 ? (
                        <kbd className="kbd" aria-hidden="true">
                          {String(optionIndex + 1)}
                        </kbd>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
            <input
              type="text"
              className="input"
              value={pick?.other ?? ''}
              placeholder="Other"
              aria-label={`Other answer: ${showHidden(question.question).text}`}
              disabled={props.disabled}
              onChange={(event) => {
                props.onOther(index, event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  props.onSubmit();
                }
              }}
            />
          </div>
        );
      })}
    </div>
  );
}
