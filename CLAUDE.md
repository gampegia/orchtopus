# Orchtopus

Windows desktop app (Electron, TypeScript) that runs and supervises several Claude Code sessions across projects with a gated workflow.

- Requirements: `docs/handover/docs/concept.md` (translated from the German original; newer decisions override older text: higher E numbers and newer changelog rows win).
- Build plan and milestones M0–M8: `docs/handover/docs/IMPLEMENTATION-GUIDE.md`.
- Specs: `docs/specs/`. Plans: `docs/plans/`. Design direction: `DESIGN.md` (created after the design exploration).
- Progress: `docs/progress.md`. A new session starts there.
- Precedence: newer user decisions in chat go into this file the same day. This file outranks memory.
- Enforcement tags after a hard rule: `[ruleset]` GitHub ruleset `protect-main`, `[CI]` a CI check, `[hook]` a Claude Code hook or the repository's git pre-push gate, `[text]` this text only.

## Language
- Talk to the user in German. Messages follow the text style in the concept (E32): result or next action first, short sentences, numbered steps, no filler.
- Everything in the repo is English: code, comments (inline, headers, docstrings), commit messages, UI text, docs. [text]
- Messages to the user: a red marker block for what the user must decide or do comes first, then the result or next action; green marks FYI only. Plans, specs and reports for review get an HTML view.

## Workflow
- superpowers for every milestone: brainstorming → spec → writing-plans → subagent-driven-development (TDD, worktrees, two-stage review) → review by the agents → finish as a PR.
- The user approves spec and plan. Never push to `main` directly; every change goes through a PR. [ruleset]
- The lead merges a PR itself after a review by a suitable review agent has no open blocking findings (user decision, 2026-11-27). The privacy review still runs before every push; the pre-push gate (`npm run hooks:install`) blocks pushes with secrets or names from the private-names list. [hook] This is about this repository; the product rule that Orchtopus never merges the user's project PRs is unchanged.
- Conventional Commits. Small commits. [text]
- Before the user approves a spec or plan, a fresh `code-reviewer` reads it with red-team lenses: what breaks, what is missing, what is untestable. [text]
- Findings a PR leaves unfixed are listed with a reason in the PR body. [text]
- At every wait point, start independent work in parallel (worktrees, agents, side sessions).
- Plans mark which tasks are independent; those run in parallel lanes, each in its own worktree (user decision 2026-11-28, [EV-P1]).
- Before building on Claude Code internals (hooks, status line fields, resume, background sessions, agent teams), check the current documentation and the installed version, and tell the user what you found.
- At the end of each session the lead updates `docs/progress.md`: done, next, open decisions, gotchas.

## Where superpowers differs, this file wins
- Dispatch the named agent from `.claude/agents/` when one fits; its file sets model and effort. Work no agent covers gets a per-call model and an explicit effort from the table below.
- Two separate reviewers, spec first, then code. Not one combined review. [text]
- 2 fix rounds, then the top lead decides; a third round only for a security miss [EV-H1]. [text]
- Parallel lanes as marked in the plan are allowed.
- Record the superpowers version per milestone in `docs/progress.md`.

## Lead and agents
The lead plans, decides, dispatches, reviews and talks to the user. It does not write large amounts of code and keeps its own context lean. Agents live in `.claude/agents/`.

Every model, effort, limit or number in this section rests on `docs/evidence/claude-code-setup.md` (ids in brackets). A new rule of this kind gets an entry there first, with a current source or our own measurement.

| Work | Model | Effort |
|---|---|---|
| Lead (plans, reviews, decides) | Opus 5.5 | high [EV-M1] |
| Lead for a phase with long, open-ended work (architecture, root-cause hunts) | Fable 5.2, chosen per phase | high [EV-M2] |
| Implementation (`implementer`) | Opus | medium; high only for a named hard part [EV-M4] |
| Critical reviews (`code-reviewer`, `security-reviewer`) | Opus | high (agent file default); the lead passes `effort: medium` per call for small, non-risky diffs [EV-M5] |
| Checklist reviews (`spec-reviewer`, `ui-reviewer`, `privacy-reviewer`) | Sonnet | medium; high for long or judgement-heavy checklists [EV-M6] |
| Spec and plan drafting | Sonnet | medium; high for judgement-heavy sections [EV-M6] |
| Mechanical work (rename, move, format) and summaries of logs | Sonnet | medium [EV-M7] |
| Pure classification only | Haiku | medium, never low [EV-M7] |

Agent files set `model` and `effort` explicitly [EV-M8]; that effort is the default, and the lead passes a different `effort` per call only where the table says so. Note at each milestone which agents ran with which model and effort.

## Sessions and context
Quality comes first; the rules below keep sessions lean without lowering it (user decision 2026-12-05).
- One lead session per phase: brainstorming, spec and plan in one; implementation in a fresh one [EV-C1]. The lead runs unattended until a user gate; no `/clear` request to the user.
- Handoff, never compaction as the fix [EV-C5]. A session hands off at a phase boundary, or mid-phase at 50 % context fill or more (40 % at a natural break):
  1. Write a facts-only brief (goal, task, constraints, files, check line, branch and sha, ruled-out approaches, next step, open decisions): at a phase boundary into `docs/progress.md` [EV-C2], mid-phase into a file in the git-ignored lead notes.
  2. Send GO plus the brief's path to the standby successor, pre-started in a user-driven turn, and tell the top lead in one line [EV-C7].
  3. Detach its children, which then report by message to the new lead id in the lead notes, and stop.
  4. The successor archives the old lead; for a task lead, the top lead archives it.
