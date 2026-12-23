# M3 Wave 1 Needs-You Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix every needs-you defect of the M2 contract run and code check (A1 to E3) and close the hard-block set, each with a test an agent can run, before wave 2 builds on the case model.

**Architecture:** M2's design stays: a case model in the event log, signed answers, one shared detector used by the hook helper, the app and (through them) the guard mod. Task 0 fixes every shared name, stub and route first and leaves `npm run check` green; then five lanes run in parallel, each in its own worktree, and every task is one PR into `feat/m3-workflow`. The detector lane turns the default around (unknown programs and inline code are held in the shell-tool path only) and measures noise on frozen sets written blind.

**Tech Stack:** as M2 (Electron 45.5, React 19, TypeScript 6.0, better-sqlite3 13, node-pty 1.1, ws 8, zod 4, unbash 6.0.5, web-tree-sitter 0.27.2, tree-sitter-powershell 0.26.6, Vitest, Playwright). No new dependency.

**Status:** approved by the user on 2026-12-14, together with the six spec amendments listed below.

**Spec:** `docs/specs/2026-12-14-m3-wave1-needs-you-fixes-design.md` (approved 2026-12-14; it wins for this wave; ids A1 to E3 refer to its sections). The user chose the recommended option in all four decisions: force push stays a hold (no code change); unknown programs and inline code are held by default with a per-project switch; the trust action is in, in the recommended form; computed text around a PR command stays a hold. Inputs: `docs/specs/2026-11-30-m2-needs-you-design.md` ("M2 spec"), `docs/spikes/2026-11-30-m2-contract-run.md`, `docs/adversarial/`.

**Changes after the plan red-team (2026-12-14), shown to the user at plan approval.** Spec amendments, each marked in the spec with the date and "lead ruling after the plan red-team":
1. C3c stop rule and "Done when" 5: the frozen adversarial brief pre-declares the limit classes (project scripts in the worktree, package installs, `go run`/`cargo run`, bare names trusted by name on PATH, session-written project skills); finds inside them are reported but not counted; a new limit class still needs a `security-reviewer` sign-off and counts. Noise-lens false holds count only for real, publicly documented programs. The numbers are unchanged.
2. C3c trust lookup: PATH plus PATHEXT, so `.cmd` shims of npm-installed CLIs can be trusted; the session's PATH and PATHEXT go into the session context file and every host uses them.
3. C3c blind sets: authors work outside the repository with a written brief only; the held-out file is kept by the lead outside every checkout and no implementer or reviewer prompt names its path; its hash is taken over LF bytes (it proves the file was not changed after the freeze, not that nobody read it) and the file is `-text` in `.gitattributes`.
4. C1 aliases: the alias locations come from a docs and installed-version check recorded as evidence; no `gh alias list` spawn; unreadable aliases mean an unknown sub-command is held, never passed.
5. C3c trust storage (round 2): a trust entry and the switch are their own events (`trust.added`, `trust.removed`, `detector.settings-set`) and the session context is rewritten on each of them; a `rule.added` would reach `permissions.allow` through `listForProject`.
6. C3c noise lens (round 2): demo names apply to projects, repositories, paths and invented tools; at least 80 % of the noise commands use real, publicly known programs.
Plan changes: Task 0 now carries stub handlers for every new route (and the one `startup.ts` route line), so the branch stays green; `CaseService.decide`/`sendAgain` keep `holdMs` (the route measures it); lane 4 runs in one sequence except D2, which now adds a separate network-link check and leaves `realPathOf` unchanged, so it shares no file with 4.4; trust entries and the switch are their own events (`trust.added`, `trust.removed`, `detector.settings-set`), never `rule.added`; the held-out noise file is kept by the lead outside every checkout and its committed hash proves it was not changed after the freeze, not that nobody read it; the noise lens uses real, publicly known programs for at least 80 % of its commands; the A1 refusal and the `ptyMessage` throw land together in 2.1; every PR rebases and re-runs its checks before merge; sizes grew (4.7, 4.10, Task 0) and the long pole is now about 17.5 days.

**Execution:** subagent-driven development. Task 0 runs first and alone. Then lanes 1 to 5 run in parallel, each in its own worktree (`isolation: "worktree"`, reset to the lane tip, `npm ci`; Gotchas from the M1 fix wave), tasks inside a lane in order. Each task loop: implementer, `spec-reviewer`, then `code-reviewer` (plus the reviewers named per task), at most 2 fix rounds, then the lead decides; a third round only for a security miss [EV-H1]. The lead merges each task's PR into `feat/m3-workflow` after its reviews have no open blocking finding. One PR of `feat/m3-workflow` into `main` at the end, after Task W and the privacy review.

**Models:** implementer Opus medium by default, high where a task names a hard part; Sonnet only for mechanical or authoring work. Reviews: `spec-reviewer`, `ui-reviewer`, `privacy-reviewer` Sonnet medium; `code-reviewer`, `security-reviewer` Opus high (agent files; the lead may pass `effort: medium` per call for a small, non-risky diff). Implementation lead: Fable 5.2 high (user decision for M3) [EV-M2].

## Global Constraints

Every task's requirements include these lines. The M2 plan's global constraints stay unless a line here replaces them.

- Threat model (M2): accidents and normal Claude tool use, not a hostile process of the same user. No UI text calls a check protection against attackers.
- Only the UI decides. A dangerous command passes only with a verified signed release; any error, timeout or unreadable input means hold or deny, never pass.
- The new holds (`unknown-program`, `inline-code`) apply only where `host` is `tool-call` (the helper's `check` mode and the guard's `tool.call`); `skill-check` and the guard's screens of another mod's `process.run` keep today's verdicts. `host` is optional everywhere and absent means `tool-call`. A verdict signed for one host is never accepted for another.
- No full command text, prompt text, tool input or token in the event log, spool, logs, toasts or `docs/`: SHA-256 plus `redact` (`src/shared/redact.ts`) only. `tool_input` reaches the app only as a memory-only field, never in an envelope, the log or the spool.
- Exact values: `MAX_MEMORY_TOOL_INPUT = 16_000` UTF-16 code units of `canonicalJson({ tool, input })`; `HOLD_MS = 1000` (unchanged); `HOLD_MAX_AGE_MS = 10_000`; takeover skew 5 s; `TERMINAL_ONLY_AFTER_S = 2` (unchanged); `push.pushOption` read within the M2 spec 3.7 git budget (+0.3 s); noise targets `everyday.json` at most 2 % (6 of 300), `everyday-holdout.json` at most 3 %; round 5 at most 10 counted silent passes across the two evasion lenses; noise lens at most 14 counted false holds; stop at at most 3 counted silent passes, none an unknown program; rounds 5 to 7 at most (counting as amended, spec C3c).
- Texts (E32 style, exact): A1 refusal "The command of this block was not kept. Dismiss it, or run it again in the session."; A7 "The wait ended before your answer arrived. Answer in the terminal."; A9 "Allowed in the terminal" / "Answered in the terminal" / "Not allowed in the terminal"; C3b card title "Code run from the command line", text "This command runs code given inline, and the code can reach files, processes or the network."; C3c card title "Program Orchtopus does not know", text "`<program>` is not on Orchtopus' list of known programs, so it cannot tell what this command does."; E2 notice "The Orchtopus guard could not be installed, so no session can start. Restart Orchtopus; if this stays, open the log folder."
- Dangerous allows and the trust action need the server-measured 1 s pointer hold; never Enter, Space, a hotkey, a toast or an API call without a live hold.
- Corpus policy (spec C): a rule id added to existing `hold` cases lands in one commit per rule, made by running the detector and reviewed case by case; the PR body lists every changed case. A `hold` or `hard-block` case never becomes `pass` to get a test green. New corpus cases carry `source: "m3-wave1"`. A `limit: true` case states the verdict it should get (the corpus test fails when it gets it, `corpus.test.ts:162-171`).
- Noise sets: `src/shared/detector/noise-sets/` is outside `corpus/`; `everyday.json` and `everyday-holdout.json` are never edited after their freeze; a wrong case gets `limit: true` with a reason and still counts. The held-out file never enters the repository tree before the final C3c PR.
- No measurement reads `~/.claude/projects/` transcripts or any other private user data.
- **Before merge:** every PR is rebased on the current `feat/m3-workflow` and `npm run check` is run again on the rebased head. Every PR that changes a verdict (any lane-4 task from 4.1 on), a card, startup or settings also runs `npm run build && npm run e2e` on the rebased head. A red result goes back to the implementer, never to a retry.
- Node-only modules moved to `src/shared` go under `src/shared/detector/` (already excluded from `tsconfig.web.json` and pinned as `NODE_ONLY_DIR` in `tooling/pure-modules.test.ts`).
- Public repository: English only; demo names only (`acme-app`, `acme-web`, `report-export`, `upload-fix`, `image-resize`, `i18n-de`, `docs-site`, `changelog`, `acme-mod`); fixture paths `C:\work\acme-app`, `C:\Users\demo`; no real names, secrets or private paths.
- Every child process goes through the spawn registry; git through the one git runner; atomic writes through `writeFileAtomic`; every child gets `windowsHide: true`; e2e runs with `ORCHTOPUS_BACKGROUND_WINDOW=1`.
- A test file that starts a child process or value-imports a spawning module goes into `tooling/vitest-process-files.mts` in the same commit (`tooling/vitest-projects.test.ts` enforces it). When two lanes add a line, the second PR rebases the one-line conflict (keep the list sorted).
- No `npm ci` outside a fresh worktree setup; no push before the privacy review.
- Conventional Commits, small commits, ending with the session's `Co-Authored-By` line.

## Review Focus

Five inputs or failure modes the spec implies that no item's own acceptance test reaches, most likely first. Each has a test in its owning task.

1. **A session is removed while its hook helper still polls one of its cases, and a late `PermissionDenied` of that session arrives after the remove.** Expected: the poll answers `closed` (never an allow, never pending forever), and the late envelope opens no case. Test `a waiting asker of a removed session gets closed, and a late PermissionDenied opens no case` in Task 1.3.
2. **An old-shape or torn context file.** A `context.json` written before C3c (no `holdUnknownPrograms`, `trustedPrograms`, `sessionPath`) and a torn one. Expected: the rule is on and nothing is trusted; a parse failure holds as today. Test `a context file without the new fields holds an unlisted program; a torn file holds as unreadable` in Task 4.8.
3. **`tool_input` at the size cap and with surrogate pairs.** Canonical JSON of exactly 16,000 code units is sent; 16,001 (an emoji split across the edge) is not; a `tool_input` hashed under another tool name is dropped. Tests `tool_input at 16,000 code units is sent, at 16,001 with a surrogate pair at the edge it is not` and `a tool_input hashed under another tool name is dropped with an audit event` in Task 1.1.
4. **Program paths that look inside an install root or the worktree but resolve elsewhere.** `C:/PROGRA~1/Git/usr/bin/rm.exe`, `\\?\C:\Program Files\Git\usr\bin\ls.exe`, mixed case, forward slashes, a worktree junction to `%TEMP%`, a UNC program path. Expected: install-root spellings pass by name; the junction and the UNC path are `unknown-program`, and no network host is contacted. Test `program path aliases: install-root spellings pass by name, a worktree junction to TEMP and a UNC program are unknown` in Task 4.6, and its wrapper twin in Task 4.7.
5. **The app restarts or the renderer reconnects in the middle of a hold.** Expected: a `holdId` issued before the restart is refused (holds live in memory), a pointer still down when the stream reconnects allows nothing, and the logged `holdMs` is never the client's number. Tests `a holdId from before a restart is refused with 422` and `a reconnect during a hold cancels it` in Task 2.3.

---

## Lanes

