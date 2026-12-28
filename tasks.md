# Liminal implementation plan

This file is the source of truth for implementation progress. A task is checked only after its acceptance criteria have been verified.

## MVP definition

The MVP is a usable terminal coding agent that can run interactively or from one command, talks to a configurable llama.cpp OpenAI-compatible endpoint, executes bounded repository tools through an approval policy, persists and resumes sessions, and supports explicit or heuristic handoff to the documented non-interactive Codex CLI. The same core exposes commands and events without depending on terminal APIs.

The shipped full-screen TUI, production packaging, and first Electron desktop slice are post-MVP additions. Semantic retrieval remains future work.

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
- [x] Add an optional OpenCode-style history strategy and make it the default for comparison.
  - Acceptance: literal exchanges remain untouched until the configured 15% reserve is reached; compaction checkpoints only the older prefix, keeps a 15,000-token recent tail, preserves full persisted history, and does not enable tool-output pruning. The former per-task incremental-memory strategy remains selectable in Desktop and configuration.
- [x] Bound tool observations and provider handoff context.
  - Acceptance: oversized files/commands are truncated with explicit metadata and do not overflow the prompt budget.

## Phase 5b — Flat subagent orchestration

- [x] Add Qwen-generated plans with dynamic tasks, responsibilities, dependency DAGs, non-overlapping file ownership, shared contracts, and acceptance criteria.
- [x] Persist each plan as `.liminal/runs/<run-id>/tasks.md` without overwriting a project's existing root `tasks.md`.
- [x] Run up to two independent workers concurrently with separate sessions and detached Git worktrees that overlay the current dirty state, link dependency trees, clean stale crash artifacts, and fall back to disposable copies for non-Git projects; reject or hand off changes outside the worker's owned paths, including shell-created files.
- [x] Merge dependency outputs before downstream work and keep the orchestrator model idle during worker execution.
- [x] Detect llama.cpp parallel capacity from `/props.total_slots` or `/slots`, cap concurrent local workers at two, keep the coordinator model-idle during worker execution, and reuse one worker slot for final integration.
- [x] Preserve explicit Cloud approval for Codex workers, then run final orchestrator integration, testing, and correction.

## Phase 6 — Advanced terminal UI (post-MVP)

- [x] Evaluate OpenTUI compatibility after the simple CLI is stable.
- [x] Add full-screen timeline, keyboard navigation, syntax-highlighted diffs, and protected inline approval decisions.
- [x] Add live token/context gauges and cloud-cost reporting when providers expose cost.

## Phase 7 — Hardening and release

- [x] Add end-to-end tests using temporary Git repositories and a fake local server/Codex executable.
- [x] Add optional, explicitly enabled live local integration tests; never run cloud integration automatically.
- [x] Harden secret detection, symlink/path escape handling, command classification, and Windows behavior.
- [x] Add CI, release packaging, installation docs, changelog, and license.

## Phase 8 — Electron desktop

- [x] Document an Electron main/renderer adapter over the same command/event API.
- [x] After CLI stability, design project management, conversation, file browser, visual diff, timeline, routing, usage, config, and session views.
- [x] Implement the isolated Electron shell with workspace selection, resumable conversations, streaming, routing mode selection, cancellation, local health, activity events, and protected inline approvals.
  - Acceptance: main/preload/renderer compile independently; the renderer is sandboxed with context isolation and no Node integration; the app opens successfully on Windows.

## Investigation — Qwen tool-use behavior versus OpenCode (2026-11-25)

Reference inspected: `anomalyco/opencode` commit `092c1161b7a20bfc023721cae16059301479af82` from the public `dev` branch. This investigation intentionally implements diagnostics only; the behavioral changes below remain proposals until real Liminal/OpenCode request traces confirm causality.

### Concrete differences

