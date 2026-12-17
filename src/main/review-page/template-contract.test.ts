// The spec template 0.1.0 and its contract (V1, V2, V3 of the gate loop spec). The page a session
// writes is untrusted; this file checks our own side: the contract loads strictly, the template and
// the fixture pages use nothing outside it, and the styles draw no control or approval state.
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir, type TempDir } from '../store/testing';
import {
  loadTemplateContract,
  PAGE_ELEMENTS,
  PREAMBLE,
  type TemplateContract,
} from './template-contract';

const BLOCKS = resolve(import.meta.dirname, '..', '..', '..', 'building-blocks');
const SPEC_DIR = join(BLOCKS, 'review-page', 'spec', '0.1.0');
const FIXTURES = join(import.meta.dirname, 'fixtures', 'spec');
const HEAD_ELEMENTS = new Set(['html', 'head', 'body', 'meta', 'title']);
const PLAIN_ATTRIBUTES = new Set(['class', 'lang', 'open', 'name', 'content', 'charset']);

const temps: TempDir[] = [];
afterEach(() => {
  for (const temp of temps.splice(0)) temp.remove();
});

/** A copy of spec/0.1.0 in a temp folder, with its contract.json changed by `edit`. */
function copyWith(edit: (contract: Record<string, unknown>) => void): string {
  const temp = makeTempDir();
  temps.push(temp);
  const target = join(temp.dir, 'review-page', 'spec', '0.1.0');
  cpSync(SPEC_DIR, target, { recursive: true });
  const file = join(target, 'contract.json');
  const contract = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  edit(contract);
  writeFileSync(file, JSON.stringify(contract));
  return temp.dir;
}

function specContract(): TemplateContract {
  const contract = loadTemplateContract(BLOCKS, 'spec', '0.1.0');
  if (contract === null) throw new Error('spec 0.1.0 does not load');
  return contract;
}

/** Everything in `html` that is not in the contract; a regex scan, enough for our own files. */
function outsideContract(html: string, contract: TemplateContract): string[] {
  const found: string[] = [];
  for (const [, tag] of html.matchAll(/<([a-z][a-z0-9]*)/g)) {
    if (tag !== undefined && !contract.elements.has(tag) && !HEAD_ELEMENTS.has(tag)) {
      found.push(`element ${tag}`);
    }
  }
  for (const [, attributes] of html.matchAll(/<[a-z][a-z0-9]*([^>]*)>/g)) {
    for (const [, name, value] of (attributes ?? '').matchAll(/([^\s=/]+)(?:="([^"]*)")?/g)) {
      if (name === undefined) continue;
      if (name.startsWith('data-')) {
        const pattern = contract.data[name];
        if (pattern === undefined) found.push(`data name ${name}`);
        else if (!pattern.test(value ?? '')) found.push(`${name}="${value ?? ''}"`);
      } else if (!PLAIN_ATTRIBUTES.has(name)) {
        found.push(`attribute ${name}`);
      }
      if (name === 'class') {
        for (const token of (value ?? '').split(/\s+/).filter(Boolean)) {
          if (!contract.classes.has(token)) found.push(`class ${token}`);
        }
      }
    }
  }
  return found;
}

