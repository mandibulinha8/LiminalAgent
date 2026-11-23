# Liminal implementation plan

This file is the source of truth for implementation progress. A task is checked only after its acceptance criteria have been verified.

## MVP definition

The MVP is a usable terminal coding agent that can run interactively or from one command, talks to a configurable llama.cpp OpenAI-compatible endpoint, executes bounded repository tools through an approval policy, persists and resumes sessions, and supports explicit or heuristic handoff to the documented non-interactive Codex CLI. The same core exposes commands and events without depending on terminal APIs.

The shipped full-screen TUI and production packaging are post-MVP additions. Electron and semantic retrieval remain future work.

## Architectural decisions

- [x] **ADR-001 — TypeScript workspace:** use a pnpm workspace with `apps/cli`, `packages/core`, `packages/providers`, `packages/config`, and `packages/shared`; packages compile with project references and strict ESM settings.
- [x] **ADR-002 — UI-independent core:** `AgentEngine` accepts provider/tool/session/permission ports and emits typed events; terminal input/output remains in `apps/cli`.
- [x] **ADR-003 — One agent loop:** planning, tool use, verification, routing, and completion remain one execution loop. Providers are interchangeable backends, not agents.
- [x] **ADR-004 — Portable persistence:** use versioned JSON session files for the MVP. This avoids native SQLite build friction while preserving a migration boundary; SQLite remains a later option.
- [x] **ADR-005 — Supported cloud interface:** invoke `codex exec` with JSONL output and an explicit working directory. Never scrape the interactive terminal UI.
- [x] **ADR-006 — Explainable routing:** begin locally in auto mode and escalate only on bounded, recorded signals (explicit request, retryable model failure, repeated no-progress/verification failure). Environmental/tool-policy failures do not count.
- [x] **ADR-007 — Safe workspace tools:** resolve paths inside the workspace, bound output, classify shell risk, require configurable approval, and never forward environment variables or secrets as handoff context.
- [x] **ADR-008 — Minimal dependency surface:** use Node APIs for storage, process control, and terminal prompts; use Commander, Zod, Pino, and Vitest where they materially improve behavior.

## Technical risks

- Local llama.cpp builds and model templates vary in tool-call support. Mitigation: accept both OpenAI `tool_calls` and a documented JSON fallback, expose capabilities, validate every call, and provide actionable errors.
- Codex CLI flags/output can change. Mitigation: isolate invocation in one adapter, probe availability, parse JSONL defensively, and test with a fake executable.
- Arbitrary shell execution is high risk. Mitigation: deny destructive patterns, support ask/allow/deny policies, use no shell for provider processes, enforce timeout/cancellation, and keep the working directory fixed.
- Context can grow beyond local-model capacity. Mitigation: bounded tool output, recent-message selection, durable task facts, deterministic compaction, and configurable character budget.
- Windows/POSIX command differences. Mitigation: portable Node file tools, platform-aware shell invocation, and tests using Node commands.
- `pnpm` is absent in the current environment. Mitigation: preserve pnpm project metadata and use npm for local verification if installation is available.

## Phase 1 — Project foundation

- [x] Create workspace/package manifests, strict TypeScript configuration, formatting/linting, and Vitest configuration.
  - Acceptance: dependency installation succeeds; typecheck and a smoke test run from the repository root.
- [x] Define shared message, tool, provider, event, routing, usage, and session contracts.
  - Acceptance: contracts compile without importing terminal APIs.
- [x] Implement validated configuration with defaults, file overrides, and CLI overrides.
  - Acceptance: invalid configuration produces a clear validation error; defaults select auto/local-first behavior.
- [x] Add README architecture, setup, privacy, and development documentation.
  - Acceptance: a new user can configure llama.cpp and run the CLI from documented commands.

## Phase 2 — Local agent MVP

- [x] Implement the llama.cpp OpenAI-compatible provider with streaming, tool calls, usage metadata, timeout, and cancellation.
  - Acceptance: mocked HTTP tests cover streamed text, fragmented tool calls, errors, and aborts.
- [x] Implement the modular tool registry and initial file/search/Git/shell tools.
  - Acceptance: all required tools publish schemas, enforce workspace boundaries and output limits, and pass isolated tests.
- [x] Implement permission policies and approval requests.
  - Acceptance: destructive commands are denied; ask/allow/deny behavior is tested.
- [x] Implement the bounded single-agent execution loop.
  - Acceptance: a mocked local provider can make multiple tool calls and complete; iteration, timeout, cancellation, and error limits are tested.
- [x] Build headless and interactive CLI modes with streaming events and `/help`, `/model`, `/status`, `/clear`, `/sessions`, `/diff`, `/usage`, `/exit`.
  - Acceptance: CLI help works and a mocked/local endpoint can complete a simple tool-driven task.

## Phase 3 — Codex integration

- [x] Implement the Codex CLI provider using documented non-interactive `codex exec` behavior.
  - Acceptance: adapter captures text/result events, exit errors, timeout, cancellation, and unavailable authentication/executable errors.
- [x] Build privacy-aware structured cloud handoffs.
  - Acceptance: handoff contains objective, bounded project facts, files, diff, errors, verification, and unresolved work—but no environment or full conversation dump.
- [x] Verify cloud-created changes and resume the common agent state.
  - Acceptance: mocked cloud execution is followed by Git inspection/verification events and cannot loop back to cloud without a new reason.

