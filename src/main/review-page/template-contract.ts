// The markup contract of a review page template (gate loop spec V2, V3): which elements, classes
// and data- names a session's page may use, the fixed sections in order, and the template's own
// styles. The data half is `contract.json` next to the template; this module loads it strictly.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** The spec's allow-list (V2): the upper bound of every template contract. */
export const PAGE_ELEMENTS: ReadonlySet<string> = new Set([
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
]);

/** The reserved `data-source-heading` name for the text before the first heading (V3). */
export const PREAMBLE = '(preamble)';

export interface TemplateContract {
  version: string;
  doc: 'spec' | 'plan';
  elements: ReadonlySet<string>;
  classes: ReadonlySet<string>;
  data: Readonly<Record<string, RegExp>>;
  sections: readonly { id: string; heading: string }[];
  css: string;
}

const VERSION = /^\d+\.\d+\.\d+$/;
const DATA_NAME = /^data-[a-z][a-z0-9-]{0,40}$/;
// The app adds its own classes during the rebuild; a template may not take that prefix.
const RESERVED_CLASS = 'orchtopus-';
const SECTION_NAME = 'data-review-section';
const DOCS: ReadonlySet<string> = new Set(['spec', 'plan']);

/** A list with at least one entry and no entry twice. */
function isUniqueList(values: readonly string[]): boolean {
  return values.length > 0 && new Set(values).size === values.length;
}

const contractSchema = z
  .object({
    version: z.string(),
    doc: z.enum(['spec', 'plan']),
    elements: z.array(z.string()),
    classes: z.array(z.string()),
    data: z.record(z.string(), z.string()),
    sections: z.array(z.object({ id: z.string(), heading: z.string() }).strict()),
  })
  .strict();

// The pattern has to compile on its own too: an unbalanced one such as `a)|(?:.*` compiles only
// inside the wrapper and escapes its anchors.
function compile(pattern: string): RegExp | null {
  try {
    new RegExp(pattern, 'u');
    return new RegExp(`^(?:${pattern})$`, 'u');
  } catch {
    return null;
  }
}

/**
 * Reads `<dir>/review-page/<doc>/<version>/contract.json` and `styles.css`. Gives null on any
 * failure, without throwing or logging: the caller logs once.
 */
export function loadTemplateContract(
  dir: string,
  doc: 'spec' | 'plan',
  version: string,
): TemplateContract | null {
  // Checked before any path is joined, so neither can leave its folder; the type alone does not
  // hold `doc` at run time.
  if (!DOCS.has(doc)) return null;
  if (!VERSION.test(version)) return null;
  const folder = join(dir, 'review-page', doc, version);
  let raw: unknown;
  let css: string;
  try {
    raw = JSON.parse(readFileSync(join(folder, 'contract.json'), 'utf8'));
    css = readFileSync(join(folder, 'styles.css'), 'utf8');
  } catch {
    return null;
  }
  const parsed = contractSchema.safeParse(raw);
  if (!parsed.success) return null;
  const contract = parsed.data;
  if (contract.version !== version || contract.doc !== doc) return null;
  if (!contract.elements.every((element) => PAGE_ELEMENTS.has(element))) return null;
  if (!isUniqueList(contract.elements) || !isUniqueList(contract.classes)) return null;
  if (!isUniqueList(contract.sections.map((section) => section.id))) return null;
  if (contract.classes.some((name) => name === '' || /\s/u.test(name))) return null;
  if (contract.classes.some((name) => name.startsWith(RESERVED_CLASS))) return null;
  const data: Record<string, RegExp> = {};
  for (const [name, pattern] of Object.entries(contract.data)) {
    const compiled = compile(pattern);
    if (!DATA_NAME.test(name) || compiled === null) return null;
    data[name] = compiled;
  }
  const sectionName = data[SECTION_NAME];
  if (sectionName === undefined) return null;
  if (!contract.sections.every((section) => sectionName.test(section.id))) return null;
  return {
    version: contract.version,
    doc: contract.doc,
    elements: new Set(contract.elements),
    classes: new Set(contract.classes),
    data,
    sections: contract.sections,
    css,
  };
}
