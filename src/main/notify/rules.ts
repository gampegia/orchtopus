// The rule layer between a case event and a toast (spec 4.5): Orchtopus decides whether a toast
// is sent at all; Windows then decides whether a banner appears. Pure.
import type { CaseKind } from '../../shared/cases';

/** The narrow view of a case the notification service needs (Task 20 maps the case service to it). */
export interface NotifyCase {
  id: string;
  kind: CaseKind;
  projectId: string;
  /** False for a case rebuilt at start or imported from the spool: history never toasts. */
  live: boolean;
}

/** Which kinds toast by default. M2 has no switch in the UI. */
export const NOTIFY_DEFAULTS: Readonly<Record<CaseKind, boolean>> = {
  permission: true,
  question: true,
  danger: true,
  stalled: true,
  'auto-block': false,
  'auto-paused': false,
};

export interface ShouldToastInput {
  kind: CaseKind;
  live: boolean;
  /** One entry per Orchtopus window; `focused` already accounts for minimized and hidden. */
  windows: { focused: boolean }[];
  enabled: (kind: CaseKind) => boolean;
  supported: boolean;
  registrationReset: boolean;
}

export function shouldToast(input: ShouldToastInput): boolean {
  if (!input.supported || input.registrationReset) return false;
  if (!input.live) return false;
  // With focus the card already shows the case (spec 4.5).
  if (input.windows.some((window) => window.focused)) return false;
  return input.enabled(input.kind);
}

/** True only for a window the user can see and type into: minimized and hidden ones do not count. */
export function isWindowFocused(window: {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
}): boolean {
  return !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused();
}
