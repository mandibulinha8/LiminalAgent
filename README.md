# Liminal

Liminal is a local-first terminal coding agent. It starts with a local model served by llama.cpp, gives that model safe workspace tools, and can make one explainable handoff to Codex when auto-routing signals show that local execution is not succeeding.

Simple work remains one agent with one conversation and shared state. Complex work can opt into a flat orchestrator with dynamically defined subagents; local and cloud remain interchangeable execution backends rather than fixed planner/coder/reviewer roles.

## Current product

- Interactive and one-shot terminal operation with streamed output
- `auto` (default), `local`, and `cloud` routing modes
- llama.cpp OpenAI-compatible streaming and function/tool calls
- Supported non-interactive Codex CLI integration via `codex exec --json`
- Read, write, targeted edit, directory, search, shell, and Git tools
- Structured `question` tool: numbered options plus free text in the terminal, a dialog in the desktop app; dismissing it cancels the question
- Plugins: custom tools, lifecycle hooks, and per-plugin storage from `.opencode/plugins/` or config entries — OpenCode V2 `Plugin.define` plugins load unmodified, with hot reload (see [`docs/plugins.md`](./docs/plugins.md))
- Web tools: `webfetch` (always on) and provider-backed `websearch` (DuckDuckGo by default; Brave/Exa with an API key; off by default)
- MCP servers: namespaced tools, SEP-2640 served skills, resource context readable through `mcp_resource`, and server prompts as generated slash commands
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
- A llama.cpp-compatible server for local execution (llama.cpp or basalt)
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

Complex tasks can use flat subagent orchestration when `orchestration.enabled` is explicitly set to true; it is disabled by default so normal runs enter the single-agent tool loop immediately. Qwen produces a validated dependency graph with responsibilities, non-overlapping owned paths, shared contracts, ordered steps, and acceptance criteria, persisted at `.liminal/runs/<run-id>/tasks.md`. Up to two dynamically defined workers run in isolated detached Git worktrees when the selected project belongs to a repository with a valid `HEAD`. Liminal overlays the complete current working-tree state—including uncommitted and untracked files—before work begins, links existing dependency trees instead of copying them, and integrates only ownership-approved changes after checking that the canonical files have not changed concurrently. Worktrees are removed and pruned after success, failure, cancellation, or retry; owner markers allow a later run to clean worktrees abandoned by a crashed process. Projects without Git or without an initial commit retain the disposable-copy fallback. Worker commands never run in the canonical checkout. The orchestrator remains idle while workers run, then performs final integration and verification.

`orchestration.autoDetectLocalSlots` reads llama.cpp's `total_slots` from `/props`, falling back to `/slots`. Liminal runs at most two concurrent local workers. The coordinator does not reserve a third generation slot: it plans before worker execution, stays model-idle while they run, and reuses one worker slot for final integration. `maxSubagents` is capped at 2. To increase the actual per-slot context, llama.cpp itself must be started with `--parallel 2`; changing Liminal's concurrency cannot repartition a server that was started with three slots. Codex workers retain the existing explicit cloud approval policy.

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

## Basalt backend

Liminal also runs against **basalt**, a llama.cpp-compatible local server (verified against basalt 0.10.0). Basalt exposes the same OpenAI-compatible surface (`/v1/chat/completions`, `/v1/models`) plus llama.cpp-style introspection (`/props`, `/health`), so the local provider works with one configuration change:

```json
{
  "model": {
    "local": {
      "backend": "basalt",
      "baseUrl": "http://127.0.0.1:8080/v1",
      "model": "qwen4-35b-a3b"
    }
  }
}
```

`model.local.backend` accepts `llamacpp` (default), `basalt`, and `openai-compatible`. The backend label is used in connection errors and provider identity; capability behavior is never hardcoded per backend.

### Capability detection

Before the first generation, Liminal probes `/props` (`chat_template_caps`: tool calls, parallel tool calls, native reasoning effort, system role, preserve reasoning) and `/v1/models` (supported reasoning efforts, input modalities, load state). Detected capabilities are exposed on the provider and drive behavior:

- **Reasoning effort**: when the server reports native `reasoning_effort` support, Liminal sends the OpenAI-standard parameter instead of the llama.cpp `reasoning_format: "deepseek"` template kwargs. The configured effort maps to `low → low`, `balanced → medium`, `high → xhigh`; disabling thinking sends `none`. Values are validated against the live server's supported list.
- **Parallel tool calls**: when the server reports parallel tool calls as unsupported, the agent serializes tool execution instead of batching independent calls.
- **Vision**: image attachments use the standard multimodal message format; basalt reports image input support, verified with a live 1x1-pixel test.
- **Loading and sleep states**: while `/health` or `/v1/models` reports the model loading, Liminal waits with bounded polling and a progress notice instead of failing; a dead server remains a terminal error.

