// The run-time chain check (spec 2.4) on a temp state folder: hits are kept until the session is
// stopped, the saved list survives a restart, and a damaged list is never forgotten silently.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionStateWord, SessionView } from '../../shared/api-types';
import { GUARD_ID } from '../base-setup/chain-check';
import { debugLogFile, resolveDataPaths, type DataPaths } from '../data-folder';
import { makeTempDir, type TempDir } from '../store/testing';
import {
  aheadNotice,
  createChainWatch,
  MAX_LINE_REST,
  READ_CHUNK_BYTES,
  STOP_RETRY_MS,
  type ChainWatchDeps,
} from './chain-watch';

const MOD = 'acme-probe@acme-market';
const AHEAD_LINE = `2026-12-12T10:00:00.000Z [DEBUG] hooks module ${MOD}, ${GUARD_ID} tool.call settled in 3.1ms\n`;

let temp: TempDir;
let paths: DataPaths;

beforeEach(() => {
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
});

afterEach(() => {
  temp.remove();
});

function appendLog(sessionId: string, text: string): void {
  const file = debugLogFile(paths, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, text);
}

function rig(overrides: Partial<ChainWatchDeps> = {}) {
  const words = new Map<string, SessionStateWord | null>([['s1', 'running']]);
  const notices = new Map<string, SessionView['modsNotice']>();
  const lines: string[] = [];
  const stops: string[] = [];
  const watch = createChainWatch({
    paths,
    sessions: () => [...words].map(([id, word]) => ({ id, word })),
    stop: (sessionId) => {
      stops.push(sessionId);
      return Promise.resolve();
    },
    setModsNotice: (sessionId, notice) => notices.set(sessionId, notice),
    log: (line) => lines.push(line),
    ...overrides,
  });
  return { watch, words, notices, lines, stops };
}

