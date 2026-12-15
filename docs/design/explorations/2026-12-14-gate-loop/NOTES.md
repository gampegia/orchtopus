# Gate loop explorations, 2026-12-14

Mockups for the M3 gate loop: the workflow level in the new-session dialog, the gate card with the phase display, and the spec and plan view with notes.
Behaviour decided by the user on 2026-12-14.
Open `index.html` for the overview; every file stands alone, follows the system light or dark mode and has a mockup control at the lower left (states, mode).
State links use the URL hash, for example `3a-review-notes-rail.html#state=rev3&mode=dark`.

Checked in headless Chromium at 1280 × 800 and 900 × 800, light and dark, every state.
Below the app's minimum width (1100) the spec view hides the session list; Back brings it back.

## 1 · New-session dialog, workflow level

**Recommended: 1A, one segmented row, the rest folded.**

- The level is one row: Full, Short, None, with one plain line under it that explains the level you picked.
  The line swaps with the pick, so the dialog never grows.
- Branch, base, model, effort and mode fold into Details, with a one-line summary (`feat/report-export · from origin/main · default model · Auto`).
  The dialog is shorter than today's even with the new row, which answers the earlier finding (too many settings, no explanation).
- 1B keeps every field visible in two columns (what · how) and shows all three levels at once with their number of stops.
  It is easier to compare levels the first time, but it is wider and denser than today; it moves the weight around instead of removing it.

What I would cut:

- 1A: nothing more. If Details feels like hiding, keep Branch visible and fold only base, model, effort and mode.
- 1B: the "What" heading and the stops count, if 1B is chosen.

## 2 · Gate card, session row and phase display

**Recommended: 2A, card and phase line.**

- The gate is the one decision that blocks the session, so it takes the decision card's place (DESIGN.md: one dominant decision, violet for spec or plan, always with words).
- Card: label (Spec ready, Plan ready, Short plan ready), document title, revision and age, what changed since the revision you read, then Spec OK or Plan Go (primary), Request changes (n), Open.
- What changed is computed by Orchtopus from the Markdown: changed section names and line counts (`Approach +9 −4 · Done when +1`). No model involved.
- Phase line under the session header: Brainstorm · Spec · Plan · Implementation, in words.
  Only a passed gate is green (Spec OK, r3); the phase that waits has the violet lamp and "waits for you"; open phases are rings; brainstorm is a neutral check because it is not a gate.
- Short workflow: the card shows the session's few lines and one Go; the phase line shows Short plan · Implementation and says there is no spec and no plan.
- The inbox pane shows the same card and phase line; the inbox row carries the label word.

2B (bar and phases in every row) has two ideas worth keeping in mind:

- Four phase segments in every session row show the level and the phase of all sessions at a glance (filled = finished, outline = in progress, green only for a passed gate).
  It adds a second signal to every row, which works against "calm under load"; the state word already says the phase that matters.
- Until you open a new revision, Open is the primary action and Spec OK is secondary.
  This makes approving unread text harder, at the cost of one more click on the fast path.

What I would cut: the info column's Documents block in 2A (the phase line says the same).

## 3 · Spec and plan view with notes

**Recommended: 3A, notes rail.**

How notes work with the review page, in both variants:

- The review page renders in a sandboxed frame without script (template spec, Hosting), so nothing can be typed into the page itself.
- The template writes a Note link on every section heading (`orchtopus:note/<section>`); clicking the heading or the link opens the note in host chrome.
  Orchtopus catches the link in main, as it already does for `orchtopus:` links.
- The mark on a section comes from the overlay style block Orchtopus already injects (`[data-review-section="approach"] { --mark: … }`).
  Changing it means rebuilding the frame document; Orchtopus reloads it at the section's anchor so the reader keeps their place.
- In the Markdown fallback Orchtopus renders the page itself, so the same Note links work without the template.
- Keyboard: focus a part in the parts strip and press N to note it.

3A:

- A rail beside the page holds the general note, the note you are writing and the notes per section.
  The rail is the list before sending; Request changes (n) turns it into a short confirm with Send notes.
- After sending, the bar turns blue (Revising), the rail lists what was sent, and the page says you read revision 2 until revision 3 is ready.
- When revision 3 arrives, the bar is violet again and names the changed sections; the page marks them (Changed); the rail shows each of your notes with "Changed in revision 3" for its section.
- Why: the collected notes are always on screen (nothing to remember), no extra dialog, and note text never has to be written into the frame (only marks).
  Cost: 312 px of width; at 1280 the summary band drops from three columns to two.

3B:

- The page keeps the full width; saved notes show inside the page under their heading, the note is written in a dock at the bottom, and Request changes opens a dialog with all notes.
- It reads well and keeps the notes next to the text, but it writes note text into the frame on every save, and the list only appears in the dialog.

Esc, both variants:

- Esc closes the innermost thing first: the note field, then the confirm, then the view.
- The view returns to where you came from (session view or inbox); Back names it ("← report-export").
- Unsent notes stay as a draft with the revision; the card shows "Request changes (3)" and "3 notes not sent" (state "After Esc").

What I would cut: the "General note" button in 3B's bar (it belongs in the dock or the dialog).

## Open questions

1. Spec OK or Plan Go while notes are unsent: drop them, ask once, or block? Proposed: ask once ("Spec OK and drop 3 notes?").
2. Short workflow: does it brainstorm first? The phase display assumes Short = short plan, then implementation.
3. Is the level remembered per project like model and effort, or always Full by default?
4. Is "changed sections and line counts" enough for what changed, or should the session add one line per change?
5. Can the level change during a session (Short to Full when the short plan shows more work)?
6. Mode (Auto, Manual) still has no explanation line in the dialog; what does it say in one line?
7. Note marks need a frame reload at the section anchor. Acceptable, or should marks live only in host chrome (parts strip, rail)?
8. The template needs a Note link on every section heading: a template version bump (`review-page/spec@0.2.0`, `plan@0.2.0`).

## unslop checklist

Passes:

- No gradients as decoration, no glows, no gradient text. The only tints are the decision tint (violet, `mix.decision-fill`) and the note callout on `surface.inset`.
- No emoji, no uppercase tracked labels, no decorative badges. "Recommended" on the index is a plain word.
- Signal colours keep their meaning and always carry a word: violet Spec ready, Plan ready, Short plan ready; blue Revising and Running; green only for a passed gate, PR draft and "Matches the Markdown".
- Notes use the accent (sea-glass), which DESIGN.md reserves for focus and selection; a note is the user's own mark, not a signal.
- One spacing scale (4 px grid from the tokens); rows 52, controls 36 / 32 / 28, strips 40, header 64, as in the app.
- Real hierarchy: one primary action per card, bar or dialog. While the confirm is open, Spec OK steps back.
- UI text is plain and short, sentence case, no exclamation marks, no trailing periods on labels.
- Tokens only; component CSS mirrors `components.css` and `cards.css` (dialog, fields, segmented, case card, Then strip, inbox rows).

Broken on purpose:

- 2B adds colour to every session row (phase segments). It is the experiment; 2A does not do it.
- The mockup control at the lower left is not product UI; on narrow windows it collapses to a label.
- Fonts fall back to Segoe UI and Cascadia Mono / Consolas, because the files load nothing external. In Consolas the keycap letter O looks close to zero.
