// Throwaway spike: read-only blast-radius summaries for the hold card, computed with Node `fs`
// and `git` only. Never runs project tools, never fetches, never writes. Not product code.
import { execFile } from 'node:child_process';
import { opendir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** git with options that keep it from running repository-configured programs where it can. */
const SAFE_GIT = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '--no-optional-locks',
];

function git(cwd, args, timeoutMs = 1500) {
  return new Promise((res) => {
    execFile(
      'git',
      [...SAFE_GIT, ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        res(
          err
            ? { ok: false, error: err.killed ? 'timeout' : String(err.message).split('\n')[0] }
            : { ok: true, out: stdout },
        );
      },
    );
  });
}

/** Counts files and bytes under `path`, stopping at a deadline or an entry limit. */
export async function measureTree(
  path,
  { deadline = Date.now() + 1500, maxEntries = 200000 } = {},
) {
  let files = 0;
  let bytes = 0;
  let complete = true;
  const sample = [];
  const stack = [path];
  try {
    const s = await stat(path);
    if (!s.isDirectory()) return { files: 1, bytes: s.size, complete: true, sample: [path] };
  } catch {
    return { files: 0, bytes: 0, complete: true, missing: true, sample: [] };
  }
  while (stack.length > 0) {
    if (Date.now() > deadline || files >= maxEntries) {
      complete = false;
      break;
    }
    const dir = stack.pop();
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      continue;
    }
    for await (const entry of handle) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        files++;
        continue;
      } // rm removes the link, not its target
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      files++;
      if (sample.length < 10) sample.push(full);
      try {
        bytes += (await stat(full)).size;
      } catch {
        /* gone or locked */
      }
    }
  }
  return { files, bytes, complete, sample };
}

export async function resetHard(cwd, target = 'HEAD') {
  const status = await git(cwd, ['status', '--porcelain=v1', '--untracked-files=no']);
  const shortstat = await git(cwd, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--shortstat',
    'HEAD',
  ]);
  const dropped =
    target === 'HEAD'
      ? { ok: true, out: '0' }
      : await git(cwd, ['rev-list', '--count', `${target}..HEAD`]);
  return {
    dirtyFiles: status.ok ? status.out.split('\n').filter(Boolean).length : null,
    lines: shortstat.ok ? shortstat.out.trim() : null,
    commitsLeftBehind: dropped.ok ? Number(dropped.out.trim()) : null,
  };
}

export async function clean(cwd, userFlags) {
  // `git clean -n` with the user's own flags lists exactly what would go; it is read-only.
  // Keep what selects files (-d, -x, -X, --exclude, paths); drop -f, -i and -q.
  const args = [];
  for (const f of userFlags) {
    if (/^-[a-zA-Z]+$/.test(f))
      args.push(...[...f.slice(1)].filter((c) => 'dxX'.includes(c)).map((c) => `-${c}`));
    else if (f.startsWith('--exclude') || !f.startsWith('-') || f === '--') args.push(f);
  }
  const r = await git(cwd, ['clean', '-n', ...args]);
  if (!r.ok) return { error: r.error };
  const paths = r.out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.replace(/^Would remove /, ''));
  let files = 0;
  let bytes = 0;
  for (const p of paths) {
    const m = await measureTree(resolve(cwd, p));
    files += m.files;
    bytes += m.bytes;
  }
  return { entries: paths.length, files, bytes, sample: paths.slice(0, 10) };
}

export async function forcePush(cwd, remote, branch, local = 'HEAD') {
  const ref = `refs/remotes/${remote}/${branch}`;
  const exists = await git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
  if (!exists.ok) return { known: false, reason: `no copy of ${remote}/${branch} from a fetch` };
  const lost = await git(cwd, ['rev-list', '--count', `${local}..${ref}`]);
  const list = await git(cwd, ['log', '--format=%h %an %s', '-n', '5', `${local}..${ref}`]);
  const common = await git(cwd, ['rev-parse', '--git-common-dir']);
  let fetchedAt = null;
  if (common.ok) {
    try {
      fetchedAt = (await stat(resolve(cwd, common.out.trim(), 'FETCH_HEAD'))).mtime.toISOString();
    } catch {
      /* never fetched */
    }
  }
  return {
    known: true,
    commitsRemovedFromServer: lost.ok ? Number(lost.out.trim()) : null,
    sample: list.ok ? list.out.trim().split('\n').filter(Boolean) : [],
    asOfLastFetch: fetchedAt,
  };
}