| Area | OpenCode | Liminal | Likely relevance |
| --- | --- | --- | --- |
| System prompt | Short generic harness prompt; tells the model to prefer dedicated tools and parallelize independent calls. Tool-specific instructions are conditional on available tools. | Adds workspace, memory, verification, reasoning-effort, and explicit meta-reasoning guidance in one system message. | Medium. Liminal asks the model to reason about how it reasons; this may amplify deliberation, but prompt text alone does not explain losing the transition to tools. |
| Tool vocabulary | Conventional names learned by coding models: `read`, `write`, `edit`, `shell`, `glob`, `grep`; descriptions explain pagination, exact replacement, and when to use alternatives. | Candidate now exposes `read`, `write`, `edit`, `shell`, `glob`, `grep`, and `list` with richer guidance; legacy names remain execution aliases for old sessions. | Candidate implemented; benchmark against the recorded baseline. |
| Tool results | Sends direct model-facing text/content, with explicit error results. | Candidate sends successful output directly and concise prefixed error text; structured status remains in message metadata and summaries. | Candidate implemented; benchmark against the recorded baseline. |
| Assistant construction | One structured assistant message retains text, reasoning parts, tool calls, provider metadata, and then ordered tool-result messages. Tool-only assistant content becomes `null` on OpenAI Chat. | Candidate retains tool-step reasoning, tool calls, and metadata together and serializes tool-only assistant content as `null`. | Candidate implemented; benchmark against the recorded baseline. |
| Reasoning replay | Parses `reasoning`, `reasoning_content`, `reasoning_text`, and configured fields; preserves reasoning and replays it on prior assistant messages, including the assistant that produced tool calls. Can require an empty reasoning field for compatible models. | Candidate accumulates `reasoning_content`, retains it only on assistant steps with tool calls, counts it in context, and replays it structurally. Final-response reasoning remains ephemeral. | Highest-priority candidate implemented; benchmark against the recorded baseline. |
| Tool-call parsing | Maintains a provider-neutral lifecycle for reasoning/text/tool-call deltas, invalid JSON, partial calls, finish reasons, and provider metadata. Normalizes a response with tool calls to a tool-call finish even when the provider reports `stop`. | Concatenates fragmented name/arguments by numeric index. Accepts the provider finish reason but the loop ignores it and decides only from collected calls/content. | Medium. Liminal's parser handles the happy path but loses native metadata and has fewer recovery semantics. |
| Sampling | Leaves temperature/top-p unset unless model/provider/variant configuration supplies them; provider defaults therefore survive. Output limits are computed from model/context metadata. | Always sends `temperature: 0.2`; omits only `max_tokens` when configured as `0`; always sends `reasoning_format: "deepseek"` and `chat_template_kwargs.enable_thinking`. | High enough to trace. The unconditional `reasoning_format` and temperature may interact with the llama.cpp Qwen template differently from OpenCode. No sampler change should be made until wire traces are compared. |
| Parallel tools | Provider option is left unset unless explicitly configured, allowing the endpoint default. Multiple local tool calls are executed concurrently with results returned in call order. | Candidate still leaves the provider option unset but executes returned calls concurrently and appends results in call order. | Candidate implemented; benchmark against the recorded baseline. |
| Loop/stopping | A step continues only when a non-provider tool was called/settled. Invalid JSON becomes a tool error the model can repair. Output-limit continuation is explicit. At the configured final step, tools stay in the cached prefix but `toolChoice` becomes `none`. | Continues when `toolCalls.length > 0`; invalid JSON is returned as a tool result; after `maxToolIterations`, makes an extra tool-free summarization request. | Low-medium for the initial overthinking; relevant to recovery and finalization behavior. |
| Streaming | Builds durable reasoning/text/tool lifecycle parts with provider metadata and settles tools as stream events. | Emits reasoning/text deltas to UI and assembles calls, but reasoning is ephemeral and not part of the durable response. | High because the streaming representation determines what can be replayed. |

Primary OpenCode references:

