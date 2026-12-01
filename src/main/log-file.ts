// The app's own log file: <state>\logs\main.log, one run per file. At open the last run's file
// becomes main.prev.log (an older one is replaced), so a crash on start can be read after the
// next start. Every line is redacted before it is written. Logging never breaks the app: any
// file error is swallowed.
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../shared/redact';

export interface LogFile {
  path: string;
  prevPath: string;
  log(message: string): void;
  close(): void;
}

export interface LogFileDeps {
  now: () => Date;
  /** Exact values to remove as well (the app's own tokens), read at each write. */
  secrets?: () => readonly string[];
}

const MAIN_LOG = 'main.log';
const PREV_LOG = 'main.prev.log';
const CONTINUATION_INDENT = '  ';

export function openLogFile(folder: string, deps: LogFileDeps): LogFile {
  const path = join(folder, MAIN_LOG);
  const prevPath = join(folder, PREV_LOG);
  let usable = false;
  let closed = false;

  try {
    mkdirSync(folder, { recursive: true });
    rmSync(prevPath, { force: true });
    try {
      renameSync(path, prevPath);
    } catch (error: unknown) {
      // No file from an earlier run is the normal first start.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    writeFileSync(path, '');
    usable = true;
  } catch {
    usable = false;
  }

  return {
    path,
    prevPath,
    log: (message) => {
      if (!usable || closed) return;
      try {
        const clean = redact(message, deps.secrets?.() ?? []);
        const [first = '', ...rest] = clean.split(/\r?\n/);
        const at = deps.now().toISOString();
        const lines = [`${at} ${first}`, ...rest.map((line) => `${CONTINUATION_INDENT}${line}`)];
        appendFileSync(path, `${lines.join('\n')}\n`);
      } catch {
        // A full disk or a locked file must not stop the app.
      }
    },
    close: () => {
      closed = true;
    },
  };
}