## Phase 4 — Intelligent routing

- [x] Implement auto/local/cloud modes and explainable escalation heuristics.
  - Acceptance: local never invokes cloud; cloud invokes it directly; auto escalates only after configured eligible signals.
- [x] Prevent retry/escalation loops and distinguish environmental failures.
  - Acceptance: tests cover retry limits, one handoff per run, tool-policy failures, unavailable services, and no-progress detection.
- [x] Track local and cloud usage independently without invented metrics.
  - Acceptance: request counts, durations, escalation reasons, completion, and reported tokens persist and display.

## Phase 5 — Context and persistence

- [x] Implement versioned local session storage and resume/list operations.
  - Acceptance: restart/resume round-trip preserves messages, routing/tool summaries, task state, and usage without secrets.
- [x] Implement deterministic context selection and compaction.
  - Acceptance: original objective, durable facts, unresolved errors, and verified outcomes survive a configured small context budget.
- [x] Bound tool observations and provider handoff context.
  - Acceptance: oversized files/commands are truncated with explicit metadata and do not overflow the prompt budget.

## Phase 6 — Advanced terminal UI (post-MVP)

- [x] Evaluate OpenTUI compatibility after the simple CLI is stable.
- [x] Add full-screen timeline, keyboard navigation, syntax-highlighted diffs, and protected inline approval decisions.
- [x] Add live token/context gauges and cloud-cost reporting when providers expose cost.

## Phase 7 — Hardening and release

- [x] Add end-to-end tests using temporary Git repositories and a fake local server/Codex executable.
- [x] Add optional, explicitly enabled live local integration tests; never run cloud integration automatically.
- [x] Harden secret detection, symlink/path escape handling, command classification, and Windows behavior.
- [x] Add CI, release packaging, installation docs, changelog, and license.

## Phase 8 — Electron (future; do not implement yet)

- [x] Document an Electron main/renderer adapter over the same command/event API.
- [x] After CLI stability, design project management, conversation, file browser, visual diff, timeline, routing, usage, config, and session views.

## Progress log

- 2026-11-23: Repository inspected. It is empty, has no Git metadata, Node is v26.13.1, Codex CLI is 0.171.0-alpha.13, and pnpm/Corepack is not installed. Chose a minimal pnpm TypeScript monorepo with npm-compatible verification.
- 2026-11-23: Phase 1 completed. Added six-package strict TypeScript workspace, validated configuration, shared contracts, documentation, linting, formatting, and tests.
- 2026-11-23: Implemented the MVP vertical slice: streamed llama.cpp provider, non-interactive Codex adapter, bounded workspace tools, approvals, single agent loop, routing, context compaction, JSON sessions, usage accounting, interactive/headless CLI, and commands.
- 2026-11-23: Verified `typecheck`, `lint`, production `build`, source/built CLI help, and 12 automated tests across 6 files. Tests cover configuration, streamed text/tool-call assembly, path containment, targeted edits, destructive-command denial, ask policies, multi-tool execution, one-time cloud escalation, routing exclusions, session round trips, and durable context compaction.
- 2026-11-23: Items whose full acceptance criteria need broader cancellation/error/provider-adapter/E2E coverage remain unchecked even where their implementation exists. No live local or cloud requests were made.
- 2026-11-23: Closed the remaining MVP verification gaps. Added local HTTP error/timeout/cancellation tests, a fake-process Codex JSONL/error/timeout/cancellation suite, secret redaction and sensitive-path filtering, full tool coverage, iteration/cancellation tests, handoff verification, and a headless CLI E2E that performs a real tool-driven file edit through a simulated llama.cpp endpoint.
- 2026-11-23: Added an opt-in live llama.cpp test controlled by `LIMINAL_LIVE_LOCAL=1`; it is skipped by default and no cloud request is ever automatic.
- 2026-11-23: Phase 7 hardening completed: temporary-Git cloud E2E with a fake Codex executable, symlink-escape coverage, expanded Windows/POSIX destructive-command classification, additional secret forms, Windows/Linux Node 22/24 CI, changelog/security/license documents, and a bundled CLI tarball. The tarball was installed into a fresh temporary prefix and its `liminal --version` entrypoint returned 0.1.0.
- 2026-11-23: Evaluated OpenTUI 0.9.8 against official docs and npm metadata. Deferred integration because it currently requires Node >=26.4 or Bun while Liminal supports Node 22/24; decision and re-evaluation triggers are recorded in `docs/opentui-evaluation.md`.
- 2026-11-23: Completed the future Electron design without adding Electron code or dependencies. `docs/desktop-architecture.md` defines the process boundary, versioned IPC commands/events, renderer security model, recovery behavior, view architecture, packaging separation, and implementation gates.
- 2026-11-23: Completed Phase 6 without changing the Node 22 baseline. Added an opt-in native ANSI TUI (`--tui`) with a flight-recorder timeline, streaming coalescence, keyboard scroll/history, protected approvals, cancellation, highlighted diffs, responsive narrow-terminal behavior, `NO_COLOR`, context utilization, separate request/token telemetry, and explicit “not reported” cloud cost. The readline CLI remains the default fallback.

## Blockers

- No implementation blocker. Live local-model verification requires a user-running llama.cpp server. A live cloud test also requires explicit authorization and is intentionally not part of the automatic suite.