- Rules the user gives in chat go into `CLAUDE.md` or auto memory the same day, never only into the conversation [EV-C3].
- Never switch the model of a running session [EV-M9]. [text]
- Task leads orchestrate only; subagents do the work. Agents reply in 10 lines or fewer; large output goes into a file and the reply names the path [EV-C6, EV-C8].
- No timers or CI polling in task sessions; the top lead watches CI with one background `gh pr checks <n> --watch` and tells the task session [EV-H25].
- Targeted tests while iterating; one full `npm run check` before push; e2e only when UI or startup changed [EV-H26].
- Check plan usage when woken. From about 60 % of the 5-hour window, running steps finish and no new task starts until the reset; the user may lift this for a given day [EV-P4].
- Fan-outs follow the plan's independent lanes, within Claude Code's defaults; there is no fixed cap on parallel agents [EV-P1]. Plans mark from the start which tasks can run in parallel.
- A follow-up to an agent that just finished (re-review, small fix) goes to the same agent, not to a new one.
- Briefs tell agents how much checking is enough. No open-ended screenshot or retry loops. Fix rounds after a review: 2, then the top lead decides; a third round only for a security miss [EV-H1].
- Fan-outs of several similar agents run as one workflow when the user has allowed workflows, so the lead is not woken for each agent.

## Architecture rules
- The UI talks to Claude Code only through the `AgentAdapter` interface. First adapter: terminal (PTY), official Claude Code hooks, status line. [text]
- Every user action goes through the local API (127.0.0.1, token); state changes are events that clients can subscribe to.
- Decisions are logged before they run; actions are idempotent (crash recovery). [text]
- Components use design tokens only (no hard-coded colours, spacing or fonts). Themes live in `themes/<name>/`. [text]
- Prompts, skills, session types, wiki template, text style, keymap and secret rules are files with a version, loaded at runtime.
- No limits that are not needed: show load and usage, warn, do not cap by default.
- Orchtopus writes nothing into the user's project repositories by default. Project config, wikis, histories, learnings and usage live in the Orchtopus data folder (default `%APPDATA%\Orchtopus\`, location configurable). [text]
- Git providers: GitHub (`gh`) and GitLab (`glab`) behind one provider interface. Both are required.
- Out of scope for now: hardware pad, smartwatch, bridge mod. Keep the API open for them.

## Privacy
- Public repo. Only generic demo names in code, tests, fixtures, screenshots and docs: `acme-app`, `acme-web`, `report-export`, `upload-fix`, `image-resize`, `i18n-de`, `docs-site`, `changelog`, `acme-mod`.
- No real project, company or person names, no secrets, no private paths. [CI] gitleaks for secrets, [text] for names and paths.
- The `privacy-reviewer` agent checks every diff before a push.

## UI
- The mockups in `docs/handover/mockups/` are inspiration, not a specification. The design is chosen from explorations in `docs/design/explorations/` and then recorded in `DESIGN.md`.
- Run the unslop design skill on every new or changed screen and follow its checklist.
- Signal colours keep their meaning and always carry a text label: amber permission, violet spec or plan, green PR or done, red danger or stalled, orange overlap, blue running.
- Dangerous commands can only be allowed by holding the button in the app. Never by hotkey, pad or watch. [text]

## Commands
Node.js 24, npm. Run from the repository root.

| Purpose | Command |
|---|---|
| Install | `npm ci` |
| Dev (window with reload) | `npm run dev` |
| All local checks: lint, type check, unit tests, build | `npm run check` |
| Lint (ESLint and Prettier check) / fix formatting | `npm run lint` / `npm run format` |
| Type check | `npm run typecheck` |
| All Vitest tests: the `unit` project, then the `process` project (tests that spawn processes, 2 workers) | `npm test` |
| Only the unit project / only the process project | `npm run test:unit` / `npm run test:process` |
| Install the pre-push gate (also runs on `npm ci` outside CI; needs gitleaks) | `npm run hooks:install` |
| End-to-end test of the built app (Playwright) | `npm run e2e` |
| Hook cold start: five fresh runs of the built launcher (Bash, PowerShell) against the bare Electron start; fails above twice the spec 3.7 ceiling (run `npm run build` first) | `npm run bench:hook` |
| Native modules load in Electron (node-pty, better-sqlite3) | `npm run smoke:native` |
| Packaged build keeps the fuse settings and the hook launcher works | `npm run smoke:packaged` |
| Dependency audit | `npm run audit` |
| Build / preview the build | `npm run build` / `npm run start` |
| Unsigned directory build in `release/win-unpacked/` | `npm run package` |

Tests never put a window in the foreground: e2e runs with `ORCHTOPUS_BACKGROUND_WINDOW=1` (window off screen, out of the taskbar, never focused), and new window, dialog, toast or spawn code honours that mode; every child process gets `windowsHide: true`. [text]

CI (`.github/workflows/ci.yml`) calls only these npm scripts on `windows-latest`, in parallel jobs (the process tests in shards), plus gitleaks. The final job `checks` is the required status: it fails unless every other job succeeded. Add a new check as an npm script first, then as a step of a job; a new job also goes into `needs` of `checks`.
