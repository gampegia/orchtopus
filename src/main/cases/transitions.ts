// The one transition check of the case service (spec 1.1, 1.2). It adds the rules the pure
// table in src/shared/cases.ts cannot know: who sent the signal and why. Everything it refuses
// is a 409 before anything is logged; the projections ignore illegal events as a second line.
import { canTransition, type CaseKind, type CaseState, type CloseSignal } from '../../shared/cases';
import { HttpError } from '../api/router';

export interface TransitionContext {
  kind: CaseKind;
  /** `app`: the user's decision or the app's own signals; `hook`: anything a hook client sent. */
  origin: 'app' | 'hook';
  /** The close signal, for a move to `closed-elsewhere` (or the park reason `restart`). */
  signal?: CloseSignal;
}

/** Throws HttpError 409 unless `from → to` is a row of the spec 1.1 table for this context. */
export function assertTransition(from: CaseState, to: CaseState, ctx: TransitionContext): void {
  const refuse = (message = `A ${ctx.kind} case cannot go from ${from} to ${to}`): never => {
    throw new HttpError(409, message);
  };
  if (from === 'closed-elsewhere') refuse('Already answered in the terminal');
  if (!canTransition(from, to, ctx.kind)) refuse();
  // `parked` exists for danger cases only, so no other kind can leave it.
  if (from === 'parked' && ctx.kind !== 'danger') refuse();
  // Only the user decides, through the app (spec 1.2).
  if (to === 'decided' && from !== 'decided' && ctx.origin !== 'app') refuse();
  // A danger case closes only when the app itself sees the session go (process exit or
  // `agents --json`); a posted event, SessionEnd included, never closes it (spec 1.2, 4.2).
  if (
    to === 'closed-elsewhere' &&
    ctx.kind === 'danger' &&
    (ctx.origin !== 'app' || ctx.signal !== 'session-gone')
  ) {
    refuse();
  }
}
