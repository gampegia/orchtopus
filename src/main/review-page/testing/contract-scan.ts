// Test helpers for the review-page templates: a regex scan of our own HTML against a template
// contract, the ban list for template styles and a table of planted violations that the scan must
// report. Our own files only; a session's page is parsed for real by the worker.
import type { TemplateContract } from '../template-contract';

const HEAD_ELEMENTS: ReadonlySet<string> = new Set(['html', 'head', 'body', 'meta', 'title']);
const PLAIN_ATTRIBUTES: ReadonlySet<string> = new Set([
  'class',
  'lang',
  'open',
  'name',
  'content',
  'charset',
]);

/**
 * Everything in `html` that is not in the contract; a regex scan, enough for our own files. Tag
 * names are matched in any case (an uppercase tag is reported, never skipped) and attribute values
 * in double, single or no quotes.
 */
export function outsideContract(html: string, contract: TemplateContract): string[] {
  const found: string[] = [];
  for (const [, tag, attributes] of html.matchAll(/<([A-Za-z][A-Za-z0-9]*)([^>]*)>/g)) {
    if (tag !== undefined && !contract.elements.has(tag) && !HEAD_ELEMENTS.has(tag)) {
      found.push(`element ${tag}`);
    }
    const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (const [, name, double, single, bare] of (attributes ?? '').matchAll(attributePattern)) {
      if (name === undefined) continue;
      const value = double ?? single ?? bare ?? '';
      if (name.startsWith('data-')) {
        const pattern = contract.data[name];
        if (pattern === undefined) found.push(`data name ${name}`);
        else if (!pattern.test(value)) found.push(`${name}="${value}"`);
      } else if (!PLAIN_ATTRIBUTES.has(name)) {
        found.push(`attribute ${name}`);
      }
      if (name === 'class') {
        for (const token of value.split(/\s+/).filter(Boolean)) {
          if (!contract.classes.has(token)) found.push(`class ${token}`);
        }
      }
    }
  }
  return found;
}

/** What a template's styles may never hold: resources, raw colours, fixed layers, controls. */
export const STYLES_BANNED =
  /url\(|@import|@font-face|expression\(|#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|position:\s*(fixed|sticky)|--signal-done|\bbutton\b|\.btn\b|\binput\b|image-set\(|\b(?:color|oklch|oklab|lab|lch|hwb)\(/;

/** Every `content:` value of `css`, trimmed. */
export function contentValues(css: string): (string | undefined)[] {
  return [...css.matchAll(/(?<![\w-])content:\s*([^;}]*)/g)].map(([, value]) => value?.trim());
}

/** Snippets the scan must report, each with one line it reports. */
export const PLANTED_VIOLATIONS: readonly (readonly [string, string])[] = [
  ['<script>run()</script>', 'element script'],
  ['<a href="https://example.com">x</a>', 'element a'],
  ['<a href="https://example.com">x</a>', 'attribute href'],
  ['<p style="color: red">x</p>', 'attribute style'],
  ['<p class="lead evil">x</p>', 'class evil'],
  ['<p data-foo="1">x</p>', 'data name data-foo'],
  ['<SCRIPT>run()</SCRIPT>', 'element SCRIPT'],
  ["<p class='evil'>x</p>", 'class evil'],
];
