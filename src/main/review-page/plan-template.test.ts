// The plan template 0.1.0 (V1, V2, V3 of the gate loop spec). As for the spec template, this file
// checks our own side: the contract loads, the template and the fixture pages use nothing outside
// it, the styles draw no control or approval state, and wave1.md is the repository's wave 1 plan.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTemplateContract, type TemplateContract } from './template-contract';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const BLOCKS = join(ROOT, 'building-blocks');
const PLAN_DIR = join(BLOCKS, 'review-page', 'plan', '0.1.0');
const FIXTURES = join(import.meta.dirname, 'fixtures', 'plan');
const HEAD_ELEMENTS = new Set(['html', 'head', 'body', 'meta', 'title']);
const PLAIN_ATTRIBUTES = new Set(['class', 'lang', 'open', 'name', 'content', 'charset']);

function planContract(): TemplateContract {
  const contract = loadTemplateContract(BLOCKS, 'plan', '0.1.0');
  if (contract === null) throw new Error('plan 0.1.0 does not load');
  return contract;
}

/**
 * Everything in `html` that is not in the contract; a regex scan, enough for our own files.
 * The scan of template-contract.test.ts, which keeps its copy private, plus single-quoted values.
 */
function outsideContract(html: string, contract: TemplateContract): string[] {
  const found: string[] = [];
  for (const [, tag] of html.matchAll(/<([a-z][a-z0-9]*)/g)) {
    if (tag !== undefined && !contract.elements.has(tag) && !HEAD_ELEMENTS.has(tag)) {
      found.push(`element ${tag}`);
    }
  }
  for (const [, attributes] of html.matchAll(/<[a-z][a-z0-9]*([^>]*)>/g)) {
    // Prettier writes a value that holds a double quote in single quotes, so both forms are read.
    for (const [, name, double, single] of (attributes ?? '').matchAll(
      /([^\s=/]+)(?:="([^"]*)"|='([^']*)')?/g,
    )) {
      const value = double ?? single;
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

describe('loadTemplateContract for plans', () => {
  it('loads plan 0.1.0', () => {
    const c = loadTemplateContract(BLOCKS, 'plan', '0.1.0');
    expect(c?.version).toBe('0.1.0');
    expect(c?.doc).toBe('plan');
    expect(c?.sections.map((s) => s.id)).toEqual([
      'summary',
      'needs',
      'risks',
      'flow',
      'tasks',
      'info',
      'source',
    ]);
    expect(c?.css).toBe(readFileSync(join(PLAN_DIR, 'styles.css'), 'utf8'));
    expect(c?.data['data-step-source']?.test('')).toBe(true);
    expect(c?.data['data-step-source']?.test('x')).toBe(false);
    expect(c?.data['data-after']?.test('')).toBe(true);
    expect(c?.data['data-after']?.test('1.1 W')).toBe(true);
    expect(c?.data['data-after']?.test('1.1  W')).toBe(false);
  });
});

describe('plan template 0.1.0', () => {
  it('styles.css is tokens only and draws no control or approval', () => {
    const css = readFileSync(join(PLAN_DIR, 'styles.css'), 'utf8');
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
    const html = readFileSync(join(PLAN_DIR, 'template.html'), 'utf8');
    expect(outsideContract(html, planContract())).toEqual([]);
  });

  it('the scan finds a planted violation of each kind', () => {
    const planted =
      '<section data-review-section="tasks"><script></script><div class="node btn" style="x"' +
      ' data-steps="03" data-href="x" data-task=\'1 "2"\'></div></section>';
    expect(outsideContract(planted, planContract())).toEqual([
      'element script',
      'class btn',
      'attribute style',
      'data-steps="03"',
      'data name data-href',
      'data-task="1 "2""',
    ]);
  });

  it('each plan fixture page uses only the contract', () => {
    const pages = readdirSync(FIXTURES).filter(
      (name) => name.endsWith('.html') && !name.includes('--bad-'),
    );
    expect(pages.length).toBeGreaterThan(0);
    const contract = planContract();
    for (const page of pages) {
      const html = readFileSync(join(FIXTURES, page), 'utf8');
      expect({ page, outside: outsideContract(html, contract) }).toEqual({ page, outside: [] });
    }
  });

  it('wave1.md equals docs/plans/2026-12-14-m3-wave1-needs-you-fixes.md byte for byte', () => {
    const copy = readFileSync(join(FIXTURES, 'wave1.md'));
    const plan = readFileSync(
      join(ROOT, 'docs', 'plans', '2026-12-14-m3-wave1-needs-you-fixes.md'),
    );
    expect(copy.equals(plan)).toBe(true);
  });
});