Context size, temperature, and parallel slots are auto-detected exactly as with llama.cpp (basalt reports `n_ctx`, generation params, and `total_slots` through `/props`).

### Desktop

Desktop Settings exposes the backend selector, suggestions for local models fetched from `/v1/models` (context length and load state), and the local health indicator with detected context, temperature, reasoning efforts, vision, and loading state.

### Live verification

The opt-in live integration tests cover both backends. For basalt:

```powershell
$env:LIMINAL_LIVE_LOCAL = "1"
$env:LIMINAL_LOCAL_BACKEND = "basalt"
$env:LIMINAL_LOCAL_BASE_URL = "http://127.0.0.1:8080/v1"
$env:LIMINAL_LOCAL_MODEL = "qwen4-35b-a3b"
pnpm test packages/providers/src/local.live.test.ts
```

These runs include health, a short generation, capability detection with the native reasoning effort parameter, and a vision round-trip. They are never run automatically in CI.

## Project instructions (AGENTS.md)

Liminal loads ambient project instructions, compatible with the OpenCode/Claude Code convention:

- A global file at `~/.config/liminal/AGENTS.md` (when present) is loaded first.
- The active workspace's root `AGENTS.md` is loaded next; when a directory has no `AGENTS.md`, Liminal falls back to `CLAUDE.md`.
- Dynamic discovery: when a tool successfully reads, lists, writes, or edits a workspace path, the `AGENTS.md` (or `CLAUDE.md` fallback) files of every directory between the workspace root and that target join the ambient context for subsequent requests — reading `packages/web/src/x.ts` loads the instruction files of `packages/web/` and `packages/web/src/` when they exist. Sources deduplicate by path, and targets are scoped to the current run.
- Additional sources can be configured with the top-level `instructions` array in `liminal.config.json`: relative paths, `~/` paths, absolute paths, globs (`*`, `?`, `**`), and HTTP(S) URLs. They load after the discovered files, in config order; a failed URL fetch keeps its last successfully fetched content.

Instruction content is injected into the system prompt (after the workspace guidance, before durable session state) and is reloaded before every model request, so editing an `AGENTS.md` mid-session applies to the next request without a restart. Instructions are ambient context: they are never compacted away with conversation history.

Set `LIMINAL_DISABLE_PROJECT_CONFIG=1` to skip workspace instruction files, or `LIMINAL_DISABLE_CLAUDE_CODE_PROMPT=1` to skip only `CLAUDE.md` fallbacks.

## Skills

Liminal discovers Agent Skills compatible with the OpenCode/Claude conventions — no file rewriting needed. Sources are scanned in increasing precedence (later sources replace earlier ones with the same id):

1. `~/.claude/skills`, then the project's `.claude/skills`
2. `~/.agents/skills`, then the project's `.agents/skills`
3. `~/.config/opencode/skills`, then the project's `.opencode/skills`
4. Directories configured in the top-level `skills` array of `liminal.config.json` (relative, `~/`, absolute paths, or HTTP catalog URLs)

A skill is a `SKILL.md` inside a directory (supporting files such as `references/` and `scripts/` travel with it) or a flat `*.md` file. Optional frontmatter: `name`, `description`, `disable-model-invocation`, and OpenCode's `metadata.opencode/autoinvoke`. Skills with a description are advertised in the system prompt; the `skill` tool loads any discovered skill by id (permission category `read`). Referencing `@<skill-id>` in an objective loads that skill into the run context immediately.

HTTP catalogs use OpenCode's layout: an `index.json` listing `{ name, version, files }` entries, fetched from `<base-url>/<entry>/<file>`. Entries are cached per version under `<workspace>/.liminal/skills-cache/` and re-fetched only when the version changes; cross-origin file URLs are rejected.

### MCP-served skills (SEP-2640)

Connected MCP servers can also serve Agent Skills through the `io.modelcontextprotocol/skills` extension. They are discovered from `skills/list` (no content is fetched ahead of need), advertised alongside filesystem skills with `<server>:<skill>` ids, and loaded through the same `skill` tool or an `@<server>:<skill>` mention. Loading verifies the fetched `SKILL.md` against the listing (size, SHA-256 digest, and frontmatter), enforces the extension's limits (512 resources / 16 MiB per skill), and asks for approval (`mcp` permission category) when a skill is loaded for the first time or its content changes. Supporting files listed in the entry can be read by passing their `uri` to the skill tool, with the same verification. Skills marked `resources: "dynamic"` are declined because they cannot be integrity-verified.

