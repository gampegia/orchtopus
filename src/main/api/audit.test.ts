import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntry } from '../../shared/events';
import { openStore, readEvents, type Store } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { appendAudit, coalesceAudit } from './audit';

const entry: AuditEntry = {
  route: 'POST /v1/cases/:id/decision',
  presented: 'hook',
  sessionId: 'upload-fix',
  reason: 'hook token on a ui route',
};

describe('coalesceAudit', () => {
  it('passes one entry per route, presenter and reason per 60 s', () => {
    const seen: AuditEntry[] = [];
    let now = 1_000_000;
    const audit = coalesceAudit(
      (e) => seen.push(e),
      () => now,
    );
    audit(entry);
    audit(entry);
    audit({ ...entry, sessionId: 'report-export' });
    expect(seen).toHaveLength(1);
    audit({ ...entry, reason: 'another reason' });
    audit({ ...entry, presented: 'ui', sessionId: null });
    audit({ ...entry, route: 'POST /v1/sessions' });
    expect(seen).toHaveLength(4);
    now += 59_999;
    audit(entry);
    expect(seen).toHaveLength(4);
    now += 1;
    audit(entry);
    expect(seen).toHaveLength(5);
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
});
