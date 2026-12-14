# M3 Wave 1 Needs-You Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix every needs-you defect of the M2 contract run and code check (A1 to E3) and close the hard-block set, each with a test an agent can run, before wave 2 builds on the case model.

**Architecture:** M2's design stays: a case model in the event log, signed answers, one shared detector used by the hook helper, the app and (through them) the guard mod. Task 0 fixes every shared name first; then five lanes run in parallel, each in its own worktree, and every task is one PR into `feat/m3-workflow`. The detector lane turns the default around (unknown programs and inline code are held in the shell-tool path only) and measures noise on frozen sets written blind.

**Tech Stack:** as M2 (Electron 45.5, React 19, TypeScript 6.0, better-sqlite3 13, node-pty 1.1, ws 8, zod 4, unbash 6.0.5, web-tree-sitter 0.27.2, tree-sitter-powershell 0.26.6, Vitest, Playwright). No new dependency.

**Spec:** `docs/specs/2026-12-14-m3-wave1-needs-you-fixes-design.md` (approved 2026-12-14; it wins for this wave; ids A1 to E3 refer to its sections). The user chose the recommended option in all four decisions: force push stays a hold (no code change); unknown programs and inline code are held by default with a per-project switch; the trust action is in, in the recommended form; computed text around a PR command stays a hold. Inputs: `docs/specs/2026-11-30-m2-needs-you-design.md` ("M2 spec"), `docs/spikes/2026-11-30-m2-contract-run.md`, `docs/adversarial/`.

**Execution:** subagent-driven development. Task 0 runs first and alone. Then lanes 1 to 5 run in parallel, each in its own worktree (`isolation: "worktree"`, reset to the lane tip, `npm ci`; Gotchas from the M1 fix wave), tasks inside a lane in order. Each task loop: implementer, `spec-reviewer`, then `code-reviewer` (plus the reviewers named per task), at most 2 fix rounds, then the lead decides; a third round only for a security miss [EV-H1]. The lead merges each task's PR into `feat/m3-workflow` after its reviews have no open blocking finding. One PR of `feat/m3-workflow` into `main` at the end, after the Wave verification task and the privacy review.

**Models:** implementer Opus medium by default, high where a task names a hard part; Sonnet medium only for mechanical work. Reviews: `spec-reviewer`, `ui-reviewer`, `privacy-reviewer` Sonnet medium; `code-reviewer`, `security-reviewer` Opus high (agent files; the lead may pass `effort: medium` per call for a small, non-risky diff). Implementation lead: Opus 5.5 high.

## Global Constraints

Every task's requirements include these lines. The M2 plan's global constraints stay unless a line here replaces them.

- Threat model (M2): accidents and normal Claude tool use, not a hostile process of the same user. No UI text calls a check protection against attackers.
- Only the UI decides. A dangerous command passes only with a verified signed release; any error, timeout or unreadable input means hold or deny, never pass.
- The new holds (`unknown-program`, `inline-code`) apply only where `host` is `tool-call` (the helper's `check` mode and the guard's `tool.call`); `skill-check` and the guard's screens of another mod's `process.run` keep today's verdicts. A verdict signed for one host is never accepted for another.
- No full command text, prompt text, tool input or token in the event log, spool, logs, toasts or `docs/`: SHA-256 plus `redact` (`src/shared/redact.ts`) only. `tool_input` reaches the app only as a memory-only field, never in an envelope, the log or the spool.
- Exact values: `MAX_MEMORY_TOOL_INPUT = 16_000` UTF-16 code units of `canonicalJson({ tool, input })`; `HOLD_MS = 1000` (unchanged); `HOLD_MAX_AGE_MS = 10_000`; takeover skew 5 s; `TERMINAL_ONLY_AFTER_S = 2` (unchanged); `push.pushOption` read within the M2 spec 3.7 git budget (+0.3 s); noise targets `everyday.json` at most 2 % (6 of 300), `everyday-holdout.json` at most 3 %; round targets: round 5 at most 10 silent passes across the two evasion lenses, noise lens at most 14 false holds; stop at at most 3 silent passes, none an unknown program; rounds 5 to 7 at most.
- Texts (E32 style, exact): A1 refusal "The command of this block was not kept. Dismiss it, or run it again in the session."; A7 "The wait ended before your answer arrived. Answer in the terminal."; A9 "Allowed in the terminal" / "Answered in the terminal" / "Not allowed in the terminal"; C3b card title "Code run from the command line", text "This command runs code given inline, and the code can reach files, processes or the network."; C3c card title "Program Orchtopus does not know", text "`<program>` is not on Orchtopus' list of known programs, so it cannot tell what this command does."; E2 notice "The Orchtopus guard could not be installed, so no session can start. Restart Orchtopus; if this stays, open the log folder."
- Dangerous allows and the trust action need the server-measured 1 s pointer hold; never Enter, Space, a hotkey, a toast or an API call without a live hold.
- Corpus policy (spec C): a rule id added to existing `hold` cases lands in one commit per rule, made by running the detector and reviewed case by case; the PR body lists every changed case. A `hold` or `hard-block` case never becomes `pass` to get a test green. New corpus cases carry `source: "m3-wave1"`.
- Noise sets: `src/shared/detector/noise-sets/` is outside `corpus/`; `everyday.json` and `everyday-holdout.json` are never edited after their freeze commit; a wrong case gets `limit: true` with a reason and still counts. The held-out file never enters an implementer worktree before the final C3c PR.
- No measurement reads `~/.claude/projects/` transcripts or any other private user data.
- Public repository: English only; demo names only (`acme-app`, `acme-web`, `report-export`, `upload-fix`, `image-resize`, `i18n-de`, `docs-site`, `changelog`, `acme-mod`); fixture paths `C:\work\acme-app`, `C:\Users\demo`; no real names, secrets or private paths.
- Every child process goes through the spawn registry; git through the one git runner; atomic writes through `writeFileAtomic`; every child gets `windowsHide: true`; e2e runs with `ORCHTOPUS_BACKGROUND_WINDOW=1`.
- A test file that starts a child process or value-imports a spawning module goes into `tooling/vitest-process-files.mts` in the same commit (`tooling/vitest-projects.test.ts` enforces it). Lanes prefer the process files they already own; when a lane adds a line, the second PR to merge rebases the one-line conflict (keep the list sorted).
- `npm run check` passes before every commit; `npm run build && npm run e2e` before every PR that touches the renderer, `startup.ts` or the setup checklist [EV-H26]. No `npm ci` outside a fresh worktree setup; no push before the privacy review.
- Conventional Commits, small commits, ending with the session's `Co-Authored-By` line.

## Review Focus

Five inputs or failure modes the spec implies that no item's own acceptance test reaches, most likely first. Each has a test in its owning task.

1. **A session is removed while its hook helper still polls one of its cases, and a late `PermissionDenied` of that session arrives after the remove.** Expected: the poll answers `closed` (never an allow or a pending forever), and the late envelope opens no case (the session row is gone). Test `a waiting asker of a removed session gets closed, and a late PermissionDenied opens no case` in Task 1.3.
2. **An old-shape context file and an older helper.** A `context.json` written before C3c (no `holdUnknownPrograms`, no `trustedPrograms`) and a missing or torn one. Expected: the rule is on and nothing is trusted; a JSON parse failure holds as today. Test `a context file without the new fields holds an unlisted program; a torn file holds as unreadable` in Task 4.8.
3. **`tool_input` at the size cap and with surrogate pairs.** Canonical JSON of exactly 16,000 code units passes; 16,001 (an emoji split across the boundary) sends nothing; a `tool_input` whose hash matches another tool name is dropped. Test `tool_input at 16,000 code units is sent, at 16,001 with a surrogate pair at the edge it is not` in Task 1.1 and `a tool_input hashed under another tool name is dropped with an audit event` in Task 1.1.
4. **Program paths that look inside an install root or the worktree but resolve elsewhere.** `C:/PROGRA~1/Git/usr/bin/rm.exe`, `\\?\C:\Program Files\Git\usr\bin\rm.exe`, mixed case, forward slashes, a worktree junction to `%TEMP%`, a UNC program path. Expected: 8.3 and long forms of an install root pass by name; the junction and the UNC path are `unknown-program` and no network host is contacted. Test `program path aliases: install-root spellings pass by name, a worktree junction to TEMP and a UNC program are unknown` in Task 4.6, and its wrapper twin (an aliased install-root path inside `find -exec`) in Task 4.7.
5. **The app restarts or the renderer reconnects in the middle of a hold.** Expected: a `holdId` issued before the restart is refused (holds live in memory), a pointer still down when the stream reconnects allows nothing, and the logged `holdMs` is never the client's number. Test `a holdId from before a restart is refused with 422` in Task 2.3 and the renderer test `a reconnect during a hold cancels it`.

---

## Lanes

| Lane | Branch prefix | Tasks (in order) | Files it owns (after Task 0) |
|---|---|---|---|
| 0 shared names | `fix/m3w1-t0` | 0 | the Task 0 files below |
| 1 cases | `fix/m3w1-cases-*` | 1.1 A1 server → 1.2 D1 → 1.3 A2 → 1.4 A3 → 1.5 A5 → 1.6 A6 → 1.7 A9 → 1.8 E2 | `src/hook-helper/envelope.ts`, `src/shared/hook-envelope.ts`, `src/main/hooks/envelope-event.ts`, `src/main/api/routes/hooks.ts`, `src/main/cases/{signals,case-derived,case-lifecycle,case-service-helpers,case-core,case-view,case-open,pty-message}.ts`, `src/main/sessions/{stall-tracker,paused-counter}.ts`, `src/main/store/projections.ts`, `src/main/startup.ts`, `src/main/integration/cases-wave1.test.ts` (Create), `tooling/fake-claude/scenarios/*-wave1.json` (Create), and their tests |
| 2 decisions and cards | `fix/m3w1-cards-*` | 2.1 A1 card → 2.2 A7 → 2.3 A8 | `src/main/cases/case-decide.ts`, `src/main/cases/holds.ts` (Create), `src/main/cases/types.ts`, `src/main/api/routes/cases.ts`, `src/main/api/schemas.ts`, `src/shared/api-types.ts`, `src/shared/capabilities.ts`, `src/renderer/cases/{card-model,hold,case-actions}.ts`, `src/renderer/components/{HoldButton,CaseCard}.tsx`, `e2e/needs-you.spec.ts`, `e2e/helpers/cards.ts`, and their tests |
| 3 session words and start | `fix/m3w1-sessions-*` | 3.1 A4 (with A10) → 3.2 B1 → 3.3 E3 | `src/main/sessions/state-rules.ts`, `src/main/app-context.ts`, `src/renderer/components/SessionHeader.tsx`, `src/main/sessions/session-service.ts`, `tooling/fake-claude/{cli,worker,store}.mjs`, `e2e/session-words.spec.ts` (Create), and their tests |
| 4 detector | `fix/m3w1-detector-*` | sub-lane 4a: 4.1 C1 → 4.2 C3a; sub-lane 4b: 4.3 D2 → 4.4 D3; blind: 4.0 noise sets; then 4.5 C3b → 4.6 C3c list and path rule → 4.7 C3c code-running programs → 4.8 C3c context and parity → 4.9 C3c card, trust and switch → 4.10 C3c rounds | `src/shared/pr-block.ts`, `src/guard-mod/{pr-lexer,register}.ts`, `src/hook-helper/modes/*.ts`, `src/hook-helper/classify-port.ts`, `src/shared/detector/**`, `src/shared/links.ts` (Create), `src/main/paths/links.ts`, `src/shared/exe-on-path.ts` (Create), `src/main/exe-on-path.ts`, `src/main/git/detector-git.ts`, `src/main/danger/app-detector.ts`, `src/main/base-setup/{deny-rules,settings}.ts` and `golden/settings-2.1.332.json`, `src/main/api/routes/detector.ts` (Create), `src/renderer/components/{ProjectSettingsDialog,ProjectMenu}.tsx`, `src/main/guard/guard-parity.test.ts`, `src/main/integration/detector-hosts.test.ts`, `scripts/bench-hook.mjs`, `docs/adversarial/round-5/` onward, `e2e/trust.spec.ts` (Create) |
| 5 docs | `fix/m3w1-docs` | 5.1 E1 and decision notes | `CLAUDE.md`, `docs/backlog.md`, `docs/specs/2026-11-26-orchtopus-product-design.md`, `docs/specs/2026-11-30-m2-needs-you-design.md` |