## Agents and delegation

Liminal exposes OpenCode-compatible agent profiles. Built-ins: `build` (the default primary agent with the full toolset), `plan` (explores and plans without write/edit tools; shell stays governed by the existing policy), `general` (broad delegated work), and `explore` (read-only inspection: read/list/glob/grep/git_status/git_diff). Custom agents are discovered from `~/.config/opencode/agents/` (global), `~/.config/liminal/agents/`, and the project's `.opencode/agents/` (hierarchical ids like `team/reviewer`) as markdown files with frontmatter: `description`, `mode` (`primary`/`subagent`/`all`), `model` (`provider/model#variant`; `#low`/`#medium`/`#high` map to a reasoning-effort override when the backend supports it), `system`, `steps`, `hidden`, `color`, `name`, and `disabled`. JSON definitions can be added under `agents.<id>` in the config; they merge over file definitions (scalars replace, prompts append). A built-in can be overridden with the same id or removed with `disabled: true`.

Select the agent with the CLI `--agent <id>` flag or the `/agent [name]` command (listing without an argument, alias `/agents`); the choice persists on the session and survives resume. In the desktop app, use the agent picker in the composer. `default_agent` in the config sets the default for new sessions. Selecting an agent never changes the session's model mode.

Agents can delegate through the `subagent` tool: the call returns immediately with the child session id, the child runs in the background under its own agent profile, and progress notifications reach the parent run. When the child finishes, its final report is injected into the parent conversation, and passing the child `sessionID` continues the same child conversation. `subagents.maxDepth` (default 1) bounds nesting.

**Relationship with orchestration:** the two coexist. Flat orchestration (`orchestration.enabled`) is the planned mechanism for complex multi-component work: a validated DAG of up to `maxSubagents` workers in isolated worktrees with final integration. The `subagent` tool is on-demand delegation by a running agent — no plan, no worktrees, no ownership rules. To keep orchestrated runs bounded, workers inherit the `orchestration.maxSubagents` cap for their own `subagent` tool.

## Custom commands

Slash commands use the OpenCode format and are discovered from `~/.config/opencode/commands/`, `~/.config/liminal/commands/`, the project's `.opencode/commands/` (and legacy `.opencode/command/`), plus a `commands` map in `liminal.config.json`. Configured commands win over files; project commands win over global ones. Nested directories produce names with `/` (`team/review.md` → `/team/review`), and a custom command may replace a built-in one.

Each command is a markdown prompt template with optional frontmatter: `description`, `agent`, `model`, and `subagent` (legacy alias `subtask`). Template placeholders follow OpenCode semantics:

- `$ARGUMENTS` expands to the exact argument string.
- `$1..$N` expand positionally; quotes group arguments and are removed; the highest position consumes its argument and everything after it; missing positions expand to empty strings.
- Without placeholders, non-empty arguments are appended after a blank line.
- `` !`command` `` blocks run before the prompt is sent, with their own placeholder expansion; their output is inserted into the prompt. **Security note**: Liminal runs these blocks through the existing shell tool, so they are subject to the shell permission policy and destructive-command denial (unlike OpenCode's unpermissioned flow). Only install commands from sources you trust.

`model` accepts OpenCode-style `provider/model#variant` strings. Local providers (`basalt`, `llamacpp`, `openai-compatible`, or a bare model name) override the local model for that run; `cloud`/`codex` route the run to Codex. Unknown providers produce a clear error instead of a silent fallback. Commands are re-discovered before every invocation, so edits apply immediately without a restart. `agent` selects that profile for the command (validated against the agent registry before the prompt is sent); `subagent: true` runs the command in an isolated child session — the active conversation is preserved and receives the child's result or failure when it finishes.

## MCP servers

Liminal connects to Model Context Protocol servers, compatible with OpenCode's configuration format. Servers are declared under `mcp.servers` in `liminal.config.json` (OpenCode's direct `mcp.<name>` map is also accepted; OpenCode-only fields such as `codemode` are ignored with a warning):

