---
version: 0.1.0
---

# Review pages

A review page is your reading of a spec or a plan, written as HTML for the user to read in Orchtopus.
The user approves the Markdown, not the page; the page helps him read it.

## When

Write the page right after the Markdown, and again after every change to it, before you report the gate.

## Where

Write it into your worktree as `.orchtopus/reviews/<kind>-<file name of the document>.html`, where the kind is `spec` or `plan` and the file name is kept as it is.
Example: `.orchtopus/reviews/spec-2026-12-15-report-export-design.md.html`.

## How

1. Start from `spec.html` or `plan.html` in the same folder as this README.
2. Keep the head as the template has it. Change only the `content` of `orchtopus:source`, to the path of the Markdown relative to the worktree.
3. Use only the template's elements, classes and `data-` names. No links, images, scripts, `style` attributes or style blocks. Orchtopus drops anything else and shows the Markdown instead.
4. Write `&`, `<` and `>` in text as `&amp;`, `&lt;` and `&gt;`. Inside an attribute value, such as `data-source-heading`, also write `"` as `&quot;`.
5. Keep the template's sections, once each and in its order, with an `h2` as the first child of each. Orchtopus sets the headings' text.
6. Replace every placeholder text with content from the Markdown. Leave out a part that has no content in the Markdown, and write `<p class="none">None</p>` where a section has nothing.

## Naming what each part covers

Name with `data-source-heading` the text before the first heading and every heading of the Markdown, at every level, a heading inside a quote or a list item included (it counts as a unit of its own, though the app's section list keeps it inside the section around it).

- The name is the heading's text without Markdown marks: no `#`, backticks, `**` or link targets. The text of a link stays. A name holds at most 300 characters; a longer heading stays unnamed, and Orchtopus shows it from the Markdown.
- The text before the first heading is named `(preamble)`.
- A heading that appears twice needs two names, one on each part that covers it.
- One part that covers several units keeps one name on itself and adds one empty marker per extra unit: `<span data-source-heading="Non-goals"></span>`.
- A part with content of your own, such as the flow, names nothing.
- Orchtopus checks the names against the Markdown and adds any heading you did not name under "Not on the session's page".

## The spec page

| Section     | What goes in                                                                                                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `summary`   | `p.lead`: the intent, one paragraph. `p.muted` "Not in scope" and a `ul` of what the spec leaves out. Usually covers the preamble, the title heading, Intent and Non-goals.                                            |
| `needs`     | `p.needs-label` "Needs you · 2 calls", then one `div.need` with a `data-need` id per call you made that the user can correct: `strong.need-title`, `p.need-why`, `p.need-default`. With no call, only `p.none` "None". |
| `done-when` | `data-count` on the section is the number of items; `ol.done-list` holds exactly that many `li`, in the Markdown's order. With none, `data-count="0"`, an empty `ol.done-list` and `p.none`.                           |
| `flow`      | `div.flow` of `div.flow-step`, each a `strong` and a `span.flow-note`.                                                                                                                                                 |
| `approach`  | One `h3.part` with a `data-review-part` name per part, then `div.approach-list` of `div.approach`, each `.chosen` or `.rejected` and saying so in words, and a `table.checks` where the spec names checks.             |
| `info`      | One `div.info-item` per thing the user should know: a `strong` and a `p.info-why`.                                                                                                                                     |
| `source`    | `p.source-line` with the path in `code` and the words "review-page/spec 0.1.0".                                                                                                                                        |

## The plan page

For a plan, one `details.task` per `Task` heading, with every step copied verbatim into a `pre data-step-source`, from its `- [ ] **Step N` line to the last line under it.
Orchtopus compares each step with the Markdown word for word.

## What the page leaves out

The page carries no hash and no time. Orchtopus records both when you report the gate.
