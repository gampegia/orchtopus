// The words the setup check shows for an item's status, never the raw status id. Pure.
import type { SetupItem } from './api-types';

const SETUP_STATUS_WORD: Record<SetupItem['status'], string> = {
  ok: 'Ready',
  hint: 'Suggestion',
  problem: 'Needs fixing',
  info: 'Note',
};

export function setupStatusWord(status: SetupItem['status']): string {
  return SETUP_STATUS_WORD[status];
}