```json
{
  "mcp": {
    "servers": {
      "docs": { "type": "local", "command": ["npx", "-y", "docs-mcp"], "cwd": ".", "env": { "TOKEN": "{env:DOCS_TOKEN}" }, "enabled": true },
      "search": { "type": "remote", "url": "https://example.com/mcp", "headers": { "authorization": "Bearer {env:SEARCH_TOKEN}" }, "enabled": true }
    }
  }
}
```

- **Local servers** (`type: "local"`) spawn a stdio process (`command` array, optional `cwd`, `env`/`environment`, `enabled`). Windows `.cmd` launchers such as `npx` are handled through a shell wrapper automatically.
- **Remote servers** (`type: "remote"`) speak streamable HTTP/SSE with JSON-RPC; session ids are reused and basic reconnection happens on the next tool call after a transport failure. Header values support `{env:VAR}` substitution so secrets stay out of the config file; missing variables produce a warning and the header is omitted. Interactive OAuth is not implemented yet: servers answering `401/403` are reported as `awaiting-auth` with an actionable message.
- Tools are exposed with namespaced names (`server_tool`), keeping the server's descriptions and JSON Schema, bounded by the normal tool-output limits. Cancellation and timeouts follow the execution lifecycle; a crashed local process is respawned on the next call.
- **Security**: MCP tool arguments are *not* contained to the workspace (they may legitimately reference other domains), so every MCP tool belongs to the new `mcp` permission category (default `ask`, configured via `permissions.mcp`). Approvals follow the existing per-launch semantics. Tool results are scanned for configured secrets (resolved `{env:VAR}` values, header values, and local server env values ≥ 8 characters) and redacted as `[redacted]`. Only connect servers you trust.
- Status and diagnostics: the `/mcps` CLI command and the Desktop workspace panel's **MCP** tab show each server's state (`connected`, `error`, `awaiting-auth`, `disabled`), server info, exposed tools, errors, and warnings. Servers marked `enabled: false` are never started.

- **Resources** (X3.7): servers advertising the `resources` capability have their `resources/list` enumerated at handshake (paginated, failure is a warning) and advertised in the system prompt as additional context. The `mcp_resource` tool (`mcp` permission category) lists every discovered resource or reads one by `uri`; text contents are returned bounded and secret-redacted, binary blobs are noted with their mime type instead of decoded. When several servers serve the same uri, pass the `server` to disambiguate.
- **Prompts** (X3.7): servers advertising the `prompts` capability have their `prompts/list` enumerated with declared arguments, and each prompt becomes a generated slash command `/server:prompt` in the CLI (also listed by `/help`). Arguments accept `name=value` tokens or, for single-argument prompts, one bare value; `prompts/get` renders the prompt and its messages run as a normal turn. Missing required arguments and unknown keys are reported before rendering.

## Web tools

Both web tools live under the additive `web` permission category (default `ask`, configured via `permissions.web`) and treat fetched content as untrusted: instructions found inside pages are data for the model, never commands to execute.