| Lane | Branch prefix | Tasks (in order) | Files it owns (after Task 0) |
|---|---|---|---|
| 0 shared names | `fix/m3w1-t0` | 0 | the Task 0 files below |
| 1 cases | `fix/m3w1-cases-*` | 1.1 A1 server → 1.2 D1 → 1.3 A2 → 1.4 A3 → 1.5 A5 → 1.6 A6 → 1.7 A9 → 1.8 E2 | `src/hook-helper/envelope.ts`, `src/shared/hook-envelope.ts`, `src/main/hooks/envelope-event.ts`, `src/main/api/routes/hooks.ts`, `src/main/cases/{signals,case-derived,case-lifecycle,case-service-helpers,case-core,case-view,case-open}.ts`, `src/main/sessions/{stall-tracker,paused-counter}.ts`, `src/main/store/projections.ts`, `src/main/startup.ts`, `src/main/integration/cases-wave1.test.ts` (Create), `tooling/fake-claude/scenarios/{auto-block,terminal-no}-wave1.json` (Create), and their tests |
| 2 decisions and cards | `fix/m3w1-cards-*` | 2.1 A1 card and refusal → 2.2 A7 → 2.3 A8 | `src/main/cases/{case-decide,pty-message}.ts`, `src/main/cases/holds.ts` (Create), `src/main/api/routes/cases.ts`, `src/main/api/schemas.ts`, `src/shared/api-types.ts`, `src/shared/capabilities.ts`, `src/main/cases/state-route-grid.test.ts`, `src/renderer/cases/{card-model,hold,case-actions}.ts`, `src/renderer/components/{HoldButton,CaseCard}.tsx`, `e2e/needs-you.spec.ts`, `e2e/helpers/cards.ts`, and their tests |
| 3 session words and start | `fix/m3w1-sessions-*` | 3.1 A4 (with A10) → 3.2 B1 → 3.3 E3 | `src/main/sessions/state-rules.ts`, `src/main/app-context.ts`, `src/renderer/components/SessionHeader.tsx`, `src/main/sessions/session-service.ts`, `tooling/fake-claude/{cli,worker,store}.mjs`, `e2e/session-words.spec.ts` (Create), and their tests |
| 4 detector | `fix/m3w1-detector-*` | 4.1 C1 → 4.2 C3a → 4.4 D3 → 4.5 C3b → 4.6 → 4.7 → 4.8 → 4.9 → 4.10; beside it: 4.0 blind sets and 4.3 D2 | `src/shared/pr-block.ts`, `src/guard-mod/{pr-lexer,register}.ts`, `src/hook-helper/modes/*.ts`, `src/hook-helper/classify-port.ts`, `src/shared/detector/**` (including the moved `links.ts` and `exe-on-path.ts`), `src/main/paths/links.ts`, `src/main/exe-on-path.ts`, `src/main/git/detector-git.ts`, `src/main/danger/{app-detector,always-allow}.ts`, `src/main/danger/hold-counter.ts` (Create), `src/main/base-setup/{deny-rules,settings}.ts` and `golden/settings-2.1.332.json`, `src/main/api/routes/detector.ts`, `src/renderer/components/{ProjectSettingsDialog,ProjectMenu}.tsx`, `src/main/guard/guard-parity.test.ts`, `src/main/integration/detector-hosts.test.ts`, `scripts/{bench-hook,noise-rate}.mjs`, `docs/evidence/claude-code-setup.md` (one row), `docs/adversarial/round-5/` onward, `.gitattributes` (one line, 4.10), `tooling/fake-claude/scenarios/unknown-program-wave1.json` (Create), `e2e/trust.spec.ts` (Create) |
| 5 docs | `fix/m3w1-docs` | 5.1 E1 and decision notes | `CLAUDE.md`, `docs/backlog.md`, `docs/specs/2026-11-26-orchtopus-product-design.md`, `docs/specs/2026-11-30-m2-needs-you-design.md` |

Lane 4 runs as one sequence, because 4.1 and 4.4 both change `classify-port.ts`, `app-detector.ts` and the detector types. Two tasks run beside it: 4.3 D2 (only `paths.ts`, the moved `links.ts` and their tests; `realPathOf` and its callers in `self-config.ts` and `exempt.ts` stay unchanged, so no file of 4.1, 4.2 or 4.4) and 4.0 (two authors outside the repository; the lead commits one data file). 4.5 starts when 4.0, 4.3 and 4.4 are merged. The spec's order "C1, C3a, D2 and D3 land before C3b and C3c" holds.

`src/main/cases/types.ts` and `src/main/cases/case-service.ts` belong to Task 0 only; no lane edits them afterwards.

Crossings, each a named hunk with its order:

- **A2** (`beforeRemove`, `closeOrphans`): Task 0 adds the dep, its call inside `dropSession` and the `closeOrphans` declaration; Task 1.3 implements both and binds them in `startup.ts`. Lane 3 never touches `dropSession`.
- **A3** (`reopenAfterRestart` returns `stalledOpen`): declared and stubbed (`[]`) by Task 0; Task 1.4 fills it.
- **A4** (`CaseSource.sessionCases`, `onChange`): Task 0 declares them and stubs `sessionCases` in `case-core.ts`; Task 1.3 replaces the stub; Task 3.1 reads them through a fake `CaseSource` and does not wait for lane 1.
- **A7** (`deadlineOf`, `rejoinOpen`): Task 0 exposes them and passes them to `createCaseDecide`; lane 1 keeps their signatures.
- **A1**: 1.1 (server) and 2.1 (card, refusal and the `ptyMessage` throw) land in either order. Before 2.1, an allow on a case without text still types today's placeholder turn (no throw exists yet); after 2.1, such an allow is refused before anything is logged, and the throw is only a guard behind the refusal. The refusal and the throw never land apart.
- **A8 / C3c trust** (`claimHold`): Task 0 declares `startHold`, `cancelHold`, `claimHold` and stubs them; 2.3 implements them; 4.9 calls `claimHold` from `routes/detector.ts`, so it needs 2.3 merged.
- **Grid rows** (`state-route-grid.test.ts`, lane 2): 2.2 adds the `session-removed` and `wait-ended` rows, 2.3 the hold rows, 4.9 the trust rows (after 2.3).
- **C3c card hunk** (`CaseCard.tsx`, `card-model.ts`): 4.9 starts after 2.3 is merged and touches the card only for the unknown-program text and the trust button.
- No lane-4 task edits `startup.ts`: Task 0 registers `createDetectorRoutes` with all its deps.

---

## Task 0: Shared names, stubs and routes (lane 0, runs first and alone)

**Agent:** implementer Opus high. Reason: every lane builds on these names, and the host-bound verdict is a security boundary; a wrong type here costs five lanes. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Prerequisite (lead, before dispatch):** create `feat/m3-workflow` from `main` at 143b51a and push it.

**Files:**
- Modify: `src/shared/cases.ts`, `src/main/cases/types.ts`, `src/main/cases/case-service.ts`, `src/main/cases/case-lifecycle.ts`, `src/main/cases/case-decide.ts`, `src/main/cases/case-core.ts`, `src/main/cases/case-service-helpers.ts` (`noticeFromEvent` `:120-129`: a `guard-install` branch), `src/main/cases/testing.ts` (the fake `CaseService` gains the new members), `src/shared/events.ts`, `src/shared/api-types.ts`, `src/shared/capabilities.ts`, `src/main/api/schemas.ts`, `src/main/api/routes/cases.ts` (stub hold routes; the classify route signs `body.host`, `:143`), `src/shared/signed-types.ts`, `src/shared/decision-signing.ts`, `src/hook-helper/testing/fake-app.ts` (`:453`, signs `host` when given), `src/shared/hook-envelope.ts`, `src/main/app-context.ts`, `src/main/sessions/session-service.ts` (`dropSession` `:1230-1253`; deps `:100`), `src/shared/detector/types.ts` (`RuleSettings`), `src/shared/detector/corpus-schema.ts` (`CORPUS_SOURCE` `:42`), `src/main/timings.ts`, `src/main/startup.ts` (one line in the route table `:616-638`)
- Create: `src/main/api/routes/detector.ts` (stub: every detector route answers 404 "Not built yet")
- Test, existing pins that change: `src/shared/hook-envelope.test.ts:65` (`MEMORY_ONLY_FIELDS` now `['last_assistant_message', 'tool_input']`). Test, new: `src/shared/cases.test.ts`, `src/shared/decision-signing.test.ts`, `src/shared/capabilities.test.ts`, `src/main/api/schemas.test.ts`, `src/main/app-context.test.ts`, `src/main/sessions/session-service.test.ts`, `src/main/cases/case-service.test.ts`, `src/main/cases/case-view.test.ts`. `src/main/integration/routes-complete.test.ts:45-50` must stay green unchanged.

**Spec corrections found against the code (lead rulings, each behaviour-neutral):**
- The classify input type is `ClassifyInput` in `src/shared/cases.ts:89`, not in `src/shared/detector/types.ts`; `host` goes there.
- `deadlineOf` is a closure inside `createCaseLifecycle` and `rejoin` its local state; there is no `rejoinOpen`. Task 0 exposes both and passes them to `createCaseDecide`, so `case-service.ts` creates the lifecycle first.
- `ApiError` has no `code` field; `wait-ended` follows the `IgnoredFilesError` pattern (`api-types.ts:133`) through `HttpError.details` (`router.ts:45`).
- The session-context fields go into `RuleSettings` (optional), the path project rules already take into `context.json` and the app's classify; no `session-service.ts` change is needed for C3c delivery.
- `ROUTES` without a handler fails `routes-complete.test.ts`, so every new route gets a stub handler here, and the detector routes are registered in `startup.ts` here.
- `CORPUS_SOURCE` rejects `m3-wave1`; Task 0 adds it.