describe('loadTemplateContract', () => {
  it('loads spec 0.1.0', () => {
    const c = loadTemplateContract(BLOCKS, 'spec', '0.1.0');
    expect(c?.version).toBe('0.1.0');
    expect(c?.doc).toBe('spec');
    expect(c?.sections.map((s) => s.id)).toEqual([
      'summary',
      'needs',
      'done-when',
      'flow',
      'approach',
      'info',
      'source',
    ]);
    expect(c?.css).toBe(readFileSync(join(BLOCKS, 'review-page/spec/0.1.0/styles.css'), 'utf8'));
    expect(c?.data['data-count']?.test('12')).toBe(true);
    expect(c?.data['data-count']?.test('012')).toBe(false);
    expect(c?.data['data-count']?.test('1\n')).toBe(false);
  });

  it('keeps every contract element inside PAGE_ELEMENTS and names the preamble', () => {
    expect([...specContract().elements].every((element) => PAGE_ELEMENTS.has(element))).toBe(true);
    expect(PREAMBLE).toBe('(preamble)');
  });

  it('gives null for an unknown version, a version outside x.y.z and a doc that does not match', () => {
    expect(loadTemplateContract(BLOCKS, 'spec', '9.9.9')).toBeNull();
    expect(loadTemplateContract(BLOCKS, 'spec', '../0.1.0')).toBeNull();
    expect(loadTemplateContract(BLOCKS, 'spec', '0.1')).toBeNull();
    const dir = copyWith((contract) => {
      contract['doc'] = 'plan';
    });
    expect(loadTemplateContract(dir, 'spec', '0.1.0')).toBeNull();
  });

  it('loads an unchanged temp copy, so the refusals below come from their one defect', () => {
    expect(
      loadTemplateContract(
        copyWith(() => undefined),
        'spec',
        '0.1.0',
      )?.version,
    ).toBe('0.1.0');
  });

  it.each<[string, (contract: Record<string, unknown>) => void]>([
    ['an unknown key', (c) => void (c['extra'] = true)],
    ['an element outside PAGE_ELEMENTS', (c) => void (c['elements'] = ['section', 'script'])],
    ['a class starting with orchtopus-', (c) => void (c['classes'] = ['lead', 'orchtopus-note'])],
    [
      'a data name outside ^data-[a-z][a-z0-9-]{0,40}$',
      (c) => void (c['data'] = { 'data-Count': '0' }),
    ],
    ['a version that differs from its folder', (c) => void (c['version'] = '0.2.0')],
    ['a pattern that does not compile', (c) => void (c['data'] = { 'data-count': '(' })],
  ])(
    'refuses a contract with an unknown key, an element outside PAGE_ELEMENTS, a class starting with orchtopus-, a data name outside ^data-[a-z][a-z0-9-]{0,40}$, a version that differs from its folder, or a pattern that does not compile: %s',
    (_defect, edit) => {
      expect(loadTemplateContract(copyWith(edit), 'spec', '0.1.0')).toBeNull();
    },
  );
});

describe('spec template 0.1.0', () => {
  it('styles.css is tokens only and draws no control or approval', () => {
    const css = readFileSync(join(SPEC_DIR, 'styles.css'), 'utf8');
    expect(css).not.toMatch(
      /url\(|@import|@font-face|expression\(|#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|position:\s*(fixed|sticky)|--signal-done|\bbutton\b|\.btn\b|\binput\b/,
    );
    const contents = [...css.matchAll(/(?<![\w-])content:\s*([^;}]*)/g)].map(([, value]) =>
      value?.trim(),
    );
    expect(contents.length).toBeGreaterThan(0);
    // The empty string in either quote form: prettier writes it as '' (singleQuote in .prettierrc).
    expect(contents.every((value) => value === '""' || value === "''")).toBe(true);
  });

  it('the template uses only its contract', () => {
    const html = readFileSync(join(SPEC_DIR, 'template.html'), 'utf8');
    expect(outsideContract(html, specContract())).toEqual([]);
  });

  it('each fixture page uses only the contract', () => {
    const pages = readdirSync(FIXTURES).filter(
      (name) => name.endsWith('.html') && !name.includes('--bad-'),
    );
    expect(pages.length).toBeGreaterThan(0);
    const contract = specContract();
    for (const page of pages) {
      const html = readFileSync(join(FIXTURES, page), 'utf8');
      expect({ page, outside: outsideContract(html, contract) }).toEqual({ page, outside: [] });
    }
  });

  it('the README asks for a name on every nested heading', () => {
    const readme = readFileSync(join(BLOCKS, 'review-page', 'README.md'), 'utf8');
    expect(readme).toContain('a heading inside a quote or a list item included');
  });
});
