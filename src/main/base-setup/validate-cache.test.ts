// The validate cache: a hit only for the same plugin folder content and Claude Code version,
// and no caching at all wherever the content cannot be pinned down (F1, spec 2.4).
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative as relativePath } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import deciding from './fixtures/validate-deciding.json';
import {
  createValidateCache,
  hashPluginTree,
  VALIDATE_CACHE_MAX_BYTES,
  VALIDATE_CACHE_MAX_FILES,
  type ValidateCacheDeps,
} from './validate-cache';

const OK = JSON.stringify(deciding);
const V = '2.1.332';

let temp: TempDir;
let plugin: string;

beforeEach(() => {
  temp = makeTempDir();
  plugin = join(temp.dir, 'acme-lint');
  mkdirSync(join(plugin, 'hooks', 'nested'), { recursive: true });
  writeFileSync(join(plugin, 'plugin.json'), '{"name":"acme-lint"}');
  writeFileSync(join(plugin, 'hooks', 'register.mjs'), 'export default {};');
  writeFileSync(join(plugin, 'hooks', 'nested', 'deep.mjs'), 'export const a = 1;');
});

afterEach(() => {
  temp.remove();
});

function cache(overrides: Partial<ValidateCacheDeps> = {}) {
  const calls: string[] = [];
  let output = OK;
  const validate = createValidateCache({
    run: (installPath) => {
      calls.push(installPath);
      return Promise.resolve(output);
    },
    ...overrides,
  });
  return {
    validate,
    calls,
    setOutput: (o: string) => {
      output = o;
    },
  };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** The real tree hash, counting the hashes that finished. */
function countedHash() {
  let done = 0;
  return {
    done: () => done,
    hashTree: async (root: string, limits: Parameters<typeof hashPluginTree>[1]) => {
      const hash = await hashPluginTree(root, limits);
      done += 1;
      return hash;
    },
  };
}

describe('validate cache', () => {
  it('the limits are the documented constants', () => {
    expect(VALIDATE_CACHE_MAX_FILES).toBe(2000);
    expect(VALIDATE_CACHE_MAX_BYTES).toBe(20 * 1024 * 1024);
  });

  it('a second validate of the same unchanged folder is a hit', async () => {
    const c = cache();
    expect(await c.validate(plugin, 'C:\\acme-app', V)).toBe(OK);
    expect(await c.validate(plugin, 'C:\\acme-web', V)).toBe(OK);
    expect(c.calls).toHaveLength(1);
  });

  it('a changed top-level file is a miss', async () => {
    const c = cache();
    await c.validate(plugin, 'a', V);
    writeFileSync(join(plugin, 'plugin.json'), '{"name":"acme-lint","v":2}');
    await c.validate(plugin, 'a', V);
    expect(c.calls).toHaveLength(2);
  });

  it('a changed nested file of the same size is a miss', async () => {
    const c = cache();
    await c.validate(plugin, 'a', V);
    writeFileSync(join(plugin, 'hooks', 'nested', 'deep.mjs'), 'export const b = 1;');
    await c.validate(plugin, 'a', V);
    expect(c.calls).toHaveLength(2);
  });

  it('a new file is a miss', async () => {
    const c = cache();
    await c.validate(plugin, 'a', V);
    writeFileSync(join(plugin, 'hooks', 'extra.mjs'), '');
    await c.validate(plugin, 'a', V);
    expect(c.calls).toHaveLength(2);
  });

  it('a different Claude Code version is a miss', async () => {
    const c = cache();
    await c.validate(plugin, 'a', V);
    await c.validate(plugin, 'a', '2.1.333');
    expect(c.calls).toHaveLength(2);
  });

  it('an unknown Claude Code version is never cached', async () => {
    const c = cache();
    await c.validate(plugin, 'a', null);
    await c.validate(plugin, 'a', null);
    expect(c.calls).toHaveLength(2);
  });

  it('a folder with a junction inside is never cached', async () => {
    const target = join(temp.dir, 'elsewhere');
    mkdirSync(target);
    symlinkSync(target, join(plugin, 'hooks', 'linked'), 'junction');
    expect(await hashPluginTree(plugin)).toBeNull();
    const c = cache();
    await c.validate(plugin, 'a', V);
    await c.validate(plugin, 'a', V);
    expect(c.calls).toHaveLength(2);
  });

  it('an install path that is itself a junction is never cached', async () => {
    const link = join(temp.dir, 'acme-link');
    symlinkSync(plugin, link, 'junction');
    expect(await hashPluginTree(link)).toBeNull();
  });

  it('a root reached through a junction in a parent folder is still cached', async () => {
    // Stands in for a root that realpath rewrites (8.3 short name, subst drive): only the root's
    // own path differs from its real path, nothing inside the tree is a link.
    const alias = join(temp.dir, 'alias');
    symlinkSync(temp.dir, alias, 'junction');
    const viaAlias = join(alias, 'acme-lint');
    expect(await hashPluginTree(viaAlias)).toBe(await hashPluginTree(plugin));
    const c = cache();
    await c.validate(viaAlias, 'a', V);
    await c.validate(viaAlias, 'a', V);
    expect(c.calls).toHaveLength(1);
  });

  it('a root given by its 8.3 short name (when the volume has one) is still cached', async () => {
    const short = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${plugin}") do @echo %~sI`], {
      windowsHide: true,
      // cmd.exe does not read Node's \" quoting.
      windowsVerbatimArguments: true,
      encoding: 'utf8',
    }).stdout.trim();
    // Without 8.3 names on the volume `short` equals the long path; the hit must hold either way.
    expect(await hashPluginTree(short)).toBe(await hashPluginTree(plugin));
    const c = cache();
    await c.validate(short, 'a', V);
    await c.validate(short, 'a', V);
    expect(c.calls).toHaveLength(1);
  });

  it('a relative install path is never cached', async () => {
    // The folder must sit on the drive of the working folder: across drives (CI checks out on
    // D:, temp is on C:) path.relative returns an absolute path, which is cacheable.
    const base = join(process.cwd(), 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const local = mkdtempSync(join(base, 'validate-cache-'));
    try {
      const copy = join(local, 'acme-lint');
      cpSync(plugin, copy, { recursive: true });
      const relative = relativePath(process.cwd(), copy);
      expect(isAbsolute(relative)).toBe(false);
      // The same folder by its absolute path is cached, so only the relative form is refused.
      expect(await hashPluginTree(copy)).not.toBeNull();
      const c = cache();
      await c.validate(relative, 'a', V);
      await c.validate(relative, 'a', V);
      expect(c.calls).toEqual([relative, relative]);
    } finally {
      rmSync(local, { recursive: true, force: true });
    }
  });

  it('a folder over the file cap or the byte cap is never cached', async () => {
    expect(await hashPluginTree(plugin, { maxFiles: 2, maxBytes: 1_000_000 })).toBeNull();
    expect(await hashPluginTree(plugin, { maxFiles: 10, maxBytes: 10 })).toBeNull();
    expect(await hashPluginTree(plugin, { maxFiles: 3, maxBytes: 1_000_000 })).not.toBeNull();
    const c = cache({ limits: { maxFiles: 2, maxBytes: 1_000_000 } });
    await c.validate(plugin, 'a', V);
    await c.validate(plugin, 'a', V);
    expect(c.calls).toHaveLength(2);
  });

  it('a missing folder or a hash that throws is never cached', async () => {
    expect(await hashPluginTree(join(temp.dir, 'missing'))).toBeNull();
    const c = cache({ hashTree: () => Promise.reject(new Error('EACCES')) });
    await c.validate(plugin, 'a', V);
    await c.validate(plugin, 'a', V);
    expect(c.calls).toHaveLength(2);
  });

  it('a folder that changes while validate runs is not cached', async () => {
    const calls: string[] = [];
    const validate = createValidateCache({
      run: (installPath) => {
        calls.push(installPath);
        if (calls.length === 1) writeFileSync(join(plugin, 'hooks', 'register.mjs'), 'changed');
        return Promise.resolve(OK);
      },
    });
    await validate(plugin, 'a', V);
    await validate(plugin, 'a', V);
    // The first run saw old content before and new content after: validate again.
    expect(calls).toHaveLength(2);
  });

  it('a failed or unreadable validate is not cached', async () => {
    const c = cache();
    c.setOutput('{"success":false}');
    await c.validate(plugin, 'a', V);
    await c.validate(plugin, 'a', V);
    c.setOutput('not json');
    await c.validate(plugin, 'a', V);
    expect(c.calls).toHaveLength(3);
    let fail = true;
    const calls: string[] = [];
    const validate = createValidateCache({
      run: (p) => {
        calls.push(p);
        return fail ? Promise.reject(new Error('claude plugin failed')) : Promise.resolve(OK);
      },
    });
    await expect(validate(plugin, 'a', V)).rejects.toThrow('claude plugin failed');
    fail = false;
    expect(await validate(plugin, 'a', V)).toBe(OK);
    expect(calls).toHaveLength(2);
  });

  it('two requests for the same folder at once spawn one validate', async () => {
    let release: (v: string) => void = () => undefined;
    const calls: string[] = [];
    const counted = countedHash();
    const validate = createValidateCache({
      hashTree: counted.hashTree,
      run: (p) => {
        calls.push(p);
        return new Promise<string>((resolve) => {
          release = resolve;
        });
      },
    });
    const first = validate(plugin, 'a', V);
    first.catch(() => undefined);
    // The first request leads: it runs before the second one starts.
    await expect.poll(() => calls.length).toBe(1);
    const second = validate(plugin, 'b', V);
    // The second request hashed the tree; then it joins the run in flight.
    await expect.poll(() => counted.done()).toBe(2);
    await tick();
    release(OK);
    expect(await first).toBe(OK);
    expect(await second).toBe(OK);
    expect(calls).toHaveLength(1);
  });

  it('a joined request validates on its own when the shared run failed', async () => {
    let reject: (e: Error) => void = () => undefined;
    const calls: string[] = [];
    const counted = countedHash();
    const validate = createValidateCache({
      hashTree: counted.hashTree,
      run: (p) => {
        calls.push(p);
        if (calls.length > 1) return Promise.resolve(OK);
        return new Promise<string>((_, no) => {
          reject = no;
        });
      },
    });
    const first = validate(plugin, 'a', V);
    first.catch(() => undefined);
    // The first request leads: it runs before the second one starts.
    await expect.poll(() => calls.length).toBe(1);
    const second = validate(plugin, 'b', V);
    // The second request hashed the tree; then it joins the run in flight.
    await expect.poll(() => counted.done()).toBe(2);
    await tick();
    reject(new Error('claude plugin failed'));
    await expect(first).rejects.toThrow('claude plugin failed');
    expect(await second).toBe(OK);
    expect(calls).toHaveLength(2);
  });
});
