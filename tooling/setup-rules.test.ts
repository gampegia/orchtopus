import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = join(import.meta.dirname, '..');
const read = (...p: string[]): string => readFileSync(join(repo, ...p), 'utf8');

const claudeMd = read('CLAUDE.md');
const evidence = read('docs', 'evidence', 'claude-code-setup.md');
const ciYml = read('.github', 'workflows', 'ci.yml');
const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;

const agentsDir = join(repo, '.claude', 'agents');
const agentFiles = readdirSync(agentsDir)
  .filter((f) => f.endsWith('.md'))
  .map((f) => ({ name: f.replace(/\.md$/, ''), text: readFileSync(join(agentsDir, f), 'utf8') }));

type Agent = { name: string; text: string };

// --- Parsers and checkers (pure, so a planted violation can run in memory) ---

function frontmatter(text: string): Record<string, string> {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const out: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const m = /^([\w-]+):\s*(.*)$/.exec(line);
    if (m) out[m[1] as string] = (m[2] as string).trim();
  }
  return out;
}

function section(md: string, heading: string): string {
  const start = md.indexOf(`\n## ${heading}`);
  if (start < 0) return '';
  const rest = md.slice(start + 1);
  const next = rest.indexOf('\n## ', 1);
  return next < 0 ? rest : rest.slice(0, next);
}

function tableRows(sectionText: string): string[][] {
  return sectionText
    .split(/\r?\n/)
    .filter((l) => l.startsWith('|') && !/^\|[-| ]+\|?$/.test(l))
    .map((l) =>
      l
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim()),
    )
    .slice(1); // drop the header row
}

const AGENT_ROW: Record<string, string> = {
  implementer: 'Implementation',
  'code-reviewer': 'Critical reviews',
  'security-reviewer': 'Critical reviews',
  'spec-reviewer': 'Checklist reviews',
  'ui-reviewer': 'Checklist reviews',
  'privacy-reviewer': 'Checklist reviews',
};

function checkAgentsSetModelAndEffort(agents: Agent[]): string[] {
  const errors: string[] = [];
  for (const a of agents) {
    const fm = frontmatter(a.text);
    if (!fm.model) errors.push(`${a.name}: model missing`);
    if (!fm.effort) errors.push(`${a.name}: effort missing`);
  }
  return errors;
}