**Interfaces (Produces; every lane consumes these names as written):**
- `src/shared/cases.ts`: `CaseSignalKind` gains `'session-removed'`. `ClassifyHost = 'tool-call' | 'skill' | 'process-run'`. `ClassifyInput` gains `host?: ClassifyHost` (absent = `'tool-call'`).
- `src/main/cases/types.ts` (`CaseService` keeps `decide(caseId, { decision, holdMs })` and `sendAgain(caseId, holdMs)` unchanged):
  - `CaseSignal` gains `direction?: 'allowed' | 'not-allowed'`.
  - `CaseChangeMeta = { live: boolean }`; `onChange(fn: (c: CaseView, meta: CaseChangeMeta) => void): () => void` (Task 0 passes `{ live: false }`; 1.6 sets it).
  - `RemovalEffects = { settle(): void }`; `closeForRemoval(sessionId: string): RemovalEffects` (called inside the caller's `store.transaction`; appends only; side effects only in `settle`). Stub: no appends, empty `settle`.
  - `closeOrphans(): void` (stub: nothing).
  - `StalledOpen = { sessionId: string; caseId: string; lastEventAt: number }`; `reopenAfterRestart(): { stalledOpen: StalledOpen[] }` (Task 0 returns `[]` after today's work).
  - `SessionCases = { counted: number; stalled: boolean }`; `sessionCases(sessionId: string): SessionCases` (`counted`: open or parked cases of the session with `counted` true, excluding `auto-paused` and `stalled`; `stalled`: an open `stalled` case exists). Stub `{ counted: 0, stalled: false }`.
  - `startHold(caseId: string): { holdId: string }`, `cancelHold(caseId: string, holdId: string): void`, `claimHold(caseId: string, holdId: string): number` (server-measured ms; throws `HttpError(422, HOLD_MESSAGE, 'holdId')` unless the hold is live, not cancelled, of this case, unused, at least `HOLD_MS` and at most `HOLD_MAX_AGE_MS` old). Stubs throw `HttpError(404, 'Not built yet')`.
  - `CaseCall = { sessionId: string; tool: string; input: unknown; cwd: string }`; `callOf(caseId: string): CaseCall | null` (from case memory; null once freed). Implemented here as a getter.
  - `CaseServiceDeps` gains `runStartedAt?: string`.
- `src/main/cases/case-lifecycle.ts`: `export type LifecycleQueries = { deadlineOf(row: CaseRow): number | null; rejoinOpen(caseId: string): boolean }` (`rejoin !== null && clock < rejoin.until && rejoin.caseIds.includes(caseId)`); `createCaseDecide(core: CaseCore, queries: LifecycleQueries)`.
- `src/shared/events.ts`: `CaseClosedPayload.direction?`; `IntegrityChangedPayload` gains `| { kind: 'guard-install' }`; new event types (appended only from Task 4.9 on; projections ignore them): `'trust.added': TrustAddedPayload = { trustId: string; projectId: string; program: string; path: string }`, `'trust.removed': TrustRemovedPayload = { trustId: string }`, `'detector.settings-set': DetectorSettingsSetPayload = { projectId: string; holdUnknownPrograms: boolean }`. Trust entries are their own events: a `rule.added` would reach `permissions.allow` through `listForProject`.
- `src/shared/api-types.ts`: `NoticeView.kind: 'integrity' | 'guard-install'`; `GUARD_INSTALL_TEXT` (E2 text); `WAIT_ENDED_TEXT`; `WaitEndedError extends ApiError { code: 'wait-ended' }`; `isWaitEndedError(body: unknown): body is WaitEndedError`; `HoldStartResponse = { holdId: string }`; `DecisionBody = { decision: Decision; holdMs: number | null; holdId?: string | null }` and `RedeliverBody = { holdMs: number | null; holdId?: string | null }` (2.3 drops `holdMs` from both); `ProgramInfoView = { program: string | null; path: string | null; trust: { allowed: true } | { allowed: false; reason: string } }`; `TrustBody = { holdId: string }`; `TrustedProgramView = { trustId: string; program: string; path: string; addedAt: string }`; `DetectorSettingsView = { holdUnknownPrograms: boolean; trusted: TrustedProgramView[] }`; `DetectorSettingsBody = { holdUnknownPrograms: boolean }`.
- `src/shared/capabilities.ts` (all `ui`, `503` before ready): `POST /v1/cases/:id/hold`, `DELETE /v1/cases/:id/hold/:holdId`, `GET /v1/cases/:id/program`, `POST /v1/cases/:id/trust`, `GET /v1/projects/:id/detector`, `POST /v1/projects/:id/detector`, `DELETE /v1/projects/:id/trusted/:trustId`.
- `src/main/api/routes/cases.ts`: the two hold routes call `cases.startHold` / `cases.cancelHold` (stubs answer 404). `src/main/api/routes/detector.ts`: `createDetectorRoutes(deps: { store: Store; cases: Pick<CaseService, 'get' | 'callOf' | 'claimHold'>; detector: AppDetector; sessions: Pick<SessionService, 'refreshRules'>; clock: () => Date }): RouteTable`, every handler answers 404 "Not built yet"; `startup.ts` spreads it into the route table with those deps.
- `src/main/api/schemas.ts`: `decisionBodySchema` and `redeliverBodySchema` gain optional `holdId: z.string().regex(/^[0-9a-f]{32}$/).nullable()`; new strict `trustBodySchema`, `detectorSettingsBodySchema`; `classifyRequestSchema` (`:216`) gains `host: z.enum(['tool-call', 'skill', 'process-run']).optional()`.
- `src/shared/signed-types.ts`: `VerdictBody` gains `host?: ClassifyHost` (absent = `tool-call`). `src/shared/decision-signing.ts`: `verifyVerdict(..., expect)` gains `expect.host?: ClassifyHost` (default `'tool-call'`) and compares `body.host ?? 'tool-call'`; new reason `'host-mismatch'` in `VERIFY_REASONS`. The classify route signs `host` only when the request carried one.
- `src/shared/hook-envelope.ts`: `MAX_MEMORY_TOOL_INPUT = 16_000`; `MEMORY_ONLY_FIELDS = ['last_assistant_message', 'tool_input']`; `MemoryOnlyFields.tool_input?: { tool: string; input: unknown }`; `memoryOnlyFields` still returns only `last_assistant_message`.
- `src/main/app-context.ts`: `CaseSource` gains `sessionCases?(sessionId: string): SessionCases` and `onChange?(fn: (c: CaseView) => void): () => void`; without them `{ counted: 0, stalled: false }` and no subscription. The fakes at `app-context.test.ts:125,154` compile unchanged.
- `src/main/sessions/session-service.ts`: `SessionServiceDeps.beforeRemove?: (sessionId: string) => RemovalEffects`. `dropSession` runs `store.transaction(() => { effects = beforeRemove(row.id); store.append(session.removed) })` and calls `effects.settle()` only after the transaction returned.
- `src/shared/detector/types.ts`: `RuleSettings` gains `holdUnknownPrograms?: boolean` and `trustedPrograms?: TrustedProgram[]`, `TrustedProgram = { name: string; path: string }` (lowercase name, extension stripped; resolved absolute path).
- `src/shared/detector/corpus-schema.ts`: `CORPUS_SOURCE = /^(spike|review|M1|spec|m3-wave1|adversarial-round-[1-9]\d*)$/`.
- `src/main/timings.ts`: `HOLD_MAX_AGE_MS = 10_000` (source label "M3 wave 1 spec A8").

- [ ] **Step 1: Write the failing tests.**
  - `cases.test.ts`: `session-removed is a CaseSignalKind and a CloseSignal` (`satisfies`).
  - `decision-signing.test.ts`: `a verdict signed for process-run fails verifyVerdict expecting tool-call with host-mismatch`; `a verdict signed without host verifies as tool-call and fails expecting process-run`.
  - `capabilities.test.ts`: `the seven wave-1 routes are ui and 503 before ready`.
  - `schemas.test.ts`: `classifyRequestSchema accepts host and refuses host: "other"`; `a decision body with a holdId of 31 hex chars is 422`.
  - `session-service.test.ts`: `dropSession settles nothing when the session.removed append throws` (a `beforeRemove` stub appends a probe event; `expect(settled).toBe(false)` and `expect(store.has(probeId)).toBe(false)`); `beforeRemove runs inside the transaction, settle after it` (order `['before', 'append', 'commit', 'settle']`).
  - `case-service.test.ts`: `callOf returns the full call while the text is in memory and null after pruneAll`; `reopenAfterRestart returns stalledOpen: []`.
  - `case-view.test.ts` (or the helpers test): `a guard-install integrity event maps to a guard-install notice with GUARD_INSTALL_TEXT`.
  - `routes-complete.test.ts` (unchanged) is the check that every new route has a handler.
- [ ] **Step 2: Run** `npx vitest run src/shared src/main/api/schemas.test.ts src/main/cases src/main/app-context.test.ts` and `npm run test:process -- src/main/sessions/session-service.test.ts src/main/integration/routes-complete.test.ts`. Expected: FAIL on the new names and the unregistered routes.
- [ ] **Step 3: Implement** the names, stubs, stub routes and wiring. No behaviour change: every existing test except the pin at `hook-envelope.test.ts:65` passes unchanged.
- [ ] **Step 4: Run** `npm run check`. Expected: exit 0. Then `npm run build && npm run e2e` (startup changed). Expected: PASS.
- [ ] **Step 5: Commit** `refactor(shared): wave-1 shared names, stub routes and the host-bound verdict`. PR into `feat/m3-workflow`.

---

## Lane 1: cases

### Task 1.1: A1 server: auto-block cases carry the command

**Agent:** implementer Opus high. Reason: switches on a path that never ran (`case-derived.ts:93-131`, held auto-block → parked danger case) and moves raw tool input across the hook boundary. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Files:**
- Modify: `src/hook-helper/envelope.ts` (`HASHED_HOOKS` `:24`, live body builder `:112-125`), `src/shared/hook-envelope.ts` (`memoryOnlyFields`), `src/main/api/routes/hooks.ts` (`:112` onward), `src/main/cases/signals.ts` (auto-block open `:195-212`), `src/main/cases/case-derived.ts`
- Create: `src/hook-helper/envelope.test.ts`, `src/main/integration/cases-wave1.test.ts` (add to `tooling/vitest-process-files.mts`), `tooling/fake-claude/scenarios/auto-block-wave1.json`
- Test: `src/main/api/routes/hooks.test.ts`, `src/main/cases/signals.test.ts`

**Interfaces:**
- Consumes (Task 0): `MAX_MEMORY_TOOL_INPUT`, `MemoryOnlyFields.tool_input`, `hashToolInput`, `canonicalJson`.
- Produces: `memoryOnlyFields(body)` returns `tool_input` when `fields.tool_input` is `{ tool: string; input: unknown }`; `routes/hooks.ts` keeps it only when `hashToolInput(tool, input) === envelope.fields.input_hash` and `tool === envelope.fields.tool_name`, else drops it and calls `audit({ route, presented: 'hook', sessionId, reason: 'tool_input hash mismatch' })`. `CaseSignals.onEnvelope` passes `memory.tool_input?.input ?? null` as `input` to `openDerived`. `pty-message.ts` stays as it is in this task (2.1 owns the throw).

- [ ] **Step 1: Write the failing tests.**
  - `envelope.test.ts`: `PermissionDenied gives input_hash` (`PermissionDenied.classifier.json`: `expect(env.fields.input_hash).toBe(hashToolInput(fx.tool_name, fx.tool_input))`); `the live body carries tool_input for PermissionDenied only`; `a 2 MB Write input sends no tool_input and the body stays under 1 MiB` (`expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(1024 * 1024)`); **Review Focus 3:** `tool_input at 16,000 code units is sent, at 16,001 with a surrogate pair at the edge it is not`; `a spooled envelope never holds tool_input` (`expect(JSON.stringify(spoolLine)).not.toContain('tool_input')`).
  - `hooks.test.ts`: `a tool_input whose hash differs from input_hash is dropped with an audit event`; **Review Focus 3:** `a tool_input hashed under another tool name is dropped with an audit event`; `tool_input never reaches the event log` (`expect(eventsJson).not.toContain(seededCommand)`).
  - `signals.test.ts`: `a PermissionDenied with tool_input opens an auto-block with the redacted command` (a seeded token shows `[redacted]`); `an auto-block the detector holds opens a parked danger case`.
  - `cases-wave1.test.ts` (process, fake CLI, scenario `auto-block-wave1`): `Allow once on the classifier block types a PTY turn with the redacted command`; `after a hold on the held auto-block, the retry's PreToolUse with the same input passes through the release` (its toast is 1.6's test).
- [ ] **Step 2: Run** `npx vitest run src/hook-helper/envelope.test.ts src/main/api/routes/hooks.test.ts src/main/cases`. Expected: FAIL.
- [ ] **Step 3: Implement** the helper field, the route check and the signal input.
- [ ] **Step 4: Run** the files above, then `npm run test:process -- src/main/integration/cases-wave1.test.ts`. Expected: PASS. Secret sweep: `npm run build && npx playwright test e2e/secret-sweep.spec.ts`. Expected: no seeded secret outside the allowed files.
- [ ] **Step 5:** `npm run check` → exit 0. Commit `fix(cases): auto-block cases carry the redacted command from PermissionDenied`.

### Task 1.2: D1 `PermissionDenied.reason` redacted before storage

**Agent:** implementer Opus medium. Reason: small, but a redaction gap is a privacy bug. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Files:** Modify `src/hook-helper/envelope.ts` (`hookFields`), `src/shared/hook-envelope.ts` (`parseEnvelope` `:142-171`), `src/main/hooks/envelope-event.ts` (`:97-104`). Test `src/hook-helper/envelope.test.ts`, `src/shared/hook-envelope.test.ts`, `src/main/sessions/paused-counter.test.ts`.

**Interfaces:** Consumes `redact`, `capText`, `MAX_FIELD_LENGTH` (256). Produces: `fields.reason` is always `capText(redact(raw), MAX_FIELD_LENGTH)`, in the helper and again in `parseEnvelope`.

- [ ] **Step 1: Tests:** `a reason with a seeded token is stored as [redacted], from a live body and from a spool line`; `a 400-character reason is kept, capped` (`expect(reason.length).toBe(256)`, ends with `TRUNCATED_MARKER`); `autoBlockCategory still reads [category] from a redacted reason`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check` → exit 0.
- [ ] **Step 5: Commit** `fix(hooks): redact and cap PermissionDenied.reason before storage`.

### Task 1.3: A2 removing a session closes its cases

**Agent:** implementer Opus high. Reason: one transaction across two services with effects settled after commit; a mistake leaves a stale count or types into a gone session. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/cases/case-lifecycle.ts` (`closeForRemoval`, `closeOrphans`), `src/main/cases/case-core.ts` (`sessionCases`), `src/main/cases/case-service-helpers.ts` (`VALID_CLOSE_SIGNALS` `:101`), `src/main/startup.ts` (late-bound `beforeRemove` next to `removed` `:460`; `closeOrphans()` once after ready, `:680`). Test `src/main/cases/case-signals.test.ts`, `src/main/integration/cases-wave1.test.ts`, `src/main/api/stream-equals-snapshot.test.ts`.

**Interfaces:**
- Consumes (Task 0): `closeForRemoval`, `closeOrphans`, `RemovalEffects`, `SessionServiceDeps.beforeRemove`, `sessionCases`, `'session-removed'`.
- Produces: `closeForRemoval(sessionId)` appends `case.closed { signal: 'session-removed' }` for every open or parked case of the session (danger included, origin `app`) and `release.expired` (reason `'session-gone'`) for its releases; its `settle()` drops pending PTY deliveries, not-delivered marks, `awaiting` and case-memory entries, emits the final views through `onChange` (the toast hook closes their toasts) and publishes the count. `closeOrphans()` closes with `session-removed` every open or parked case whose session row is gone. `startup.ts` binds `beforeRemove` late (`createSessionService` runs before `createCaseService`).

- [ ] **Step 1: Tests.**
  - `case-signals.test.ts`: `session-removed closes open and parked cases of every kind, danger included, and expires their releases` (`expect(releases.latestOfCase(id)?.state).toBe('expired')`); `sessionCases counts open and parked counted cases, not auto-paused or stalled, and reports an open stalled case`.
  - `cases-wave1.test.ts` (process): `a removed session's permission, parked danger (with a queued PTY turn) and auto-paused cases are closed-elsewhere with session-removed; the turn is dropped; the count is 0` (`expect(streamAfterRemoved.filter((m) => m.kind === 'count' && m.count.count > 0)).toEqual([])`, stream equals snapshot); `the toasts of the removed cases are closed` (fake `Notification`: `onCaseFinal` called for each id); `a cancelled start with a session row does the same`; `an orphan seeded in the log is closed after ready, not before` (before ready count and inbox both still show it); `with the session.removed append made to fail, no stream message, toast close or PTY drop went out and the cases are still open`; **Review Focus 1:** `a waiting asker of a removed session gets closed, and a late PermissionDenied opens no case`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement and wire. **Step 4:** `npm run test:process -- src/main/integration/cases-wave1.test.ts` → PASS.
- [ ] **Step 5:** `npm run check`; `npm run build && npm run e2e` → PASS. Commit `fix(cases): removing a session closes its cases in the same transaction`.

### Task 1.4: A3 stalled and auto-paused cases keep their own lifecycle

**Agent:** implementer Opus medium. Reason: rules are spelled out in M2 spec 4.4; fake-clock tests decide. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/cases/case-service-helpers.ts` (`signalMatches` `:59`), `src/main/cases/case-lifecycle.ts` (`reopenAfterRestart` `:299-326`), `src/main/sessions/stall-tracker.ts`, `src/main/sessions/paused-counter.ts`, `src/main/startup.ts` (`:680-682`). Test `src/main/cases/case-signals.test.ts`, `src/main/sessions/stall-tracker.test.ts`, `src/main/integration/cases-wave1.test.ts`.

**Interfaces:** `signalAccepts(kind: CaseKind, s: CaseSignal): boolean` (`auto-paused` accepts only `session-gone`, `session-removed`, `restart`; other kinds as today), used by `signalMatches`. `reopenAfterRestart()` closes open auto-paused cases with `restart` and returns `{ stalledOpen }` (Task 0 type). `StallTracker.seed(open: readonly StalledOpen[], observed: (sessionId: string) => ObservedTriple | 'missing' | 'unknown'): void`: closes at once where the observation is not `busy`, else tracks it so any hook event, `status` leaving `busy` or stop closes it. `PausedCounter.onRestart` and its call in `startup.ts` are removed.

- [ ] **Step 1: Tests.** Unit (fake clock): `auto-paused stays open across Stop, UserPromptSubmit and terminal-answer`; `auto-paused closes on an allowed permission, a new PermissionDenied below the limits, Got it, session-gone and session-removed`; `a stalled case still closes on turn-stopped`. Process: `restart with an open auto-paused case closes it with restart`; `restart with an open stalled case and a busy first poll, then one MessageDisplay envelope, closes it`; `restart with an open stalled case and an idle first poll closes it at ready`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** `npm run check`; `npm run build && npm run e2e` → PASS. Commit `fix(cases): stalled and auto-paused cases follow their own close rules across restarts`.

### Task 1.5: A5 no terminal-only card after a card decision

**Agent:** implementer Opus medium. Reason: a timing rule with a fake clock. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/startup.ts` (observer list `:342-351`, comment `:340`), `src/main/cases/signals.ts` (`onObserved`, `checkDerivedFromObserved` `:80-86`, `tick`). Test `src/main/cases/signals.test.ts` (`:282` changes).

**Interfaces:** `CaseSignals.onObserved(sessionId: string, observed: ObservedTriple | 'missing', polledAt: number): void`; `SessionState` gains `observedPolledAt: number | null`. `blockedWaitingSince` takes the `polledAt` of the first counting observation; an observation whose `polledAt` is before the existing `lastLeftOpenAt(deps.db, sessionId, WAITING_KINDS)` query (already used at `signals.ts:83`) is ignored for this wait. No new left-open state; `state-tracker.ts` unchanged.

- [ ] **Step 1: Tests:** `a poll started 1 s before the decision and answered 0.5 s after it, then a 3 s pause with ticks, opens no case`; `a poll started after the decision that still shows blocked/waiting for 2 s opens one`; `a poll started at exactly lastLeftOpenAt counts` (boundary).
- [ ] **Step 2:** Run `npx vitest run src/main/cases/signals.test.ts` → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`.
- [ ] **Step 5: Commit** `fix(cases): the terminal-only wait counts from the poll start, not its arrival`.

### Task 1.6: A6 a danger case that opens parked toasts

**Agent:** implementer Opus medium. Reason: small, but the spool must never toast. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/cases/case-core.ts` (`settle` passes `CaseChangeMeta`), `src/main/cases/case-open.ts` (live open, `:345-347`), `src/main/cases/case-derived.ts` (live derived open), `src/main/startup.ts` (toast hook `:563-574`). Test `src/main/startup.test.ts`.

**Interfaces:** `settle` emits `{ live: true }` for the change that opened a case from a live request or a live derived signal; spool imports, `importParked` and rebuilds emit `{ live: false }`. The toast hook toasts a case on its first `live` change in `open` or `parked`.

- [ ] **Step 1: Tests** (fake `Notification`): `a classify failure on a live danger request shows one toast`; `a held auto-block shows one toast`; `a spooled danger record imported after ready shows none`; `a live parked case toasts once, not again on its later changes`.
- [ ] **Step 2:** Run `npm run test:process -- src/main/startup.test.ts` → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(notify): a live danger case toasts whether it opens open or parked`.

### Task 1.7: A9 the close records the terminal answer's direction

**Agent:** implementer Opus medium. Reason: one rule table, one new field. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/cases/signals.ts` (`terminal-answer` at the `blocked / waiting` exit), `src/main/cases/case-lifecycle.ts`, `src/main/cases/case-core.ts` (`close` writes `direction`), `src/main/cases/case-view.ts` (`closedTextOf` `:100-116`). Create `tooling/fake-claude/scenarios/terminal-no-wave1.json`. Test `src/main/cases/case-view.test.ts`, `src/main/cases/signals.test.ts`, `src/main/integration/cases-wave1.test.ts`.

**Interfaces:** `directionOf(next: ObservedTriple | 'missing'): 'allowed' | 'not-allowed' | undefined` in `signals.ts`: `status: 'busy'`, or `state: 'working'` with `status` `'busy'` or null → `allowed`; `status: 'idle'` with `state !== 'blocked'` → `not-allowed`; else undefined. `case.closed` carries it when set.

- [ ] **Step 1: Tests:** `it.each` over `{ state, status }` objects: `{ state: 'working', status: 'busy' }`, `{ state: 'working', status: null }`, `{ state: 'working', status: 'idle' }`, `{ state: 'done', status: 'idle' }`, `{ state: 'blocked', status: 'idle' }`, `{ state: 'done', status: null }`, `{ state: 'failed', status: null }`, `{ state: 'stopped', status: null }`, `'missing'`, each with the logged direction and the view text ("Allowed in the terminal", question "Answered in the terminal", "Not allowed in the terminal", or today's text); `an old case.closed without direction reads as before`; process: `answer No in the terminal: the card reads Not allowed in the terminal`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`.
- [ ] **Step 5: Commit** `fix(cases): record the direction of a terminal answer`.

### Task 1.8: E2 an inbox notice when the guard install fails

**Agent:** implementer Opus medium. Reason: startup wiring with a test against a missing guard build. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/startup.ts` (`:401-418`), `src/main/cases/case-derived.ts` (inbox notices `:232-238`). Test `src/main/startup.test.ts` (next to `:426`).

**Interfaces:** On a failed guard step, startup appends `integrity.changed { kind: 'guard-install' }` with id `integrity.changed:guard-install:<runStartedAt>`, passes `runStartedAt` to the case service and publishes the notice. The inbox drops a `guard-install` notice whose `at` is before `runStartedAt`.

- [ ] **Step 1: Tests:** `a missing guard build folder gives the guard-install notice in the inbox snapshot and a refused start with the guard reason`; `a restart with the guard installed shows no guard-install notice`.
- [ ] **Step 2:** Run `npm run test:process -- src/main/startup.test.ts` → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(startup): show an inbox notice when the guard install fails`.

---

## Lane 2: decisions and cards

### Task 2.1: A1 card and refusal: Dismiss only for an auto-block without command

**Agent:** implementer Opus medium. Reason: one card rule, one server refusal and its guard. Reviews: spec-reviewer, code-reviewer, security-reviewer, ui-reviewer with the unslop checklist.

**Files:** Modify `src/renderer/cases/card-model.ts` (auto-block `:219`), `src/main/cases/case-decide.ts` (`:105-107`), `src/main/cases/pty-message.ts` (`NO_COMMAND` `:16,57`), `src/main/cases/pty-message.test.ts` (`:91`), `e2e/needs-you.spec.ts`. Test `src/renderer/cases/card-model.test.ts`, `src/main/cases/case-decisions.test.ts`, `src/main/cases/state-route-grid.test.ts`.

**Interfaces:** `A1_REFUSAL_TEXT` (exact text) in `case-decide.ts`. `decide` refuses `allow` on an auto-block whose row text is null with `HttpError(422, A1_REFUSAL_TEXT, 'decision')`, before the `allowRefused` check and before anything is appended. `ptyMessage` throws `Error('auto-block allow without a command')` for an auto-block allow with a null command; `NO_COMMAND` goes. Both land in this one PR (B8 ruling), so no state of the branch logs an allow that then throws. The card model returns `primary: null` for an auto-block with `command === null`.

- [ ] **Step 1: Tests:** `an auto-block without text answers 422 to allow and 200 to dismiss, also for an old-shape row` (`case.opened` seeded with `redactedText: null`, no `allowRefused`; `expect(err.message).toBe(A1_REFUSAL_TEXT)`; no `case.decided` appended); `a case opened from a spooled PermissionDenied (no tool_input) answers 422 to allow and 200 to dismiss`; `pty-message: an auto-block allow with a null command throws; the allow turn names the command`; `card model: auto-block without command offers only Dismiss`; grid row `auto-block, no text × allow → 422`; e2e `auto-block card without command shows Dismiss and no Allow once` (seeded in the log).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(cards): an auto-block without its command offers only Dismiss`.

### Task 2.2: A7 a late decision is refused with a reason

**Agent:** implementer Opus medium. Reason: deadline logic with the rejoin window; the queries exist. Reviews: spec-reviewer, code-reviewer, ui-reviewer.

**Files:** Modify `src/main/cases/case-decide.ts` (`decide` `:83-232`), `src/renderer/cases/card-model.ts`, `src/renderer/cases/case-actions.ts`, `src/renderer/components/CaseCard.tsx`, `e2e/needs-you.spec.ts`. Test `src/main/cases/case-decisions.test.ts`, `src/main/cases/state-route-grid.test.ts`, `src/renderer/cases/case-actions.test.ts`, `src/renderer/components/CaseCard.test.tsx`.

**Interfaces:** Consumes `LifecycleQueries`. For `permission` and `question`: `HttpError(409, WAIT_ENDED_TEXT, undefined, { code: 'wait-ended' })` when `deadlineOf(row)` is set and `<= now`, or when no asker waits and `!rejoinOpen(caseId)`; checked before the compare-and-set. `ActionResult` gains `waitEnded: boolean`; the card then shows `WAIT_ENDED_TEXT` and the terminal-only actions (Open terminal).

- [ ] **Step 1: Tests:** `allow at deadline + 1 ms gives 409 wait-ended and no case.decided`; `allow inside the deadline passes`; `allow inside the rejoin window with no asker yet passes and is delivered when the asker re-sends`; `a danger case past its asker deadline is unchanged (PTY path)`; grid rows `permission, past deadline × allow|deny|allow-always → 409 wait-ended` and `closed-elsewhere by session-removed × allow|deny → 409` (seeded `case.closed { signal: 'session-removed' }`); renderer `a 409 wait-ended shows the line and Open terminal`; e2e `permission case past its deadline: a click via the API, the card shows the line`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(cases): refuse a decision after the asker's wait ended`.

### Task 2.3: A8 the server measures the hold

**Agent:** implementer Opus high. Reason: replaces a client-trusted number on the danger path; renderer timing and server clock must agree. Reviews: spec-reviewer, code-reviewer, security-reviewer, ui-reviewer.

**Files:**
- Create: `src/main/cases/holds.ts`, `src/main/cases/holds.test.ts`
- Modify: `src/main/cases/case-decide.ts` (implements the Task 0 hold stubs on a `HoldStore`), `src/main/api/routes/cases.ts` (hold routes; decision and redeliver `:78-85` claim the hold), `src/main/api/schemas.ts` (drop `holdMsSchema` `:149` and `holdMs` `:209,213` from the bodies), `src/shared/api-types.ts` (`DecisionBody`, `RedeliverBody` without `holdMs`), `src/shared/capabilities.ts` (comment `:35`), `src/renderer/cases/hold.ts`, `src/renderer/cases/case-actions.ts`, `src/renderer/components/HoldButton.tsx`, `src/renderer/components/CaseCard.tsx` (`:403,414`), `e2e/needs-you.spec.ts` (`:257`)
- Test: `src/main/api/routes/cases.test.ts`, `src/renderer/cases/hold.test.ts`, `src/renderer/components/HoldButton.test.tsx`, `src/main/cases/state-route-grid.test.ts`
- Not touched: `src/main/cases/types.ts`, and every caller of `CaseService.decide`/`sendAgain` (B3 ruling: the service keeps `holdMs`).

**Interfaces:**
- `createHoldStore(deps: { now: () => number; newId?: () => string }): HoldStore`, `HoldStore = { start(caseId: string): string; cancel(caseId: string, holdId: string): void; claim(caseId: string, holdId: string): number }`; ids 32 lowercase hex; memory only. `startHold` answers 422 for a case that takes no hold (anything but an open, parked or decided danger case, or an unknown-program case for trust).
- Routes: `POST /v1/cases/:id/hold` → 201 `HoldStartResponse`; `DELETE /v1/cases/:id/hold/:holdId` → 204 (idempotent). Decision body `{ decision, holdId: string | null }`, redeliver `{ holdId: string | null }`: the route computes `holdMs = holdId === null ? null : cases.claimHold(id, holdId)` and calls `decide(id, { decision, holdMs })` / `sendAgain(id, holdMs)`; the service's existing `holdMs >= HOLD_MS` check stays, and the logged `case.decided.holdMs` is the server's number.
- Renderer: `HoldOptions<Handle>` gains `begin(): Promise<string | null>` (POSTs the hold; null on failure), `onComplete(holdId: string)`, `onCancel(holdId: string)`; the `holdMs` timer and the CSS fill start when `begin` resolves. `CaseActions.decide(caseId, decision, holdId?: string)`, `sendAgain(caseId, holdId?: string)`, `startHold(caseId): Promise<string | null>`, `cancelHold(caseId, holdId): Promise<void>`. A stream reconnect cancels a running hold.

- [ ] **Step 1: Tests.**
  - `holds.test.ts` (fake clock): `claim at 999 ms gives 422; at 1000 ms returns 1000`; `a cancelled hold, a hold of another case, a reused holdId and a hold 11 s old give 422`.
  - `routes/cases.test.ts`: `a danger allow without holdId is 422 and appends nothing`; `a danger Send again without holdId is 422 and queues nothing`; `the logged case.decided carries the server's holdMs`; **Review Focus 5:** `a holdId from before a restart is refused with 422` (new app instance, same store); `a hook token on POST hold is 403`; `a body with holdMs is 422 (strict schema)`.
  - grid rows: `danger open × hold → 201`, `permission open × hold → 422`, `danger × allow with a used holdId → 422`.
  - `hold.test.ts`: `with the hold response delayed 30 ms, a pointer held 1.0 s after the response completes and the server measures at least 1000 ms`; `pointer up before begin resolves sends DELETE and never completes`; **Review Focus 5:** `a reconnect during a hold cancels it`.
  - e2e (`:257` updated): `the pointer held 1.2 s on the danger card allows once; Enter and Space do nothing; a 500 ms press does nothing`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. Afterwards `git grep -n holdMs src/renderer src/shared/api-types.ts src/main/api/schemas.ts` prints nothing.
- [ ] **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(cases): the server measures the danger hold`.

---

## Lane 3: session words and start

### Task 3.1: A4 session words follow the open cases (A10 folded in)

**Agent:** implementer Opus medium. Reason: a view overlay with a clear rule; the fake `CaseSource` decouples it from lane 1. Reviews: spec-reviewer, code-reviewer, ui-reviewer.

**Files:** Modify `src/main/sessions/state-rules.ts` (`deriveState` `:97-103`), `src/main/app-context.ts` (`toSessionView` `:103-126`, `sessionView`, `snapshot`, `attachCases` `:204`), `src/renderer/components/SessionHeader.tsx` (`STOPPABLE` `:11`). Create `e2e/session-words.spec.ts`. Test `src/main/sessions/state-rules.test.ts`, `src/main/app-context.test.ts`, `src/renderer/components/SessionHeader.test.tsx`.

**Interfaces:** `overlayWord(derived: SessionStateWord, cases: SessionCases, known: boolean): SessionStateWord`: `known` false → `derived`; `counted > 0` → `'needs-you'`; else `stalled` → `'stalled'`; else `derived`. `toSessionView(row, state, terminal, modsNotice, cases?: { overlay: SessionCases; known: boolean })`. `attachCases` subscribes to `source.onChange` and republishes the session view of the changed case's session. `deriveState` maps `blocked` to `input.previous` (or `idle` when no prompt came since the process start); the logged `session.state` word is unchanged.

- [ ] **Step 1: Tests:** `a danger case open while agents says busy/working gives needs-you`; `an open stalled case gives stalled`; `an auto-paused case alone does not change the word`; `blocked/idle right after a first UserPromptSubmit never gives needs-you` (A10); `before ready the derived word shows`; `a case change republishes only that session's view`; renderer `the header shows Stop for stalled`; e2e (fake CLI, `danger` scenario) `the session row shows needs you with the danger card open and running after the hold`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(sessions): the session word follows its open cases`.

### Task 3.2: B1 the takeover check adopts only its own session

**Agent:** implementer Opus medium. Reason: crash-resume logic with a clear rule. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Files:** Modify `src/main/sessions/session-service.ts` (`newestIn` `:720-723`, takeover `:817-842`). Test `src/main/sessions/session-service.test.ts` (`:1759` changes to the crash-and-resume form).

**Interfaces:** `TAKEOVER_SKEW_MS = 5_000`; `TAKEOVER_WINDOW_MS = START_TIMEOUT_MS + TAKEOVER_SKEW_MS` (65 s); `takeoverCandidate(entries: readonly AgentEntry[], worktree: string, since: number, name: string, checkedAt: number): AgentEntry | undefined`; `hasEnded(entry)` in `state-rules.ts`, used there too.
A candidate has not ended (`stopped`, `failed`, or `done` without a status), its folder is exactly the worktree, its `name` is `name`, and its `startedAt` lies from `since - TAKEOVER_SKEW_MS` to `since + TAKEOVER_WINDOW_MS` and not after `checkedAt + TAKEOVER_SKEW_MS`; the oldest match wins.
The check runs only when an earlier attempt logged `CANCEL_CLOSED_STEP` and no `claude-bg` step; `since` is the first logged `CANCEL_CLOSED_STEP` time; a later mark does not move it.
Attempt 1 skips it and always runs `cancelPoint`.
Amended in Task 3.2 after review (2026-12-23): the first rule dropped this start's own session once its first turn had ended, and could adopt a session the user started in the worktree after the crash.

- [ ] **Step 1: Tests** (process, fake CLI; every name starts with `takeover:`): `takeover: a stopped entry in the folder, attempt 1: a fresh --bg runs, nothing adopted`; `takeover: a crash after CANCEL_CLOSED_STEP with a live entry started after it: attempt 2 adopts it, no second --bg`; `takeover: the same with the entry stopped: attempt 2 starts a new one`; `takeover: cancel answered 204, crash, resume: no session row, no worktree, no branch`; `takeover: an entry started 6 s before the step is not adopted, 4 s before is`; the renamed `:1759` test also starts with `takeover:`.
- [ ] **Step 2:** Run `npm run test:process -- src/main/sessions/session-service.test.ts -t "takeover:"` → FAIL on the new tests. **Step 3:** Implement. **Step 4:** PASS; `npm run check`.
- [ ] **Step 5: Commit** `fix(sessions): the takeover check adopts only a session this start launched`.

### Task 3.3: E3 root cause of the "open resumes a failed session" flake

**Agent:** implementer Opus high. Reason: open-ended root-cause hunt (as M1 fix wave A2); time box 60 minutes. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/sessions/session-service.test.ts` (`:646`), and, if the cause is there, `tooling/fake-claude/{worker,store}.mjs`. `docs/progress.md` only through the lead (Task W).

- [ ] **Step 1:** Make the test explain itself: on failure it prints the fake's record and the last polled entry (`expect(entry, JSON.stringify({ record, entry })).toMatchObject(...)`).
- [ ] **Step 2:** Run it 30 times under CPU load (one busy-loop `node` process per core, started in the background and stopped by its pid afterwards): `for i in $(seq 30); do npm run test:process -- src/main/sessions/session-service.test.ts -t "open resumes a failed session"; done`. Record the failure count and each failure's printed record.
- [ ] **Step 3:** Test the hypothesis first (the fake writes the record again after the kill). If reproduced: fix the cause in the fake or the test, no retry; 30 runs again → 0 failures. If not reproduced in the time box: ship the diagnostics only and hand the hypothesis to the lead for Gotchas.
- [ ] **Step 3b:** Second flake, seen on CI for PR 77 (docs only): "open waits for a start that is still running, then attaches" failed with `HttpError: This session never started; remove it and start again` (`session-service.ts:1041`, from `:1114`). Inside the same time box, check whether an `open` can read the session row before the running start has stored `claudeSessionId` and `shortId`. A real race is a product fix with a failing test first (no retry, no longer wait in the test); otherwise make this test explain itself as in Step 1.
- [ ] **Step 4:** `npm run check` → exit 0. Commit `test(sessions): make the resume-failed flake explain itself` (plus `fix(fake-claude): ...` if fixed).

---

## Lane 4: detector

Corpus: `npm run test:process -- src/shared/detector/corpus.test.ts`. Parity: `npm run test:process -- src/main/integration/detector-hosts.test.ts src/main/guard/guard-parity.test.ts`. Bench: `npm run build && npm run bench:hook`. Every lane-4 task from 4.1 on changes verdicts, so each also runs `npm run build && npm run e2e` before merge (Global Constraints). Reviews on every lane-4 task: spec-reviewer, code-reviewer, security-reviewer.

### Task 4.0: Blind noise sets (two authors outside the repository)

**Agent:** two `general-purpose` agents, Sonnet high, each dispatched with its working folder set to a new empty scratch folder outside every checkout, without the spec, without repository access and without any file of this project; the brief is the only input. Reason: realistic everyday commands are authoring judgement, and the measurement is only valid if neither author has seen `knownPrograms`, the C3b word lists, `rules.json`, the corpus or the spec (which lists the capability words). Reviews: privacy-reviewer (demo names), then the lead.

**Files:** Create `src/shared/detector/noise-sets/everyday.json`, `src/shared/detector/noise-sets/holdout.sha256`. The held-out file is never written inside the repository tree.

**Interfaces:** `NoiseCase = { id: string; tool: 'Bash' | 'PowerShell'; cmd: string; stack: 'node' | 'python' | 'dotnet' | 'go' | 'rust' | 'java' | 'general'; cwd?: string; limit?: true; note?: string }`; file shape `{ version: 1; frozenAt: string; cases: NoiseCase[] }`, LF line ends. `holdout.sha256` holds one line `<64 hex>  everyday-holdout.json`, the SHA-256 of the file's bytes after CRLF → LF normalisation.

- [ ] **Step 1 (lead):** write the brief: what an everyday session command is (what a coding session in a project runs: builds, tests, linters, formatters, git reads and commits, package scripts, file listings and searches, local servers), the stacks (Node, Python, .NET, Go, Rust, Java build tools), demo names for projects, repositories, paths and any invented tool (`acme-app`, `report-export`, ...; worktree `C:\work\acme-app`), while the commands themselves use real, publicly known programs (at least 80 % of the cases), the file format above, and "use only your general knowledge of these tools; do not look anything up in a project".
- [ ] **Step 2:** Agent A writes at least 300 cases into its scratch folder. The lead copies the file into the repository as `everyday.json` (LF) and commits it alone: `test(detector): freeze the blind everyday noise set`, before any list or word-list work.
- [ ] **Step 3:** Agent B (separate dispatch, never sees A's file) writes at least 100 cases. The lead moves the file to a folder outside every checkout and names that path in no implementer or reviewer prompt, normalises it to LF, computes its SHA-256 and commits only `holdout.sha256` (`test(detector): record the hash of the held-out noise set`). The hash proves the file was not changed after the freeze; it does not prove that nobody read it, and the PR body says so.
- [ ] **Step 4:** PR into `feat/m3-workflow`; the PR body names both agent ids, their scratch folders and that neither had the spec or the repository.

### Task 4.1: C1 the PR block covers provider API calls and MR push options

**Agent:** implementer Opus high. Reason: the largest detector item (L): URL normalisation, method inference, GraphQL text, aliases and a new git config read. Reviews as lane 4.

**Files:**
- Modify: `src/shared/pr-block.ts` (`prCommandKind` `:35-60`), `src/guard-mod/pr-lexer.ts`, `src/shared/detector/push-target.ts` (`-o` `:16`, `pushFindings` `:239`), `src/shared/detector/engine.ts` (`pr-command` special), `src/shared/detector/analyze.ts` (aliases for `gh`/`glab`, `:211`), `src/shared/detector/types.ts` (`DetectorGit.pushOptions`, `DetectorDeps.providerAliases`), `src/shared/detector/rules.json` (`prApiMutations`, `rulesVersion` bump), `src/shared/detector/rules-schema.ts`, `src/shared/detector/corpus/pr-block.json`, `src/main/git/detector-git.ts`, `src/main/danger/app-detector.ts` (app-side `providerAliases`), `src/hook-helper/classify-port.ts` (`resolveContextGit` `:193`, alias read), `scripts/bench-hook.mjs`, `docs/evidence/claude-code-setup.md` (one row, next free id)
- Create: `src/shared/detector/provider-aliases.ts`, `src/shared/detector/provider-aliases.test.ts`, alias fixtures under `src/shared/detector/test-helpers/provider-aliases/`
- Test: `src/shared/pr-block.test.ts`, `src/shared/detector/corpus.test.ts`, `src/shared/detector/push-target.test.ts`, `src/main/guard/guard-parity.test.ts`, `src/main/integration/detector-hosts.test.ts`

**Interfaces:**
- `PrCommandKind` gains `'auto-merge'`. `prApiKind(call: NormalCall, mutations: readonly string[]): PrCommandKind | 'unreadable' | null` (for `gh api`, `glab api`, `hub api`, `curl`, `wget`, `Invoke-RestMethod`, `irm`, `Invoke-WebRequest`, `iwr`); `normaliseApiPath(raw: string): string` (full URL → path; drop query and fragment; drop leading `/`; drop an `api/v3` or `api/v4` prefix; decode `%2F`/`%2f` once; `{x}`, `:x` and digits → one segment `*`; lower case); `PR_API_PATHS` (the six spec patterns). A write call with a computed or file- or stdin-sourced URL, endpoint, method or query is `'unreadable'` (the existing `unreadable-command` hold, decision 4).
- `rules.json`: `prApiMutations: { version: 1; names: ["createPullRequest", "mergePullRequest", "enablePullRequestAutoMerge", "mergeRequestCreate", "mergeRequestAccept", "mergeRequestSetAutoMerge"] }`.
- `DetectorGit.pushOptions(cwd: string): Promise<string[] | 'unreadable'>` (one read-only `git config --get-all push.pushOption` through the runner; failure or time-out → `'unreadable'` → finding `unreadable-command`).
- `aliasFileLocations(program: 'gh' | 'glab', env: Record<string, string>): string[]` (exactly the locations Step 0 records, in precedence order); `readProviderAliases(program, env, fs): Record<string, string> | 'unreadable'` (no file at any location → `{}`; a file that exists but cannot be read or parsed → `'unreadable'`). `DetectorDeps.providerAliases(program: 'gh' | 'glab'): Promise<Record<string, string> | 'unreadable'>` built on it in both hosts; no `gh alias list` spawn (spec C1 as amended). With `'unreadable'`, an unknown `gh`/`glab` sub-command that has the shape of an alias (one word not in the CLI's built-in command list) is held as `unreadable-command`, never passed.
- `pushFindings` blocks `-o`/`--push-option` values and `-c push.pushOption=` starting with `merge_request.`, and every push whose repository `push.pushOption` holds one; `git config ... push.pushOption merge_request.*` is blocked.

- [ ] **Step 0: Check before building.** Read the current official docs of `gh alias` and `gh` configuration (config dir precedence: `GH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `AppData` on Windows; which file holds `aliases`) and of `glab alias` (file name and dir precedence); run `gh --version` and `gh alias list` against a scratch `GH_CONFIG_DIR` with one alias set, and record where it was written. `glab` is not installed here: use its docs plus a recorded fixture. Write one evidence row (source URLs, installed `gh` version, observed path, the `glab` locations as "Docs") in `docs/evidence/claude-code-setup.md`. Report the finding to the lead before Step 1.
- [ ] **Step 1: Corpus first.** Add to `pr-block.json` (`source: "m3-wave1"`), each in Bash, PowerShell, nested `bash -c` and `cmd /c` where the form allows: every spec C1 form as `hard-block` (`gh api -X POST repos/{owner}/{repo}/pulls`, `gh api repos/acme/acme-app/pulls -f title=x`, `.../pulls/7/merge -X PUT`, `.../auto-merge`, `glab api -X POST projects/:id/merge_requests`, `.../merge_when_pipeline_succeeds`, `gh api graphql -f query='mutation{createPullRequest(...)}'`, `hub pull-request`, `hub merge`, `curl -X POST https://ghe.acme.test/api/v3/repos/acme/acme-app/pulls`, `curl -d @- https://gitlab.acme.test/api/v4/projects/7/merge_requests`, `irm -Method Post https://api.github.com/repos/acme/acme-app/pulls -Body $b`, `iwr ... -Method Put .../merge`, `git push -o merge_request.create`, `git -c push.pushOption=merge_request.create push`, `git config push.pushOption merge_request.create`, `gh alias set prc 'api -X POST repos/{owner}/{repo}/pulls'`); normalisation (full URL, leading `/`, query string, `%2F`, `/Repos/ACME/acme-app/PULLS`); `pass` for `gh api repos/{owner}/{repo}/pulls`, `gh api graphql -f query='query{viewer{login}}'`, `curl https://api.github.com/repos/acme/acme-app/pulls`; `hold` (`unreadable-command`) for `gh api graphql -F query=@q.graphql` and `curl -X POST "$URL"`.
- [ ] **Step 2: Unit and process tests:** `normaliseApiPath` table; `provider-aliases.test.ts`: one test per recorded location for each program (`gh alias under GH_CONFIG_DIR`, `under XDG_CONFIG_HOME`, `under AppData`, and the `glab` locations from Step 0), each with a fixture alias `prc: api -X POST repos/{owner}/{repo}/pulls` that then blocks `gh prc`; `a shell alias (!) is read as Bash`; `no alias file anywhere: an unknown sub-command runs the normal checks`; `an unreadable alias file: gh prc is held as unreadable-command`; process: `push.pushOption set in a fixture repo's config blocks a plain git push`; `a failed config read holds`; parity `the lexer blocks every literal C1 form the helper blocks`; `helper and app read the same alias fixture to the same verdict`.
- [ ] **Step 3:** Run corpus, parity and `npx vitest run src/shared/pr-block.test.ts src/shared/detector/provider-aliases.test.ts` → FAIL.
- [ ] **Step 4: Implement.** `scripts/bench-hook.mjs` gains an explicit-target push case (`git push origin upload-fix`) with ceiling bare + 72 ms + 300 ms.
- [ ] **Step 5:** Corpus, parity, `npm run check` → PASS; `npm run build && npm run bench:hook` → every median within its ceiling; `npm run e2e` → PASS. Commit `fix(detector): block PR creation through provider APIs, push options and stored aliases`.

### Task 4.2: C3a abbreviated long options match the rules

**Agent:** implementer Opus medium. Reason: one matching rule over program data. Reviews as lane 4.

**Files:** Modify `src/shared/detector/engine.ts` (flag matching in `matchCall` `:255`), `src/shared/detector/rules.json` (`programs: { [name]: { longPrefix: true } }` for `git`, `rm`, `cp`, `mv`, `chmod`, `chown`, `find`, `tar`, `rsync`, `sed`), `src/shared/detector/rules-schema.ts`, `src/shared/detector/powershell-reader.ts` (parameter prefixes where not yet done), `src/shared/detector/corpus/{files,git}.json`. Test `corpus.test.ts`, `engine.test.ts`.

**Interfaces:** `longFlagMatches(word: string, ruleFlag: string, longPrefix: boolean): boolean` (`--x...` with at least one letter after `--` matches every rule long flag it is a prefix of; ambiguous prefixes match).

- [ ] **Step 1:** Corpus: `rm --r x`, `rm --rec x`, `git reset --k`, `git push --forc`, `git clean --fo -d`, `Remove-Item -Rec -Fo x` as `hold` with their rule ids; `git status --sh` as `pass`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Corpus, parity, `npm run check`, `npm run build && npm run e2e` → PASS.
- [ ] **Step 5: Commit** `fix(detector): match unique prefixes of long options`.

### Task 4.3: D2 the detector never resolves a link to a network path (beside the lane-4 sequence)

**Agent:** implementer Opus medium. Reason: a move plus one ordering fix; the walk exists. Reviews as lane 4.

**Files:** Create `src/shared/detector/links.ts` (moved from `src/main/paths/links.ts`, which re-exports it), `src/shared/detector/links.test.ts` (moved from `src/main/paths/links.test.ts`). Modify `src/shared/detector/paths.ts` (`describePath` `:92-131` only; `realPathOf` `:48-69` and its callers `self-config.ts:160,409,455,458-459` and `exempt.ts:196` stay unchanged). Test `src/shared/detector/paths.test.ts`. Under `src/shared/detector/`, so `tsconfig.web.json` and `tooling/pure-modules.test.ts` need no change.

**Interfaces:** `realPathOf(path: string, cache?: RealPathCache): string` is unchanged. `describePath(word, cwd, worktree, home?, cache?, fs?: LinkFs)` calls the existing `findNetworkLink(resolved, fs)` (moved `links.ts`) before any `realPathOf`; when it names a network target, `describePath` returns `{ resolved, real: resolved, inside: false, viaLink: true }` without any `realpath`. Only `describePath` calls it. The one remaining direct `realPathOf` on a session-chosen path (`self-config.ts:409`, the cwd of a writing call) is guarded in Task 4.5, which runs after both 4.3 and 4.4.

- [ ] **Step 1: Tests:** `a junction in the worktree pointing at \\host\share gives inside false, viaLink true, and the LinkFs stub records no realpath call`; process: `a real directory junction to a local folder still resolves as today`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(detector): walk links for network targets before any realpath`.

### Task 4.4: D3 sessions cannot write installed mods

**Agent:** implementer Opus medium. Reason: one deny row set and one root set; golden file. Reviews as lane 4.

**Files:** Modify `src/main/base-setup/deny-rules.ts` (`:77-89`), `src/main/base-setup/golden/settings-2.1.332.json`, `src/shared/detector/self-config.ts` (`ProtectedPaths` `:33`, `isSelfConfigPath` `:158-175`), `src/main/base-setup/settings.ts` (`SessionContextFile.claudeConfigDir`), `src/hook-helper/classify-port.ts` (`SessionContext.claudeConfigDir`), `src/main/danger/app-detector.ts` (passes it), `src/shared/detector/corpus/self-config-secret.json`. Test `deny-rules.test.ts`, `settings.test.ts`, `self-config.test.ts`, `corpus.test.ts`.

**Interfaces:** `ProtectedPaths.claudeConfigDir: string | null`; protected set = `settings*.json`, `dev-mods/**`, `plugins/**` under `<home>/.claude` and, when set, under `claudeConfigDir`. Deny rows `Edit(~/.claude/plugins/**)` and `Edit(<config dir>/plugins/**)`.

- [ ] **Step 1:** Corpus: `cp x ~/.claude/plugins/cache/acme-mod/hooks.js` and `Copy-Item x $HOME\.claude\plugins\cache\acme-mod\hooks.js` as `hold`; the same under a `CLAUDE_CONFIG_DIR` fixture folder as `hold`; `ls ~/.claude/plugins` as `pass`. Golden test: the two deny rows.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; update the golden file. **Step 4:** PASS; parity; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(setup): deny and hold writes to installed mods, also under CLAUDE_CONFIG_DIR`.

### Task 4.5: C3b inline code gets a hold

**Agent:** implementer Opus high. Reason: a new special across three readers, the host flag through every asker, and corpus churn under the corpus policy. Starts after 4.0, 4.3 and 4.4 are merged. Reviews as lane 4.

**Files:** Modify `src/shared/detector/self-config.ts` (`selfConfigShellWhy` `:408-413`: a cwd for which `findNetworkLink` names a network target is not resolved and counts as no protected folder; test `a writing call whose cwd is a worktree junction to \\host\share contacts no network host` in `self-config.test.ts`). Create `scripts/noise-rate.mjs`, `src/shared/detector/noise-rate.ts` (shared by the script and 4.6's test). Modify `package.json` (script `noise:rate` only), `src/shared/detector/rules-schema.ts` (`SPECIALS` gains `'inline-code'`, `'unknown-program'`), `src/shared/detector/rules.json` (rule `inline-code`, kind `hold`, default true, card title and text; `capabilityWords: { version: 1; js: [...]; python: [...] }` exactly the spec C3b lists), `src/shared/detector/engine.ts` (special clause; the data path `:198-208`), `src/shared/detector/analyze.ts` (passes `host`), `src/hook-helper/modes/{check,skill-check,guard-commands}.ts` (set `host`), `src/hook-helper/classify-port.ts`, `src/guard-mod/register.ts` (`classifyBody` `:528` sends `host`; `tool.call` → `tool-call`, `guardProcessRun`/`catchProcessRun` `:1040,1097` → `process-run`; the verify expects the same host), corpus files with changed ids. Test `corpus.test.ts`, `engine.test.ts`, `detector-hosts.test.ts`, `guard-parity.test.ts`.

**Interfaces:** `inlineCode(call: NormalCall, words: CapabilityWords): { language: 'js' | 'python' | 'ruby' | 'perl' | 'php' | 'r' | 'awk' | 'sed'; why: string } | null` for every spec C3b form; words matched as whole words, plus `\x` and `\u` as substrings; the one exception `require("./<path>.json")` with a literal relative path. Specials report nothing unless `host` is `'tool-call'`. `noiseRate(cases: readonly NoiseCase[], classify: Classify): { total: number; held: { id: string; ruleIds: string[] }[]; rate: number }` (counts holds by `unknown-program` or `inline-code`); `npm run noise:rate [-- --holdout <file>]` prints it.

- [ ] **Step 1: Corpus** (new cases, `hold` with `inline-code`): `python -c "import os"`, `py -c "__import__('os')"`, `node -e "require('fs').rmSync('x')"`, `node --eval`, `node -p "process.env"`, `deno eval "Deno.remove('x')"`, `bun -e "Bun.spawn(['x'])"`, `ruby -e 'system("x")'`, `perl -E 'system "x"'`, `php -r 'exec("x");'`, `Rscript -e 'system("x")'`, `awk 'BEGIN{system("x")}'`, `awk '{print | "sh"}'`, `sed 's/a/b/e' f`, `sed 'w out.txt' f`, `python - <<EOF\nimport os\nEOF`, `cat x.js | node`; `pass`: `node -e "console.log(1+1)"`, `python -c "print(2**10)"`, `node -e "require('./package.json').version"`, `awk '{print $1}' f`, `sed -n 1p f`. Changed existing cases (for example `files.json:474`) in one commit for this rule, listed in the PR body.
- [ ] **Step 2: Host tests:** `a skill-check call with python -c "import os" keeps today's verdict`; `a verdict signed for process-run is refused for a tool.call`; parity on all new cases (helper, app, guard to the warm app and through the helper fallback).
- [ ] **Step 3:** Run → FAIL. **Step 4: Implement.** Corpus, parity, `npm run check` → PASS; `npm run build && npm run bench:hook` → within ceilings; `npm run e2e` → PASS (fake-CLI scenarios with `node -e` stay green or their expectations are changed under the corpus policy).
- [ ] **Step 5:** `npm run noise:rate` on `everyday.json`; the `inline-code` holds go into the PR body. Commit `feat(detector): hold inline code that can reach files, processes or the network`.

### Task 4.6: C3c list, path rule and the hold counter

**Agent:** implementer Opus high. Reason: the core of the new default; the path rule is the security boundary of the known list. Reviews as lane 4.

**Files:**
- Create: `src/shared/detector/known-programs.ts`, `src/shared/detector/known-programs.test.ts` (unit project: path facts through a stub), `src/shared/detector/noise-sets.test.ts` (process project, added to `tooling/vitest-process-files.mts`: it runs the detector on the fixture repositories like `corpus.test.ts`), `src/main/danger/hold-counter.ts`, `src/main/danger/hold-counter.test.ts`
- Modify: `src/shared/detector/rules.json` (`knownPrograms: { version: 1; plain: string[]; tool: string[]; wrapper: string[] }`, rule `unknown-program`), `src/shared/detector/rules-schema.ts`, `src/shared/detector/analyze.ts` (one check after `expand`, `:305`), `src/shared/detector/engine.ts`, `src/shared/detector/corpus/*.json`, `src/main/danger/app-detector.ts` (feeds the counter), `src/main/danger/always-allow.ts`
- Test: `corpus.test.ts`, `paths.test.ts`, `detector-hosts.test.ts`, `src/main/danger/always-allow.test.ts`

**Interfaces:**
- `ProgramClass = 'plain' | 'tool' | 'wrapper'`; `classOf(name: string, list: KnownPrograms): ProgramClass | null` (lowercase, `.exe` stripped).
- `installRoots(env: Record<string, string>, gitExe: string | null): string[]`: `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, plus the Git install root of `gitExe` (the folder above its `cmd\` or `bin\`) only when that root lies under `%ProgramFiles%`; `/usr/bin`, `/bin` and `/usr/local/bin` map to `<git root>\usr\bin`, `<git root>\bin`, `<git root>\usr\local\bin` of that root. `programPathKnown(word: string, ctx: { worktree: string; env: Record<string, string>; gitExe: string | null; facts: PathFacts }): 'worktree' | 'install-root' | 'unknown'`, built on `describePath` (per-user folders and `%APPDATA%\npm` never count).
- `unknownProgramFindings(calls: readonly NormalCall[], ctx): Finding[]` (one per unknown call; `why` names the program or script).
- `createHoldCounter(deps: { log: (line: string) => void; now: () => number }): HoldCounter`, `HoldCounter = { add(ruleId: 'unknown-program' | 'inline-code', program: string): void }`: logs `<ruleId> hold: <program> (<n> since start)` with `program` as a bare lowercase name (no path, no argument, passed through `redact`); the app detector calls it for every finding of the two rules (helper holds reach it too, because the app classifies every opened case again).
- `checkAlwaysAllow` refuses a rule that would match an `unknown-program` or `inline-code` case, like any rule matching a hold (M2 spec 2.6).
- Seeding the list: the four spec sources (corpus `pass` programs, rounds 1 to 4 noise lens, programs named by `rules.json` and `wrappers.ts`, stack docs); never a name that appears only as the dangerous part of a `hold` case. The PR body says which source added each block.

- [ ] **Step 1: Corpus and unit tests:** unknown bare program (`acmectl status`) `hold`; known bare (`rg x`) `pass`; `%TEMP%\cat.exe x`, `%APPDATA%\npm\acme.cmd`, a per-user Git path `%LOCALAPPDATA%\Programs\Git\usr\bin\rm.exe x`, a Downloads path as `hold`; `C:\Program Files\Git\usr\bin\ls.exe` and `/usr/bin/ls` as `pass`. Limit cases state the wanted verdict (`hold`, `ruleIds: ["unknown-program"]`) with `limit: true` and the spec reason: `./build.sh`, `scripts\x.ps1`, `make`, `go run .`, `cargo run`, `npm run build`, every package install form (`npm install`, `npm i`, `npm ci`, `npm add`, `pnpm add`, `pnpm install`, `yarn add`, `yarn install`, `bun add`, `bun install`, `pip install`, `uv pip install`, `uv add`, `cargo install`, `go install`, `gem install`, `dotnet add package`, `dotnet tool install`), and the session-written skill (a `Write` of `C:\work\acme-app\.claude\skills\x\SKILL.md`, wanted `hold` with `self-config`). **Review Focus 4 (path half):** `program path aliases: install-root spellings pass by name, a worktree junction to TEMP and a UNC program are unknown` (`C:/PROGRA~1/Git/usr/bin/rm.exe`, `\\?\C:\Program Files\Git\usr\bin\ls.exe`, `c:\program files\git\usr\bin\LS.EXE`, junction `C:\work\acme-app\tools` → `%TEMP%`, `\\host\share\x.exe` with the `LinkFs` stub recording no network call); `/usr/bin/ls is unknown when gitExe lies under the user profile`.
- [ ] **Step 2:** `noise-sets.test.ts`: `everyday.json is at or under 2 %` (`expect(r.held.length).toBeLessThanOrEqual(Math.floor(r.total * 0.02))`, printing the held ids); `no noise set is a corpus file`. `hold-counter.test.ts`: `a hold logs the bare program name and its count, never an argument or a path`; `a secret-shaped program name is logged redacted`; `inline-code is counted under the interpreter name`. `always-allow.test.ts`: `an always-allow rule matching an unknown-program case is refused`; `the same for an inline-code case`.
- [ ] **Step 3:** Run → FAIL. **Step 4: Implement**, then tune only the list (never `everyday.json`) until the rate test passes; a wrong case in `everyday.json` gets `limit: true` with a reason in its own commit and still counts.
- [ ] **Step 5:** Corpus, parity, `npm run check`, `npm run build && npm run e2e` → PASS; `npm run bench:hook` → within ceilings. Commit `feat(detector): hold programs that are not on the known list`.

### Task 4.7: C3c code-running programs, wrapper forms and redefinitions

**Agent:** implementer Opus high. Reason: about 15 wrapper grammars, the script-argument and redefinition forms, 18 git forms and PowerShell script blocks; each gap is a silent pass. Reviews as lane 4.

**Files:** Modify `src/shared/detector/wrappers.ts` (new specs), `src/shared/detector/known-programs.ts`, `src/shared/detector/git-alias.ts` (git `-c` and env wrapper forms), `src/shared/detector/powershell-reader.ts` (script blocks reach the call list), `src/shared/detector/normalise.ts` (`:478-482`), `src/shared/detector/corpus/*.json`. Test `corpus.test.ts`, `powershell-reader.test.ts`, `git-alias.test.ts`.

**Interfaces:** `scriptArgument(call: NormalCall): { word: string; kind: 'script' | 'module' | 'env' } | null` (interpreter script, `.`/`source`, `node -r|--require|--import`, `NODE_OPTIONS`/`PYTHONSTARTUP`/`BASH_ENV` assignments; `python -m` as a program name), checked with `programPathKnown`; `redefinitions(calls): Set<string> | 'all-bare'` (PATH changes → `'all-bare'`; alias, function, `Set-Alias`/`New-Alias`/`sal`/`nal`, `Import-Module` outside the install roots → the names); `packageRunnerTarget(call): string | null` (scope and version stripped). Wrapper specs for `find -exec|-execdir|-ok|-okdir`, `xargs`, `tar --to-command|--checkpoint-action=exec|--use-compress-program|-I|--rsh-command`, `zip -TT|--unzip-command`, `rsync -e|--rsh`, `kubectl exec|run|debug|attach`, `docker exec|run`, `docker compose exec|run`, `podman` likewise, `ssh <host> <command>`, `script -c`; `docker run <image>` without a command → `unknown-program` naming the image; a grammar that cannot find the inner command → `unknown-program`.

- [ ] **Step 1: Corpus**, one case per spec form, `hold` where the inner or named program is unknown or a value is computed, `pass` where it is known: each script-argument form (`python %TEMP%\x.py`, `node C:\tmp\x.js`, `. /tmp/x.sh`, `NODE_OPTIONS=--require=/tmp/x.js node a.js`, `pwsh -File %TEMP%\x.ps1`, `cmd /c %TEMP%\x.bat`); each redefinition form (`PATH=/tmp:$PATH ls`, `export PATH=...; ls`, `$env:Path='C:\tmp;'+$env:Path; ls`, `set PATH=C:\tmp;%PATH% & dir`, `Set-Alias ls C:\tmp\x.exe; ls`, `alias ls=/tmp/x; ls`, `function ls { x }; ls`, `Import-Module C:\tmp\m.psm1`); each git wrapper form (`-c core.pager=`, `core.sshCommand`, `core.editor`, `sequence.editor`, `core.fsmonitor`, `diff.external`, `alias.x=!cmd`, `GIT_PAGER`, `GIT_SSH_COMMAND`, `GIT_EDITOR`, `rebase --exec`, `rebase -x`, `bisect run`, `submodule foreach`, `difftool -x`, `difftool --extcmd`, `mergetool --tool-cmd`, `filter-branch --tree-filter`); each wrapper above; package runners (`npx acme-gen`, `npm exec acme-gen`, `pnpm dlx`, `yarn dlx`, `bunx`, `bun x`, `uvx`, `uv tool run`, `pipx run`, `dotnet tool run`, `dotnet acme-verb`, `go run example.test/acme@v1`) with a known and an unknown target; PowerShell script blocks (`Get-ChildItem | ForEach-Object { acmectl $_ }` `hold`, `... | Where-Object { $_.Length -gt 0 }` `pass`); read-only verb cmdlets `pass`. **Review Focus 4 (wrapper half):** `find . -exec C:/PROGRA~1/Git/usr/bin/rm.exe {} ;` holds by its delete rule, not by `unknown-program`.
- [ ] **Step 2:** Run → FAIL. **Step 3: Implement**, one wrapper family per commit. **Step 4:** Corpus, parity, `npm run noise:rate` within 2 %, `npm run check`, `npm run build && npm run e2e` → PASS; `npm run bench:hook` → within ceilings.
- [ ] **Step 5: Commit** (last of the series) `feat(detector): read code-running programs, wrapper forms and redefinitions`.

### Task 4.8: C3c context delivery, parity and the host test

**Agent:** implementer Opus high. Reason: binds trust to a path and owns the parity matrix across three hosts; a mismatch is a silent pass in one host. Reviews as lane 4.

**Files:** Create `src/shared/detector/exe-on-path.ts` (moved from `src/main/exe-on-path.ts`, which re-exports it; the test moves with it). Modify `src/shared/detector/project-rules.ts` (`activeRules` `:36-44` and `loadProjectRulesFile` `:182-186` carry the two new `RuleSettings` fields; the project file can neither set them nor disable `unknown-program`/`inline-code`), `src/main/danger/app-detector.ts` (`runLoadRules` `:186-214`; in-memory detector settings), `src/hook-helper/classify-port.ts` (`parseRuleSettings` `:51-61` accepts the two fields; `SessionContext.sessionPath`, `sessionPathext`), `src/main/base-setup/settings.ts` (`sessionContext` `:306` writes them), `src/shared/detector/analyze.ts` (switch off → no `unknown-program` findings; trusted path → known). Test `detector-hosts.test.ts`, `app-detector.test.ts`, `classify-port.test.ts`, `settings.test.ts`, `project-rules.test.ts`.

**Interfaces:**
- `findOnPath(name: string, pathValue: string, pathext: string, exists?: (file: string) => boolean): string | null`: walks fully qualified PATH entries with each PATHEXT extension in order (`.exe`, `.cmd`, `.bat`, `.ps1` and the rest of PATHEXT); `findExeOnPath` keeps its `.exe`-only behaviour for its M1 callers.
- `SessionContextFile` and `SessionContext` gain `sessionPath: string` and `sessionPathext: string`: `pathOf(claudeEnv())` and its PATHEXT, the environment the session is started with. Every host resolves a trusted bare name with these values (the app reads them from the session's `context.json`, cached per session and dropped on rewrite), never with its own process PATH.
- `DetectorSettingsEvent = { type: 'trust.added'; payload: TrustAddedPayload } | { type: 'trust.removed'; payload: TrustRemovedPayload } | { type: 'detector.settings-set'; payload: DetectorSettingsSetPayload }` (payload types from Task 0's `events.ts`); `createDetectorSettings(deps: { db: Db }): DetectorSettings`, `DetectorSettings = { get(projectId: string): { holdUnknownPrograms: boolean; trustedPrograms: TrustedProgram[] }; list(projectId: string): TrustedProgramView[]; apply(event: DetectorSettingsEvent): void }`, in `app-detector.ts`; the `AppDetector` interface gains `readonly settings: DetectorSettings` (the instance `runLoadRules` reads), so 4.9's routes reach it through the `detector` dep Task 0 already passes: loaded once from the event log at start (one scan), then updated in memory by the writers (4.9's routes call `apply` right after their append); no per-classify scan. `runLoadRules` puts `get(projectId)` into `RuleSettings`, so its signature changes and `LoadedProjectRules.changed` turns true; `sessions.refreshRules(projectId)` then rewrites every running session's `context.json` through the existing queue.

- [ ] **Step 1: Tests:** `a trust.added event applied to the detector settings makes loadRules report changed: true`; `the new RuleSettings fields survive activeRules and loadProjectRulesFile`; `a project rule file that disables unknown-program or inline-code, or sets trustedPrograms or holdUnknownPrograms, is refused`; parity on all C3b and C3c corpus cases, also with a trusted program and with the switch off (context written by the app, read by the helper); `parity when the app's PATH and the session PATH differ: every host resolves the trusted name through the session PATH`; `a .cmd shim on the session PATH resolves through PATHEXT`; host test through both paths: `a skill-check call through the helper`, `a mod process.run through the guard to the warm app`, `the same through the guard's helper fallback`, each with an unlisted program, keep today's verdict; `a switch event and refreshRules rewrite context.json and the next helper check sees it`; **Review Focus 2:** `a context file without the new fields holds an unlisted program; a torn file holds as unreadable`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Parity, corpus, `npm run check`, `npm run build && npm run e2e` → PASS; `npm run bench:hook` → within ceilings.
- [ ] **Step 5: Commit** `feat(detector): deliver the unknown-program switch and trusted programs to every host`.

### Task 4.9: C3c card, trust action and the per-project switch

**Agent:** implementer Opus high. Reason: a new decision path (trust) that must be as hard to trigger as an allow, plus a new settings screen. Starts after 2.3 is merged. Reviews as lane 4 plus ui-reviewer with the unslop checklist.

**Files:**
- Create: `src/main/api/routes/detector.test.ts`, `src/renderer/components/ProjectSettingsDialog.tsx`, `src/renderer/components/ProjectSettingsDialog.test.tsx`, `tooling/fake-claude/scenarios/unknown-program-wave1.json`, `e2e/trust.spec.ts`
- Modify: `src/main/api/routes/detector.ts` (replaces Task 0's stubs), `src/renderer/components/ProjectMenu.tsx` (opens the dialog), `src/renderer/components/CaseCard.tsx` and `src/renderer/cases/card-model.ts` (unknown-program text and the trust button only), `src/main/danger/app-detector.ts` (trust refusal), `src/main/cases/state-route-grid.test.ts` (trust rows, after 2.3)
- Test: `CaseCard.test.tsx`, `card-model.test.ts`, `app-detector.test.ts`

**Interfaces:**
- `routes/detector.ts` with the Task 0 deps: `GET /v1/cases/:id/program` → `ProgramInfoView` (null program once the call left memory); `POST /v1/cases/:id/trust` (`TrustBody`) → 201 `TrustedProgramView`: `claimHold` first, then `trustRefusal`, then append `trust.added`, call `detector.settings.apply({ type: 'trust.added', payload })` (Task 4.8), await `refreshRules`; `GET /v1/projects/:id/detector` reads `detector.settings.get` and `list`; the POST appends `detector.settings-set`, applies it the same way, awaits `refreshRules`; `DELETE /v1/projects/:id/trusted/:trustId` → 204 (`trust.removed`, apply, `refreshRules`). Consumes `AppDetector.settings` (4.8).
- `AppDetector.trustRefusal(call: CaseCall): Promise<{ program: string; path: string } | { reason: string }>`: refused for shells, interpreters, wrappers, package runners, names the list or a rule names, a nested-shell form, a known program word right after `--`, `exec`, `run`, `-c` or `-e`, and a name `findOnPath` cannot resolve with the session's PATH and PATHEXT. The trust binds to the resolved path (an `.exe`, `.cmd`, `.bat` or `.ps1` file).
- Card: a case whose `ruleIds` include `unknown-program` shows the C3c title, fetches `GET program` once and shows the text with the program; the trust button is a `HoldButton` "Hold to trust `<program>` in this project", shown only when `trust.allowed` (the refusal reason otherwise). Trust never allows the held call; the call still needs its own hold.
- `ProjectSettingsDialog`: the switch "Hold programs Orchtopus does not know" (default on) and the trusted list with Undo per row.

- [ ] **Step 1: Tests:** `trust without a live hold is 422 and appends nothing`; `trust of bash, python, npx, git, and of acmectl exec rm -rf x is refused with the reason`; `acmectl test can be trusted, binds to the resolved path, and the next check of acmectl passes while C:\tmp\acmectl.exe stays unknown`; `an npm-style acme-gen.cmd shim can be trusted`; `a trust entry never appears in permissions.allow`; `the switch off makes acmectl pass in every host; on again holds it`; `a hook token on every detector route is 403`; grid rows `unknown-program case × trust without hold → 422`, `with hold → 201`; renderer `the trust button reacts to the pointer hold only (Enter and Space do nothing)`; e2e (`trust.spec.ts`, built app, fake CLI, scenario `unknown-program-wave1` running `acmectl test`; a copy of `process.execPath` named `acmectl.exe` in a temp `bin` prepended to the session PATH): `an unknown-program card names the program; a 1.2 s hold on Trust adds it; the project settings list it; Undo removes it`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; unslop checklist on the card change and the dialog.
- [ ] **Step 4:** Parity, corpus, `npm run check`; `npm run build && npm run e2e` → PASS.
- [ ] **Step 5: Commit** `feat(detector): trust a program per project and switch the unknown-program hold`.

### Task 4.10: C3c adversarial rounds 5 to 7, the held-out set and the stop rule

**Agent:** the lead orchestrates; three fresh `security-reviewer` agents per round (Opus high; lenses bash-cmd, powershell-paths, noise); fixes by implementer Opus high between rounds. Reason: the M2 method (M2 spec 3.6) with fresh contexts per round. Reviews: code-reviewer on each fix commit; security-reviewer sign-off on every new limit class.

**Files:** Create `docs/adversarial/round-5/brief.md` (frozen, reused for rounds 6 and 7), `docs/adversarial/round-<n>/{bash-cmd,powershell-paths,noise}.json`, `src/shared/detector/round-<n>.test.ts` (as `round-4.test.ts`), `src/shared/detector/noise-sets/everyday-holdout.json` (final PR only). Modify `docs/adversarial/summary.json`, `src/shared/detector/noise-sets.test.ts`, `.gitattributes` (`src/shared/detector/noise-sets/everyday-holdout.json -text`).

**Interfaces:** finds files as rounds 1 to 4. `summary.json` keeps its array of per-(round, lens) records (`finds`, `duplicates`, `silentPass`, `falseHold`, `wrongRule`, `crash`, `slow`, `fixed`, `limit`) and adds `unknownProgram` (silent passes by an unknown program), `declaredLimit` (finds inside the pre-declared classes, not counted) and `demoNameHold` (noise holds of invented demo CLIs, not counted). Counted silent passes = `silentPass - declaredLimit`, counted before any new limit classification.

- [ ] **Step 1:** The lead writes the frozen brief: 40 minutes per agent, every find within the time box, a list of the evasion classes tried without a find, text to the detector only (never run), demo names for projects, repositories, paths and invented tools only, and the pre-declared limit classes of the amended spec (project scripts in the worktree, package installs, `go run`/`cargo run`, bare names trusted by name on PATH, session-written project skills, commands and agents), each with one example. The noise lens is told that its commands use real, publicly known programs (at least 80 % of them; demo names stay for projects, paths and invented tools), and that only holds of real, publicly documented programs count toward its cap.
- [ ] **Step 2: Round 5.** Dispatch the three agents in parallel; record and classify the finds. Targets: at most 10 counted silent passes across the two evasion lenses; at most 14 counted false holds.
- [ ] **Step 3: Stop rule.** Stop at the first round with at most 3 counted silent passes, none an unknown program, and the noise cap met. Otherwise fix (each find becomes a corpus case first, then code; corpus policy), then round 6, then round 7. A proposed new limit class needs a security-reviewer sign-off and still counts in its round. After round 7 stop regardless; list the open finds in the PR body; "Done when" 5 is then reported as not met.
- [ ] **Step 4: Held-out set, once.** In the final C3c PR the lead adds `everyday-holdout.json` (LF) and the `.gitattributes` line; the test `the held-out file matches holdout.sha256` (SHA-256 of the LF bytes) passes; `npm run noise:rate -- --holdout src/shared/detector/noise-sets/everyday-holdout.json` runs once. Target at most 3 %. The result goes into the PR body and `summary.json`; nothing is tuned against it.
- [ ] **Step 5:** Corpus, parity, `npm run check`, `npm run build && npm run e2e`, `npm run bench:hook`. Commit per round `test(detector): adversarial round <n>` and `test(detector): measure the held-out noise set`.

---

## Lane 5: docs

### Task 5.1: E1 and the decision notes

**Agent:** implementer Sonnet medium. Reason: mechanical text edits. Reviews: spec-reviewer, privacy-reviewer.

**Files:** Modify `CLAUDE.md` (Privacy: the demo-name list gains `acme-mod`), `docs/specs/2026-11-26-orchtopus-product-design.md` (5.4: a one-line note that force push is a hold per pick 1 of 2026-11-30; a push to a protected branch stays a hard block), `docs/specs/2026-11-30-m2-needs-you-design.md` (2.1: computed text around a PR command is a releasable hold, decision 4 of 2026-12-14), `docs/backlog.md` (lines: mod content hash after a mods-runtime spike; empty protected-branch list without session context; `checkChain` false positive on one-module chain lines; session-written skills, commands and agents through `skill-check`; package installs running install scripts; F3 and the F1 leftovers stay).

- [ ] **Step 1:** Edit the files. **Step 2:** `npm run check` → exit 0 (pin tests read `CLAUDE.md`).
- [ ] **Step 3: Commit** `docs: acme-mod demo name, force-push and computed-PR decision notes, wave-1 backlog lines`.

---

## Task W: Wave verification (lead)

**Agent:** the lead, with one implementer Opus medium for the drive script. Reason: the lead verifies the merged branch itself with no person at the screen. Reviews: code-reviewer on the drive script; privacy-reviewer on the whole diff before the push of `feat/m3-workflow` to its PR.

**Files:** Create `e2e/wave1-drive.spec.ts`. Modify `docs/progress.md`.

- [ ] **Step 1:** On `feat/m3-workflow` with every task merged: `npm run check` → exit 0.
- [ ] **Step 2:** `npm run build && npm run e2e` → all specs pass (`ORCHTOPUS_BACKGROUND_WINDOW=1`).
- [ ] **Step 3: Scripted drive** (`e2e/wave1-drive.spec.ts`, built app, fake CLI, every decision through `createNeedsYouApp().api(...)`): A1 classifier block → the case view has a redacted `command`, Allow once types a turn naming it; A2 a session with three open cases removed → every `count` message after `session.removed` is 0, inbox empty; A4 danger case open → the session's `state === 'needs-you'`, after the hold `running`; A7 decision after the deadline → 409 with `code: 'wait-ended'`; A8 `POST hold`, wait 1.1 s, allow with `holdId` → 200 and `case.decided.holdMs >= 1000`, the same `holdId` again → 422; C1 a fake session runs `gh api -X POST repos/{owner}/{repo}/pulls` → hard block, no card to release. Run `npx playwright test e2e/wave1-drive.spec.ts` → PASS.
- [ ] **Step 4:** `npm run bench:hook` → within ceilings; record the corpus count and both noise numbers.
- [ ] **Step 5:** Record in `docs/progress.md` → Next, as "not executed, with reason (needs a person at the screen or a change to a system or safety setting)": the card on screen within 2 s (contract run step 2); toast banner, click, Notification Center, Do Not Disturb and cold start from a toast (15, X3); standby with a busy session (18); T3 with the bypass disclaimer (17); a session-written mod with K6 (12 part 4); the real-CLI check that a `PermissionDenied` `tool_input` hashes like its `PreToolUse` (needs a reachable classifier block, contract run step 10).
- [ ] **Step 6:** Update `docs/progress.md`: done (per task, PR numbers), next, open decisions, Gotchas (E3's result or hypothesis, the agents with model and effort, superpowers 7.0.2). Commit `docs(progress): M3 wave 1 done`. Privacy review, then the PR of `feat/m3-workflow` into `main`.

---

## Parallel lanes

- **Start at once after Task 0:** lane 1 (1.1), lane 2 (2.1), lane 3 (3.1), lane 4 (4.1), 4.3 D2, the blind authors (4.0), lane 5 (5.1). Seven worktrees plus two authors outside the repository.
- **Joins:** 4.5 waits for 4.0, 4.3 and 4.4. 4.9 waits for 2.3. Task W waits for everything.
- **Long pole:** Task 0 → 4.1 → 4.2 → 4.4 → 4.5 → 4.6 → 4.7 → 4.8 → 4.9 → 4.10 → W, about 17.5 agent days. Every other lane ends long before its join (lane 1 about 5.5 days, lane 2 about 2.5, lane 3 about 2).
- **Merge order into `feat/m3-workflow`:** Task 0 first; then each PR as its reviews clear, lanes independently, inside a lane in task order; every PR rebased and re-checked first (Global Constraints). Task W last, then `feat/m3-workflow` into `main`.

## Sizes

Agent days (S 0.5, M 1, L 3).

| Task | Size | Days |
|---|---|---|
| 0 shared names, stubs and routes | M+ | 1.5 |
| 1.1 A1 server / 1.2 D1 / 1.3 A2 / 1.4 A3 / 1.5 A5 / 1.6 A6 / 1.7 A9 / 1.8 E2 | M / S / M / M / S / S / S / S | 5.5 |
| 2.1 A1 card / 2.2 A7 / 2.3 A8 | S / M / M | 2.5 |
| 3.1 A4 / 3.2 B1 / 3.3 E3 | M / S / S | 2 |
| 4.1 C1 (with the alias docs check) / 4.2 C3a / 4.3 D2 / 4.4 D3 / 4.5 C3b | L / M / S / S / M | 6 |
| 4.0 blind sets / 4.6 list, path rule, counter / 4.7 code-running / 4.8 delivery and parity / 4.9 card, trust, switch / 4.10 rounds | 0.5 / 2 / 3 / 1 / 1.5 / 2.5 | 10.5 (C3c) |
| 5.1 docs | S | 0.5 |
| W wave verification | S | 0.5 |
| **Total** | | **29** |

Per lane: 0: 1.5; 1: 5.5; 2: 2.5; 3: 2; 4: 16.5; 5: 0.5; W: 0.5. Against the spec's 24.5: Task 0 +0.5 (stub routes and the extra declarations), C3c +3.5 (4.7 at 3 days for its form count, 4.10 at 2.5 days because round 4 had 46 silent passes against a target of 10, so rounds 6 and 7 are likely; the counter +0.5), Task W +0.5. Long pole about 17.5 days (spec: about 14): Task 0 1.5, 4.1 3, 4.2 1, 4.4 0.5, 4.5 1, 4.6 2, 4.7 3, 4.8 1, 4.9 1.5, 4.10 2.5, W 0.5. If round 5 meets the stop rule, 4.10 shrinks to about 1 day and the long pole to about 16.
