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

| Section   | What goes in                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `summary` | `p.headline`: what the plan builds, one sentence. `ul.builds`: one `li` per thing it delivers. `p.counts`: "28 tasks · 100 steps · 6 lanes". Usually covers the preamble and the title heading.                                                                     |
| `needs`   | `p.needs-label` "2 decisions · their defaults hold at Plan Go", then one `div.need` with a `data-need` id per decision the user can change: `strong.need-title`, `p.need-why`, `p.need-default`. With none, only `p.none`.                                          |
| `risks`   | One `div.risk` per risk the tests pin: its text, then `span.risk-tasks` with the task ids, such as "4.6, 4.7".                                                                                                                                                      |
| `flow`    | A `div` holding `table.lanes`: a header row with a "Lane" `th` and one `th` per wave ("Wave 1", "Wave 2", …); then one row per lane, a `td.lane-name` and one `td` per wave holding a `span.node` per task of that lane and wave: `span.task-no` and a short title. |
| `tasks`   | One `h3.part` with a `data-review-part` name per group of about six tasks, then one `details.task` per task, in the Markdown's order (see below).                                                                                                                   |
| `info`    | One `div.info-item` per thing the user should know: a `strong` and a `p.info-why`.                                                                                                                                                                                  |
| `source`  | `p.source-line` with the path in `code` and the words "review-page/plan 0.1.0".                                                                                                                                                                                     |

A task is a `details.task` with a `summary` (`span.task-no`, `span.task-title`, `span.task-flag` "Needs you · N1" or empty, `span.task-lane` "Lane 1 · wave 2") and a `div.task-body`: a `p` saying what it does, a `table.task-facts` with the rows After, Agent, Reviews and Files, and a `div.steps` with one `details.step` per step (a `summary` with `span.step-no` "Step 1" and `span.step-title`, then the `pre data-step-source`).

The `data-` names of a plan:

- `data-task` on `details.task`: the task's id as its heading writes it, `0`, `1.1` or `W` from `### Task 1.1: …`. Only a `##` or `###` heading of the form `Task <id>:` is a task; a `####` heading or a deeper one is not.
- `data-steps` on `details.task`: the number of its steps; `data-step` on `details.step`: the step's number.
- `data-lane` and `data-wave` on `details.task`: the lane id and the wave number it runs in.
- `data-after` on `details.task`: the ids of the tasks it waits for, separated by one space; empty when it waits for none.
- `data-need-ref` on `details.task` and on its `span.node`: the `data-need` id of the decision it touches; left out when it touches none.
- `data-task-ref` on `span.node`: the id of the task the node stands for.

A step is a checkbox item (`- [ ]` or `- [x]`) at the top level of the task's text that opens with bold text starting with `Step` and a number: `**Step 2: Run**` is step 2.
`**Step 3b:**` is no step, and `**Step 2:** Run. **Step 3:** Implement.` on one line is one step, number 2.
Copy each step into its `pre data-step-source` exactly as the Markdown has it, from the checkbox line to its last line, indented lines and code blocks included.
Orchtopus compares each step with the Markdown word for word.

Name each `Task` heading on its own `details.task`.
Name every other heading on the part, risk or info item that covers it, such as a lane heading on the `h3.part` where that lane starts, or the risks heading on the first `div.risk`.
Name `(preamble)` only when the Markdown has text before its first heading.

## What the page leaves out

The page carries no hash and no time. Orchtopus records both when you report the gate.