describe('chain watch', () => {
  it('the stopped notice has its own chip, red, and names the mod', () => {
    expect(aheadNotice([MOD])).toEqual({
      chip: 'Stopped: mod ahead',
      text: 'acme-probe@acme-market ran ahead of the Orchtopus guard, so this session was stopped. The next start turns it off.',
      severity: 'red',
    });
    expect(aheadNotice(['acme-a@m', 'acme-b@m', 'acme-c@m']).text).toBe(
      'acme-a@m, acme-b@m and acme-c@m ran ahead of the Orchtopus guard, so this session was stopped. The next start turns them off.',
    );
  });

  it('a stop refused while the start runs keeps the hit and is tried again until it succeeds', async () => {
    let refuse = 2;
    const stops: string[] = [];
    const r = rig({
      stop: (sessionId) => {
        stops.push(sessionId);
        if (refuse > 0) {
          refuse -= 1;
          // The session service's HttpError(409) while the start runs.
          return Promise.reject(
            Object.assign(new Error('This session is still starting.'), { status: 409 }),
          );
        }
        return Promise.resolve();
      },
    });
    appendLog('s1', AHEAD_LINE);
    await r.watch.check();
    await r.watch.check();
    // Refused twice: no "stopped" notice yet, one log line only.
    expect(r.notices.has('s1')).toBe(false);
    expect(r.lines.filter((l) => l.includes('the stop failed'))).toHaveLength(1);
    await r.watch.check();
    expect(stops).toEqual(['s1', 's1', 's1']);
    expect(r.notices.get('s1')).toEqual(aheadNotice([MOD]));
    // Done: no fourth stop.
    await r.watch.check();
    expect(stops).toHaveLength(3);
  });

  it('a stop that keeps failing is tried again after 1, 2, 5 and then every 10 seconds', async () => {
    let at = 0;
    const stops: number[] = [];
    const r = rig({
      now: () => at,
      stop: () => {
        stops.push(at);
        return Promise.reject(new Error('claude stop failed'));
      },
    });
    appendLog('s1', AHEAD_LINE);
    // A check every second for 30 seconds.
    for (; at <= 30_000; at += 1_000) await r.watch.check();
    expect(STOP_RETRY_MS).toEqual([1_000, 2_000, 5_000, 10_000]);
    expect(stops).toEqual([0, 1_000, 3_000, 8_000, 18_000, 28_000]);
    expect(r.notices.has('s1')).toBe(false);
  });

  it('a failed claude stop answered as 409 still backs off; only "still starting" does not', async () => {
    let at = 0;
    const stops: number[] = [];
    const r = rig({
      now: () => at,
      stop: () => {
        stops.push(at);
        // The session service answers every failed stop with HttpError(409, <reason>).
        return Promise.reject(
          Object.assign(new Error('Claude Code could not stop the session.'), { status: 409 }),
        );
      },
    });
    appendLog('s1', AHEAD_LINE);
    for (; at <= 30_000; at += 1_000) await r.watch.check();
    expect(stops).toEqual([0, 1_000, 3_000, 8_000, 18_000, 28_000]);
  });

  it('a hit of a session that is stopped meanwhile ends without a stop', async () => {
    const r = rig({ stop: () => Promise.reject(new Error('busy')) });
    appendLog('s1', AHEAD_LINE);
    await r.watch.check();
    r.words.set('s1', 'stopped');
    await r.watch.check();
    expect(r.notices.get('s1')).toEqual(aheadNotice([MOD]));
  });

  it('a list that cannot be written still stops the session, and the write is tried again', async () => {
    let failWrites = 1;
    const written: string[] = [];
    const r = rig({
      write: (file, text) => {
        if (failWrites > 0) {
          failWrites -= 1;
          return Promise.reject(new Error('disk full'));
        }
        written.push(text);
        writeFileSync(file, text);
        return Promise.resolve();
      },
    });
    appendLog('s1', AHEAD_LINE);
    await r.watch.check();
    expect(r.stops).toEqual(['s1']);
    expect(written).toHaveLength(0);
    expect(r.lines.some((l) => l.startsWith('Could not save mods-ahead-of-guard.json'))).toBe(true);
    await r.watch.check();
    expect(JSON.parse(written[0] ?? '{}')).toEqual({ v: 1, ids: [MOD] });
  });

  it('the saved list is read on the next start', async () => {
    const first = rig();
    appendLog('s1', AHEAD_LINE);
    await first.watch.check();
    expect(JSON.parse(readFileSync(paths.modsAheadFile, 'utf8'))).toEqual({ v: 1, ids: [MOD] });
    const next = rig();
    expect([...next.watch.forcedOff()]).toEqual([MOD]);
    expect(next.watch.damaged()).toBe(false);
  });

  it('a damaged list is logged, kept as .bad, never overwritten, and marks the list damaged', async () => {
    mkdirSync(dirname(paths.modsAheadFile), { recursive: true });
    writeFileSync(paths.modsAheadFile, '{"v":1,"ids":[');
    const r = rig();
    expect(r.watch.damaged()).toBe(true);
    expect(r.watch.forcedOff().size).toBe(0);
    expect(r.lines).toContain(
      'mods-ahead-of-guard.json is damaged; it is kept as mods-ahead-of-guard.json.bad and every deciding mod stays off.',
    );
    expect(readFileSync(`${paths.modsAheadFile}.bad`, 'utf8')).toBe('{"v":1,"ids":[');
    // A new hit writes a fresh list; the damaged one stays, so the list stays damaged.
    appendLog('s1', AHEAD_LINE);
    await r.watch.check();
    expect(existsSync(`${paths.modsAheadFile}.bad`)).toBe(true);
    expect(rig().watch.damaged()).toBe(true);
  });

  it('a long line without an end is dropped, and a chain line after it still counts', async () => {
    const r = rig();
    appendLog('s1', 'x'.repeat(MAX_LINE_REST + 10));
    await r.watch.check();
    appendLog('s1', `\n${AHEAD_LINE}`);
    await r.watch.check();
    expect(r.stops).toEqual(['s1']);
  });

  it('a log longer than one read is read to its end in one check, so the stop is not delayed', async () => {
    const r = rig();
    const filler = `${'x'.repeat(1000)}\n`;
    appendLog('s1', filler.repeat(Math.ceil((3 * READ_CHUNK_BYTES) / filler.length)));
    appendLog('s1', AHEAD_LINE);
    await r.watch.check();
    expect(r.stops).toEqual(['s1']);
  });

  it('a character cut at the edge of a read is decoded whole', async () => {
    const r = rig();
    const id = 'acme-\u00fcber@acme-market';
    const line = `2026-12-12T10:00:00.000Z [DEBUG] hooks module ${id}, ${GUARD_ID} tool.call settled in 3.1ms\n`;
    // The two bytes of the u-umlaut sit on both sides of the first read's end.
    const before = Buffer.byteLength(line.slice(0, line.indexOf('\u00fc')), 'utf8');
    const pad = READ_CHUNK_BYTES - before - 1;
    appendLog('s1', `${'x'.repeat(pad - 1)}\n${line}`);
    await r.watch.check();
    expect([...r.watch.forcedOff()]).toEqual([id]);
  });

  it('reset reads the log of a resumed session from the start again', async () => {
    const r = rig();
    appendLog('s1', 'quiet line\n');
    await r.watch.check();
    // The resumed process started a new log that is already longer than the old read position.
    writeFileSync(debugLogFile(paths, 's1'), `${AHEAD_LINE}more\n`);
    r.watch.reset('s1');
    await r.watch.check();
    expect(r.stops).toEqual(['s1']);
  });
});
