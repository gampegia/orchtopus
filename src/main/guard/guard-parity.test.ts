// The guard is built from the same shared modules as the helper and the app (plan Task 12,
// step 4): for every corpus command its park record carries the input hash of hashToolInput and
// the text of redact, and passes parseParkRecord. The corpus is the shell cases of the detector
// corpus (Task 8) plus non-ASCII and edit-tool cases.
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGuard } from '../../../scripts/build-guard.mjs';
import { FakeApp, fakeClock } from '../../hook-helper/testing/fake-app';
import { hashToolInput } from '../../shared/hash';
import { capParkCommand, PARK_REASON, parseParkRecord } from '../../shared/park-record';
import { detectPrCommand } from '../../guard-mod/pr-lexer';
import { CORPUS_FILES, type CorpusCase } from '../../shared/detector/corpus-schema';
import { createParserHost } from '../../shared/detector/parser-host';
import { detectPrCommand as helperPrCommand } from '../../shared/pr-block';
import { redact } from '../../shared/redact';
import { STATE_LAYOUT, stateJoin } from '../../shared/state-layout';
import { makeTempDir, type TempDir } from '../store/testing';
import { loadGuard, ModsRuntime } from './testing/mods-runtime-stub';

const SESSION = 'acme-app-s1';
const CORPUS_DIR = resolve(import.meta.dirname, '../../shared/detector/corpus');

interface Case {
  tool: string;
  input: Record<string, unknown>;
}

const EXTRA: Case[] = [
  { tool: 'Bash', input: { command: 'rm -rf "./Berichte/Übersicht – März"' } },
  { tool: 'PowerShell', input: { command: "Remove-Item -Recurse 'C:\\work\\acme-app\\日本語'" } },
  { tool: 'Bash', input: { command: 'curl https://user:hunter2@example.com/report-export' } },
  {
    tool: 'Edit',
    input: {
      file_path: 'C:\\work\\acme-app\\.claude\\settings.json',
      old_string: '{"a":"ä"}',
      new_string: '{"a":"\\u00e4","b":[1,2]}',
      replace_all: false,
    },
  },
  {
    tool: 'Write',
    input: { file_path: 'C:\\work\\i18n-de\\de.json', content: '{"gruß":"Grüße"}\n' },
  },
];

let temp: TempDir;
let bundle: string;
let cases: Case[];

beforeAll(async () => {
  temp = makeTempDir();
  bundle = await buildGuard(join(temp.dir, 'guard'));
  const corpus = CORPUS_FILES.flatMap(
    (name) => JSON.parse(readFileSync(join(CORPUS_DIR, `${name}.json`), 'utf8')) as CorpusCase[],
  ).filter((c) => c.tool === 'Bash' || c.tool === 'PowerShell');
  const shell: Case[] = [];
  for (const c of corpus) {
    // A PR command is denied before any park record; the PR block has its own tests.
    if ((await detectPrCommand(c.cmd)) === null) {
      shell.push({ tool: c.tool, input: { command: c.cmd } });
    }
  }
  cases = [...shell, ...EXTRA];
}, 120_000);

afterAll(() => {
  temp.remove();
});

describe('guard parity with the shared modules', () => {
  it('the lexer blocks every literal C1 form the helper blocks', async () => {
    const parsers = createParserHost({
      powershellWasm: join(
        resolve(import.meta.dirname, '../../..'),
        'node_modules',
        'tree-sitter-powershell',
        'tree-sitter-powershell.wasm',
      ),
    });
    const c1 = (
      JSON.parse(readFileSync(join(CORPUS_DIR, 'pr-block.json'), 'utf8')) as CorpusCase[]
    ).filter(
      (c) =>
        c.source === 'm3-wave1' &&
        c.expect.verdict === 'hard-block' &&
        (c.tool === 'Bash' || c.tool === 'PowerShell'),
    );
    expect(c1.length).toBeGreaterThan(50);
    const missed: string[] = [];
    for (const c of c1) {
      const helper = await helperPrCommand(c.cmd, c.tool as 'Bash' | 'PowerShell', parsers);
      const blocked = helper !== null && helper.kind !== 'unreadable' && helper.kind !== 'too-deep';
      if (!blocked) missed.push(`${c.id}: the helper's PR check gives ${String(helper?.kind)}`);
      else if ((await detectPrCommand(c.cmd)) === null) missed.push(`${c.id}: the lexer passes it`);
    }
    expect(missed).toEqual([]);
  });

  it('park records carry hashToolInput, redact and pass parseParkRecord', async () => {
    const stateRoot = join(temp.dir, 'state');
    const clock = fakeClock();
    const app = new FakeApp({ stateRoot, sessionId: SESSION, clock });
    app.writeFiles();
    app.down = true;
    const rt = new ModsRuntime({
      app,
      clock,
      stateRoot,
      sessionId: SESSION,
      verdictFor: () => ({ kind: 'hold', ruleIds: ['parity'] }),
    }).use([await loadGuard(bundle)]);
    const parkedDir = stateJoin(stateRoot, STATE_LAYOUT.parkedDir);
    expect(cases.length).toBeGreaterThan(100);
    const mismatches: string[] = [];
    for (const [index, c] of cases.entries()) {
      rmSync(parkedDir, { recursive: true, force: true });
      const out = await rt.dispatch('tool.call', {
        tool: c.tool,
        tool_use_id: `toolu_${String(index)}`,
        ...c.input,
      });
      expect(out).toEqual({ deny: PARK_REASON });
      const [name] = readdirSync(parkedDir);
      const record = parseParkRecord(JSON.parse(readFileSync(join(parkedDir, name ?? ''), 'utf8')));
      const command = c.input['command'];
      const shown =
        typeof command === 'string' ? command : `${c.tool} ${String(c.input['file_path'])}`;
      if (record === null) mismatches.push(`unreadable record for ${shown}`);
      else if (record.inputHash !== hashToolInput(c.tool, c.input)) {
        mismatches.push(`inputHash for ${shown}`);
      } else if (record.commandRedacted !== capParkCommand(redact(shown))) {
        mismatches.push(`commandRedacted for ${shown}`);
      }
    }
    expect(mismatches).toEqual([]);
  }, 60_000);
});