- `packages/core/src/session/runner/prompt/system.txt` and `packages/core/src/session/system-prompt.ts`
- `packages/core/src/tool/plugin/{read,write,edit,shell,glob,grep}.ts`
- `packages/core/src/session/runner/to-llm-message.ts`
- `packages/core/src/session/runner/{llm,step,publish-llm-event}.ts`
- `packages/core/src/session/model-request.ts`
- `packages/ai/src/protocols/openai-chat.ts`
- `packages/ai/src/{loop,tool-runtime}.ts`
- `services/site/src/docs/content/models.mdx`

### Diagnostic work completed

- [x] Add opt-in local-provider JSONL traces using `logging.providerDebug.enabled` and `logging.providerDebug.directory`.
  - Each trace records the complete redacted request URL/headers/body, response metadata, every decoded SSE chunk, errors, and the assembled result.
  - Credential-like object keys, bearer tokens, common API-key prefixes, and credential assignments in strings are replaced with `[REDACTED]`.
  - Debugging is off by default and trace write failures never fail the model request.
- [x] Read llama.cpp's active temperature from `/props` and use it by default, with an explicit automatic/manual setting and the configured value retained as fallback.

### Reproducible performance baseline

- [x] Add an optional benchmark harness with an immutable fixture copied into a fresh workspace for every run.
- [x] Record reasoning/tool/text timing phases, provider token/timing/cache telemetry when exposed, request and tool counts, repeated/failed calls, verification outcome, test counts, total duration, and effective model configuration.
- [x] Mark every metric as measured, estimated, or unavailable; never silently substitute character counts or wall-clock guesses for missing provider telemetry.
- [x] Keep collection strictly opt-in and passive: no benchmark code is imported by product runtimes, no telemetry/tokenizer request is sent, and no prompt, sampling, context, tool, reasoning, routing, or stopping behavior is changed.
- [x] Export per-run and aggregate JSON plus CSV, including mean, median, population standard deviation, minimum, and maximum.
- [x] Add Liminal, OpenCode, and generic command runners and report comparison with absolute/percentage deltas.
- [x] Add `baseline-temperature-parser-v1`, pinned fixture inputs, three-run default, and an independent `npm test` completion gate.
- [x] Add an OpenCode adapter for the complex follow-up suite. It creates an isolated session per run, captures its session ID from JSON events, and resumes that session for the follow-up prompt instead of comparing unrelated turns. The adapter targets the installed OpenCode 1.18.25 CLI and does not use the newer unsupported `--archived` option.
- [x] Capture the first successful three-run baseline before changing reasoning replay, prompts, tool schemas, sampling, or the agent loop.
  - Baseline: `benchmarks/results/qwen-baseline/report.json`, captured 2026-11-25 with `baseline-temperature-parser-v1` over three identical clean workspaces.
  - Quality gate: 3/3 completed, 12/12 tests passed, zero failed/invalid tools, and zero repeated tools.
  - Mean performance: 54.957 s total, 15.179 s reasoning, 15.535 s prompt processing, 7.797 s text generation, 0.495 s tool execution, and 6.310 s to first tool.
  - Mean volume: 12,929 prompt tokens across requests, 1,118 generated tokens, 3,111 peak prompt/context tokens, 6.33 tool calls, and 5.33 model requests.
  - Mean throughput/cache: 911.27 prompt tokens/s, 28.82 generated tokens/s, and 2,830 KV-cache reuse tokens.
  - Reasoning-token counts and per-tool reasoning-token intervals were unavailable because this llama.cpp response did not expose them; no estimate was substituted.

Baseline policy: keep the task manifest, fixture contents, verification command, model file, quantization, llama.cpp build, context size, and sampling configuration identical across candidates. A performance change is acceptable only if completion rate and tests do not regress. The primary optimization measures are reasoning tokens and total execution time; tool failures, repeated calls, prompt/context growth, and generation speed are diagnostic guardrails.

Post-baseline candidate `reasoning-replay-v1` (`benchmarks/results/qwen-reasoning-replay/report.json`) was measured over three successful runs. It initially remained disabled after the smoke regression, then was **adopted on 2026-11-25** after the complex and OpenCode comparisons showed materially better stability and overall performance for representative work:

