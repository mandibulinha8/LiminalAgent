# Liminal

Local-first coding agent for your terminal and desktop. It runs a local model (llama.cpp or basalt) with safe, permissioned workspace tools, and hands off to Codex only when configured routing says the work belongs in the cloud.

Simple work stays in one agent with one conversation. Complex work can opt into flat orchestration with isolated subagents. Local and cloud are interchangeable backends, not fixed planner/coder roles.

## Highlights

- **Local-first execution** — OpenAI-compatible streaming with tool calls against llama.cpp or basalt; capability detection (reasoning effort, parallel tool calls, vision, loading state) instead of hardcoded behavior.
- **Explainable routing** — `auto` (default), `local`, and `cloud` modes; keyword task routing; one bounded, redacted Codex handoff when signals justify it.
- **Safe workspace tools** — read/write/edit/list/glob/grep/shell/git, plus patch, background shell, formatters, and a structured `question` tool. Workspace containment, bounded output, timeouts, cancellation.
- **Permissions** — per-category `allow` / `ask` / `deny`; destructive shell commands always denied; approvals remembered per launch.
- **Sessions** — versioned JSON under `.liminal/`, resume and list support, OpenCode-style or incremental context compaction.
- **Extensible** — AGENTS.md instructions, Agent Skills, MCP servers (tools, resources, prompts), OpenCode-compatible plugins, agent profiles, custom slash commands, web tools, subagent delegation, and opt-in multi-agent orchestration.
- **Two surfaces, one engine** — a line-oriented CLI with an opt-in full-screen ANSI TUI, and an Electron desktop app sharing the same sessions.

## Requirements

- Node.js 22+ and pnpm 10
- `rg` (ripgrep) for search; Git for diff/status tools
- A llama.cpp-compatible server for local execution (llama.cpp or basalt)
- Optional: an authenticated Codex CLI for cloud mode

## Install and run

```bash
pnpm install
pnpm build
pnpm dev -- "explain this repository"
```

Copy `liminal.config.example.json` to `liminal.config.json` and adjust as needed. The default local endpoint is `http://localhost:8080/v1` with model `qwen-local`; Liminal auto-detects context size, temperature, and slots from `/props` or `/v1/models`.

```bash
pnpm dev -- --model local "add tests for the parser"
pnpm dev -- --model cloud "diagnose the failing build"
pnpm dev -- --tui                       # opt-in full-screen ANSI TUI
node apps/cli/dist/index.js --resume SESSION_ID
```

Interactive commands: `/help`, `/model`, `/agent`, `/sessions`, `/status`, `/diff`, `/usage`, `/mcps`, `/clear`, `/exit`. Ctrl+C cancels a run.

## Configuration

`liminal.config.json` (validated at startup; override with `--config`) covers:

- `model.local` — backend (`llamacpp` default, `basalt`, `openai-compatible`), endpoint, model, context size, temperature, `maxTokens`, thinking and reasoning effort.
- `model.cloud` — Codex executable and approval policy.
- `routing` — attempt limits, escalation signals, ordered `taskRouting` profiles (editable keywords/providers).
- `permissions` — `read`, `fileEdits`, `shell`, `git`, `cloud`, `web`, `plugin`, `mcp`.
- `context` — strategy (`opencode` default: literal history with a model-written checkpoint; `incremental`: durable memory notes), buffer and tool-output caps.
- `orchestration` — opt-in flat subagent orchestration (max 2 workers in isolated Git worktrees with file ownership and final integration).
- `instructions`, `skills`, `commands`, `agents`, `mcp.servers`, `websearch`, `logging` (opt-in provider JSONL traces).

### Basalt

Basalt exposes the same OpenAI-compatible surface plus llama.cpp introspection, so it is one config change:

```json
{
  "model": {
    "local": { "backend": "basalt", "baseUrl": "http://127.0.0.1:8080/v1", "model": "qwen4-35b-a3b" }
  }
}
```

## Extending Liminal

All extension points follow OpenCode/Claude conventions, so existing files work unmodified:

- **Instructions** — `~/.config/liminal/AGENTS.md`, the workspace root `AGENTS.md` (or `CLAUDE.md` fallback), and dynamically discovered per-directory files as the agent explores. Extra sources via the top-level `instructions` array.
- **Skills** — Agent Skills from `~/.claude/skills`, `~/.agents/skills`, `~/.opencode/skills` (global and per-project), config directories, HTTP catalogs, and MCP servers serving skills (SEP-2640). Loaded with the `skill` tool or an `@<skill-id>` mention.
- **MCP servers** — `mcp.servers` in the config (local stdio or remote streamable HTTP, OpenCode-compatible). Namespaced tools under the `mcp` permission category, resources readable via `mcp_resource`, and server prompts exposed as `/server:prompt` slash commands.
- **Plugins** — custom tools and lifecycle hooks from `.opencode/plugins/` or config entries; OpenCode V2 `Plugin.define` plugins load unmodified, with hot reload. See [`docs/plugins.md`](./docs/plugins.md).
- **Agents** — built-in `build`, `plan`, `general`, `explore`, plus custom profiles from `.opencode/agents/` or config. Select with `--agent` or `/agent`; delegate with the `subagent` tool.
- **Commands** — OpenCode-format slash commands from `.opencode/commands/`, `~/.config/opencode/commands/`, or the config, with `$ARGUMENTS`/`$1..$N` placeholders and `!`command`` blocks.
- **Web** — `webfetch` (always on) and `websearch` (off by default; DuckDuckGo keyless, Brave/Exa with a key).

## Permissions

Categories are `allow`, `ask`, or `deny`. Defaults allow reads and Git, ask for edits, shell, cloud, web, plugins, and MCP tools, and always reject recognized destructive shell commands. An accepted prompt grants the category for the current launch; denials are not remembered. Repository files and tool output are untrusted: paths are contained to the workspace and outputs are truncated with a marker.

## Sessions and data

Sessions are schema-versioned JSON files under `.liminal/sessions` (conversation, tool summaries, routing records, usage). Writes are atomic; secrets are not intentionally persisted. All local run data lives under `.liminal/`.

## Desktop application

An Electron app reusing the same engine and session files, with project selection, searchable conversations, streamed responses, task routing, inline approvals, Git status/diff, usage, a settings editor, image attachments, and a three-column board for orchestrated runs. The renderer is sandboxed with a narrow IPC bridge.

```bash
pnpm desktop:dev            # run from the project you want to work on
pnpm desktop:package:win    # NSIS installer + portable exe in release/desktop/
```

## Architecture

```text
apps/cli             terminal adapter and commands
apps/desktop         Electron desktop surface
packages/core        agent loop, tools, routing, context, sessions, events
packages/providers   local (llama.cpp/basalt) and Codex adapters
packages/config      validated defaults and file/CLI overrides
packages/shared      provider-independent contracts
```

The core depends on no terminal or Electron APIs — UI adapters live in `apps/`.

## Development

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

Tests use mocked providers and temporary workspaces; no cloud quota is consumed. Live local-server integration is opt-in: set `LIMINAL_LIVE_LOCAL=1` (plus `LIMINAL_LOCAL_BASE_URL` and `LIMINAL_LOCAL_MODEL`) and run `pnpm test packages/providers/src/local.live.test.ts`.

Benchmarks are opt-in and run outside normal execution: `npx pnpm@10.20.0 benchmark run --manifest benchmarks/baseline-temperature.json --runs 3` writes reports and CSVs under `benchmarks/results/`, with `benchmark compare` for multi-way comparisons.

## More documentation

- [`docs/plugins.md`](./docs/plugins.md) — plugin system details
- [`docs/desktop-architecture.md`](./docs/desktop-architecture.md) — desktop decisions
- [`docs/tui-surface.md`](./docs/tui-surface.md) and [`docs/opentui-evaluation.md`](./docs/opentui-evaluation.md) — terminal surface decisions
- [`CHANGELOG.md`](./CHANGELOG.md) — release history

Verified progress, known limitations, and post-MVP phases are tracked in `tasks.md` and `pendingtasks.md` — local working documents kept out of the public history, like `liminal.config.json`.

The package is `UNLICENSED` (local evaluation) pending an explicit license decision.
