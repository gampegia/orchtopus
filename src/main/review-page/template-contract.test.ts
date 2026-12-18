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
import {
  contentValues,
  outsideContract,
  PLANTED_VIOLATIONS,
  STYLES_BANNED,
} from './testing/contract-scan';

const BLOCKS = resolve(import.meta.dirname, '..', '..', '..', 'building-blocks');
const SPEC_DIR = join(BLOCKS, 'review-page', 'spec', '0.1.0');
const FIXTURES = join(import.meta.dirname, 'fixtures', 'spec');

// contract.json of spec 0.1.0 as task D1's brief states it.
const SPEC_CONTRACT = {
  version: '0.1.0',
  doc: 'spec',
  elements: [
    'section',
    'h1',
    'h2',
    'h3',
    'p',
    'ul',
    'ol',
    'li',
    'details',
    'summary',
    'pre',
    'code',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'span',
    'div',
    'strong',
    'em',
  ],
  classes: [
    'part',
    'lead',
    'muted',
    'mono',
    'none',
    'needs-label',
    'info-label',
    'need',
    'need-title',
    'need-why',
    'need-default',
    'done-list',
    'flow',
    'flow-step',
    'flow-note',
    'approach-list',
    'approach',
    'chosen',
    'rejected',
    'checks',
    'info-item',
    'info-why',
    'source-line',
  ],
  data: {
    'data-review-section': 'summary|needs|done-when|flow|approach|info|source',
    'data-count': '0|[1-9][0-9]{0,3}',
    'data-review-part': '[^\\u0000-\\u001f\\u007f]{1,300}',
    'data-source-heading': '[^\\u0000-\\u001f\\u007f]{1,300}',
    'data-need': '[A-Za-z0-9][A-Za-z0-9.-]{0,15}',
  },
  sections: [
    { id: 'summary', heading: 'Summary' },
    { id: 'needs', heading: 'Calls you can correct' },
    { id: 'done-when', heading: 'Done when' },
    { id: 'flow', heading: 'Flow' },
    { id: 'approach', heading: 'Approach' },
    { id: 'info', heading: 'Info' },
    { id: 'source', heading: 'Source' },
  ],
};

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

  it('spec 0.1.0 contract.json is exactly the allow-list of its brief', () => {
    // The contract is the allow-list for untrusted pages: an extra element, class or a loosened
    // pattern must turn this red.
    const raw: unknown = JSON.parse(readFileSync(join(SPEC_DIR, 'contract.json'), 'utf8'));
    expect(raw).toStrictEqual(SPEC_CONTRACT);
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

  it('refuses a version outside x.y.z even when a folder of that name holds a matching contract', () => {
    // Twin of the version guard: without it, join() would resolve spec/../0.1.0 to this folder.
    const temp = makeTempDir();
    temps.push(temp);
    const planted = join(temp.dir, 'review-page', '0.1.0');
    cpSync(SPEC_DIR, planted, { recursive: true });
    const contract = JSON.parse(readFileSync(join(planted, 'contract.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    contract['version'] = '../0.1.0';
    writeFileSync(join(planted, 'contract.json'), JSON.stringify(contract));
    expect(loadTemplateContract(temp.dir, 'spec', '../0.1.0')).toBeNull();
  });

  it('gives null for a doc that is neither spec nor plan at run time', () => {
    const doc = 'short' as unknown as 'spec';
    const dir = copyWith((contract) => {
      contract['doc'] = 'short';
    });
    expect(loadTemplateContract(dir, doc, '0.1.0')).toBeNull();
    expect(loadTemplateContract(BLOCKS, '../spec' as unknown as 'spec', '0.1.0')).toBeNull();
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
    [
      'a pattern that only compiles inside the wrapper',
      (c) => void (c['data'] = { ...(c['data'] as object), 'data-count': 'a)|(?:.*' }),
    ],
    ['empty sections', (c) => void (c['sections'] = [])],
    [
      'a duplicate section id',
      (c) =>
        void (c['sections'] = [
          { id: 'summary', heading: 'Summary' },
          { id: 'summary', heading: 'Summary again' },
        ]),
    ],
    ['empty elements', (c) => void (c['elements'] = [])],
    ['a duplicate element', (c) => void (c['elements'] = ['section', 'h2', 'section'])],
    ['empty classes', (c) => void (c['classes'] = [])],
    ['a duplicate class', (c) => void (c['classes'] = ['lead', 'muted', 'lead'])],
    ['a class token with whitespace', (c) => void (c['classes'] = ['lead', 'need why'])],
    [
      'a section id that data-review-section does not match',
      (c) =>
        void (c['sections'] = [
          ...(c['sections'] as object[]),
          { id: 'rollout', heading: 'Rollout' },
        ]),
    ],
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
    expect(css).not.toMatch(STYLES_BANNED);
    const contents = contentValues(css);
    expect(contents.length).toBeGreaterThan(0);
    // The empty string in either quote form: prettier writes it as '' (singleQuote in .prettierrc).
    expect(contents.every((value) => value === '""' || value === "''")).toBe(true);
  });

  it('the template uses only its contract', () => {
    const html = readFileSync(join(SPEC_DIR, 'template.html'), 'utf8');
    expect(outsideContract(html, specContract())).toEqual([]);
  });

  it('the scan reports every planted violation', () => {
    const contract = specContract();
    for (const [html, report] of PLANTED_VIOLATIONS) {
      expect({ html, found: outsideContract(html, contract) }).toEqual({
        html,
        found: expect.arrayContaining([report]) as unknown,
      });
    }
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
