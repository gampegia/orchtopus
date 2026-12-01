// What the helper leaves for the app when nobody can decide: a park record per parked danger
// call (`<state>\spool\parked\<id>.json`, spec 1.1) and envelope lines in the spool. Neither
// holds a full command text: SHA-256 plus the redacted text (spec 3.5).
import { mkdirSync } from 'node:fs';
import type { StatePaths } from '../main/data-folder';
import { writeFileAtomic } from '../main/fs-atomic';
import type { HookEnvelope } from '../shared/hook-envelope';
import {
  capParkCommand,
  parseParkRecord,
  type ParkRecord,
  type ParkRecordReason,
} from '../shared/park-record';
import { redact } from '../shared/redact';
import { stateJoin } from '../shared/state-layout';
import { appendToSpool } from './spool-append';

export interface ParkFacts {
  id: string;
  at: Date;
  sessionId: string;
  cwd: string;
  tool: string;
  toolUseId: string | null;
  inputHash: string;
  /** What the card shows: the command of a shell call, else a short description of the call. */
  displayText: string;
  ruleIds: string[];
  reason: ParkRecordReason;
}

export function buildParkRecord(facts: ParkFacts): ParkRecord | null {
  return parseParkRecord({
    v: 1,
    id: facts.id,
    at: facts.at.toISOString(),
    sessionId: facts.sessionId,
    cwd: facts.cwd,
    tool: facts.tool,
    toolUseId: facts.toolUseId,
    inputHash: facts.inputHash,
    commandRedacted: capParkCommand(redact(facts.displayText)),
    ruleIds: facts.ruleIds,
    source: 'helper',
    reason: facts.reason,
  });
}

/** Writes the record atomically; false when it is invalid or cannot be written. */
export async function writeParkRecord(paths: StatePaths, facts: ParkFacts): Promise<boolean> {
  const record = buildParkRecord(facts);
  if (record === null) return false;
  try {
    mkdirSync(paths.parkedDir, { recursive: true });
    await writeFileAtomic(
      stateJoin(paths.parkedDir, [`${record.id}.json`]),
      JSON.stringify(record),
    );
    return true;
  } catch {
    return false;
  }
}

/** Appends the envelope to the spool; a failure is swallowed (the hook's answer matters more). */
export function spoolEnvelope(paths: StatePaths, envelope: HookEnvelope): boolean {
  try {
    appendToSpool(paths.spoolFile, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}
