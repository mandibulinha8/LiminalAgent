# Liminal

Liminal is a local-first terminal coding agent. It starts with a local model served by llama.cpp, gives that model safe workspace tools, and can make one explainable handoff to Codex when auto-routing signals show that local execution is not succeeding.

Simple work remains one agent with one conversation and shared state. Complex work can opt into a flat orchestrator with dynamically defined subagents; local and cloud remain interchangeable execution backends rather than fixed planner/coder/reviewer roles.

## Current product

- Interactive and one-shot terminal operation with streamed output
- `auto` (default), `local`, and `cloud` routing modes
- llama.cpp OpenAI-compatible streaming and function/tool calls
- Supported non-interactive Codex CLI integration via `codex exec --json`
- Read, write, targeted edit, directory, search, shell, and Git tools
- Workspace path containment, bounded output, timeouts, cancellation, and approvals
- Versioned local sessions, resume/list support, and selectable OpenCode-style checkpoint or incremental context management with explicit retry or approved Codex recovery
- Separate local/cloud request, duration, escalation, and reported-token accounting
- Typed core events with no terminal dependency, ready for future UI adapters
- Flat multi-agent orchestration for complex work, with dynamic planning, isolated workers, dependency scheduling, file ownership, and final integration
- Opt-in portable ANSI TUI with a full-screen trace, keyboard navigation, protected approvals, highlighted diffs, and live context/usage rails

The full-screen TUI remains opt-in. A desktop preview now ships as a separate Electron application, reusing the same engine and sessions without adding Electron to the CLI artifact.

## Requirements

- Node.js 22 or newer
- pnpm 10
- `rg` (ripgrep) for search tools
- Git for diff/status tools
- A llama.cpp server for local execution
- Optional: an authenticated Codex CLI for cloud mode/escalation

The project was verified with Node 26.13.1, pnpm 10.20.0, Git 2.55, and Codex CLI 0.171.0-alpha.13.

## Install and run

```bash
pnpm install
pnpm build
pnpm dev
```

For the opt-in full-screen interface:

```bash
pnpm dev -- --tui
```

The portable ANSI TUI adds a chronological execution timeline, keyboard scrolling/history, inline approvals, highlighted diffs, cancellation, provider state, context utilization, request counts, and reported token metrics. Set `NO_COLOR=1` to disable color. The standard line-oriented interface remains the default and accessibility fallback.

Create the bundled CLI tarball with:

```bash
pnpm package:cli
```

The bundle and package are written to `release/`. The package is currently marked `UNLICENSED` and is intended for local evaluation; publishing requires an explicit license decision by the copyright holder.

Examples:

```bash
pnpm dev -- "explain this repository"
pnpm dev -- --model local "add tests for the parser"
pnpm dev -- --model cloud "diagnose the failing build"
node apps/cli/dist/index.js --resume SESSION_ID
```

Interactive commands:

```text
/help
/model [auto|local|cloud]
/status
/clear
/sessions
/diff
/usage
/exit
```

Ctrl+C cancels an active run. `/clear` starts a new conversation while retaining the prior saved session.

## Configure llama.cpp

Start a llama.cpp server with an instruction-tuned model whose chat template supports tool/function calling. Its default endpoint is expected at `http://localhost:8080/v1` and the default configured model name is `qwen-local`.

Copy `liminal.config.example.json` to `liminal.config.json` and adjust the local model name, endpoint, context size, and generation settings. Liminal detects the active llama.cpp context from `/props` or `/v1/models` by default. It also reads `default_generation_settings.params.temperature` from `/props` and uses it instead of the `0.7` temperature fallback when `autoDetectTemperature` is enabled. Disable either automatic setting to use its manual value. Configuration is validated at startup. An alternative file can be supplied with `--config`.

`context.strategy` defaults to `"opencode"`: Liminal sends the literal conversation until it reaches the configured context buffer, then replaces older exchanges with a model-written checkpoint while retaining `keepRecentTokens` of recent exchanges verbatim. `compactionBufferPercent` reserves 15% by default. Use `"incremental"` to restore the previous behavior, which writes bounded durable memory after every completed objective. Old session files remain compatible, and changing strategy does not delete their full persisted history. Tool-output pruning is not enabled implicitly.

Complex tasks can use flat subagent orchestration when `orchestration.enabled` is true. Qwen produces a validated dependency graph with responsibilities, non-overlapping owned paths, shared contracts, and acceptance criteria, persisted at `.liminal/runs/<run-id>/tasks.md`. Up to two dynamically defined workers run in disposable isolated workspace copies. Worker shell commands never run in the canonical project; only changes matching the worker's ownership are merged. The orchestrator remains idle while workers run, then performs final integration and verification. Simple tasks keep the existing single-agent path.

