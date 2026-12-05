import { describe, expect, it } from 'vitest';
import { STARTUP_STEPS, StartupError } from './startup';
import { describeStartupFailure, showStartupFailure, STEP_WORDS } from './startup-failure';

const LOG_FOLDER = 'C:/state/logs';

type Options = Parameters<Parameters<typeof showStartupFailure>[1]['showMessageBox']>[0];

function harness(response: number) {
  const calls: string[] = [];
  const shown: Options[] = [];
  const opened: string[] = [];
  const exits: number[] = [];
  const deps = {
    showMessageBox: (options: Options) => {
      calls.push('dialog');
      shown.push(options);
      return Promise.resolve({ response });
    },
    openPath: (path: string) => {
      calls.push('open');
      opened.push(path);
      return Promise.resolve('');
    },
    exit: (code: number) => {
      calls.push('exit');
      exits.push(code);
    },
    logFolder: LOG_FOLDER,
  };
  return { deps, calls, shown, opened, exits };
}

describe('STEP_WORDS', () => {
  it('every startup step has words', () => {
    for (const step of STARTUP_STEPS) {
      expect(STEP_WORDS[step].length).toBeGreaterThan(0);
    }
  });
});

describe('describeStartupFailure', () => {
  it('names the step of a StartupError and falls back to "starting" for other errors', () => {
    const named = describeStartupFailure(new StartupError('api', new Error('port in use')));
    expect(named.step).toBe('api');
    expect(named.words).toBe(STEP_WORDS.api);
    expect(named.detail).toBe('port in use');
    const other = describeStartupFailure(new Error('no window'));
    expect(other.step).toBeNull();
    expect(other.words).toBe('starting');
    expect(describeStartupFailure('plain text').detail).toBe('plain text');
  });

  it('the detail is redacted', () => {
    const password = ['FAKE', 'PASSWORD'].join('_');
    const failure = describeStartupFailure(
      new StartupError('store', new Error(`clone https://user:${password}@example.com/x failed`)),
    );
    expect(failure.detail).not.toContain(password);
    expect(failure.detail).toContain('clone https://');
    expect(failure.detail).toContain('failed');
  });

  it('the detail does not hold a value from secrets', () => {
    // Built at runtime so no literal credential sits in the source.
    const own = ['own', 'api', 'value', '42'].join('-');
    const failure = describeStartupFailure(
      new StartupError('api', new Error(`listen failed for ${own} on port 1`)),
      () => [own],
    );
    expect(failure.detail).not.toContain(own);
    expect(failure.detail).toContain('listen failed');
  });
});

describe('showStartupFailure', () => {
  const failure = { step: 'store' as const, words: 'opening the store', detail: 'locked' };

  it('the dialog offers Open log folder and Quit, Quit is the default and the cancel button', async () => {
    const h = harness(1);
    await showStartupFailure(failure, h.deps);
    const options = h.shown[0];
    expect(options?.type).toBe('error');
    expect(options?.buttons).toEqual(['Open log folder', 'Quit']);
    expect(options?.defaultId).toBe(1);
    expect(options?.cancelId).toBe(1);
    expect(options?.noLink).toBe(true);
    expect(options?.title).toBe('Orchtopus could not start');
    expect(options?.message).toBe('Orchtopus stopped while opening the store.');
    expect(options?.detail).toBe(`locked\n\nThe log is in ${LOG_FOLDER}`);
  });

  it('Open log folder opens the log folder and then exits with code 1', async () => {
    const h = harness(0);
    await showStartupFailure(failure, h.deps);
    expect(h.opened).toEqual([LOG_FOLDER]);
    expect(h.calls).toEqual(['dialog', 'open', 'exit']);
    expect(h.exits).toEqual([1]);
  });

  it('Quit exits with code 1', async () => {
    const h = harness(1);
    await showStartupFailure(failure, h.deps);
    expect(h.opened).toEqual([]);
    expect(h.exits).toEqual([1]);
  });
});
