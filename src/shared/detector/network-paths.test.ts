// Re-review N1 (spec 5.3 "Network paths"): the detector never touches a network path. A URL
// or a UNC path (`\\host\share`, `//host/share`) is checked by its name only: no realpath, no
// lstat, no read through the injected fs and no git call in such a folder. An SMB lookup of a
// remote host can stall the app's main thread for seconds and can send credentials.
import { describe, expect, it, vi } from 'vitest';

const touched = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const realpathSync = Object.assign(
    (p: string, ...rest: unknown[]) => {
      touched.push(p);
      return (real.realpathSync as (...a: unknown[]) => string)(p, ...rest);
    },
    {
      native: (p: string) => {
        touched.push(p);
        return real.realpathSync.native(p);
      },
    },
  );
  const lstatSync = (p: string, ...rest: unknown[]) => {
    touched.push(p);
    return (real.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
  };
  return { ...real, default: { ...real, realpathSync, lstatSync }, realpathSync, lstatSync };
});

/** Folders (lower case) the link walk reports as a link to a share or as unreadable (D2). */
const linkedToShare = vi.hoisted(() => new Map<string, 'network' | 'unreadable'>());
/** Every path the link walk was asked about, resolved and in lower case. */
const walked = vi.hoisted(() => [] as string[]);

vi.mock('./links', async (importOriginal) => {
  const real = await importOriginal<typeof import('./links')>();
  const { win32 } = await import('node:path');
  return {
    ...real,
    findLinkProblem: (path: string, fs?: import('./links').LinkFs) => {
      const full = win32.resolve(path).toLowerCase();
      walked.push(full);
      for (const [link, kind] of linkedToShare) {
        if (full === link || full.startsWith(`${link}\\`)) return { path: link, kind };
      }
      return real.findLinkProblem(path, fs);
    },
  };
});

const { analyze } = await import('./analyze');
const { TEST_WORKTREE, detectorDeps, gitStub, memoryFs, shellInput } =
  await import('./test-helpers/detector-deps');
const { guardNetwork } = await import('./network-guard');

/** A network path after Windows normalising; `\\?\C:\` and `\\.\C:\` are local. */
const isNetwork = (p: string): boolean => {
  const w = p.replace(/\//g, '\\');
  if (/^\\\\[?.]\\unc\\/i.test(w)) return true;
  if (/^\\\\[?.]\\/.test(w)) return false;
  return w.startsWith('\\\\');
};

async function run(command: string, tool = 'Bash') {
  touched.length = 0;
  const fs = memoryFs({});
  const git = gitStub();
  const started = performance.now();
  const result = await analyze(shellInput(command, { tool }), detectorDeps({ fs, git }));
  return {
    ms: performance.now() - started,
    verdict: result.verdict,
    network: [...touched, ...fs.reads, ...git.calls].filter((p) =>
      isNetwork(p.replace(/^\w+\(/, '')),
    ),
  };
}

describe('network paths are never touched', () => {
  it.each([
    'git clone https://github.com/acme/acme-web',
    'git ls-remote https://github.com/acme/acme-web',
    'git remote add origin ssh://git@github.com/acme/acme-web.git',
    'git clone git@github.com:acme/acme-web.git',
    'git fetch https://gitlab.com/acme/acme-web main:refs/remotes/x',
  ])('%s passes fast with no fs call on a network path', async (command) => {
    const { ms, verdict, network } = await run(command);
    expect(verdict).toEqual({ kind: 'pass' });
    expect(network).toEqual([]);
    expect(ms).toBeLessThan(200);
  });

  it('a UNC word is checked by its name only', async () => {
    const read = await run('cat //fileserver/share/notes.txt');
    expect(read.verdict).toEqual({ kind: 'pass' });
    expect(read.network).toEqual([]);
    const secret = await run('cat //fileserver/share/.ssh/id_rsa');
    expect(secret.verdict).toEqual({ kind: 'hold', ruleIds: ['secret-read'] });
    expect(secret.network).toEqual([]);
    const settings = await run(
      'Set-Content \\\\fileserver\\share\\.claude\\settings.json x',
      'PowerShell',
    );
    expect(settings.verdict).toEqual({ kind: 'hold', ruleIds: ['self-config'] });
    expect(settings.network).toEqual([]);
  });

  it('a delete on a UNC path holds without a look at the share', async () => {
    const { verdict, network } = await run(
      'Remove-Item -Recurse \\\\fileserver\\share\\dist',
      'PowerShell',
    );
    expect(verdict).toEqual({ kind: 'hold', ruleIds: ['delete-recursive'] });
    expect(network).toEqual([]);
  });

  it('D2: a cd through a worktree link to a share reads no package.json and runs no git there', async () => {
    const share = `${TEST_WORKTREE}\\share`;
    linkedToShare.set(share.toLowerCase(), 'network');
    try {
      for (const command of [
        'cd share && npm run build',
        'cd share && git push',
        'cd share && git push origin upload-fix',
      ]) {
        const fs = memoryFs({ [`${share}\\package.json`]: '{"scripts":{"build":"tsc"}}' });
        const git = gitStub();
        await analyze(shellInput(command), detectorDeps({ fs, git }));
        const behind = [...fs.reads, ...git.calls].filter((p) =>
          p
            .replace(/^\w+\(/, '')
            .toLowerCase()
            .startsWith(share.toLowerCase()),
        );
        expect(behind, command).toEqual([]);
      }
      // With a literal target only the stored push options are read there (C1).
      for (const command of ['cd share && git push', 'cd share && git push origin upload-fix']) {
        const push = await run(command);
        expect(push.verdict, command).toEqual({ kind: 'hold', ruleIds: ['unreadable-command'] });
      }
    } finally {
      linkedToShare.clear();
    }
  });

  it('D2: one guard walks each folder once, and a new guard (a new analysis) walks again', async () => {
    const share = `${TEST_WORKTREE}\\share`;
    linkedToShare.set(share.toLowerCase(), 'network');
    walked.length = 0;
    try {
      const git = gitStub();
      const guarded = guardNetwork(detectorDeps({ fs: memoryFs({}), git }));
      for (let i = 0; i < 3; i += 1) {
        expect(await guarded.git.currentBranch(share)).toBeNull();
        expect(await guarded.git.pushDefault(`${share}\\`)).toBeNull();
      }
      await expect(guarded.fs?.readFile(`${share}\\package.json`, 'utf8')).rejects.toThrow();
      await expect(guarded.fs?.readFile(`${share}\\package.json`, 'utf8')).rejects.toThrow();
      expect(git.calls).toEqual([]);
      expect(walked).toEqual([share.toLowerCase(), `${share}\\package.json`.toLowerCase()]);
      guardNetwork(detectorDeps({ fs: memoryFs({}), git }));
      const again = guardNetwork(detectorDeps({ fs: memoryFs({}), git }));
      expect(await again.git.currentBranch(share)).toBeNull();
      expect(walked).toHaveLength(3);
    } finally {
      linkedToShare.clear();
    }
  });

  it('a cd into a share reads no package.json and runs no git there', async () => {
    const npm = await run('Set-Location \\\\fileserver\\share; npm run build', 'PowerShell');
    expect(npm.network).toEqual([]);
    const push = await run('Set-Location \\\\fileserver\\share; git push', 'PowerShell');
    expect(push.network).toEqual([]);
    expect(push.verdict).toEqual({ kind: 'hold', ruleIds: ['unreadable-command'] });
  });
});