`orchestration.autoDetectLocalSlots` reads llama.cpp's `total_slots` from `/props`, falling back to `/slots`. `maxLocalAgents` is capped at 3 and includes the orchestrator; `maxSubagents` is capped at 2. Codex workers retain the existing explicit cloud approval policy.

`enableThinking` defaults to `true` for stronger local-model performance. Liminal requests llama.cpp's `deepseek` reasoning response format, displays `reasoning_content` as a temporary `[thinking]` row in the full-screen TUI, and removes that row when the final answer starts. Reasoning is never persisted in the session or shown in the line-oriented transcript. Set it to `false` when lower latency matters more than deliberation.

If a model/server combination does not implement OpenAI-compatible streamed `tool_calls`, Liminal can still stream prose but cannot complete tool-driven coding work. This is a model-template/server capability, not Qwen-specific behavior in the core.

### Local-provider diagnostics

To compare Liminal's exact llama.cpp exchange with another client, enable the opt-in provider trace in `liminal.config.json`:

```json
{
  "logging": {
    "providerDebug": {
      "enabled": true,
      "directory": ".liminal/debug"
    }
  }
}
```

Each generation request creates one JSONL file containing the complete redacted request, HTTP response metadata, every incoming SSE chunk, stream errors, and the final assembled response. The directory is resolved relative to the active project. Authorization headers, API keys, tokens, cookies, passwords, and common credential-shaped strings are replaced with `[REDACTED]`.

These traces still contain prompts, conversation text, tool schemas, tool arguments, model output, and potentially project source code. Keep the mode disabled for normal use, inspect traces before sharing them, and delete them when the investigation is complete.

## Routing and cloud privacy

- `local`: Codex is never invoked.
- `cloud`: Liminal requests cloud approval, then invokes Codex directly.
- `auto`: Liminal starts locally. After the configured attempt limit, eligible provider/no-progress/verification signals may cause one Codex handoff.

Permission denials, missing programs, cancellation, and other environmental failures do not themselves justify escalation. A run cannot repeatedly alternate providers.

The cloud handoff is deliberately bounded: objective, project name, Qwen's redacted compacted summary, at most six recent user/assistant messages, relevant file names, completed tool summaries, current Git diff, errors, verification notes, and the unresolved problem. It does not include environment variables, hidden reasoning, or the full conversation. Cloud approval is not implied by `--yes`; configure `permissions.cloud: "allow"` and `routing.requireApprovalBeforeCloud: false` only when unattended cloud execution is intentional.

### Task routing

`local` always uses the configured local model and `cloud` always uses Codex. The CLI and trivial Desktop requests in `auto` use the ordered `routing.taskRouting` profiles. For substantive Desktop tasks, Qwen dynamically creates a short no-tools/no-thinking plan of two to four sequential phases, including each phase's name, instruction, and recommended provider. Desktop pauses before execution and shows a Local/Cloud picker for every phase; the user may accept, edit, or cancel the plan. Consecutive phases assigned to the same provider are executed as one continuous block, preserving prompt/KV reuse and updating memory only at actual provider boundaries. Accepting a plan containing Cloud is explicit Codex permission for the current launch, so no duplicate cloud confirmation appears. A configured cloud `deny` remains authoritative. If Qwen is unavailable, planning stops without silently starting Codex.

The desktop composer also exposes a task-profile selector. A manual profile wins over keyword matching, making exceptional routing decisions explicit. The ordered `complex-implementation` profile is checked first and demonstrates routing security, migration, concurrency, full-rewrite, and similarly named work to Codex; every keyword and assignment can be changed in Settings.

The example configuration keeps most work local and demonstrates an explicit cloud assignment for review. Any cloud-selected task still follows the configured cloud approval policy.

Local provider failures are terminal in both `local` and `auto`: Liminal distinguishes an offline Qwen server from a connection timeout, saves the session, and stops without starting Codex. The editable timeout only covers waiting for llama.cpp to accept a request; once response streaming begins, reasoning, tool calls, and answer generation have no time limit. Set local `maxTokens` to `0` to omit the hard output cap. `routing.escalateOnProviderFailure` is therefore fixed to `false`. Auto escalation remains available for eligible non-outage signals such as repeated no-progress output; environment and permission failures never trigger cloud routing.

In Auto mode, interface-design work uses a deliberate hybrid route: Qwen produces a conceptual brief without implementation tools, then Codex receives that brief in the cloud handoff and owns implementation and verification. Forced Local and Cloud modes remain single-provider overrides.

