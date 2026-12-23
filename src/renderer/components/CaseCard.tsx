import { Folder, FolderTree, SquareTerminal, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { WAIT_ENDED_TEXT, type CaseView } from '../../shared/api-types';
import { showHidden } from '../../shared/hidden-chars';
import { HOLD_MS } from '../../main/timings';
import { CARD_KEYMAP, cardOptionNumber, resolveKey } from '../keymap';
import {
  allAnswered,
  buildAnswers,
  emptyPicks,
  togglePick,
  type QuestionPick,
} from '../cases/answers';
import { cardModel, type CardModel, type PrimaryAction } from '../cases/card-model';
import type { ActionResult, CaseActions } from '../cases/case-actions';
import { CaseChips } from './CaseChips';
import { DenyRow } from './DenyRow';
import { HoldButton } from './HoldButton';
import { QuestionForm } from './QuestionForm';

export interface CaseCardProps {
  view: CaseView;
  /** The current time in ms; the parent ticks it, so the wait text stays current. */
  now: number;
  actions: CaseActions;
  /** Facts and the closing text only, no actions (the inbox's "Recent" list). */
  readOnly?: boolean;
}

const INTERACTIVE = 'button, a, summary, [role="button"]';
const EDITABLE = 'textarea, input, select, [contenteditable=""], [contenteditable="true"], .xterm';

function within(target: Element | null, selector: string): boolean {
  return target !== null && target.closest(selector) !== null;
}

function Keycap({ children }: { children: string }): React.JSX.Element {
  return (
    <kbd className="kbd" aria-hidden="true">
      {children}
    </kbd>
  );
}

/** One decision card; the variant follows `view.kind`. Keyed by case id, so no state leaks. */
export function CaseCard(props: CaseCardProps): React.JSX.Element {
  return <CaseCardBody key={props.view.id} {...props} />;
}

function CaseCardBody(props: CaseCardProps): React.JSX.Element {
  const { view, now, actions } = props;
  const readOnly = props.readOnly === true;
  const questions = view.questions ?? [];

  const card = useRef<HTMLElement>(null);
  const [denyOpen, setDenyOpen] = useState(false);
  const [note, setNote] = useState('');
  const [picks, setPicks] = useState<QuestionPick[]>(() => emptyPicks(questions));
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The server refused an answer because the wait was over (A7), and the case does not say so
  // yet. From then on the case itself (`answerInTerminal`) decides, also on a fresh card.
  const [refused, setRefused] = useState(false);
  if (refused && view.answerInTerminal) setRefused(false);
  // The release the user held for; the done text shows while the view still has this release.
  const [heldFor, setHeldFor] = useState<string | null>(null);

  const waitEnded = view.state === 'open' && (refused || view.answerInTerminal);
  const model = cardModel(view, now, waitEnded);
  // A refusal or the clock can end the wait while the row is open: no Deny left, no deny row.
  if (denyOpen && model.deny === null) setDenyOpen(false);
  const problem = waitEnded ? WAIT_ENDED_TEXT : error;

  // When only the terminal is left, the focused field or button may be gone: its focus goes to
  // Open terminal, so Enter works. Focus anywhere else stays there. A new card is not touched
  // here (`CaseRegion` focuses it).
  const terminalOnly = model.primary?.kind === 'open-terminal';
  const wasTerminalOnly = useRef(terminalOnly);
  useEffect(() => {
    const changed = terminalOnly && !wasTerminalOnly.current;
    wasTerminalOnly.current = terminalOnly;
    if (!changed || (document.activeElement ?? document.body) !== document.body) return;
    card.current?.querySelector<HTMLElement>('.case-actions .btn.primary')?.focus();
  }, [terminalOnly]);

  const releaseKey = JSON.stringify(view.release);
  const complete = allAnswered(questions, picks);

  /** Runs an action: busy while it is pending, its failure shown under the actions. */
  const track = (promise: Promise<ActionResult>, onOk?: () => void): Promise<ActionResult> => {
    setBusy(true);
    setError(null);
    void promise.then((result) => {
      setBusy(false);
      if (result.ok) onOk?.();
      else if (result.waitEnded) setRefused(true);
      else setError(result.message);
    });
    return promise;
  };

  const allow = (): void => {
    void track(actions.decide(view.id, { kind: 'allow' }));
  };
  const dismiss = (): void => {
    void track(actions.decide(view.id, { kind: 'dismiss' }));
  };
  const sendAnswer = (): void => {
    if (!complete || busy) return;
    void track(
      actions.decide(view.id, { kind: 'answer', answers: buildAnswers(questions, picks) }),
    );
  };
  const deny = (stop: boolean): void => {
    void track(actions.decide(view.id, { kind: 'deny', note, stop }));
  };
  const openTerminal = (): void => {
    actions.openTerminal(view.sessionId);
  };
  const sendAgain = (): void => {
    void track(actions.sendAgain(view.id));
  };

  const pick = (index: number, label: string): void => {
    const question = questions[index];
    if (question === undefined) return;
    setPicks((current) =>
      current.map((entry, at) => (at === index ? togglePick(question, entry, label) : entry)),
    );
    if (!question.multiSelect) setActive(Math.min(index + 1, questions.length - 1));
  };

  const pressEnter = (): void => {
    if (denyOpen) {
      deny(false);
      return;
    }
    switch (model.keys.enter) {
      case 'allow':
        allow();
        break;
      case 'send-answer':
        sendAnswer();
        break;
      case 'open-terminal':
        openTerminal();
        break;
      case 'got-it':
        dismiss();
        break;
      case 'send-again':
        sendAgain();
        break;
      case null:
        break;
    }
  };

  const pressEscape = (): void => {
    if (denyOpen) setDenyOpen(false);
    else if (model.keys.esc === 'deny') setDenyOpen(true);
    else if (model.keys.esc === 'dismiss') dismiss();
  };

  // One handler for the card's keys. It leaves text fields and the terminal alone, and lets a
  // focused button handle its own Enter, so a key never acts twice.
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    const target = event.target instanceof Element ? event.target : null;
    if (within(target, EDITABLE)) return;
    // A held key acts once. Its repeats must not click the button that took the focus since:
    // from Open terminal they would go on into Claude Code's prompt, where Enter says yes.
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    if (readOnly || busy || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    const action = resolveKey(CARD_KEYMAP, event);
    const optionNumber = cardOptionNumber(action);
    if (action === 'card.deny') {
      event.preventDefault();
      pressEscape();
    } else if (action === 'card.primary') {
      if (within(target, INTERACTIVE)) return;
      event.preventDefault();
      pressEnter();
    } else if (optionNumber !== null && !denyOpen && model.keys.numbers) {
      const option = questions[active]?.options[optionNumber - 1];
      if (option !== undefined) {
        event.preventDefault();
        pick(active, option.label);
      }
    }
  };

  const command = view.command === null ? null : showHidden(view.command).text;
  const description = view.description === null ? null : showHidden(view.description).text;
  const resultLine =
    model.resultText ?? (model.primary?.kind === 'hold' ? model.primary.doneText : null);

  return (
    <article
      ref={card}
      className="case-card"
      data-kind={view.kind}
      data-state={view.state}
      data-tint={model.signal}
      aria-label={`${model.label}: ${view.title}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <header className="case-head">
        <span className="state-word" data-signal={model.signal}>
          {model.alertIcon ? (
            <TriangleAlert
              className="icon-small"
              strokeWidth={1.5}
              data-lamp="alert"
              aria-hidden="true"
            />
          ) : (
            <span className={model.ring ? 'lamp ring' : 'lamp'} aria-hidden="true" />
          )}
          <span>{model.label}</span>
        </span>
        <h2 className="case-title" title={showHidden(view.title).text}>
          {showHidden(view.title).text}
        </h2>
        {model.waitText === null ? null : <span className="case-wait">{model.waitText}</span>}
      </header>

      {command === null ? null : (
        <div className="case-command" role="region" aria-label="Command" tabIndex={0}>
          <code>{command}</code>
        </div>
      )}
      {view.commandIsRedacted ? (
        <p className="case-note">Secret values in the command are hidden</p>
      ) : null}
      {description === null ? null : <p className="case-what">{description}</p>}
      {view.lastAssistantMessage === null ? null : (
        <blockquote className="case-quote">{showHidden(view.lastAssistantMessage).text}</blockquote>
      )}
      {model.blast === null ? null : (
        <p className="case-blast">
          <span className="case-blast-label">What it touches</span>
          {model.blast}
        </p>
      )}
      {model.details.length === 0 ? null : (
        <ul className="case-details">
          {model.details.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}

      {view.questions === null ? null : model.primary?.kind !== 'send-answer' ? (
        <ul className="case-details">
          {view.questions.map((question, index) => {
            // A typed answer the wait ended on stays readable, to copy it into the terminal.
            const unsent = terminalOnly ? (picks[index]?.other.trim() ?? '') : '';
            return (
              <li key={question.question}>
                {showHidden(question.question).text}
                {unsent === '' ? null : <div>Not sent: {unsent}</div>}
              </li>
            );
          })}
        </ul>
      ) : (
        <QuestionForm
          questions={view.questions}
          picks={picks}
          active={active}
          disabled={readOnly || busy}
          onPick={(index, label) => {
            setActive(index);
            pick(index, label);
          }}
          onOther={(index, text) => {
            setPicks((current) =>
              current.map((entry, at) => (at === index ? { ...entry, other: text } : entry)),
            );
          }}
          onActivate={setActive}
          onSubmit={sendAnswer}
        />
      )}

      <ul className="case-facts">
        <li>
          <SquareTerminal className="icon-small" strokeWidth={1.5} aria-hidden="true" />
          {view.sessionTask}
        </li>
        <li>
          <FolderTree className="icon-small" strokeWidth={1.5} aria-hidden="true" />
          {view.projectName}
        </li>
        <li className="case-cwd" title={view.cwd}>
          <Folder className="icon-small" strokeWidth={1.5} aria-hidden="true" />
          <span className="mono">{view.cwd}</span>
        </li>
      </ul>
      <CaseChips chips={model.chips} />

      {readOnly ? null : denyOpen ? (
        <DenyRow
          note={note}
          busy={busy}
          onNote={setNote}
          onDeny={deny}
          onClose={() => {
            // Keep the card's keys working once the row (and its focused input) is gone.
            card.current?.focus();
            setDenyOpen(false);
          }}
        />
      ) : (
        <CardActions
          model={model}
          view={view}
          busy={busy}
          complete={complete}
          doneText={
            model.primary?.kind === 'hold' && heldFor === releaseKey
              ? `Allowed once · sent to ${view.sessionTask}`
              : null
          }
          onAllow={allow}
          onSendAnswer={sendAnswer}
          onOpenTerminal={openTerminal}
          onGotIt={dismiss}
          onSendAgain={sendAgain}
          onOpenDeny={() => {
            setDenyOpen(true);
          }}
          onDismiss={dismiss}
          onAlwaysAllow={(rule) => {
            void track(actions.decide(view.id, { kind: 'allow-always', rule }));
          }}
          onStop={() => {
            void track(actions.stopSession(view.sessionId));
          }}
          onHold={() =>
            track(actions.decide(view.id, { kind: 'allow' }, HOLD_MS), () => {
              setHeldFor(releaseKey);
            })
          }
          onHoldSendAgain={() => track(actions.sendAgain(view.id, HOLD_MS))}
        />
      )}

      {resultLine === null ? null : <p className="case-result">{resultLine}</p>}
      {problem === null ? null : (
        <p className="case-error" role="alert">
          {problem}
        </p>
      )}
    </article>
  );
}

interface CardActionsProps {
  model: CardModel;
  view: CaseView;
  busy: boolean;
  complete: boolean;
  doneText: string | null;
  onAllow: () => void;
  onSendAnswer: () => void;
  onOpenTerminal: () => void;
  onGotIt: () => void;
  onSendAgain: () => void;
  onOpenDeny: () => void;
  onDismiss: () => void;
  onAlwaysAllow: (rule: string) => void;
  onStop: () => void;
  onHold: () => Promise<ActionResult>;
  onHoldSendAgain: () => Promise<ActionResult>;
}

function CardActions(props: CardActionsProps): React.JSX.Element | null {
  const { model, busy } = props;
  const { primary } = model;
  if (primary === null && model.deny === null && !model.stopSession) return null;
  // Keyed by kind: a focused button never turns into another action under the user's finger.
  return (
    <div className="case-actions">
      {primary === null ? null : <PrimaryButton key={primary.kind} primary={primary} {...props} />}
      {model.alwaysAllow === null ? null : (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            if (model.alwaysAllow !== null) props.onAlwaysAllow(model.alwaysAllow.rule);
          }}
        >
          Always allow in this project
        </button>
      )}
      {model.deny === null ? null : (
        <button
          type="button"
          className="btn"
          disabled={busy}
          aria-keyshortcuts="Escape"
          onClick={model.deny.kind === 'deny' ? props.onOpenDeny : props.onDismiss}
        >
          {model.deny.label} <Keycap>Esc</Keycap>
        </button>
      )}
      {model.stopSession ? (
        <button type="button" className="btn" disabled={busy} onClick={props.onStop}>
          Stop session
        </button>
      ) : null}
      {model.alwaysAllow === null ? null : (
        <span className="case-rule">
          Rule: <code>{model.alwaysAllow.rule}</code>
        </span>
      )}
      {model.alwaysAllowReason === null ? null : (
        <span className="case-rule">{model.alwaysAllowReason}</span>
      )}
    </div>
  );
}

function PrimaryButton(props: CardActionsProps & { primary: PrimaryAction }): React.JSX.Element {
  const { primary, busy } = props;
  switch (primary.kind) {
    case 'hold':
      return (
        <HoldButton
          key={`${primary.kind}-${primary.label}`}
          label={primary.label}
          holdMs={HOLD_MS}
          doneText={primary.doneText ?? props.doneText}
          disabled={busy}
          onComplete={props.onHold}
        />
      );
    case 'send-again':
      return primary.hold ? (
        <HoldButton
          key={`${primary.kind}-${primary.label}`}
          label={primary.label}
          holdMs={HOLD_MS}
          doneText={null}
          disabled={busy}
          onComplete={props.onHoldSendAgain}
        />
      ) : (
        <button type="button" className="btn primary" disabled={busy} onClick={props.onSendAgain}>
          {primary.label} <Keycap>Enter</Keycap>
        </button>
      );
    case 'allow':
      return (
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          aria-keyshortcuts="Enter"
          onClick={props.onAllow}
        >
          {primary.label} <Keycap>Enter</Keycap>
        </button>
      );
    case 'send-answer':
      return (
        <button
          type="button"
          className="btn primary"
          disabled={busy || !props.complete}
          aria-keyshortcuts="Enter"
          onClick={props.onSendAnswer}
        >
          {primary.label} <Keycap>Enter</Keycap>
        </button>
      );
    case 'open-terminal':
      return (
        <button
          type="button"
          className="btn primary"
          aria-keyshortcuts="Enter"
          onClick={props.onOpenTerminal}
        >
          {primary.label} <Keycap>Enter</Keycap>
        </button>
      );
    case 'got-it':
      return (
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          aria-keyshortcuts="Enter"
          onClick={props.onGotIt}
        >
          {primary.label} <Keycap>Enter</Keycap>
        </button>
      );
  }
}