- Quality remained stable: 3/3 completed, 12/12 tests passed, zero failed/invalid tools, and zero repeated tools.
- Mean total execution increased from 54.957 s to 62.721 s (+14.13%).
- Mean reasoning time increased from 15.179 s to 23.563 s (+55.24%).
- Prompt tokens increased 21.00%, generated tokens 30.88%, peak context 20.77%, and model requests 6.26%.
- Prompt processing became 24.77% faster and tool execution 12.03% faster, but those gains did not offset the added reasoning/context/generation work.
- Because this candidate bundles reasoning replay, direct tool results, conventional tool names/descriptions, `null` tool-only content, and concurrent execution, the benchmark does not establish which individual change caused the smoke regression. Keep the smoke cost visible and isolate components in future optimization work rather than treating the bundle as universally optimal.
- The combined candidate was temporarily reverted after measurement so `complex-issue-tracker-followup-v1` can establish an original-behavior complex baseline under the same model/server conditions. Benchmark infrastructure and fixtures remain unchanged.

- [x] Add a complex multi-turn benchmark for the failure modes observed in real use.
  - `complex-issue-tracker-followup-v1` executes two prompts in the same Liminal session and workspace.
  - Turn one implements validated CRUD, filtering, immutable snapshots, atomic import/export, and monotonic IDs, then runs five base tests.
  - Turn two extends the existing implementation with dependency graphs, cycle rejection, guarded completion, bounded undo/redo, statistics, and persistence compatibility, then runs the complete ten-test suite.
  - Per-step results and intermediate verification are recorded separately; aggregate agent time excludes benchmark-owned verification commands.
  - First `reasoning-replay-v1` result: `benchmarks/results/complex-reasoning-replay/report.json`.
  - Quality: 3/3 complete; every first turn passed 5/5 base tests and every follow-up passed 10/10 final tests.
  - Mean cost: 666.31 s total agent time, 279.84 s reasoning, 186.51 s prompt processing, 39.22 s text generation, 216,708 accumulated prompt tokens, 13,310 generated tokens, 18,240 peak context tokens, 24.67 tool calls, and 20 model requests.
  - Variance is material: total time ranged from 497.03 s to 810.70 s; requests ranged from 18 to 24 and tools from 21 to 32.
  - The model recovered from intermediate failures in two runs: one failed exact edit and one initially failing final test run; both ended at 10/10.
  - The current repeated-call metric counts exact calls across both turns, so legitimate follow-up re-reads are included. Split repetition by step before using this metric as evidence of looping in multi-turn suites.

Complex original-versus-candidate comparison: `benchmarks/results/complex-comparison.json`.

- Quality was identical: both configurations completed 3/3 runs, passed 5/5 after the initial turn, and passed 10/10 after the follow-up.
- On the complex suite, `reasoning-replay-v1` reduced mean total agent time from 1,200.10 s to 666.31 s (-44.48%) and mean reasoning time from 493.66 s to 279.84 s (-43.31%).
- It also reduced text-generation time 23.19%, generated tokens 37.11%, failed/invalid tool calls 72.73%, repeated exact calls 36.84%, and model requests 4.76%.
- The original behavior was highly unstable: 11.86, 18.80, and 29.35 minutes. Its slowest run spent 15.89 minutes reasoning and generated 35,462 tokens. The candidate ranged from 8.28 to 13.51 minutes.
- The candidate increased accumulated prompt tokens 31.87% and peak context 42.94% because tool-step reasoning was replayed. Faster prompt processing and much less regenerated reasoning/output outweighed that context cost for this task.
- This conflicts with the smoke benchmark, where the same combined candidate increased total time 14.13% and reasoning time 55.24%. The combined package is beneficial for complex multi-turn work but wasteful for simple work; do not enable it universally without isolating components or gating behavior by task complexity/follow-up state.