Desktop Settings also exposes `low`, `balanced`, and `high` reasoning effort for Qwen. This changes only local system-prompt guidance; it does not set a reasoning-token budget or truncate an active thought process.

Codex runs with `--sandbox workspace-write` and `--ephemeral`. Authentication and quota are managed by the Codex CLI. Failures are reported without silently changing routing policy.

## Permissions

Each category is `allow`, `ask`, or `deny`: read, file edits, shell, Git, and cloud. Defaults allow reads/Git, ask for edits/shell/cloud, and always reject recognized destructive shell commands. Headless execution denies any approval that cannot be requested from a TTY; use `--yes` to approve non-cloud edit/shell prompts.

An accepted `ask` prompt grants that permission category for the current Liminal launch. For example, approving the first `write_file` also permits later `edit_file` and `write_file` calls until `/exit`; shell and cloud are remembered independently. Denials are not remembered, `/clear` preserves launch permissions, and restarting Liminal resets them. `/status` lists the categories granted for the current launch. Destructive command patterns remain denied regardless of remembered shell permission.

Repository files and tool outputs are treated as untrusted input. Paths are checked lexically and through real paths to prevent traversal and symlink escapes. Tool output is truncated with an explicit marker.

## Sessions and data

Sessions are JSON files under `.liminal/sessions` by default and use schema version 1. They include conversation messages, tool summaries, routing records, durable task facts, and usage metadata. Writes use a temporary file and atomic rename. Secrets are not intentionally persisted; do not paste secrets into prompts.

## Architecture

```text
apps/cli             terminal adapter and commands
packages/core        agent loop, tools, routing, context, sessions, events
packages/providers   llama.cpp and Codex adapters
packages/config      validated defaults and file/CLI overrides
packages/shared      provider-independent contracts
```

The core communicates through commands, ports, and typed events. It imports no terminal or Electron APIs.

## Desktop application

The Electron application reuses the same local-first engine and session files as the CLI while keeping filesystem, provider, and process access in the isolated main process. Start it from the project you want to work on, or choose another project from the sidebar:

```bash
pnpm desktop:dev
```

Build Windows desktop executables from Windows:

```powershell
pnpm desktop:package:win
```

The command writes an assisted NSIS installer and a portable x64 executable to `release/desktop/`. These local builds are unsigned, so Windows SmartScreen may warn until release signing is configured.
On first launch the packaged application opens in a no-project state; choose a folder from the PROJECT control in the sidebar. Later launches restore the most recent valid project, and temporary portable-extraction directories are never treated as projects.

It includes native project-folder selection, searchable and removable conversations, deletion of individual user or assistant messages, streamed responses, strict local/cloud overrides, editable Qwen-proposed phase routing in Auto mode, manual task profiles, cancellation, expandable tool activity, workspace files, Git status/diff, provider usage, and inline permission decisions. Parallel runs expose a flat three-column board for orchestrator and workers with models, tasks, status, progress, and reported token usage. Context can use the default OpenCode-style literal-history/checkpoint strategy or the previous incremental-memory strategy; only the latter adds a collapsed “Estado actualizado” disclosure after every task. All Qwen reasoning iterations in one run share a single collapsed “Pensó X…” disclosure; model-driven compaction is recorded separately.

While a run is active, the desktop composer accepts up to three additional messages. They persist with the conversation, appear as removable `En cola` entries, and run sequentially against the state produced by prior work. A separate stop control cancels only the active run. Safe shell commands and workspace file edits are always allowed; destructive command detection remains enforced.

Settings edits the selected project's `liminal.config.json` through a validated main-process command. It covers the local endpoint/model/generation parameters, Qwen health, ordered task routes and their providers, permissions, Codex availability and approval, context strategy, and context limits. The renderer uses context isolation, sandboxing, a restrictive CSP, and a narrow preload bridge; it never receives direct Node or filesystem access.

## Development and verification

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Automated tests use mocked providers and temporary workspaces; they do not consume cloud quota. A live llama.cpp integration remains optional because it requires a running local server. Cloud integration is never run automatically.

## Reproducible benchmarks

Benchmarks are opt-in and run outside normal CLI/Desktop execution. A manifest identifies the prompt, pristine fixture workspace, runner, labels, run count, and verification command. Before every run, the harness recursively copies the same fixture into a new workspace, so agent edits and sessions cannot leak into later repetitions.

Run the checked-in local baseline three times:

```powershell
npx pnpm@10.20.0 benchmark run --manifest benchmarks/baseline-temperature.json --runs 3
```