function checkAgentsMatchTable(agents: Agent[], md: string): string[] {
  const rows = tableRows(section(md, 'Lead and agents'));
  const errors: string[] = [];
  for (const a of agents) {
    const label = AGENT_ROW[a.name];
    if (!label) {
      errors.push(`${a.name}: no mapping to a CLAUDE.md row`);
      continue;
    }
    // Exact label: the cell text before an optional "(`agent`, ...)" suffix.
    const row = rows.find((r) => (r[0] ?? '').replace(/\s*\(.*$/, '') === label);
    if (!row) {
      errors.push(`${a.name}: row "${label}" not found in CLAUDE.md`);
      continue;
    }
    const fm = frontmatter(a.text);
    const rowModel = (row[1] ?? '').split(/\s+/)[0]?.toLowerCase() ?? '';
    const rowEffort = (row[2] ?? '').split(/[\s;]+/)[0]?.toLowerCase() ?? '';
    if ((fm.model ?? '').toLowerCase() !== rowModel)
      errors.push(`${a.name}: model ${fm.model ?? 'none'} differs from row ${rowModel}`);
    if ((fm.effort ?? '').toLowerCase() !== rowEffort)
      errors.push(`${a.name}: effort ${fm.effort ?? 'none'} differs from row ${rowEffort}`);
  }
  return errors;
}

function citedEvIds(...texts: string[]): string[] {
  return [...new Set(texts.flatMap((t) => [...t.matchAll(/\bEV-[A-Z]+\d+\b/g)].map((m) => m[0])))];
}

function registerIds(register: string): Set<string> {
  return new Set([...register.matchAll(/^\|\s*(EV-[A-Z]+\d+)\s*\|/gm)].map((m) => m[1] as string));
}

function checkEvIds(cited: string[], register: string): string[] {
  const known = registerIds(register);
  return cited.filter((id) => !known.has(id)).map((id) => `${id}: no row in the register`);
}

function commandsFromTable(md: string): string[] {
  return tableRows(section(md, 'Commands')).flatMap((r) =>
    [...(r[1] ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1] as string),
  );
}

function scriptOf(cmd: string): string | undefined {
  if (cmd === 'npm test') return 'test';
  return /^npm run ([\w:-]+)$/.exec(cmd)?.[1];
}

function checkCommandsAreScripts(cmds: string[], pkgScripts: Record<string, string>): string[] {
  const errors: string[] = [];
  for (const c of cmds) {
    if (c === 'npm ci') continue; // npm built-in
    const s = scriptOf(c);
    if (!s || !Object.hasOwn(pkgScripts, s)) errors.push(`${c}: not an npm script`);
  }
  return errors;
}

// The final job `checks` only reads the results of the others (tooling/ci-workflow.test.ts tests
// its one command), and the process tests carry their shard as an argument.
function ciCommands(yml: string): string[] {
  const work = yml.replace(/^ {2}checks:\n(?:(?: {3,}.*)?\n)*/m, '');
  return [...work.matchAll(/^\s*(?:-\s+)?run:\s*(.*)$/gm)].map((m) =>
    (m[1] ?? '').replace(' -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}', '').trim(),
  );
}

function checkCiListed(runs: string[], tableCmds: string[]): string[] {
  const listed = new Set(tableCmds);
  return runs.filter((r) => !listed.has(r)).map((r) => `${r}: not in the commands table`);
}

// --- Tests ---

describe('every agent file sets model and effort', () => {
  it('holds for the repo', () => {
    expect(agentFiles.length).toBeGreaterThanOrEqual(6);
    expect(checkAgentsSetModelAndEffort(agentFiles)).toEqual([]);
  });
  it('reports a planted violation', () => {
    const bad = [{ name: 'acme-agent', text: '---\nname: acme-agent\nmodel: opus\n---\nbody' }];
    expect(checkAgentsSetModelAndEffort(bad)).toEqual(['acme-agent: effort missing']);
  });
});

describe('every agent file maps to a CLAUDE.md row and matches it', () => {
  const leadTable = [
    '',
    '## Lead and agents',
    '',
    '| Work | Model | Effort |',
    '|---|---|---|',
    '| Implementation (`implementer`) | Opus | medium; high for hard tasks [EV-M4] |',
    '| Critical reviews (`code-reviewer`, `security-reviewer`) | Opus | high [EV-M5] |',
    '',
  ].join('\n');
  const agent = (name: string, model: string, effort: string): Agent => ({
    name,
    text: `---\nname: ${name}\nmodel: ${model}\neffort: ${effort}\n---\n`,
  });
  it('holds for the repo', () => {
    expect(agentFiles.length, 'agent files').toBeGreaterThanOrEqual(6);
    expect(checkAgentsMatchTable(agentFiles, claudeMd)).toEqual([]);
  });
  it('reports an unmapped file', () => {
    expect(checkAgentsMatchTable([agent('acme-agent', 'opus', 'high')], leadTable)).toEqual([
      'acme-agent: no mapping to a CLAUDE.md row',
    ]);
  });
  it('reports a differing model', () => {
    expect(checkAgentsMatchTable([agent('implementer', 'sonnet', 'medium')], leadTable)).toEqual([
      'implementer: model sonnet differs from row opus',
    ]);
  });
  it('reports a differing effort', () => {
    expect(checkAgentsMatchTable([agent('code-reviewer', 'opus', 'medium')], leadTable)).toEqual([
      'code-reviewer: effort medium differs from row high',
    ]);
  });
  it('reports a missing table row', () => {
    expect(checkAgentsMatchTable([agent('ui-reviewer', 'sonnet', 'medium')], leadTable)).toEqual([
      'ui-reviewer: row "Checklist reviews" not found in CLAUDE.md',
    ]);
  });
  it('does not match a row label by prefix', () => {
    const md = leadTable.replace('| Implementation (', '| Implementation extras (');
    expect(checkAgentsMatchTable([agent('implementer', 'opus', 'medium')], md)).toEqual([
      'implementer: row "Implementation" not found in CLAUDE.md',
    ]);
  });
});

describe('every cited EV id exists in the register', () => {
  const cited = citedEvIds(claudeMd, ...agentFiles.map((a) => a.text));
  it('holds for the repo', () => {
    expect(cited.length, 'cited EV ids').toBeGreaterThanOrEqual(10);
    expect(registerIds(evidence).size, 'register ids').toBeGreaterThanOrEqual(10);
    expect(checkEvIds(cited, evidence)).toEqual([]);
  });
  it('reports a planted unknown id', () => {
    const register = '| Id | Decision |\n|---|---|\n| EV-M1 | x |\n';
    expect(checkEvIds(['EV-M1', 'EV-Z99'], register)).toEqual(['EV-Z99: no row in the register']);
  });
});

describe('every command in the commands table is an npm script', () => {
  const cmds = commandsFromTable(claudeMd);
  it('holds for the repo', () => {
    expect(tableRows(section(claudeMd, 'Commands')).length, 'table rows').toBeGreaterThanOrEqual(
      11,
    );
    expect(cmds.length, 'commands').toBeGreaterThanOrEqual(12);
    expect(checkCommandsAreScripts(cmds, scripts)).toEqual([]);
  });
  it('reads both commands of a two-command cell', () => {
    const md =
      '\n## Commands\n\n| Purpose | Command |\n|---|---|\n| X | `npm run lint` / `npm run nope` |\n';
    expect(commandsFromTable(md)).toEqual(['npm run lint', 'npm run nope']);
  });
  it('reports a planted unknown script', () => {
    const pkg = { test: 'vitest run', lint: 'eslint .' };
    expect(checkCommandsAreScripts(['npm ci', 'npm test', 'npm run nope'], pkg)).toEqual([
      'npm run nope: not an npm script',
    ]);
    expect(checkCommandsAreScripts(['npm run toString'], pkg)).toEqual([
      'npm run toString: not an npm script',
    ]);
  });
});

describe('ci.yml runs only listed npm scripts', () => {
  const runs = ciCommands(ciYml);
  it('holds for the repo', () => {
    expect(runs.length, 'ci run steps').toBeGreaterThanOrEqual(3);
    expect(checkCiListed(runs, commandsFromTable(claudeMd))).toEqual([]);
  });
  it('reports a planted unlisted script', () => {
    const yml = '      - run: npm ci\n      - run: npm run secret-step\n';
    expect(checkCiListed(ciCommands(yml), ['npm ci', 'npm run check'])).toEqual([
      'npm run secret-step: not in the commands table',
    ]);
  });
});
