# Liminal

Liminal is a local-first terminal coding agent. It starts with a local model served by llama.cpp, gives that model safe workspace tools, and can make one explainable handoff to Codex when auto-routing signals show that local execution is not succeeding.

It is one agent with one conversation and shared state. Local and cloud models are interchangeable execution backends—not separate planner, coder, or reviewer agents.

## Current product

- Interactive and one-shot terminal operation with streamed output
- `auto` (default), `local`, and `cloud` routing modes
- llama.cpp OpenAI-compatible streaming and function/tool calls
- Supported non-interactive Codex CLI integration via `codex exec --json`
- Read, write, targeted edit, directory, search, shell, and Git tools
- Workspace path containment, bounded output, timeouts, cancellation, and approvals
- Versioned local sessions, resume/list support, deterministic context compaction
- Separate local/cloud request, duration, escalation, and reported-token accounting
- Typed core events with no terminal dependency, ready for future UI adapters
- Opt-in portable ANSI TUI with a full-screen trace, keyboard navigation, protected approvals, highlighted diffs, and live context/usage rails

The full-screen TUI is a shipped post-MVP enhancement and remains opt-in. Electron is still a future adapter and is not part of the current dependency graph.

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

Copy `liminal.config.example.json` to `liminal.config.json` and adjust the local model name, endpoint, context size, and generation settings. Configuration is validated at startup. An alternative file can be supplied with `--config`.

`enableThinking` defaults to `true` for stronger local-model performance. Liminal requests llama.cpp's `deepseek` reasoning response format, displays `reasoning_content` as a temporary `[thinking]` row in the full-screen TUI, and removes that row when the final answer starts. Reasoning is never persisted in the session or shown in the line-oriented transcript. Set it to `false` when lower latency matters more than deliberation.

If a model/server combination does not implement OpenAI-compatible streamed `tool_calls`, Liminal can still stream prose but cannot complete tool-driven coding work. This is a model-template/server capability, not Qwen-specific behavior in the core.

## Routing and cloud privacy

- `local`: Codex is never invoked.
- `cloud`: Liminal requests cloud approval, then invokes Codex directly.
- `auto`: Liminal starts locally. After the configured attempt limit, eligible provider/no-progress/verification signals may cause one Codex handoff.

Permission denials, missing programs, cancellation, and other environmental failures do not themselves justify escalation. A run cannot repeatedly alternate providers.

The cloud handoff is deliberately bounded: objective, project name, relevant file names, completed tool summaries, current Git diff, errors, verification notes, and the unresolved problem. It does not include environment variables or the full conversation. Cloud approval is not implied by `--yes`; configure `permissions.cloud: "allow"` and `routing.requireApprovalBeforeCloud: false` only when unattended cloud execution is intentional.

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

## Development and verification

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Automated tests use mocked providers and temporary workspaces; they do not consume cloud quota. A live llama.cpp integration remains optional because it requires a running local server. Cloud integration is never run automatically.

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