Results are written under `benchmarks/results/` unless `--output PATH` is supplied. Every run contains its copied workspace, provider JSONL traces, session, and `result.json`. The root contains:

- `report.json`: manifest, effective model configuration, individual measurements, availability/source metadata, and mean/median/population-standard-deviation/minimum/maximum.
- `runs.csv`: one row per run with separate value, availability, and source columns for every metric.

The effective configuration records runner, mode, endpoint, model, context, effective temperature, output cap, thinking state, reasoning effort, and quantization availability. Metrics are never silently synthesized: each is tagged `measured`, `estimated`, or `unavailable`. Current Liminal traces passively use provider token usage and llama.cpp timing/cache fields only when they are already present in the streamed response; absent fields remain unavailable. The benchmark never sends tokenizer or telemetry-only model requests. Timing from streaming/tool events uses a monotonic clock.

The benchmark package is not imported by the CLI, Desktop, core agent, tools, routing, context builder, or providers. It runs only through the explicit `benchmark` command. With benchmarking disabled—the default—there are no benchmark event observers, trace files, workspace copies, verification commands, or extra model requests. Provider debug logging also remains independently disabled by default. Benchmark collection does not rewrite prompts or configuration and does not change sampling, context selection, tool execution, reasoning, routing, stopping, or agent decisions.

For longer workflows and follow-up behavior, a manifest can use `steps` instead of a single `prompt`. Liminal executes those prompts sequentially against the same session and copied workspace. A step may define its own verification command, while the manifest-level verification remains the final quality gate. The checked-in complex suite first builds an issue tracker, verifies its five base tests, then asks the same agent session to add dependencies, guarded completion, bounded undo/redo, statistics, and compatible persistence before running all ten tests:

```powershell
npx pnpm@10.20.0 benchmark run --manifest benchmarks/complex-followup.json --runs 3 --output benchmarks/results/complex-reasoning-replay
```

This suite intentionally takes substantially longer than the temperature-parser smoke benchmark. Each `result.json` records both step outcomes and the intermediate base-test verification. Multi-step generic command runners are rejected because they cannot guarantee conversation continuity.

The checked-in OpenCode manifest runs the same two prompts and verification commands from the same pristine fixture. Every repetition creates a separate OpenCode session; the second prompt resumes that exact session with `--session`, so it sees the first implementation and conversation:

```powershell
npx pnpm@10.20.0 benchmark run --manifest benchmarks/complex-followup-opencode.json --runs 3 --output benchmarks/results/complex-opencode
```

The manifest pins the OpenCode model and agent. Change its `runner.model` only if `opencode models` reports a different identifier for the same loaded llama.cpp model. The adapter uses JSON output for passive metrics and grants OpenCode its normal automatic build-agent permissions. A generic external executable is also supported with `kind: "command"`, `command`, and `args`; `{workspace}` and `{prompt}` placeholders are expanded. External runs receive the same workspace reset and verification. Provider-internal fields not present in their output are explicitly unavailable.

For a three-way comparison of the original Liminal behavior, the reasoning-replay candidate, and OpenCode:

```powershell
npx pnpm@10.20.0 benchmark compare benchmarks/results/complex-original-baseline/report.json benchmarks/results/complex-reasoning-replay/report.json benchmarks/results/complex-opencode/report.json --output benchmarks/results/complex-three-way.json
```

Compare two or more reports, using the first as baseline:

```powershell
npx pnpm@10.20.0 benchmark compare benchmarks/results/BASELINE/report.json benchmarks/results/CANDIDATE/report.json --output benchmarks/results/comparison.json
```

Comparison produces JSON and CSV with each mean, absolute delta, and percentage delta from the first report. Use manifest labels for Liminal/OpenCode version, model build, quantization, llama.cpp build, configuration revision, and experiment name. Do not compare reports unless their task manifest and initial fixture are identical. For useful optimization decisions, require at least three successful runs and check completion plus test results alongside reasoning/time reductions.

Run the opt-in local integration test with:

```bash
LIMINAL_LIVE_LOCAL=1 \
LIMINAL_LOCAL_BASE_URL=http://localhost:8080/v1 \
LIMINAL_LOCAL_MODEL=qwen-local \
pnpm test packages/providers/src/local.live.test.ts
```

In PowerShell, set the three environment variables with `$env:NAME = "value"` before running the test. No live cloud test is provided or run implicitly.

See [tasks.md](./tasks.md) for verified progress, known limitations, and post-MVP phases.

Architecture decisions for deferred interfaces are documented in [`docs/opentui-evaluation.md`](./docs/opentui-evaluation.md) and [`docs/desktop-architecture.md`](./docs/desktop-architecture.md).
