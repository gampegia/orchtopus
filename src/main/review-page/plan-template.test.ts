// The plan template 0.1.0 (V1, V2, V3 of the gate loop spec). As for the spec template, this file
// checks our own side: the contract is the brief's allow-list, the template and every fixture page
// use nothing outside it, each bad page differs from the good one in its one defect, the styles draw
// no control or approval state, and wave1.md is the repository's wave 1 plan.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTemplateContract, type TemplateContract } from './template-contract';
import {
  contentValues,
  outsideContract,
  PLANTED_VIOLATIONS,
  STYLES_BANNED,
} from './testing/contract-scan';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const BLOCKS = join(ROOT, 'building-blocks');
const PLAN_DIR = join(BLOCKS, 'review-page', 'plan', '0.1.0');
const FIXTURES = join(import.meta.dirname, 'fixtures', 'plan');

// contract.json of plan 0.1.0 as task D3's brief states it.
const PLAN_CONTRACT = {
  version: '0.1.0',
  doc: 'plan',
  elements: [
    'section',
    'h1',
    'h2',
    'h3',
    'h4',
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
    'headline',
    'builds',
    'counts',
    'risk',
    'risk-tasks',
    'lanes',
    'lane-name',
    'node',
    'task',
    'task-no',
    'task-title',
    'task-flag',
    'task-lane',
    'task-body',
    'task-facts',
    'steps',
    'step',
    'step-no',
    'step-title',
    'info-item',
    'info-why',
    'source-line',
  ],
  data: {
    'data-review-section': 'summary|needs|risks|flow|tasks|info|source',
    'data-count': '0|[1-9][0-9]{0,3}',
    'data-review-part': '[^\\u0000-\\u001f\\u007f]{1,300}',
    'data-source-heading': '[^\\u0000-\\u001f\\u007f]{1,300}',
    'data-need': '[A-Za-z0-9][A-Za-z0-9.-]{0,15}',
    'data-need-ref': '[A-Za-z0-9][A-Za-z0-9.-]{0,15}',
    'data-task': '[0-9A-Za-z][0-9A-Za-z.]{0,15}',
    'data-task-ref': '[0-9A-Za-z][0-9A-Za-z.]{0,15}',
    'data-steps': '0|[1-9][0-9]{0,2}',
    'data-step': '[1-9][0-9]{0,2}',
    'data-step-source': '',
    'data-lane': '[0-9A-Za-z][0-9A-Za-z.-]{0,15}',
    'data-wave': '[1-9][0-9]{0,2}',
    'data-after': '|[0-9A-Za-z][0-9A-Za-z.]{0,15}( [0-9A-Za-z][0-9A-Za-z.]{0,15}){0,31}',
  },
  sections: [
    { id: 'summary', heading: 'Summary' },
    { id: 'needs', heading: 'Needs you' },
    { id: 'risks', heading: 'Risks the tests pin' },
    { id: 'flow', heading: 'Lanes and waves' },
    { id: 'tasks', heading: 'Tasks' },
    { id: 'info', heading: 'Info' },
    { id: 'source', heading: 'Source' },
  ],
};

function planContract(): TemplateContract {
  const contract = loadTemplateContract(BLOCKS, 'plan', '0.1.0');
  if (contract === null) throw new Error('plan 0.1.0 does not load');
  return contract;
}

function page(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf8');
}

/** Start and end of the `details` element, whole lines, whose opening tag holds `marker`. */
function detailsBlock(html: string, marker: string): [number, number] {
  const at = html.indexOf(marker);
  if (at < 0) throw new Error(`no ${marker}`);
  const start = html.lastIndexOf('\n', html.lastIndexOf('<details', at)) + 1;
  const indent = /^ */.exec(html.slice(start))?.[0] ?? '';
  const close = `\n${indent}</details>\n`;
  const end = html.indexOf(close, at);
  if (end < 0) throw new Error(`no end of ${marker}`);
  return [start, end + close.length];
}

function without(html: string, marker: string): string {
  const [start, end] = detailsBlock(html, marker);
  return html.slice(0, start) + html.slice(end);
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

  it('plan 0.1.0 contract.json is exactly the allow-list of its brief', () => {
    // The contract is the allow-list for untrusted pages: an extra element, class or a loosened
    // pattern must turn this red.
    const raw: unknown = JSON.parse(readFileSync(join(PLAN_DIR, 'contract.json'), 'utf8'));
    expect(raw).toStrictEqual(PLAN_CONTRACT);
  });
});

describe('plan template 0.1.0', () => {
  it('styles.css is tokens only and draws no control or approval', () => {
    const css = readFileSync(join(PLAN_DIR, 'styles.css'), 'utf8');
    expect(css).not.toMatch(STYLES_BANNED);
    const contents = contentValues(css);
    expect(contents.length).toBeGreaterThan(0);
    // The empty string in either quote form: prettier writes it as '' (singleQuote in .prettierrc).
    expect(contents.every((value) => value === '""' || value === "''")).toBe(true);
  });

  it('the template uses only its contract', () => {
    const html = readFileSync(join(PLAN_DIR, 'template.html'), 'utf8');
    expect(outsideContract(html, planContract())).toEqual([]);
  });

  it('the scan reports every planted violation', () => {
    const contract = planContract();
    const cases: (readonly [string, string])[] = [
      ...PLANTED_VIOLATIONS,
      ['<details class="task" data-steps="03"></details>', 'data-steps="03"'],
      ['<details class="task" data-task=\'1 "2"\'></details>', 'data-task="1 "2""'],
      ['<span class="node" data-href="x"></span>', 'data name data-href'],
    ];
    for (const [html, report] of cases) {
      expect({ html, found: outsideContract(html, contract) }).toEqual({
        html,
        found: expect.arrayContaining([report]) as unknown,
      });
    }
  });

  it('each plan fixture page uses only the contract, the bad ones included', () => {
    const pages = readdirSync(FIXTURES).filter((name) => name.endsWith('.html'));
    expect(pages.length).toBe(7);
    const contract = planContract();
    for (const name of pages) {
      expect({ name, outside: outsideContract(page(name), contract) }).toEqual({
        name,
        outside: [],
      });
    }
  });

  it('each bad plan page differs from small--ok.html only in its one defect', () => {
    const ok = page('small--ok.html');
    const [start1, end1] = detailsBlock(ok, 'data-task="1"');
    const [start2, end2] = detailsBlock(ok, 'data-task="2"');
    expect(end1).toBeLessThanOrEqual(start2);
    const expected: Record<string, string> = {
      // The second step of Task 1 is gone; data-steps still says 2.
      'small--bad-dropped-step.html': without(ok, 'data-step="2"'),
      // One word of Task 1, Step 1's source differs.
      'small--bad-reworded-step.html': ok.replace(
        '**Step 1: Write the failing test**',
        '**Step 1: Write the first test**',
      ),
      'small--bad-steps-count.html': ok.replace('data-steps="2"', 'data-steps="3"'),
      'small--bad-task-missing.html': without(ok, 'data-task="2"'),
      'small--bad-order.html':
        ok.slice(0, start1) + ok.slice(start2, end2) + ok.slice(start1, end1) + ok.slice(end2),
    };
    const bad = readdirSync(FIXTURES).filter((name) => name.includes('--bad-'));
    expect(bad.sort()).toEqual(Object.keys(expected).sort());
    for (const [name, html] of Object.entries(expected)) {
      expect(html).not.toBe(ok);
      expect({ name, same: page(name) === html }).toEqual({ name, same: true });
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