- **`webfetch`** — always available. GETs an http(s) URL and returns markdown (default), plain text, or raw HTML; binary responses fail instead of being guessed; large outputs truncate with a marker; request timeouts are capped at 120 s.
- **`websearch`** — off by default (local-first). Enable it with the top-level `websearch` config: `{ "enabled": true, "provider": "ddg" | "brave" | "exa", "apiKey": "…", "maxResults": 5 }`. `ddg` (DuckDuckGo's keyless HTML endpoint) needs no key; `brave` and `exa` read their API key from `websearch.apiKey` or the `BRAVE_API_KEY` / `EXA_API_KEY` environment variables. When no usable provider is configured the tool is simply not announced. Search results are ranked title/URL/snippet entries; the model follows up with `webfetch` to read full pages.

## Routing and cloud privacy

- `local`: Codex is never invoked.
- `cloud`: Liminal requests cloud approval, then invokes Codex directly.
- `auto`: Liminal starts locally. After the configured attempt limit, eligible provider/no-progress/verification signals may cause one Codex handoff.

Permission denials, missing programs, cancellation, and other environmental failures do not themselves justify escalation. A run cannot repeatedly alternate providers.

The cloud handoff is deliberately bounded: objective, project name, Qwen's redacted compacted summary, at most six recent user/assistant messages, relevant file names, completed tool summaries, current Git diff, errors, verification notes, and the unresolved problem. It does not include environment variables, hidden reasoning, or the full conversation. Cloud approval is not implied by `--yes`; configure `permissions.cloud: "allow"` and `routing.requireApprovalBeforeCloud: false` only when unattended cloud execution is intentional.

### Task routing

`local` always uses the configured local model and `cloud` always uses Codex. In `auto`, the ordered `routing.taskRouting` profiles choose the initial provider and the agent begins its normal inspect/tool/edit loop immediately; there is no separate model call or confirmation step for phase planning. Cloud permission remains explicit and a configured cloud `deny` remains authoritative. Optional subagent orchestration has its own reviewed plan and is enabled explicitly in Desktop Settings.

The desktop composer also exposes a task-profile selector. A manual profile wins over keyword matching, making exceptional routing decisions explicit. The ordered `complex-implementation` profile is checked first and demonstrates routing security, migration, concurrency, full-rewrite, and similarly named work to Codex; every keyword and assignment can be changed in Settings.

The example configuration keeps most work local and demonstrates an explicit cloud assignment for review. Any cloud-selected task still follows the configured cloud approval policy.

Local provider failures are terminal in both `local` and `auto`: Liminal distinguishes an offline Qwen server from a connection timeout, saves the session, and stops without starting Codex. The editable timeout only covers waiting for llama.cpp to accept a request; once response streaming begins, reasoning, tool calls, and answer generation have no time limit. Set local `maxTokens` to `0` to omit the hard output cap. `routing.escalateOnProviderFailure` is therefore fixed to `false`. Auto escalation remains available for eligible non-outage signals such as repeated no-progress output; environment and permission failures never trigger cloud routing.

In Auto mode, interface-design work uses a deliberate hybrid route: Qwen produces a conceptual brief without implementation tools, then Codex receives that brief in the cloud handoff and owns implementation and verification. Forced Local and Cloud modes remain single-provider overrides.

Desktop Settings also exposes `low`, `balanced`, and `high` reasoning effort for Qwen. This changes only local system-prompt guidance; it does not set a reasoning-token budget or truncate an active thought process.

Codex runs with `--sandbox workspace-write` and `--ephemeral`. Authentication and quota are managed by the Codex CLI. Failures are reported without silently changing routing policy.

## Permissions

Each category is `allow`, `ask`, or `deny`: read, file edits, shell, Git, and cloud. Defaults allow reads/Git, ask for edits/shell/cloud, and always reject recognized destructive shell commands. Headless execution denies any approval that cannot be requested from a TTY; use `--yes` to approve non-cloud edit/shell prompts. The `question` tool is interaction, not access: it carries no permission category, and dismissing it (terminal EOF, the Dismiss button, or closing the window) cancels the question so the model can continue or stop. Plugin tools without an asserted category belong to the dedicated `plugin` category (default `ask`, configured via `permissions.plugin`) and their approvals name the owner as `<tool> (plugin:<id>)`; plugin tools that assert an existing category follow that category instead. Web tools use the additive `web` category (default `ask`, configured via `permissions.web`): `webfetch` is always available, while `websearch` is announced only when a search provider is configured (T5).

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

It includes native project-folder selection, searchable and removable conversations, deletion of individual user or assistant messages, streamed responses, strict local/cloud overrides, immediate task routing in Auto mode, manual task profiles, cancellation, expandable tool activity, workspace files, Git status/diff, provider usage, and inline permission decisions. Optional parallel runs expose a flat three-column board for orchestrator and workers with models, tasks, status, progress, and reported token usage. Context can use the default OpenCode-style literal-history/checkpoint strategy or the previous incremental-memory strategy; only the latter adds a collapsed “Estado actualizado” disclosure after every task. All Qwen reasoning iterations in one run share a single collapsed “Pensó X…” disclosure; model-driven compaction is recorded separately and rejects tool-call output instead of persisting it as a summary.

While a run is active, the desktop composer accepts up to three additional messages. They persist with the conversation, appear as removable `En cola` entries, and run sequentially against the state produced by prior work. A separate stop control cancels only the active run. Safe shell commands and workspace file edits are always allowed; destructive command detection remains enforced.

The desktop composer accepts up to four JPEG, PNG, WebP, or GIF images (8 MB each, 20 MB total). Images are previewed before sending, stored with the conversation, and sent through the OpenAI-compatible multimodal message format to llama.cpp. The selected local model and chat template must support vision. Cloud phases materialize private temporary image files for the Codex CLI `--image` option and delete them after the request.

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

Verified progress, known limitations, and post-MVP phases are tracked in `tasks.md` and `pendingtasks.md` — local working documents kept out of the public history, like `liminal.config.json`.

Architecture decisions for deferred interfaces are documented in [`docs/opentui-evaluation.md`](./docs/opentui-evaluation.md) and [`docs/desktop-architecture.md`](./docs/desktop-architecture.md).