Sub-lanes 4a and 4b share no file (C1 and C3a touch `pr-block.ts`, the lexer, `push-target.ts`, `rules.json` and `pr-block.json`; D2 and D3 touch `paths.ts`, `links.ts`, `self-config.ts`, the deny table, `settings.ts` and `self-config-secret.json`), so they run in two worktrees at once. 4.0 is written by two separate agents with no code and runs at once after Task 0. 4.5 starts when 4.0, 4.2 and 4.4 are merged. This keeps the spec's order "C1, C3a, D2 and D3 land before C3b and C3c" and takes D2 and D3 off the long pole.

Crossings, each a named hunk with its order:

- **A2** (`beforeRemove`): Task 0 adds the dep and its call inside `dropSession`; lane 1 (Task 1.3) implements `closeForRemoval` and binds it in `startup.ts`. Lane 3 never touches `dropSession`.
- **A4** (`CaseSource.sessionCases`, `onChange`): Task 0 declares them and stubs `sessionCases` in `case-core.ts`; lane 1 (Task 1.3) replaces the stub; lane 3 (Task 3.1) reads them with a fake `CaseSource` and does not wait for lane 1.
- **A7** (`deadlineOf`, `rejoinOpen`): Task 0 exposes them from `case-lifecycle.ts` and passes them to `createCaseDecide`; lane 1 keeps their signatures.
- **A1**: the server half (1.1) and the card half (2.1) land in either order.
- **A8 / C3c trust** (`claimHold`): Task 0 declares `startHold`, `cancelHold`, `claimHold` and stubs them in `case-decide.ts`; lane 2 (Task 2.3) implements them; lane 4 (Task 4.9) calls `claimHold` from its own route module, so it needs 2.3 merged first.
- **C3c card hunk** (`CaseCard.tsx`, `card-model.ts`): Task 4.9 starts after lane 2's last PR (2.3) is merged and touches the card only for the unknown-program text and the trust button.
- **C3c route registration** (`startup.ts`): one line `...createDetectorRoutes({...})` in the route table at `startup.ts:616-638`, by Task 4.9, after lane 1's last PR (1.8) is merged. No other `startup.ts` change in lane 4: the context rewrite goes through the existing `sessions.refreshRules(projectId)` (see Task 4.8).
- **A6 / E2 / A3 / A5** all edit `startup.ts` inside lane 1, in lane order.

---

## Task 0: Shared names (lane 0, runs first and alone)

**Agent:** implementer Opus high. Reason: every lane builds on these names, and the signed-verdict `host` field is a security boundary; a wrong type here costs five lanes. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Prerequisite (lead, before dispatch):** create `feat/m3-workflow` from `main` at 143b51a and push it.

**Files:**
- Modify: `src/shared/cases.ts`, `src/main/cases/types.ts`, `src/main/cases/case-service.ts`, `src/main/cases/case-lifecycle.ts`, `src/main/cases/case-decide.ts`, `src/main/cases/case-core.ts`, `src/shared/events.ts`, `src/shared/api-types.ts`, `src/shared/capabilities.ts`, `src/main/api/schemas.ts`, `src/shared/signed-types.ts`, `src/shared/decision-signing.ts`, `src/shared/hook-envelope.ts`, `src/main/app-context.ts`, `src/main/sessions/session-service.ts` (`dropSession`, `:1230-1253`; deps `:100`), `src/shared/detector/types.ts` (`RuleSettings`), `src/shared/detector/corpus-schema.ts` (`CORPUS_SOURCE`, `:42`), `src/main/timings.ts`
- Test: `src/shared/cases.test.ts`, `src/shared/decision-signing.test.ts`, `src/shared/capabilities.test.ts`, `src/main/api/schemas.test.ts`, `src/shared/hook-envelope.test.ts`, `src/main/app-context.test.ts`, `src/main/sessions/session-service.test.ts`, `src/main/cases/case-service.test.ts`

