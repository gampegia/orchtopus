import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntry } from '../../shared/events';
import { openStore, readEvents, type Store } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { appendAudit, coalesceAudit, createAuditWriter } from './audit';

const entry: AuditEntry = {
  route: 'POST /v1/cases/:id/decision',
  presented: 'hook',
  sessionId: 'upload-fix',
  reason: 'hook token on a ui route',
};

describe('coalesceAudit', () => {
  it('passes one entry per route, presenter, session and reason per 60 s', () => {
    const seen: AuditEntry[] = [];
    let now = 1_000_000;
    const audit = coalesceAudit((e) => seen.push(e), { now: () => now });
    audit(entry);
    audit(entry);
    expect(seen).toHaveLength(1);
    // Another session's refusal of the same kind is its own entry.
    audit({ ...entry, sessionId: 'report-export' });
    audit({ ...entry, reason: 'another reason' });
    audit({ ...entry, presented: 'ui', sessionId: null });
    audit({ ...entry, route: 'POST /v1/sessions' });
    expect(seen).toHaveLength(5);
    now += 59_999;
    audit(entry);
    expect(seen).toHaveLength(5);
    now += 1;
    audit(entry);
    expect(seen).toHaveLength(6);
  });

  it('a failing sink never throws, logs one line, and the next call writes the entry', () => {
    const seen: AuditEntry[] = [];
    const lines: string[] = [];
    let fail = true;
    const audit = coalesceAudit(
      (e) => {
        if (fail) throw new Error('disk full');
        seen.push(e);
      },
      { log: (line) => lines.push(line) },
    );
    expect(() => {
      audit(entry);
    }).not.toThrow();
    expect(lines).toEqual(['Audit write failed: disk full']);
    fail = false;
    audit(entry);
    expect(seen).toEqual([entry]);
  });
});

describe('appendAudit', () => {
  let temp: TempDir;
  let store: Store;

  beforeEach(() => {
    temp = makeTempDir();
    store = openStore(temp.file('state.db'));
  });

  afterEach(() => {
    store.close();
    temp.remove();
  });

  it('appends an audit.refused event with the entry as payload', () => {
    appendAudit(store, () => '2026-12-01T09:00:00.000Z')(entry);
    appendAudit(store, () => '2026-12-01T09:00:01.000Z')(entry);
    const events = readEvents(store.db).filter((e) => e.type === 'audit.refused');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ at: '2026-12-01T09:00:00.000Z', payload: entry });
  });

  it('createAuditWriter appends coalesced entries to the store', () => {
    const audit = createAuditWriter({ store, clock: () => '2026-12-01T09:00:00.000Z' });
    audit(entry);
    audit(entry);
    expect(readEvents(store.db).filter((e) => e.type === 'audit.refused')).toHaveLength(1);
  });
});