OpenCode comparison: `benchmarks/results/complex-three-way.json`, using OpenCode 1.18.25 and the same llama.cpp model, fixture, prompts, session continuity, and verification gates.

- OpenCode completed 2/3 runs. Both successful runs passed 5/5 after the first turn and 10/10 after the follow-up.
- The failed run passed its first 5/5 tests, then the follow-up request emitted 8,192 output tokens without a tool call and ended with `finish: length`. The workspace consequently retained only the base implementation and passed 5/10 final tests. This reproduces the excessive-reasoning/no-tool-transition failure under OpenCode as well.
- Mean agent time was 811.90 s across all three OpenCode runs (733.93 s failed, 1,013.11 s and 688.66 s successful), versus 1,200.10 s for original Liminal and 666.31 s for `reasoning-replay-v1`.
- OpenCode's events reported `tokens.reasoning: 0` even for the exhausted follow-up, so reasoning-token/time comparisons are unavailable rather than evidence of no reasoning. Its input/cache token accounting also differs from Liminal's llama.cpp trace accounting and must not be compared as equivalent without normalization.
- Decision: enable the measured `reasoning-replay-v1` bundle in Liminal. The replay is stored only on assistant turns that produced tool calls; final-answer reasoning remains ephemeral. Legacy tool names remain execution aliases for persisted sessions.
- Replay hardening: only consecutive read-only calls execute concurrently; mutations are serialized, and verification commands emitted before same-turn edits are deferred until those edits finish. Context selection keeps each user/tool turn atomic, counts replayed reasoning once, and always retains the current active turn. Compaction distills relevant reasoning decisions into durable state without copying the full hidden chain. Stable system/tool prefixes are retained between tool iterations to support llama.cpp KV-cache reuse.

### Proposed changes, pending trace evidence

- [x] Preserve local reasoning as a structured assistant field and replay it on assistant messages containing tool calls without persisting final-response reasoning.
- [ ] Compare a captured OpenCode request and Liminal request against the same llama.cpp/Qwen build before changing sampling or prompts.
- [ ] Stop forcing `reasoning_format: "deepseek"` unless llama.cpp/Qwen model inspection or explicit configuration selects it.
- [ ] Make temperature optional so the llama.cpp/model default can be tested against Liminal's current `0.2` without changing all users at once.
- [x] Evaluate OpenCode-compatible tool names/descriptions and direct textual tool results as the first post-baseline candidate; retain legacy execution aliases.
- [x] Execute returned tool calls concurrently while preserving result order; continue leaving the provider's `parallel_tool_calls` option unset.
- [x] Normalize tool-only assistant content to `null` for OpenAI-compatible chat.
- [ ] Add fixtures made from real Qwen/llama.cpp SSE traces, including reasoning followed by fragmented parallel tool calls and unusual finish reasons.

Rejected as primary fixes for this phase: artificial thinking-token limits, repetition penalties, and heuristic loop detectors. They could hide the symptom while leaving an invalid or lossy assistant/tool transcript unchanged.

## Progress log

- 2026-11-25: Desktop Auto mode now asks Qwen for a dynamic bounded, no-tools/no-thinking execution plan on substantive tasks, pauses for an editable per-phase Local/Cloud confirmation, and runs confirmed phases sequentially in one durable session. Accepting any Cloud phase grants Codex permission for the launch without asking twice; explicit deny still wins. Forced Local and Cloud modes bypass planning.
- 2026-11-25: Consecutive phases assigned to the same provider are collapsed into a single execution block, so an all-Qwen plan uses one agent loop rather than restarting Qwen per phase. Memory updates and prompt-prefix changes now occur only at real provider boundaries.

- 2026-11-24: Local provider outages now stop in both local and auto modes without cloud fallback. Auto mode gained transparent ordered task routes with configurable keywords and local/cloud assignments.
- 2026-11-24: Expanded Electron with validated per-project settings, model health, manual and automatic task routing, workspace files, diff/status, usage, session management, Markdown output, timed reasoning disclosures, and context-compaction disclosures.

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