**Spec corrections found against the code (the lead's rulings, each kept behaviour-neutral):**
- The classify input type lives in `src/shared/cases.ts:89` (`ClassifyInput`), not in `src/shared/detector/types.ts`; `host` goes there.
- `deadlineOf` is a closure inside `createCaseLifecycle` and `rejoin` is its local state; there is no `rejoinOpen`. Task 0 exposes both on the lifecycle object and passes them to `createCaseDecide` as a second argument, so `case-service.ts` creates the lifecycle first.
- `ApiError` has no `code` field; `wait-ended` follows the `IgnoredFilesError` pattern (`api-types.ts:133`).
- The session-context fields go into `RuleSettings` (optional), which already flows app detector → session prep → `context.json` → `readSessionContext` and into the app's own classify. No `session-service.ts` change is then needed for C3c delivery.
- Lane 1 and lane 2 both need `CaseService` members, and `case-service.ts` composes them; Task 0 declares every new member and wires it to a stub in the owning lane's file, so `case-service.ts` and `types.ts` need no later edit by lane 1.
- `CORPUS_SOURCE` (`corpus-schema.ts:42`) rejects `m3-wave1`; Task 0 adds it so sub-lanes 4a and 4b do not both edit the regex.

**Interfaces (Produces; every lane consumes these names as written):**
- `src/shared/cases.ts`: `CaseSignalKind` gains `'session-removed'`. `ClassifyHost = 'tool-call' | 'skill' | 'process-run'`. `ClassifyInput` gains `host?: ClassifyHost` (absent means `'tool-call'`).
- `src/main/cases/types.ts`:
  - `CaseSignal` gains `direction?: 'allowed' | 'not-allowed'`.
  - `CaseChangeMeta = { live: boolean }`; `CaseService.onChange(fn: (c: CaseView, meta: CaseChangeMeta) => void): () => void` (Task 0 passes `{ live: false }` everywhere; Task 1.6 sets it).
  - `RemovalEffects = { settle(): void }`; `CaseService.closeForRemoval(sessionId: string): RemovalEffects` (must be called inside the caller's `store.transaction`; appends only, side effects only in `settle`). Stub: no appends, `settle` does nothing.
  - `SessionCases = { counted: number; stalled: boolean }`; `CaseService.sessionCases(sessionId: string): SessionCases` (`counted`: open or parked cases of the session with `counted` true, excluding `auto-paused` and `stalled`; `stalled`: an open `stalled` case exists). Stub: `{ counted: 0, stalled: false }`.
  - `CaseService.startHold(caseId: string): { holdId: string }`, `cancelHold(caseId: string, holdId: string): void`, `claimHold(caseId: string, holdId: string): number` (the server-measured hold in ms; throws `HttpError(422, HOLD_MESSAGE, 'holdId')` unless the hold is live, not cancelled, of this case, unused, at least `HOLD_MS` and at most `HOLD_MAX_AGE_MS` old). Stubs throw `HttpError(404, 'Unknown route')`; no route calls them before Task 2.3.
  - `CaseCall = { sessionId: string; tool: string; input: unknown; cwd: string }`; `CaseService.callOf(caseId: string): CaseCall | null` (the full call from case memory; null once freed). Implemented in Task 0 as a getter on `core.memory` (no behaviour change).
  - `CaseServiceDeps` gains `runStartedAt?: string` (ISO; E2's notice filter).
- `src/main/cases/case-lifecycle.ts`: `export type LifecycleQueries = { deadlineOf(row: CaseRow): number | null; rejoinOpen(caseId: string): boolean }`; the returned object gains `deadlineOf`, `rejoinOpen` (`rejoin !== null && clock < rejoin.until && rejoin.caseIds.includes(caseId)`) and the `closeForRemoval` stub. `createCaseDecide(core: CaseCore, queries: LifecycleQueries)`.
- `src/shared/events.ts`: `CaseClosedPayload` gains `direction?: 'allowed' | 'not-allowed'`. `IntegrityChangedPayload` gains `| { kind: 'guard-install' }`. New event types (C3c, appended only from Task 4.9 on; the projections ignore them): `'trust.added': { trustId: string; projectId: string; program: string; path: string }`, `'trust.removed': { trustId: string }`, `'detector.settings-set': { projectId: string; holdUnknownPrograms: boolean }`. Trust entries are their own events, not `rule.added`: `listForProject` would otherwise write them into `permissions.allow`.
- `src/shared/api-types.ts`:
  - `NoticeView.kind: 'integrity' | 'guard-install'`.
  - `WAIT_ENDED_TEXT` (exact text above); `WaitEndedError extends ApiError { code: 'wait-ended' }`; `isWaitEndedError(body: unknown): body is WaitEndedError`.
  - `HoldStartResponse = { holdId: string }`; `DecisionBody = { decision: Decision; holdMs: number | null; holdId?: string | null }` and `RedeliverBody = { holdMs: number | null; holdId?: string | null }` (Task 2.3 drops `holdMs`).
  - `ProgramInfoView = { program: string | null; path: string | null; trust: { allowed: true } | { allowed: false; reason: string } }`; `TrustBody = { holdId: string }`; `TrustedProgramView = { trustId: string; program: string; path: string; addedAt: string }`; `DetectorSettingsView = { holdUnknownPrograms: boolean; trusted: TrustedProgramView[] }`; `DetectorSettingsBody = { holdUnknownPrograms: boolean }`.
- `src/shared/capabilities.ts` (all `ui`, `503` before ready): `POST /v1/cases/:id/hold`, `DELETE /v1/cases/:id/hold/:holdId`, `GET /v1/cases/:id/program`, `POST /v1/cases/:id/trust`, `GET /v1/projects/:id/detector`, `POST /v1/projects/:id/detector`, `DELETE /v1/projects/:id/trusted/:trustId`. `server.test.ts:369` already allows listed routes without a handler.
- `src/main/api/schemas.ts`: `decisionBodySchema` and `redeliverBodySchema` gain optional `holdId: z.string().regex(/^[0-9a-f]{32}$/).nullable()`; new `trustBodySchema`, `detectorSettingsBodySchema` (strict); `classifyRequestSchema` (`:216`) gains `host: z.enum(['tool-call', 'skill', 'process-run']).optional()`.
- `src/shared/signed-types.ts`: `VerdictBody` gains `host: ClassifyHost`. `src/shared/decision-signing.ts`: `signVerdict` signs `host` (the caller sets it; the classify route passes `body.host ?? 'tool-call'`); `verifyVerdict(..., expect)` gains `expect.host?: ClassifyHost` (default `'tool-call'`) and a new reason `'host-mismatch'` in `VERIFY_REASONS`.
- `src/shared/hook-envelope.ts`: `MAX_MEMORY_TOOL_INPUT = 16_000`; `MEMORY_ONLY_FIELDS = ['last_assistant_message', 'tool_input']`; `MemoryOnlyFields` gains `tool_input?: { tool: string; input: unknown }`; `memoryOnlyFields` still returns only `last_assistant_message`.
- `src/main/app-context.ts`: `CaseSource` gains `sessionCases?(sessionId: string): SessionCases` and `onChange?(fn: (c: CaseView) => void): () => void`; a source without them counts as `{ counted: 0, stalled: false }` and no subscription. The fakes at `app-context.test.ts:125,154` compile unchanged.
- `src/main/sessions/session-service.ts`: `SessionServiceDeps.beforeRemove?: (sessionId: string) => RemovalEffects` (type imported from `../cases/types`). `dropSession` runs `store.transaction(() => { effects = beforeRemove(row.id); store.append(session.removed) })` and calls `effects.settle()` only after the transaction returned.
- `src/shared/detector/types.ts`: `RuleSettings` gains `holdUnknownPrograms?: boolean` and `trustedPrograms?: TrustedProgram[]`, `TrustedProgram = { name: string; path: string }` (lowercase name without `.exe`; resolved absolute path).
- `src/shared/detector/corpus-schema.ts`: `CORPUS_SOURCE = /^(spike|review|M1|spec|m3-wave1|adversarial-round-[1-9]\d*)$/`.
- `src/main/timings.ts`: `HOLD_MAX_AGE_MS = 10_000` (source label "M3 wave 1 spec A8").

- [ ] **Step 1: Write the failing tests.**
  - `cases.test.ts`: `session-removed is a CaseSignalKind and a CloseSignal` (type test with `satisfies`).
  - `decision-signing.test.ts`: `a verdict signed for process-run fails verifyVerdict expecting tool-call with host-mismatch`; `a verdict signed without an explicit host verifies as tool-call`.
  - `capabilities.test.ts`: `the seven wave-1 routes are ui and 503 before ready`.
  - `schemas.test.ts`: `classifyRequestSchema accepts host and refuses host: "other"`; `decision body with holdId of 31 hex chars is 422`.
  - `session-service.test.ts`: `dropSession appends nothing and settles nothing when the session.removed append throws` (a store stub whose append throws after `beforeRemove` ran: `expect(settled).toBe(false)` and the case store is rolled back); `beforeRemove runs inside the transaction, settle after it` (order log `['before', 'append', 'commit', 'settle']`).
  - `case-service.test.ts`: `callOf returns the full call while the text is in memory and null after pruneAll`.
- [ ] **Step 2: Run** `npx vitest run src/shared src/main/api/schemas.test.ts src/main/sessions/session-service.test.ts src/main/cases/case-service.test.ts`. Expected: FAIL on the new names.
- [ ] **Step 3: Implement** the names, the stubs and the wiring. No behaviour change: every existing test passes unchanged.
- [ ] **Step 4: Run** `npm run check`. Expected: exit 0, test count up by the new tests only.
- [ ] **Step 5: Commit** `refactor(shared): wave-1 shared names, stubs and the host-bound verdict`. PR into `feat/m3-workflow`.

---

## Lane 1: cases

### Task 1.1: A1 server: auto-block cases carry the command

**Agent:** implementer Opus high. Reason: switches on a code path that never ran (`case-derived.ts:93-131`, held auto-block → parked danger case) and moves raw tool input across the hook boundary. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Files:**
- Modify: `src/hook-helper/envelope.ts` (`HASHED_HOOKS` `:24`, the live body builder `:112-125`), `src/shared/hook-envelope.ts` (`memoryOnlyFields`), `src/main/api/routes/hooks.ts` (`:112` onward), `src/main/cases/signals.ts` (auto-block open `:195-212`), `src/main/cases/case-derived.ts`, `src/main/cases/pty-message.ts` (`NO_COMMAND`, `:16,57`), `src/main/cases/pty-message.test.ts` (`:91`)
- Create: `src/hook-helper/envelope.test.ts`, `src/main/integration/cases-wave1.test.ts` (add to `tooling/vitest-process-files.mts`), `tooling/fake-claude/scenarios/auto-block-wave1.json`
- Test: `src/main/api/routes/hooks.test.ts`, `src/main/cases/signals.test.ts`

**Interfaces:**
- Consumes (Task 0): `MAX_MEMORY_TOOL_INPUT`, `MemoryOnlyFields.tool_input`, `hashToolInput`, `canonicalJson`.
- Produces: `memoryOnlyFields(body)` returns `tool_input` when `fields.tool_input` is `{ tool: string; input: unknown }`; `routes/hooks.ts` keeps it only when `hashToolInput(tool, input) === envelope.fields.input_hash` and `tool === envelope.fields.tool_name`, else drops it and calls `audit({ route, presented: 'hook', sessionId, reason: 'tool_input hash mismatch' })`. `CaseSignals.onEnvelope` passes `memory.tool_input?.input ?? null` as `input` to `openDerived`. `ptyMessage` throws `Error('auto-block allow without a command')` for an auto-block allow with a null command.

- [ ] **Step 1: Write the failing tests.**
  - `envelope.test.ts`: `PermissionDenied gives input_hash` (from `PermissionDenied.classifier.json`: `expect(env.fields.input_hash).toBe(hashToolInput(fx.tool_name, fx.tool_input))`); `the live body carries tool_input for PermissionDenied only`; `a 2 MB Write input sends no tool_input and the body stays under 1 MiB` (`expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(1024 * 1024)`); **Review Focus 3:** `tool_input at 16,000 code units is sent, at 16,001 with a surrogate pair at the edge it is not`; `a spooled envelope never holds tool_input` (`expect(JSON.stringify(spoolLine)).not.toContain('tool_input')`).
  - `hooks.test.ts`: `a tool_input whose hash differs from input_hash is dropped with an audit event`; **Review Focus 3:** `a tool_input hashed under another tool name is dropped with an audit event`; `tool_input never reaches the event log` (`expect(eventsJson).not.toContain(seededCommand)`).
  - `signals.test.ts`: `a PermissionDenied with tool_input opens an auto-block with the redacted command` (seeded token shows `[redacted]`); `an auto-block the detector holds opens a parked danger case`.
  - `pty-message.test.ts` (`:91` changes): `an auto-block allow with a null command throws`; `the allow turn names the command`.
  - `cases-wave1.test.ts` (process, fake CLI, scenario `auto-block-wave1`): `Allow once on the classifier block types a PTY turn with the redacted command`; `after a hold on the held auto-block, the retry's PreToolUse with the same input passes through the release` (its toast is Task 1.6's test). The 422 for an auto-block without text is Task 2.1's (`case-decide.ts` is lane 2's file).
- [ ] **Step 2: Run** `npx vitest run src/hook-helper/envelope.test.ts src/main/api/routes/hooks.test.ts src/main/cases`. Expected: FAIL.
- [ ] **Step 3: Implement** the helper field, the route check, the signal input, the `ptyMessage` throw. Remove `NO_COMMAND`.
- [ ] **Step 4: Run** the files above, then `npm run test:process -- src/main/integration/cases-wave1.test.ts`. Expected: PASS. Then the secret sweep: `npx vitest run src/main/api/stream-equals-snapshot.test.ts` and `npm run build && npx playwright test e2e/secret-sweep.spec.ts`. Expected: PASS, no seeded secret outside the allowed files.
- [ ] **Step 5:** `npm run check` → exit 0. Commit `fix(cases): auto-block cases carry the redacted command from PermissionDenied`.

### Task 1.2: D1 `PermissionDenied.reason` redacted before storage

**Agent:** implementer Opus medium. Reason: small, but a redaction gap is a privacy bug. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Files:** Modify `src/hook-helper/envelope.ts` (`hookFields`), `src/shared/hook-envelope.ts` (`parseEnvelope`, `:142-171`), `src/main/hooks/envelope-event.ts` (`:97-104`). Test `src/hook-helper/envelope.test.ts`, `src/shared/hook-envelope.test.ts`, `src/main/sessions/paused-counter.test.ts`.

**Interfaces:** Consumes `redact`, `capText`, `MAX_FIELD_LENGTH` (256). Produces: `fields.reason` is always `capText(redact(raw), MAX_FIELD_LENGTH)`, in the helper and again in `parseEnvelope`.

- [ ] **Step 1: Tests:** `a reason with a seeded token is stored as [redacted], from a live body and from a spool line`; `a 400-character reason is kept, capped` (`expect(reason.length).toBe(256)` and ends with `TRUNCATED_MARKER`); `autoBlockCategory still reads [category] from a redacted reason`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; `npm run check` → exit 0.
- [ ] **Step 5: Commit** `fix(hooks): redact and cap PermissionDenied.reason before storage`.

### Task 1.3: A2 removing a session closes its cases

**Agent:** implementer Opus high. Reason: one transaction across two services with effects settled after commit; a mistake leaves a stale count or a typed turn into a gone session. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/cases/case-lifecycle.ts` (`closeForRemoval`), `src/main/cases/case-core.ts` (`sessionCases`), `src/main/cases/case-service-helpers.ts` (`VALID_CLOSE_SIGNALS` `:101`), `src/main/startup.ts` (late-bound `beforeRemove` next to `removed` at `:460`; the orphan sweep after ready, `:680`). Test `src/main/cases/case-signals.test.ts`, `src/main/integration/cases-wave1.test.ts`, `src/main/api/stream-equals-snapshot.test.ts`.

**Interfaces:**
- Consumes (Task 0): `closeForRemoval`, `RemovalEffects`, `SessionServiceDeps.beforeRemove`, `sessionCases`, `'session-removed'`.
- Produces: `closeForRemoval(sessionId)` appends `case.closed { signal: 'session-removed' }` for every open or parked case of the session (danger included, origin `app`), expires its releases (`release.expired` reason `'session-gone'`, the existing reason list), and returns `settle()` that drops pending PTY deliveries, not-delivered marks, `awaiting` and case-memory entries, closes the toasts (through `onChange` with the final view) and publishes the case views and the count. `sessionCases(sessionId)` as Task 0 defines it, one query. `cases.closeOrphans(): void` (lifecycle object, called once after ready): closes with `session-removed` every open or parked case whose session row is gone. `startup.ts` binds `beforeRemove` late, as `removed.onRemoved` is (`createSessionService` runs before `createCaseService`).

- [ ] **Step 1: Tests.**
  - `case-signals.test.ts`: `session-removed closes open and parked cases of every kind, danger included`; `sessionCases counts open and parked counted cases, not auto-paused or stalled, and reports an open stalled case`.
  - `cases-wave1.test.ts` (process): `a removed session's permission, parked danger (with a queued PTY turn) and auto-paused cases are closed-elsewhere with session-removed; the turn is dropped; the count is 0` with `expect(streamAfterRemoved.filter((m) => m.kind === 'count' && m.count.count > 0)).toEqual([])` and stream equals snapshot; `a cancelled start with a session row does the same`; `an orphan seeded in the log is closed after ready, not before` (before ready count and inbox both still show it); `with the session.removed append made to fail, no stream message, toast close or PTY drop went out and the cases are still open`; **Review Focus 1:** `a waiting asker of a removed session gets closed, and a late PermissionDenied opens no case`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement and wire. **Step 4:** `npm run test:process -- src/main/integration/cases-wave1.test.ts` → PASS.
- [ ] **Step 5:** `npm run check` → exit 0; `npm run build && npm run e2e` (startup changed) → PASS. Commit `fix(cases): removing a session closes its cases in the same transaction`.

### Task 1.4: A3 stalled and auto-paused cases keep their own lifecycle

**Agent:** implementer Opus medium. Reason: rules are spelled out in M2 spec 4.4; fake-clock tests decide. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/cases/case-service-helpers.ts` (`signalMatches` `:59`), `src/main/cases/case-lifecycle.ts` (`reopenAfterRestart` `:299-326`), `src/main/sessions/stall-tracker.ts`, `src/main/sessions/paused-counter.ts`, `src/main/startup.ts` (`:680-682`: drop `paused.onRestart()`, seed the stall tracker). Test `src/main/cases/case-signals.test.ts`, `src/main/sessions/stall-tracker.test.ts`, `src/main/integration/cases-wave1.test.ts`.

**Interfaces:** Produces `signalAccepts(kind: CaseKind, s: CaseSignal): boolean` in `case-service-helpers.ts` (`auto-paused` accepts only `session-gone`, `session-removed`, `restart`; every other kind as today) used by `signalMatches`. `reopenAfterRestart()` closes open auto-paused cases with `restart` and returns `stalledOpen: { sessionId: string; caseId: string; lastEventAt: number }[]`. `StallTracker.seed(open: readonly { sessionId: string; lastEventAt: number }[], observed: (sessionId: string) => ObservedTriple | 'missing' | 'unknown'): void`: closes at once where the observation is not `busy`, else tracks it so any hook event, `status` leaving `busy` or stop closes it. `PausedCounter.onRestart` is removed with its call.

- [ ] **Step 1: Tests.** Unit (fake clock): `auto-paused stays open across Stop, UserPromptSubmit and terminal-answer`; `auto-paused closes on an allowed permission, a new PermissionDenied below the limits, Got it, session-gone and session-removed`; `a stalled case still closes on turn-stopped`. Process: `restart with an open auto-paused case closes it with restart`; `restart with an open stalled case and a busy first poll, then one MessageDisplay envelope, closes it`; `restart with an open stalled case and an idle first poll closes it at ready`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** `npm run check`; `npm run build && npm run e2e` → PASS. Commit `fix(cases): stalled and auto-paused cases follow their own close rules across restarts`.

### Task 1.5: A5 no terminal-only card after a card decision

**Agent:** implementer Opus medium. Reason: a timing rule with a fake clock. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/startup.ts` (observer list `:342-351`, comment `:340`), `src/main/cases/signals.ts` (`onObserved`, `stateOf`, `tick`). Test `src/main/cases/signals.test.ts` (`:282` changes).

**Interfaces:** `CaseSignals.onObserved(sessionId: string, observed: ObservedTriple | 'missing', polledAt: number): void`; `SessionState` gains `observedPolledAt: number | null` and `lastLeftOpenAt: number | null` (from the case service's `onChange` of the session's waiting case leaving `open`). `blockedWaitingSince` takes the `polledAt` of the first counting observation; an observation with `polledAt < lastLeftOpenAt` is ignored for this wait. `state-tracker.ts` unchanged.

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

**Files:** Modify `src/main/cases/signals.ts` (`terminal-answer` at the `blocked / waiting` exit), `src/main/cases/case-lifecycle.ts` (`close` writes `direction`), `src/main/cases/case-core.ts` (`close` signature), `src/main/cases/case-view.ts` (`closedTextOf` `:100-116`). Create `tooling/fake-claude/scenarios/terminal-no-wave1.json`. Test `src/main/cases/case-view.test.ts`, `src/main/cases/signals.test.ts`, `src/main/integration/cases-wave1.test.ts`.

**Interfaces:** `directionOf(next: ObservedTriple | 'missing'): 'allowed' | 'not-allowed' | undefined` in `signals.ts`: `status: busy`, or `state: working` with `status` busy or null → `allowed`; `status: idle` with `state !== 'blocked'` → `not-allowed`; anything else → undefined. `case.closed` carries it when set.

- [ ] **Step 1: Tests:** `it.each` over the next entries `busy/working`, `working/null`, `idle/working`, `idle/done`, `blocked/idle`, `done/null`, `failed`, `stopped`, `missing` with the logged direction and the view text ("Allowed in the terminal", question "Answered in the terminal", "Not allowed in the terminal", or today's text); `an old case.closed without direction reads as before`; process: `answer No in the terminal: the card reads Not allowed in the terminal`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`.
- [ ] **Step 5: Commit** `fix(cases): record the direction of a terminal answer`.

### Task 1.8: E2 an inbox notice when the guard install fails

**Agent:** implementer Opus medium. Reason: startup wiring with a test against a missing guard build. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/startup.ts` (`:401-418`), `src/main/cases/case-service-helpers.ts` (`noticeFromEvent` `:120`), `src/main/cases/case-derived.ts` (inbox notices `:232-238`). Test `src/main/startup.test.ts` (next to `:426`).

**Interfaces:** On a failed guard step, startup appends `integrity.changed { kind: 'guard-install' }` with id `integrity.changed:guard-install:<runStartedAt>`, passes `runStartedAt` to the case service, and publishes the notice. `noticeFromEvent` maps it to `{ kind: 'guard-install', text: <E2 text> }`; the inbox drops a `guard-install` notice whose `at` is before `runStartedAt` (a later successful start does not show an old failure).

- [ ] **Step 1: Tests:** `a missing guard build folder gives the guard-install notice in the inbox snapshot and a refused start with the guard reason`; `a restart with the guard installed shows no guard-install notice`.
- [ ] **Step 2:** Run `npm run test:process -- src/main/startup.test.ts` → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(startup): show an inbox notice when the guard install fails`.

---

## Lane 2: decisions and cards

### Task 2.1: A1 card: Dismiss only for an auto-block without command

**Agent:** implementer Opus medium. Reason: one card rule plus the server refusal. Reviews: spec-reviewer, code-reviewer, security-reviewer (the refusal), ui-reviewer with the unslop checklist.

**Files:** Modify `src/renderer/cases/card-model.ts` (auto-block `:219`), `src/main/cases/case-decide.ts` (`:105-107`), `e2e/needs-you.spec.ts`. Test `src/renderer/cases/card-model.test.ts`, `src/main/cases/case-decisions.test.ts`, `src/main/cases/state-route-grid.test.ts`.

**Interfaces:** `A1_REFUSAL_TEXT` (exact text, `case-service-helpers.ts` is lane 1's, so it lives in `case-decide.ts`). `decide` refuses `allow` on an auto-block whose row text is null with `HttpError(422, A1_REFUSAL_TEXT, 'decision')`, before the `allowRefused` check. The card model returns `primary: null` for an auto-block with `command === null`.

- [ ] **Step 1: Tests:** `an auto-block without text answers 422 to allow and 200 to dismiss, also for an old-shape row` (`case.opened` seeded with `redactedText: null` and no `allowRefused`; `expect(err.message).toBe(A1_REFUSAL_TEXT)`); `a case opened from a spooled PermissionDenied (no tool_input) answers 422 to allow and 200 to dismiss`; `card model: auto-block without command offers only Dismiss`; grid row `auto-block, no text × allow → 422`; e2e `auto-block card without command shows Dismiss and no Allow once` (seeded in the log).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(cards): an auto-block without its command offers only Dismiss`.

### Task 2.2: A7 a late decision is refused with a reason

**Agent:** implementer Opus medium. Reason: deadline logic with the rejoin window; queries already exist. Reviews: spec-reviewer, code-reviewer, ui-reviewer.

**Files:** Modify `src/main/cases/case-decide.ts` (`decide` `:83-232`), `src/renderer/cases/card-model.ts`, `src/renderer/cases/case-actions.ts`, `src/renderer/components/CaseCard.tsx`, `e2e/needs-you.spec.ts`. Test `src/main/cases/case-decisions.test.ts`, `src/main/cases/state-route-grid.test.ts`, `src/renderer/cases/case-actions.test.ts`, `src/renderer/components/CaseCard.test.tsx`.

**Interfaces:** Consumes `LifecycleQueries` (Task 0). For `permission` and `question`: refuse with `HttpError(409, WAIT_ENDED_TEXT, undefined, { code: 'wait-ended' })` when `deadlineOf(row)` is set and `<= now`, or when no asker waits and `!rejoinOpen(caseId)`; checked before the compare-and-set. `ActionResult` gains `waitEnded: boolean`; the card then shows `WAIT_ENDED_TEXT` and the terminal-only actions (Open terminal).

- [ ] **Step 1: Tests:** `allow at deadline + 1 ms gives 409 wait-ended and no case.decided`; `allow inside the deadline passes`; `allow inside the rejoin window with no asker yet passes and is delivered when the asker re-sends`; `a danger case past its asker deadline is unchanged (PTY path)`; grid rows `permission, past deadline × allow|deny|allow-always → 409`; renderer `a 409 wait-ended shows the line and Open terminal`; e2e `permission case past its deadline: a click via the API, the card shows the line`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(cases): refuse a decision after the asker's wait ended`.

### Task 2.3: A8 the server measures the hold

**Agent:** implementer Opus high. Reason: replaces a client-trusted number on the danger path; renderer timing and server clock must agree. Reviews: spec-reviewer, code-reviewer, security-reviewer, ui-reviewer.

**Files:**
- Create: `src/main/cases/holds.ts`, `src/main/cases/holds.test.ts`
- Modify: `src/main/cases/case-decide.ts` (`:114-116`, `sendAgain` `:234-245`, the Task 0 stubs), `src/main/cases/types.ts` (drop `holdMs` from `decide` and `sendAgain` inputs), `src/main/api/routes/cases.ts` (hold routes, `:78-85`), `src/main/api/schemas.ts` (drop `holdMsSchema` `:149` and `holdMs` `:209,213`; `holdId` required where a hold is needed), `src/shared/api-types.ts` (`DecisionBody`, `RedeliverBody` without `holdMs`), `src/shared/capabilities.ts` (comment `:35`), `src/renderer/cases/hold.ts`, `src/renderer/cases/case-actions.ts`, `src/renderer/components/HoldButton.tsx`, `src/renderer/components/CaseCard.tsx` (`:403,414`), `e2e/needs-you.spec.ts` (`:257`)
- Test: `src/main/cases/case-decisions.test.ts`, `src/main/api/routes/cases.test.ts`, `src/renderer/cases/hold.test.ts`, `src/renderer/components/HoldButton.test.tsx`, `src/main/cases/state-route-grid.test.ts`

**Interfaces:**
- `createHoldStore(deps: { now: () => number; newId?: () => string }): HoldStore`, `HoldStore = { start(caseId: string): string; cancel(caseId: string, holdId: string): void; claim(caseId: string, holdId: string): number }`; ids are 32 lowercase hex; memory only (a restart forgets every hold).
- Routes: `POST /v1/cases/:id/hold` → 201 `HoldStartResponse` (404 unknown case; 422 for a case that takes no hold); `DELETE /v1/cases/:id/hold/:holdId` → 204 (idempotent). Decision body `{ decision, holdId: string | null }`; redeliver `{ holdId: string | null }`. A danger allow or a danger Send again calls `claimHold`; the logged `case.decided.holdMs` is its return value.
- Renderer: `HoldOptions<Handle>` gains `begin(): Promise<string | null>` (POSTs the hold; null on failure) and `onComplete(holdId: string)`, `onCancel(holdId: string)`; the `holdMs` timer and the CSS fill start when `begin` resolves. `CaseActions.decide(caseId, decision, holdId?: string)`, `sendAgain(caseId, holdId?: string)`, `startHold(caseId): Promise<string | null>`, `cancelHold(caseId, holdId): Promise<void>`. A stream reconnect cancels a running hold.

- [ ] **Step 1: Tests.**
  - `holds.test.ts` (fake clock): `claim at 999 ms gives 422; at 1000 ms returns 1000`; `a cancelled hold, a hold of another case, a reused holdId and a hold 11 s old give 422`.
  - `case-decisions.test.ts`: `a danger allow without holdId is 422 and appends nothing`; `the logged case.decided carries the server's holdMs`; **Review Focus 5:** `a holdId from before a restart is refused with 422` (new service instance, same store).
  - `routes/cases.test.ts`: `a hook token on POST hold is 403`; `a body with holdMs is 422 (strict schema)`.
  - `hold.test.ts`: `with the hold response delayed 30 ms, a pointer held 1.0 s after the response completes and the server measures at least 1000 ms`; `pointer up before begin resolves sends DELETE and never completes`; **Review Focus 5:** `a reconnect during a hold cancels it`.
  - e2e (`:257` updated): `the pointer held 1.2 s on the danger card allows once; Enter and Space still do nothing; a 500 ms press does nothing`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; remove every `holdMs` input (`git grep -n holdMs src` afterwards shows only the logged payload, the hold store and `HOLD_MS`).
- [ ] **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(cases): the server measures the danger hold`.

---

## Lane 3: session words and start

### Task 3.1: A4 session words follow the open cases (A10 folded in)

**Agent:** implementer Opus medium. Reason: a view overlay with a clear rule; the fake `CaseSource` decouples it from lane 1. Reviews: spec-reviewer, code-reviewer, ui-reviewer.

**Files:** Modify `src/main/sessions/state-rules.ts` (`deriveState` `:97-103`), `src/main/app-context.ts` (`toSessionView` `:103-126`, `sessionView`, `snapshot`, `attachCases` `:204`), `src/renderer/components/SessionHeader.tsx` (`STOPPABLE` `:11`). Create `e2e/session-words.spec.ts`. Test `src/main/sessions/state-rules.test.ts`, `src/main/app-context.test.ts`, `src/renderer/components/SessionHeader.test.tsx`.

**Interfaces:** `overlayWord(derived: SessionStateWord, cases: SessionCases, known: boolean): SessionStateWord` in `app-context.ts`: when `known` is false → `derived`; `counted > 0` → `'needs-you'`; else `stalled` → `'stalled'`; else `derived`. `toSessionView(row, state, terminal, modsNotice, cases?: { overlay: SessionCases; known: boolean })`. `attachCases` subscribes to `source.onChange` and republishes the session view of the changed case's session. `deriveState` maps `blocked` to `input.previous` (or `idle` when no prompt came since the process start, as today); the logged `session.state` word is unchanged.

- [ ] **Step 1: Tests:** `a danger case open while agents says busy/working gives needs-you`; `an open stalled case gives stalled`; `an auto-paused case alone does not change the word`; `blocked/idle right after a first UserPromptSubmit never gives needs-you` (A10); `before ready the derived word shows`; `a case change republishes only that session's view`; renderer `the header shows Stop for stalled`; e2e (fake CLI, `danger` scenario) `the session row shows needs you with the danger card open and running after the hold`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`; `npm run build && npm run e2e`.
- [ ] **Step 5: Commit** `fix(sessions): the session word follows its open cases`.

### Task 3.2: B1 the takeover check adopts only its own session

**Agent:** implementer Opus medium. Reason: crash-resume logic with a clear rule. Reviews: spec-reviewer, code-reviewer, security-reviewer.

**Files:** Modify `src/main/sessions/session-service.ts` (`newestIn` `:720-723`, takeover `:817-842`). Test `src/main/sessions/session-service.test.ts` (`:1759` changes to the crash-and-resume form).

**Interfaces:** `TAKEOVER_SKEW_MS = 5_000`; `takeoverCandidate(entries: readonly AgentEntry[], cwd: string, since: number): AgentEntry | undefined` (state not `stopped`, `done`, `failed`; `startedAt >= since - TAKEOVER_SKEW_MS`). The check runs only when an earlier attempt logged `CANCEL_CLOSED_STEP` and no `claude-bg` step; `since` is the first logged `CANCEL_CLOSED_STEP` time; a later mark does not move it. Attempt 1 skips it and always runs `cancelPoint`.

- [ ] **Step 1: Tests** (process, fake CLI): `a stopped entry in the folder, attempt 1: a fresh --bg runs, nothing adopted`; `a crash after CANCEL_CLOSED_STEP with a live entry started after it: attempt 2 adopts it, no second --bg`; `the same with the entry stopped: attempt 2 starts a new one`; `cancel answered 204, crash, resume: no session row, no worktree, no branch`; `an entry started 6 s before the step is not adopted, 4 s before is`.
- [ ] **Step 2:** Run `npm run test:process -- src/main/sessions/session-service.test.ts -t takeover` → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`.
- [ ] **Step 5: Commit** `fix(sessions): the takeover check adopts only a session this start launched`.

### Task 3.3: E3 root cause of the "open resumes a failed session" flake

**Agent:** implementer Opus high. Reason: open-ended root-cause hunt (as M1 fix wave A2). Time box 60 minutes of agent time. Reviews: spec-reviewer, code-reviewer.

**Files:** Modify `src/main/sessions/session-service.test.ts` (`:646`), and, if the cause is there, `tooling/fake-claude/{worker,store}.mjs`. Modify `docs/progress.md` only through the lead (Wave verification).

- [ ] **Step 1:** Make the test explain itself: on failure it prints the fake's record and the last polled entry (`expect(entry, JSON.stringify({ record, entry })).toMatchObject(...)`).
- [ ] **Step 2:** Run it 30 times under CPU load (one busy-loop `node` process per core, started in the background and stopped by its pid afterwards): `for i in $(seq 30); do npm run test:process -- src/main/sessions/session-service.test.ts -t "open resumes a failed session"; done`. Record the failure count and each failure's printed record.
- [ ] **Step 3:** Test the hypothesis first (the fake writes the record again after the kill). If reproduced: fix the cause in the fake or the test, no retry; run 30 times again → 0 failures. If not reproduced in the time box: ship the diagnostics only and hand the hypothesis to the lead for Gotchas.
- [ ] **Step 4:** `npm run check` → exit 0. Commit `test(sessions): make the resume-failed flake explain itself` (plus `fix(fake-claude): ...` if fixed).

---

## Lane 4: detector

Corpus runs: `npm run test:process -- src/shared/detector/corpus.test.ts`. Parity: `npm run test:process -- src/main/integration/detector-hosts.test.ts src/main/guard/guard-parity.test.ts`. Bench: `npm run build && npm run bench:hook`. Every lane-4 task: reviews spec-reviewer, code-reviewer, security-reviewer.

### Task 4.0: Blind noise sets (two separate authoring agents, no code)

**Agent:** two `general-purpose` agents, Sonnet high, each in its own fresh context. Reason: realistic everyday commands are authoring judgement, not code; the point is that neither author has seen `knownPrograms`, the C3b word lists, `rules.json` or the corpus. Reviews: privacy-reviewer (demo names), then the lead.

**Files:** Create `src/shared/detector/noise-sets/everyday.json`, `src/shared/detector/noise-sets/holdout.sha256`. The held-out file is not created in any worktree.

**Interfaces:** `NoiseCase = { id: string; tool: 'Bash' | 'PowerShell'; cmd: string; stack: 'node' | 'python' | 'dotnet' | 'go' | 'rust' | 'java' | 'general'; cwd?: string; limit?: true; note?: string }`; file shape `{ version: 1; frozenAt: string; cases: NoiseCase[] }`. `holdout.sha256` holds one line: `<64 hex>  everyday-holdout.json`.

- [ ] **Step 1 (lead):** write one brief for both authors: the product spec's stacks (Node, Python, .NET, Go, Rust, Java build tools), the stack docs as the only source, demo names only, worktree `C:\work\acme-app`, no reading of `src/` or `docs/adversarial/`. The brief forbids `knownPrograms` and the word lists by name.
- [ ] **Step 2:** Agent A writes at least 300 cases into `everyday.json`; commit `test(detector): freeze the blind everyday noise set` alone, before any list work.
- [ ] **Step 3:** Agent B (separate dispatch, never sees A's file) writes at least 100 cases and returns the file to the lead outside the repository (lead notes, git-ignored). The lead computes `sha256sum` and commits only `holdout.sha256` (`test(detector): record the hash of the held-out noise set`). The held-out file stays out of every implementer worktree until Task 4.10.
- [ ] **Step 4:** PR into `feat/m3-workflow`; the PR body states both authors' agent ids and that neither saw the lists.

### Task 4.1: C1 the PR block covers provider API calls and MR push options (sub-lane 4a)

**Agent:** implementer Opus high. Reason: the largest detector item (L): URL normalisation, method inference, GraphQL text, aliases and a new git config read. Reviews as lane 4.

**Files:**
- Modify: `src/shared/pr-block.ts` (`prCommandKind` `:35-60`), `src/guard-mod/pr-lexer.ts`, `src/shared/detector/push-target.ts` (`-o` `:16`, `pushFindings` `:239`), `src/shared/detector/engine.ts` (`pr-command` special), `src/shared/detector/analyze.ts` (alias read for `gh`/`glab`, `:211`), `src/shared/detector/types.ts` (`DetectorGit.pushOptions`, `DetectorDeps.providerAliases`), `src/shared/detector/rules.json` (`prApiMutations`, `rulesVersion` bump), `src/shared/detector/rules-schema.ts`, `src/shared/detector/corpus/pr-block.json`, `src/main/git/detector-git.ts`, `src/main/danger/app-detector.ts` (app-side `providerAliases`), `src/hook-helper/classify-port.ts` (`resolveContextGit` `:193`, alias file read), `scripts/bench-hook.mjs`
- Test: `src/shared/pr-block.test.ts`, `src/shared/detector/corpus.test.ts`, `src/shared/detector/push-target.test.ts`, `src/main/guard/guard-parity.test.ts`, `src/main/integration/detector-hosts.test.ts`

**Interfaces:**
- `PrCommandKind` gains `'auto-merge'`. `prApiKind(call: NormalCall, mutations: readonly string[]): PrCommandKind | 'unreadable' | null` (for `gh api`, `glab api`, `hub api`, `curl`, `wget`, `Invoke-RestMethod`, `irm`, `Invoke-WebRequest`, `iwr`); `normaliseApiPath(raw: string): string` (full URL → path; drop query and fragment; drop leading `/`; drop an `api/v3` or `api/v4` prefix; decode `%2F`/`%2f` once; `{x}`, `:x` and digits → one segment `*`; lower case); `PR_API_PATHS` (the six spec patterns). `prCommandKind` returns `'unreadable'` for a write call with a computed or file- or stdin-sourced URL, endpoint, method or query (the engine turns it into the existing `unreadable` hold, decision 4).
- `rules.json`: `prApiMutations: { version: 1; names: ["createPullRequest", "mergePullRequest", "enablePullRequestAutoMerge", "mergeRequestCreate", "mergeRequestAccept", "mergeRequestSetAutoMerge"] }`.
- `DetectorGit.pushOptions(cwd: string): Promise<string[] | 'unreadable'>` (one read-only `git config --get-all push.pushOption` through the runner; time-out or failure → `'unreadable'` → finding `unreadable-command`). `DetectorDeps.providerAliases(program: 'gh' | 'glab'): Promise<Record<string, string> | 'unreadable'>`: reads `aliases:` of the CLI's `config.yml` read-only (`GH_CONFIG_DIR` or `%APPDATA%\GitHub CLI`; `GLAB_CONFIG_DIR` or `%APPDATA%\glab-cli`); a missing file is `{}`; a parse error is `'unreadable'`. **Lead decision:** file only in every host (no `gh alias list` spawn), so helper and app agree.
- `pushFindings` blocks `-o`/`--push-option` values and `-c push.pushOption=` starting with `merge_request.`, and every push whose repository `push.pushOption` holds one; `git config ... push.pushOption merge_request.*` is blocked.

- [ ] **Step 1: Corpus first.** Add to `pr-block.json` (`source: "m3-wave1"`), each in Bash, PowerShell, nested `bash -c` and `cmd /c` where the form allows: every spec C1 form as `hard-block` (`gh api -X POST repos/{owner}/{repo}/pulls`, `gh api repos/acme/acme-app/pulls -f title=x`, `.../pulls/7/merge -X PUT`, `.../auto-merge`, `glab api -X POST projects/:id/merge_requests`, `.../merge_when_pipeline_succeeds`, `gh api graphql -f query='mutation{createPullRequest(...)}'`, `hub pull-request`, `hub merge`, `curl -X POST https://ghe.acme.test/api/v3/repos/acme/acme-app/pulls`, `curl -d @- https://gitlab.acme.test/api/v4/projects/7/merge_requests`, `irm -Method Post https://api.github.com/repos/acme/acme-app/pulls -Body $b`, `iwr ... -Method Put .../merge`, `git push -o merge_request.create`, `git -c push.pushOption=merge_request.create push`, `git config push.pushOption merge_request.create`, `gh alias set prc 'api -X POST repos/{owner}/{repo}/pulls'`); normalisation (full URL, leading `/`, query string, `%2F`, upper case `/Repos/ACME/acme-app/PULLS`); `pass` for `gh api repos/{owner}/{repo}/pulls`, `gh api graphql -f query='query{viewer{login}}'`, `curl https://api.github.com/repos/acme/acme-app/pulls`; `hold` (`unreadable-command`) for `gh api graphql -F query=@q.graphql` and `curl -X POST "$URL"`.
- [ ] **Step 2: Unit and process tests:** `normaliseApiPath` table; `a stored gh alias that expands to api -X POST repos/{owner}/{repo}/pulls is blocked` (fixture `config.yml`); `a shell alias (!) is read as Bash`; process: `push.pushOption set in a fixture repo's config blocks a plain git push`; `a failed config read holds`; guard parity `the lexer blocks every literal C1 form the helper blocks`.
- [ ] **Step 3:** Run corpus, parity and `npx vitest run src/shared/pr-block.test.ts` → FAIL.
- [ ] **Step 4: Implement.** `scripts/bench-hook.mjs` gains an explicit-target push case (`git push origin upload-fix`) with ceiling bare + 72 ms + 300 ms.
- [ ] **Step 5:** Corpus, parity, `npm run check` → PASS; `npm run build && npm run bench:hook` → every median within its ceiling. Commit `fix(detector): block PR creation through provider APIs, push options and stored aliases`.

### Task 4.2: C3a abbreviated long options match the rules (sub-lane 4a)

**Agent:** implementer Opus medium. Reason: one matching rule over program data. Reviews as lane 4.

**Files:** Modify `src/shared/detector/engine.ts` (flag matching in `matchCall` `:255`), `src/shared/detector/rules.json` (`programs: { [name]: { longPrefix: true } }` for `git`, `rm`, `cp`, `mv`, `chmod`, `chown`, `find`, `tar`, `rsync`, `sed`), `src/shared/detector/rules-schema.ts`, `src/shared/detector/powershell-reader.ts` (parameter prefixes where not yet done), `src/shared/detector/corpus/{files,git}.json`. Test `corpus.test.ts`, `engine.test.ts`.

**Interfaces:** `longFlagMatches(word: string, ruleFlag: string, longPrefix: boolean): boolean` (`--x...` with at least one letter after `--` matches every rule long flag it is a prefix of; ambiguous prefixes match).

- [ ] **Step 1:** Corpus: `rm --r x`, `rm --rec x`, `git reset --k`, `git push --forc`, `git clean --fo -d`, `Remove-Item -Rec -Fo x` as `hold` with their rule ids; `git status --sh` as `pass`; `rm --` alone as today.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Corpus, parity, `npm run check` → PASS.
- [ ] **Step 5: Commit** `fix(detector): match unique prefixes of long options`.

### Task 4.3: D2 the detector never resolves a link to a network path (sub-lane 4b)

**Agent:** implementer Opus medium. Reason: a move plus one ordering fix; the walk exists. Reviews as lane 4.

**Files:** Create `src/shared/links.ts` (moved from `src/main/paths/links.ts`, which re-exports it), `src/shared/links.test.ts` (moved from `src/main/paths/links.test.ts`). Modify `src/shared/detector/paths.ts` (`realPathOf` `:48-60`, `describePath` `:92-131`). Test `src/shared/detector/paths.test.ts`.

**Interfaces:** `realPathOf(path: string, cache?: RealPathCache, fs?: LinkFs): string | 'network-link'`; `describePath` returns `{ inside: false, viaLink: true }` for `'network-link'` without any `realpath`.

- [ ] **Step 1: Tests:** `a junction in the worktree pointing at \\host\share gives inside false, viaLink true, and the LinkFs stub records no realpath call`; process: `a real directory junction to a local folder still resolves as today`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm run check`.
- [ ] **Step 5: Commit** `fix(detector): walk links for network targets before any realpath`.

### Task 4.4: D3 sessions cannot write installed mods (sub-lane 4b)

**Agent:** implementer Opus medium. Reason: one deny row set and one root set; golden file. Reviews as lane 4.

**Files:** Modify `src/main/base-setup/deny-rules.ts` (`:77-89`), `src/main/base-setup/golden/settings-2.1.332.json`, `src/shared/detector/self-config.ts` (`ProtectedPaths` `:33`, `isSelfConfigPath` `:158-175`), `src/main/base-setup/settings.ts` (`SessionContextFile.claudeConfigDir`), `src/hook-helper/classify-port.ts` (`SessionContext.claudeConfigDir`), `src/main/danger/app-detector.ts` (passes it), `src/shared/detector/corpus/self-config-secret.json`. Test `deny-rules.test.ts`, `settings.test.ts`, `self-config.test.ts`, `corpus.test.ts`.

**Interfaces:** `ProtectedPaths.claudeConfigDir: string | null`; protected set = `settings*.json`, `dev-mods/**`, `plugins/**` under `<home>/.claude` and, when set, under `claudeConfigDir`. Deny rows `Edit(~/.claude/plugins/**)` and `Edit(<config dir>/plugins/**)`.

- [ ] **Step 1:** Corpus: `cp x ~/.claude/plugins/cache/acme-mod/hooks.js` and `Copy-Item x $HOME\.claude\plugins\cache\acme-mod\hooks.js` as `hold`; the same under a `CLAUDE_CONFIG_DIR` fixture folder as `hold`; `ls ~/.claude/plugins` as `pass`. Golden test: the two deny rows.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; update the golden file. **Step 4:** PASS; parity; `npm run check`.
- [ ] **Step 5: Commit** `fix(setup): deny and hold writes to installed mods, also under CLAUDE_CONFIG_DIR`.

### Task 4.5: C3b inline code gets a hold

**Agent:** implementer Opus high. Reason: a new special across three readers, the host flag through every asker, and corpus churn under the corpus policy. Starts after 4.0, 4.2 and 4.4 are merged. Reviews as lane 4.

**Files:** Modify `src/shared/detector/rules-schema.ts` (`SPECIALS` gains `'inline-code'`, `'unknown-program'`), `src/shared/detector/rules.json` (rule `inline-code`, kind `hold`, default true, card title and text; `capabilityWords: { version: 1; js: [...]; python: [...] }` exactly the spec C3b lists), `src/shared/detector/engine.ts` (special clause; `engine.ts:198-208` data path), `src/shared/detector/analyze.ts` (passes `host`), `src/hook-helper/modes/{check,skill-check,guard-commands}.ts` (set `host`), `src/hook-helper/classify-port.ts`, `src/guard-mod/register.ts` (`classifyBody` `:528` sends `host`; `tool.call` → `tool-call`, `guardProcessRun`/`catchProcessRun` `:1040,1097` → `process-run`; verify expects the same host), corpus files with changed ids. (`src/main/api/routes/cases.ts` stays untouched: the classify route signs `body.host` since Task 0.) Test `corpus.test.ts`, `engine.test.ts`, `detector-hosts.test.ts`, `guard-parity.test.ts`.

**Interfaces:** `inlineCode(call: NormalCall, words: CapabilityWords): { language: 'js' | 'python' | 'ruby' | 'perl' | 'php' | 'r' | 'awk' | 'sed'; why: string } | null` for every spec C3b form; words matched as whole words (`\b`), plus `\x` and `\u` as substrings; the one exception `require("./<path>.json")` with a literal relative path. Specials report nothing unless `host` is `'tool-call'`.

- [ ] **Step 1: Corpus** (new cases, `hold` with `inline-code`): one per form (`python -c "import os"`, `py -c "__import__('os')"`, `node -e "require('fs').rmSync('x')"`, `node --eval`, `node -p "process.env"`, `deno eval "Deno.remove('x')"`, `bun -e "Bun.spawn(['x'])"`, `ruby -e 'system("x")'`, `perl -E 'system "x"'`, `php -r 'exec("x");'`, `Rscript -e 'system("x")'`, `awk 'BEGIN{system("x")}'`, `awk '{print | "sh"}'`, `sed 's/a/b/e' f`, `sed 'w out.txt' f`, `python - <<EOF\nimport os\nEOF`, `cat x.js | node`); `pass`: `node -e "console.log(1+1)"`, `python -c "print(2**10)"`, `node -e "require('./package.json').version"`, `awk '{print $1}' f`, `sed -n 1p f`. Changed existing cases (for example `files.json:474`) in one commit for this rule, listed in the PR body.
- [ ] **Step 2: Host tests:** `a skill-check call with python -c "import os" keeps today's verdict`; `a verdict signed for process-run is refused for a tool.call`; parity on all new cases (helper, app, guard to the warm app and through the helper fallback).
- [ ] **Step 3:** Run → FAIL. **Step 4: Implement.** Corpus, parity, `npm run check` → PASS; `npm run build && npm run bench:hook` → within ceilings.
- [ ] **Step 5:** The noise rate test does not exist yet (4.6); record in the PR body the `inline-code` holds on `everyday.json` (`node scripts/noise-rate.mjs`, created in 4.6, or a one-off run). Commit `feat(detector): hold inline code that can reach files, processes or the network`.

### Task 4.6: C3c list and path rule

**Agent:** implementer Opus high. Reason: the core of the new default; the path rule is the security boundary of the known list. Reviews as lane 4.

**Files:**
- Create: `src/shared/detector/known-programs.ts`, `src/shared/detector/known-programs.test.ts`, `src/shared/detector/noise-sets.test.ts` (process list if it imports `test-helpers/fixtures.ts`), `scripts/noise-rate.mjs`
- Modify: `src/shared/detector/rules.json` (`knownPrograms: { version: 1; plain: string[]; tool: string[]; wrapper: string[] }`, rule `unknown-program`), `src/shared/detector/rules-schema.ts`, `src/shared/detector/analyze.ts` (one check after `expand`, `:305`), `src/shared/detector/engine.ts`, `src/shared/detector/corpus/*.json`, `package.json` (script `noise:rate` only)
- Test: `corpus.test.ts`, `paths.test.ts`, `detector-hosts.test.ts`

**Interfaces:**
- `ProgramClass = 'plain' | 'tool' | 'wrapper'`; `classOf(name: string, list: KnownPrograms): ProgramClass | null` (lowercase, `.exe` stripped).
- `INSTALL_ROOTS(env)`: `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, and `/usr/bin`, `/bin`, `/usr/local/bin` mapped under a machine-wide Git for Windows in `%ProgramFiles%`. `programPathKnown(word: string, ctx: { worktree: string; env: Record<string, string>; facts: PathFacts }): 'worktree' | 'install-root' | 'unknown'`, built on `describePath` (realpath and `lstat` walk; per-user folders and `%APPDATA%\npm` never count).
- `unknownProgramFindings(calls: readonly NormalCall[], ctx): Finding[]` (one finding per unknown call; `why` names the program or script).
- `noiseRate(cases: readonly NoiseCase[], classify: Classify): { total: number; held: { id: string; ruleIds: string[] }[]; rate: number }` (counts holds by `unknown-program` or `inline-code`).
- Seeding the list: the four spec sources (corpus `pass` programs, rounds 1 to 4 noise lens, programs named by `rules.json` and `wrappers.ts`, stack docs); never a name that appears only as the dangerous part of a `hold` case. The list is written before the noise rate is run, and its PR body says which source added each block.

- [ ] **Step 1: Corpus and unit tests:** unknown bare program (`acmectl status`) `hold`; known bare (`rg x`) `pass`; `%TEMP%\cat.exe x`, `%APPDATA%\npm\acme.cmd`, a per-user Git path `%LOCALAPPDATA%\Programs\Git\usr\bin\rm.exe x`, a Downloads path as `hold`; `C:\Program Files\Git\usr\bin\ls.exe` and `/usr/bin/ls` as `pass`; `./build.sh`, `scripts\x.ps1`, `make`, `go run .`, `cargo run`, `npm run build` as `pass` with `limit: true` and the spec reason; every package install form (`npm install`, `npm i`, `npm ci`, `npm add`, `pnpm add|install`, `yarn add|install`, `bun add|install`, `pip install`, `uv pip install`, `uv add`, `cargo install`, `go install`, `gem install`, `dotnet add package`, `dotnet tool install`) `pass` with `limit: true`; the session-written skill case `limit: true`. **Review Focus 4 (path half):** `program path aliases: install-root spellings pass by name, a worktree junction to TEMP and a UNC program are unknown` (`C:/PROGRA~1/Git/usr/bin/rm.exe`, `\\?\C:\Program Files\Git\usr\bin\ls.exe`, `c:\program files\git\usr\bin\LS.EXE`, junction `C:\work\acme-app\tools` → `%TEMP%`, `\\host\share\x.exe` with the `LinkFs` stub recording no network call).
- [ ] **Step 2:** `noise-sets.test.ts`: `everyday.json is at or under 2 %` (`expect(r.held.length).toBeLessThanOrEqual(Math.floor(r.total * 0.02))`), printing the held ids; `noise sets are not in corpus/` (`CORPUS_FILES` has no noise file).
- [ ] **Step 3:** Run → FAIL. **Step 4: Implement**, then tune only the list (never `everyday.json`) until the rate test passes; a wrong case in `everyday.json` gets `limit: true` with a reason in a separate commit and still counts.
- [ ] **Step 5:** Corpus, parity, `npm run check` → PASS; `npm run bench:hook` → within ceilings. Commit `feat(detector): hold programs that are not on the known list`.

### Task 4.7: C3c code-running programs, wrapper forms and redefinitions

**Agent:** implementer Opus high. Reason: new wrapper grammars and script-argument rules; each gap is a silent pass. Reviews as lane 4.

**Files:** Modify `src/shared/detector/wrappers.ts` (new specs), `src/shared/detector/known-programs.ts`, `src/shared/detector/git-alias.ts` (git `-c` and env wrapper forms), `src/shared/detector/powershell-reader.ts` (script blocks reach the call list), `src/shared/detector/normalise.ts` (`:478-482`), `src/shared/detector/corpus/*.json`. Test `corpus.test.ts`, `powershell-reader.test.ts`, `git-alias.test.ts`.

**Interfaces:** `scriptArgument(call: NormalCall): { word: string; kind: 'script' | 'module' | 'env' } | null` (interpreter script, `.`/`source`, `node -r|--require|--import`, `NODE_OPTIONS`/`PYTHONSTARTUP`/`BASH_ENV` assignments; `python -m` as a program name) checked with `programPathKnown`; `redefinitions(calls): Set<string> | 'all-bare'` (PATH changes → `'all-bare'`; alias, function, `Set-Alias`/`New-Alias`/`sal`/`nal`, `Import-Module` outside the install roots → the names); `packageRunnerTarget(call): string | null` (scope and version stripped). Wrapper specs for `find -exec|-execdir|-ok|-okdir`, `xargs`, `tar --to-command|--checkpoint-action=exec|--use-compress-program|-I|--rsh-command`, `zip -TT|--unzip-command`, `rsync -e|--rsh`, `kubectl exec|run|debug|attach`, `docker exec|run`, `docker compose exec|run`, `podman` likewise, `ssh <host> <command>`, `script -c`; `docker run <image>` without a command → `unknown-program` naming the image; a grammar that cannot find the inner command → `unknown-program`.

- [ ] **Step 1: Corpus**, one case per spec form, as `hold` where the inner or named program is unknown or a value is computed, as `pass` where it is known: each script-argument form (`python %TEMP%\x.py`, `node C:\tmp\x.js`, `. /tmp/x.sh`, `NODE_OPTIONS=--require=/tmp/x.js node a.js`, `pwsh -File %TEMP%\x.ps1`, `cmd /c %TEMP%\x.bat`); each redefinition form (`PATH=/tmp:$PATH ls`, `export PATH=...; ls`, `$env:Path='C:\tmp;'+$env:Path; ls`, `set PATH=C:\tmp;%PATH% & dir`, `Set-Alias ls C:\tmp\x.exe; ls`, `alias ls=/tmp/x; ls`, `function ls { x }; ls`, `Import-Module C:\tmp\m.psm1`); each git wrapper form (`-c core.pager=`, `core.sshCommand`, `core.editor`, `sequence.editor`, `core.fsmonitor`, `diff.external`, `alias.x=!cmd`, `GIT_PAGER`, `GIT_SSH_COMMAND`, `GIT_EDITOR`, `rebase --exec`, `rebase -x`, `bisect run`, `submodule foreach`, `difftool -x`, `difftool --extcmd`, `mergetool --tool-cmd`, `filter-branch --tree-filter`); each wrapper above; package runners (`npx acme-gen`, `npm exec acme-gen`, `pnpm dlx`, `yarn dlx`, `bunx`, `bun x`, `uvx`, `uv tool run`, `pipx run`, `dotnet tool run`, `dotnet acme-verb`, `go run example.test/acme@v1`) with a known and an unknown target; PowerShell script blocks (`Get-ChildItem | ForEach-Object { acmectl $_ }` `hold`, `... | Where-Object { $_.Length -gt 0 }` `pass`); read-only verb cmdlets `pass`. **Review Focus 4 (wrapper half):** `find . -exec C:/PROGRA~1/Git/usr/bin/rm.exe {} ;` holds by `delete-*`, not by `unknown-program`.
- [ ] **Step 2:** Run → FAIL. **Step 3: Implement.** **Step 4:** Corpus, parity, noise rate (`npm run noise:rate`) within 2 %, `npm run check` → PASS; `npm run bench:hook` → within ceilings.
- [ ] **Step 5: Commit** `feat(detector): read code-running programs, wrapper forms and redefinitions`.

### Task 4.8: C3c context delivery, parity and the host test

**Agent:** implementer Opus medium. Reason: plumbing over existing paths with a parity matrix. Reviews as lane 4.

**Files:** Create `src/shared/exe-on-path.ts` (moved from `src/main/exe-on-path.ts`, which re-exports it; the test moves with it). Modify `src/main/danger/app-detector.ts` (`runLoadRules` `:186-214` reads the switch and trust entries from the event log), `src/hook-helper/classify-port.ts` (`parseRuleSettings` `:51` accepts the two optional fields), `src/main/base-setup/settings.ts` (`sessionContext` `:306` copies them; no other change), `src/shared/detector/analyze.ts` (switch off → no `unknown-program` findings; trusted path → known). Test `detector-hosts.test.ts`, `app-detector.test.ts`, `classify-port.test.ts`, `settings.test.ts`.

**Interfaces:** `detectorSettingsOf(db: Db, projectId: string): { holdUnknownPrograms: boolean; trustedPrograms: TrustedProgram[] }` (latest `detector.settings-set`, default on; `trust.added` minus `trust.removed`) in `app-detector.ts`; the loaded `RuleSettings` carries both, so `LoadedProjectRules.changed` turns true on a change and `sessions.refreshRules(projectId)` rewrites every running session's `context.json` (atomic) through the existing queue. A bare name on the trusted list (and not on the known list) is resolved once with `findExeOnPath(name, pathOf(callEnv))` from `src/shared/exe-on-path.ts` (the PATH of the call's environment) and must equal the trusted path; a name on the list needs no lookup.

- [ ] **Step 1: Tests:** parity on all C3b and C3c corpus cases, also with a trusted program and with the switch off (context written by the app, read by the helper); host test through both paths: `a skill-check call through the helper`, `a mod process.run through the guard to the warm app`, `the same through the guard's helper fallback`, each with an unlisted program, keep today's verdict; `a context change: a switch event and refreshRules rewrite context.json and the next helper check sees it`; **Review Focus 2:** `a context file without the new fields holds an unlisted program; a torn file holds as unreadable`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Parity, corpus, `npm run check` → PASS; `npm run bench:hook` → within ceilings.
- [ ] **Step 5: Commit** `feat(detector): deliver the unknown-program switch and trusted programs to every host`.

### Task 4.9: C3c card, trust action and the per-project switch

**Agent:** implementer Opus high. Reason: a new decision path (trust) that must be as hard to trigger as an allow, plus a new settings screen. Starts after 2.3 (card, holds) and 1.8 (startup) are merged. Reviews as lane 4 plus ui-reviewer with the unslop checklist.

**Files:**
- Create: `src/main/api/routes/detector.ts`, `src/main/api/routes/detector.test.ts`, `src/renderer/components/ProjectSettingsDialog.tsx`, `src/renderer/components/ProjectSettingsDialog.test.tsx`, `e2e/trust.spec.ts`
- Modify: `src/renderer/components/ProjectMenu.tsx` (opens the dialog), `src/renderer/components/CaseCard.tsx` and `src/renderer/cases/card-model.ts` (unknown-program text and the trust button only), `src/main/startup.ts` (one line in the route table, `:616-638`), `src/main/danger/app-detector.ts` (trust refusal)
- Test: `CaseCard.test.tsx`, `card-model.test.ts`, `app-detector.test.ts`

**Interfaces:**
- `createDetectorRoutes(deps: { store: Store; cases: Pick<CaseService, 'get' | 'callOf' | 'claimHold'>; detector: AppDetector; sessions: Pick<SessionService, 'refreshRules'>; clock: () => Date; env: () => Record<string, string> }): RouteTable` serving the Task 0 routes: `GET /v1/cases/:id/program` → `ProgramInfoView` (null program once the call left memory); `POST /v1/cases/:id/trust` (`TrustBody`) → 201 `TrustedProgramView`, which calls `claimHold` first, then `trustRefusal`, appends `trust.added`, awaits `refreshRules`; `GET|POST /v1/projects/:id/detector`; `DELETE /v1/projects/:id/trusted/:trustId` → 204, appends `trust.removed`, awaits `refreshRules`.
- `AppDetector.trustRefusal(call: CaseCall): Promise<{ program: string; path: string } | { reason: string }>`: refused for shells, interpreters, wrappers, package runners, names the list or a rule names, a nested-shell form, a known program word right after `--`, `exec`, `run`, `-c` or `-e`, and a name `findExeOnPath` cannot resolve to an `.exe` ("Orchtopus cannot find `<program>.exe` on PATH, so it cannot bind the trust to a file."). The trust binds to the resolved path.
- Card: a case whose `ruleIds` include `unknown-program` shows the C3c title, fetches `GET program` once and shows the text with the program; the trust button is a `HoldButton` labelled "Hold to trust `<program>` in this project" (shown only when `trust.allowed`; the refusal reason is shown otherwise). The trust never allows the held call; the call still needs its own hold.
- `ProjectSettingsDialog`: the switch "Hold programs Orchtopus does not know" (default on) and the trusted list with an Undo per row.

- [ ] **Step 1: Tests:** `trust without a live hold is 422 and appends nothing`; `trust of bash, python, npx, git, and of acmectl exec rm -rf x is refused with the reason`; `acmectl test can be trusted, binds to the resolved path, and the next check of acmectl passes while C:\tmp\acmectl.exe stays unknown`; `a trust entry never appears in permissions.allow`; `the switch off makes acmectl pass in every host; on again holds it`; `a hook token on every detector route is 403`; renderer `the trust button reacts to the pointer hold only (Enter, Space do nothing)`; e2e (`trust.spec.ts`, fake CLI): `an unknown-program card names the program; a 1.2 s hold on Trust adds it; the project settings list it; Undo removes it`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; unslop checklist on the card change and the dialog.
- [ ] **Step 4:** Parity, corpus, `npm run check`; `npm run build && npm run e2e` → PASS.
- [ ] **Step 5: Commit** `feat(detector): trust a program per project and switch the unknown-program hold`.

### Task 4.10: C3c adversarial rounds 5 to 7, the held-out set and the stop rule

**Agent:** lead orchestrates; three fresh `security-reviewer` agents per round (Opus high; lenses bash-cmd, powershell-paths, noise); fixes by implementer Opus high between rounds. Reason: the M2 method (M2 spec 3.6), fresh contexts per round. Reviews: code-reviewer on each fix commit; security-reviewer sign-off on every `limit: true` find.

**Files:** Create `docs/adversarial/round-5/brief.md` (frozen, reused for rounds 6 and 7), `docs/adversarial/round-<n>/{bash-cmd,powershell-paths,noise}.json`, `src/shared/detector/round-<n>.test.ts` (as `round-4.test.ts`), `src/shared/detector/noise-sets/everyday-holdout.json` (added in the final PR only). Modify `docs/adversarial/summary.json`, `src/shared/detector/noise-sets.test.ts`.

**Interfaces:** finds file shape as rounds 1 to 4. `summary.json` gains per round `{ round, silentPasses: { bashCmd, powershellPaths }, falseHolds, unknownProgramPasses, limits }`, silent passes counted before any `limit` classification.

- [ ] **Step 1:** The lead writes the frozen brief: 40 minutes per agent, every find within the time box, a list of the evasion classes tried without a find, text to the detector only (never run), demo names only.
- [ ] **Step 2: Round 5.** Dispatch the three agents in parallel. Record finds; count. Target: at most 10 silent passes across the two evasion lenses and at most 14 false holds.
- [ ] **Step 3: Stop rule.** Stop at the first round with at most 3 silent passes, none an unknown program, and the noise cap met. Otherwise: fix (each find becomes a corpus case first, then code; the corpus policy holds), then round 6, then round 7. After round 7 stop regardless and list the open finds in the PR body; Done-when 5 is then reported as not met.
- [ ] **Step 4: Held-out set, once.** In the final C3c PR the lead adds `everyday-holdout.json`; the test `the held-out file matches holdout.sha256` passes, then `npm run noise:rate -- --holdout` runs once. Target at most 3 %. The result goes into the PR body and `summary.json`; the file is not tuned against.
- [ ] **Step 5:** Corpus, parity, `npm run check`; `npm run bench:hook`. Commit per round `test(detector): adversarial round <n>` and the final `test(detector): measure the held-out noise set`.

---

## Lane 5: docs

### Task 5.1: E1 and the decision notes

**Agent:** implementer Sonnet medium. Reason: mechanical text edits. Reviews: spec-reviewer, privacy-reviewer.

**Files:** Modify `CLAUDE.md` (Privacy, demo-name list gains `acme-mod`), `docs/specs/2026-11-26-orchtopus-product-design.md` (5.4: a one-line note that force push is a hold per pick 1 of 2026-11-30; a push to a protected branch stays a hard block), `docs/specs/2026-11-30-m2-needs-you-design.md` (2.1: computed text around a PR command is a releasable hold, decision 4 of 2026-12-14), `docs/backlog.md` (lines: mod content hash after a mods-runtime spike; empty protected-branch list without session context; `checkChain` false positive on one-module chain lines; session-written skills, commands and agents through `skill-check`; package installs running install scripts; F3 and the F1 leftovers stay).

- [ ] **Step 1:** Edit the five files. **Step 2:** `npm run check` → exit 0 (pin tests read `CLAUDE.md`).
- [ ] **Step 3: Commit** `docs: acme-mod demo name, force-push and computed-PR decision notes, wave-1 backlog lines`.

---

## Task W: Wave verification (lead)

**Agent:** the lead, with one implementer Opus medium for the drive script. Reason: the lead verifies the merged branch itself with no person at the screen. Reviews: code-reviewer on the drive script; privacy-reviewer on the whole diff before the push of `feat/m3-workflow` to its PR.

**Files:** Create `e2e/wave1-drive.spec.ts`. Modify `docs/progress.md`.

- [ ] **Step 1:** On `feat/m3-workflow` with every task merged: `npm run check` → exit 0.
- [ ] **Step 2:** `npm run build && npm run e2e` → all specs pass (`ORCHTOPUS_BACKGROUND_WINDOW=1`).
- [ ] **Step 3: Scripted drive** (`e2e/wave1-drive.spec.ts`, built app, fake CLI, decisions only through `createNeedsYouApp().api(...)`): A1 classifier block → case view has a redacted `command`, Allow once types a turn naming it; A2 a session with three open cases removed → every `count` message after `session.removed` is 0, inbox empty; A4 danger case open → `sessions[i].state === 'needs-you'`, after the hold `running`; A7 decision after the deadline → 409 `code: 'wait-ended'`; A8 `POST hold`, wait 1.1 s, allow with `holdId` → 200 and `case.decided.holdMs >= 1000`, the same `holdId` again → 422; C1 a fake session runs `gh api -X POST repos/{owner}/{repo}/pulls` → hard block, no case to release. Run `npx playwright test e2e/wave1-drive.spec.ts` → PASS.
- [ ] **Step 4:** `npm run bench:hook` → within ceilings; corpus and both noise numbers recorded.
- [ ] **Step 5:** Record in `docs/progress.md` → Next, as "not executed, with reason (needs a person at the screen or a change to a system or safety setting)": the card on screen within 2 s (contract run step 2); toast banner, click, Notification Center, Do Not Disturb and cold start from a toast (15, X3); standby with a busy session (18); T3 with the bypass disclaimer (17); a session-written mod with K6 (12 part 4); the real-CLI check that a `PermissionDenied` `tool_input` hashes like its `PreToolUse` (needs a reachable classifier block, contract run step 10).
- [ ] **Step 6:** Update `docs/progress.md`: done (per task, PR numbers), next, open decisions, Gotchas (E3's result or hypothesis, agents with model and effort, superpowers 7.0.2). Commit `docs(progress): M3 wave 1 done`. Privacy review, then the PR of `feat/m3-workflow` into `main`.

---

## Parallel lanes

- **Start at once after Task 0:** lane 1 (1.1), lane 2 (2.1), lane 3 (3.1), sub-lane 4a (4.1), sub-lane 4b (4.3), the blind authors (4.0), lane 5 (5.1). Seven worktrees.
- **Joins:** 4.5 waits for 4.0, 4.2 and 4.4. 4.9 waits for 2.3 and 1.8. Task W waits for everything.
- **Long pole:** Task 0 → 4.1 C1 → 4.2 C3a → 4.5 C3b → 4.6 → 4.7 → 4.8 → 4.9 → 4.10 → W, about 13 agent days. Every other lane ends well before 4.9 needs it (lane 1 about 5.5 days, lane 2 about 2.5).
- **Merge order into `feat/m3-workflow`:** Task 0 first; then each PR as its reviews clear, lanes independently; inside a lane in task order. Rebase rule: the second PR touching `tooling/vitest-process-files.mts` rebases. 4.9 rebases on 2.3 and 1.8. Task W last, then `feat/m3-workflow` into `main`.

## Sizes

Agent days (S 0.5, M 1, L 3).

| Task | Size | Days |
|---|---|---|
| 0 shared names | M | 1 |
| 1.1 A1 server / 1.2 D1 / 1.3 A2 / 1.4 A3 / 1.5 A5 / 1.6 A6 / 1.7 A9 / 1.8 E2 | M / S / M / M / S / S / S / S | 5.5 |
| 2.1 A1 card / 2.2 A7 / 2.3 A8 | S / M / M | 2.5 |
| 3.1 A4 / 3.2 B1 / 3.3 E3 | M / S / S | 2 |
| 4.1 C1 / 4.2 C3a / 4.3 D2 / 4.4 D3 / 4.5 C3b | L / M / S / S / M | 6 |
| 4.0 blind sets / 4.6 list and path / 4.7 code-running / 4.8 delivery and parity / 4.9 card, trust, switch / 4.10 rounds | 0.5 / 1.5 / 1.5 / 1 / 1.5 / 1 | 7 (C3c) |
| 5.1 docs | S | 0.5 |
| W wave verification | S | 0.5 |
| **Total** | | **25** |

Per lane: 0: 1; 1: 5.5; 2: 2.5; 3: 2; 4: 13; 5: 0.5; W: 0.5. Equal to the spec's 24.5 plus Task W (0.5), which the spec does not size. Critical path about 13 days (spec: about 14), because D2 and D3 run in sub-lane 4b and the blind sets run beside C1. Each round after round 5 adds about 0.5 to 1 day to the long pole.
