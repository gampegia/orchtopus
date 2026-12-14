// The registry of every spawn and git call (spec 5.6): the table names each call site,
// ESLint keeps node:child_process and node-pty inside their one module.
import { ESLint } from 'eslint';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SPAWN_TABLE, type SpawnId } from './spawn';

const root = join(import.meta.dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(name) && !name.endsWith('.test.ts') && !name.endsWith('.test.tsx')) {
      out.push(relative(root, full).replaceAll('\\', '/'));
    }
  }
  return out;
}

const sources = sourceFiles(join(root, 'src')).filter((f) => !f.includes('/test-helpers/'));
const read = (file: string): string => readFileSync(join(root, file), 'utf8');

// A static import, a dynamic `import('...')` or a `require('...')` of the module. ESLint's
// no-restricted-imports sees only the static form, so this scan covers the other two.
const CHILD_PROCESS_IMPORT = /(?:from|import\(|require\()\s*['"](?:node:)?child_process['"]/;
const NODE_PTY_IMPORT = /(?:from|import\(|require\()\s*['"]node-pty['"]/;

describe('spawn table', () => {
  it('the table names every call site', () => {
    const found = new Set<string>();
    for (const file of sources) {
      for (const m of read(file).matchAll(/\bspawnFile\(\s*'([a-z-]+)'/g)) found.add(m[1] ?? '');
    }
    const external = Object.entries(SPAWN_TABLE)
      .filter(([, entry]) => entry.internal !== true)
      .map(([id]) => id)
      .sort();
    expect([...found].sort()).toEqual(['claude', 'git', 'icacls', 'reg', 'where-code', 'whoami']);
    expect(external).toEqual(['claude', 'git', 'icacls', 'reg', 'where-code', 'whoami']);
    expect(SPAWN_TABLE.taskkill.internal).toBe(true);
  });

  it('each entry names the file it is called from, and that file calls it', () => {
    for (const [id, entry] of Object.entries(SPAWN_TABLE)) {
      expect(existsSync(join(root, entry.calledFrom)), `${id}: ${entry.calledFrom}`).toBe(true);
      if (entry.internal === true) continue;
      expect(read(entry.calledFrom), id).toMatch(new RegExp(`spawnFile\\(\\s*'${id}'`));
    }
  });

  it('each entry states executable, env builder and cwd rule', () => {
    const expected: Record<SpawnId, { executable: RegExp; envBuilder: string; cwd: RegExp }> = {
      git: {
        executable: /absolute git\.exe.*resolved once/i,
        envBuilder: 'gitEnv',
        cwd: /repository or worktree folder/i,
      },
      claude: {
        executable: /claude\.exe/i,
        envBuilder: 'claudeEnv',
        cwd: /worktree or the home folder/i,
      },
      'where-code': {
        executable: /where\.exe.*absolute system path/i,
        envBuilder: 'cleanEnv',
        cwd: /home/i,
      },
      icacls: {
        executable: /icacls\.exe.*absolute system path/i,
        envBuilder: 'cleanEnv',
        cwd: /system folder/i,
      },
      whoami: {
        executable: /whoami\.exe.*absolute system path/i,
        envBuilder: 'cleanEnv',
        cwd: /system folder/i,
      },
      reg: {
        executable: /reg\.exe.*absolute system path/i,
        envBuilder: 'cleanEnv',
        cwd: /system folder/i,
      },
      taskkill: {
        executable: /%SystemRoot%\\System32\\taskkill\.exe/,
        envBuilder: 'cleanEnv',
        cwd: /system folder/i,
      },
    };
    expect(Object.keys(SPAWN_TABLE).sort()).toEqual(Object.keys(expected).sort());
    for (const [id, want] of Object.entries(expected)) {
      const entry = SPAWN_TABLE[id as SpawnId];
      expect(entry.executable, id).toMatch(want.executable);
      expect(entry.envBuilder, id).toBe(want.envBuilder);
      expect(entry.cwd, id).toMatch(want.cwd);
    }
  });

  it('node:child_process is imported only by spawn.ts', () => {
    const importing = sources.filter((f) => CHILD_PROCESS_IMPORT.test(read(f)));
    expect(importing).toEqual(['src/main/process/spawn.ts']);
  });

  it('the scan sees static, dynamic and require forms (planted twin)', () => {
    for (const code of [
      "import { spawn } from 'node:child_process';",
      "export { spawn } from 'child_process';",
      "const cp = await import('node:child_process');",
      "const cp = require('child_process');",
    ]) {
      expect(CHILD_PROCESS_IMPORT.test(code), code).toBe(true);
    }
    for (const code of [
      "const pty = await import('node-pty');",
      "const pty = require('node-pty');",
      "import pty from 'node-pty';",
    ]) {
      expect(NODE_PTY_IMPORT.test(code), code).toBe(true);
    }
    expect(CHILD_PROCESS_IMPORT.test("import { join } from 'node:path';")).toBe(false);
    expect(CHILD_PROCESS_IMPORT.test('// child_process is not imported here')).toBe(false);
  });

  it('node-pty is imported only by attach-terminal.ts', () => {
    const importing = sources.filter((f) => NODE_PTY_IMPORT.test(read(f)));
    expect(importing).toEqual(['src/main/adapter/attach-terminal.ts']);
  });
});

describe('lint rule', () => {
  // Only the rule under test runs, on a plain parse: no-restricted-imports needs no type
  // information, and a typed parse of three tsconfig projects made the first call flaky in CI.
  const eslint = new ESLint({
    cwd: root,
    ruleFilter: ({ ruleId }) => ruleId === 'no-restricted-imports',
    overrideConfig: { languageOptions: { parserOptions: { project: null } } },
  });
  const exeOnPath = read('src/main/exe-on-path.ts');
  const lines = (text: string, importLine: string): string => `${importLine}\n${text}`;

  /** The no-restricted-imports messages ESLint reports for this text at this path. */
  async function restricted(text: string, filePath: string): Promise<string[]> {
    const [result] = await eslint.lintText(text, { filePath: join(root, filePath) });
    const messages = result?.messages ?? [];
    // A parse error has no ruleId and would otherwise read as "no report".
    expect(messages.filter((m) => m.fatal === true).map((m) => m.message)).toEqual([]);
    return messages.filter((m) => m.ruleId === 'no-restricted-imports').map((m) => m.message);
  }

  it('ESLint reports no-restricted-imports for node:child_process outside spawn.ts', async () => {
    const text = lines(exeOnPath, "import { spawn } from 'node:child_process';");
    const messages = await restricted(text, 'src/main/exe-on-path.ts');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('use spawnFile from src/main/process/spawn.ts');
    const bare = lines(exeOnPath, "import { spawn } from 'child_process';");
    expect(await restricted(bare, 'src/main/exe-on-path.ts')).toHaveLength(1);
  }, 60_000);

  it('the same line passes in spawn.ts, in tests and in test helpers, and rejects in former legacy files', async () => {
    const text = lines(exeOnPath, "import { spawn } from 'node:child_process';");
    for (const file of [
      'src/main/process/spawn.ts',
      'src/main/test-helpers/temp-repo.ts',
      'src/main/exe-on-path.test.ts',
    ]) {
      expect(await restricted(text, file), file).toEqual([]);
    }
    for (const file of [
      'src/main/api/token-file.ts',
      'src/main/api/acl.ts',
      'src/main/notify/registration.ts',
    ]) {
      expect(await restricted(text, file), file).toHaveLength(1);
    }
  }, 60_000);

  it('ESLint reports no-restricted-imports for node-pty outside attach-terminal.ts', async () => {
    const text = lines(exeOnPath, "import { spawn } from 'node-pty';");
    const messages = await restricted(text, 'src/main/exe-on-path.ts');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('src/main/adapter/attach-terminal.ts');
    expect(await restricted(text, 'src/main/adapter/attach-terminal.ts')).toEqual([]);
    expect(await restricted(text, 'src/main/process/spawn.ts')).toHaveLength(1);
  }, 60_000);

  it('attach-terminal.ts may not import node:child_process', async () => {
    const text = lines(exeOnPath, "import { spawn } from 'node:child_process';");
    expect(await restricted(text, 'src/main/adapter/attach-terminal.ts')).toHaveLength(1);
  }, 60_000);
});
