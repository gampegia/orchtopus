// Toast clicks (spec 4.5, research EV-N3/N4). Any process of the same user can call the COM
// activator with any string, so the arguments are untrusted: one exact pattern opens a card,
// everything else opens the inbox. The only effects are showing the window and queueing one
// target for the renderer.
import { redact } from '../../shared/redact';
import type { NotificationTarget } from '../../shared/preload-api';
import { CASE_ID_PATTERN } from './toast-xml';

const LOG_LIMIT = 80;
// Untrusted input is cut to this before redaction, whose patterns are not linear on huge text.
const REDACT_LIMIT = 1024;

interface ActivationDetails {
  type: string;
  arguments: string;
}
const ACTIVATION = new RegExp(`^case=(${CASE_ID_PATTERN.source.slice(1, -1)})$`);

/** Pure: reads the activation and returns where it goes. */
export function parseActivation(details: ActivationDetails): NotificationTarget {
  // The values come from Windows through Electron; a type that is not a string is not a click.
  const input = details as Partial<ActivationDetails> | null | undefined;
  if (input?.type !== 'click' || typeof input.arguments !== 'string') return { kind: 'inbox' };
  const match = ACTIVATION.exec(input.arguments);
  const caseId = match?.[1];
  return caseId === undefined ? { kind: 'inbox' } : { kind: 'open-case', caseId };
}

/** A log-safe, cut copy of an untrusted value: redacted first, so a cut never splits a secret. */
function forLog(value: unknown): string {
  const text = typeof value === 'string' ? value : typeof value;
  return withoutControls(redact(text.slice(0, REDACT_LIMIT))).slice(0, LOG_LIMIT);
}

/**
 * Control and format characters (NUL, newlines, C1 controls, zero-width and bidi overrides) and
 * the line and paragraph separators would let a value forge or hide log lines.
 */
function withoutControls(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?');
}

export interface ActivationDeps {
  /** Restores and focuses the main window, creating it when it is gone. */
  showWindow(): void;
  /** Tells the renderer a target waits, when a renderer is there to hear it. */
  notifyRenderer(): void;
  log(message: string): void;
}

export interface ActivationRouter {
  /** The `Notification.handleActivation` callback. Never throws. */
  handle(details: ActivationDetails): void;
  /** The waiting target, then forgets it. */
  takePending(): NotificationTarget | null;
}

export function createActivationRouter(deps: ActivationDeps): ActivationRouter {
  // One slot: a click before the renderer listens waits here, a newer click replaces it.
  let pending: NotificationTarget | null = null;
  const safely = (action: () => void, what: string): void => {
    try {
      action();
    } catch (error: unknown) {
      deps.log(`Notification click: ${what} failed: ${forLog(String(error))}`);
    }
  };
  return {
    handle: (details) => {
      const target = parseActivation(details);
      if (target.kind === 'inbox') {
        const input = details as Partial<ActivationDetails> | null | undefined;
        safely(() => {
          deps.log(
            `Notification click opens the inbox: type "${forLog(input?.type)}", arguments "${forLog(input?.arguments)}"`,
          );
        }, 'logging');
      }
      pending = target;
      // Every activation shows the window, a valid id or not.
      safely(() => {
        deps.showWindow();
      }, 'showing the window');
      safely(() => {
        deps.notifyRenderer();
      }, 'telling the renderer');
    },
    takePending: () => {
      const target = pending;
      pending = null;
      return target;
    },
  };
}
