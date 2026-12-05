// Builds the private toast (spec 4.5, research EV-N1/N3/N6): event type only, no project name,
// never command text. The XML is fixed strings; the case id is placed only after it passes
// CASE_ID_PATTERN, so nothing ever needs escaping. Pure.
import { createHash } from 'node:crypto';
import type { CaseKind } from '../../shared/cases';
import type { NotifyCase } from './rules';

/** What a case id may look like. Anything else never reaches a toast or an activation. */
export const CASE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

const BODY = 'A session needs you. Open Orchtopus.';

const TITLES: Readonly<Record<CaseKind, string>> = {
  permission: 'Permission needed',
  danger: 'Dangerous command waiting',
  question: 'Question from Claude',
  stalled: 'Session stalled',
  'auto-block': 'Session blocked',
  'auto-paused': 'Session paused',
};

/** The toast XML. Throws for an id outside CASE_ID_PATTERN. */
export function toastXml(kind: CaseKind, caseId: string, urgent: boolean): string {
  if (!CASE_ID_PATTERN.test(caseId)) throw new Error('invalid case id');
  // Only a dangerous command may ask to break through Do Not Disturb, and only with the opt-in.
  const scenario = urgent && kind === 'danger' ? ' scenario="urgent"' : '';
  return (
    `<toast launch="case=${caseId}" activationType="foreground"${scenario}>` +
    `<visual><binding template="ToastGeneric"><text>${TITLES[kind]}</text><text>${BODY}</text></binding></visual>` +
    `</toast>`
  );
}

/**
 * The Windows toast group of a project. Project ids are slugs of folder names, so the raw id
 * would leak the name into Notification Center.
 */
export function groupIdFor(projectId: string): string {
  return createHash('sha256').update(projectId).digest('hex').slice(0, 16);
}

export interface ToastOptions {
  toastXml: string;
  /** The Windows tag: one toast per case, a newer one replaces it. */
  id: string;
  groupId: string;
}

/** The options for `new Notification(...)`, or null when the case id is not a safe id. */
export function buildToast(c: NotifyCase, opts: { urgentForDanger: boolean }): ToastOptions | null {
  if (!CASE_ID_PATTERN.test(c.id)) return null;
  return {
    toastXml: toastXml(c.kind, c.id, opts.urgentForDanger),
    id: c.id,
    groupId: groupIdFor(c.projectId),
  };
}
