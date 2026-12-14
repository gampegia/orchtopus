// The record of toasts we showed (research Q1.5): Electron on Windows cannot list or clear old
// toasts after a restart, so the file keeps what the start-up hygiene needs to show-then-close
// the toast of a case that is final by now. It holds a case id, the kind (for the title the
// replacing toast shows) and the opaque group id; never a project name, never command text.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CaseKind } from '../../shared/cases';
import { writeFileAtomic } from '../fs-atomic';
import { CASE_ID_PATTERN } from './toast-xml';

export interface ToastRecordEntry {
  caseId: string;
  kind: CaseKind;
  groupId: string;
}

export interface ToastRecordStore {
  /** The recorded entries; empty for a missing or damaged file. */
  load(): Promise<ToastRecordEntry[]>;
  save(entries: readonly ToastRecordEntry[]): Promise<void>;
}

const KINDS: readonly string[] = [
  'permission',
  'question',
  'danger',
  'auto-block',
  'auto-paused',
  'stalled',
];
const GROUP_ID = /^[0-9a-f]{16}$/;

function parseEntry(value: unknown): ToastRecordEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const { caseId, kind, groupId } = value as Record<string, unknown>;
  if (typeof caseId !== 'string' || !CASE_ID_PATTERN.test(caseId)) return null;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return null;
  if (typeof groupId !== 'string' || !GROUP_ID.test(groupId)) return null;
  return { caseId, kind: kind as CaseKind, groupId };
}

/** Reads the file's JSON, keeping only entries that are well formed: the file is not trusted. */
export function parseToastRecord(text: string): ToastRecordEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (parsed as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: unknown) => {
    const entry = parseEntry(item);
    return entry === null ? [] : [entry];
  });
}

export function createToastRecordStore(file: string): ToastRecordStore {
  return {
    load: async () => {
      try {
        return parseToastRecord(await readFile(file, 'utf8'));
      } catch {
        return [];
      }
    },
    save: async (entries) => {
      await mkdir(dirname(file), { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify({ v: 1, entries })}\n`);
    },
  };
}
