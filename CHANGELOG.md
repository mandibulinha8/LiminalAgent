# Changelog

## 0.2.0 — 2026-12-28

- Replace keyword-only routing for substantive Auto tasks in Desktop with a dynamic Qwen-generated phase plan. Users can change each phase between Local Qwen and Cloud Codex before starting; accepting Cloud grants launch-scoped permission without a duplicate prompt, while configured denial remains authoritative. Local and Cloud modes remain strict overrides.
- Merge adjacent confirmed phases assigned to the same provider into one execution block, avoiding redundant agent runs, memory updates, and prompt-cache churn.
- Adopt `reasoning-replay-v1` for the local agent: structured tool-step reasoning replay, conventional coding-tool names with legacy aliases, direct textual tool results, tool-only assistant messages with null content on the wire, and ordered concurrent execution of independent tool calls.
- Harden replay execution: parallelize only consecutive read-only calls, serialize mutations, defer test commands until same-turn file edits finish, preserve active tool turns atomically during context selection, and distill still-relevant reasoning decisions during compaction.

### Desktop preview

- Added an isolated Electron desktop application with a Claude Desktop-inspired conversation layout.
- Added workspace selection, persisted chat resume, local health, streaming, model routing, cancellation, tool activity, and launch-scoped inline approvals.
- Kept Electron outside the CLI and core dependency graph with sandboxed renderer IPC.
- Made local-provider failures stop visibly in `local` and `auto` without invoking Codex.
- Added ordered, configurable task routing for planning, design, implementation, verification, and review objectives.
- Added the desktop workspace panel: settings, Qwen health, task/provider assignment, permissions, Codex controls, files, Git diff/status, usage, session search, and deletion.
- Added manual task-profile overrides, an ordered complex-implementation route, collapsed timed reasoning, and expandable context-compaction records.
- Fixed new desktop conversations using the Electron launch directory instead of the project selected in the folder picker.
- Added reliable conversation scrolling with user-controlled auto-follow and an inline response spinner while the model is processing.
- Integrated the supplied Liminal artwork into the desktop sidebar, assistant avatar, empty state, and native window icon.
- Fixed Codex discovery in Electron on Windows by resolving editor-bundled Codex installations outside the desktop process PATH.
- Treat post-Codex Git inspection as skipped, rather than failed, when the selected project is not a Git repository.
- Made desktop message submission transactional so rapid follow-ups cannot leave unanswered user-message bubbles or accidentally cancel a run with Enter.
- Fixed Codex follow-ups to use the current question plus recent redacted conversation, without leaking stale errors from earlier runs into later answers.
- Kept the live assistant message mounted when granting cloud permission, so Codex streaming output appears immediately instead of only after reopening the conversation.
- Added Project and Chats scopes to the desktop sidebar; global chat selection now switches the agent to that conversation's project automatically.
- Restored the most recently opened valid project on desktop startup instead of defaulting to Liminal's launch directory.
- Turned the desktop project control into a recent-project picker whose first action opens a new folder and whose history excludes projects without messages.
- Added a compact inline Retry action for failed desktop requests, preserving the original objective and task profile without duplicating the user message.
- Added incremental Qwen context compaction and a shared durable context layer used by both local inference and a smaller redacted Codex handoff.
- Added automatic llama.cpp context-window detection with `/props` and `/v1/models` fallback, plus a visible manual token override in desktop Settings.
- Replaced deterministic compaction fallback with explicit Retry or approved Codex recovery when Qwen cannot compact context.
- Added a Windows desktop packaging script that produces an assisted NSIS installer and a portable x64 executable in `release/desktop`.
- Fixed packaged first launch so Liminal asks for a real project instead of registering the portable executable's random extraction directory.
- Replaced the blocking first-launch folder dialog with an in-app no-project state; the sidebar selector remains available while chat controls stay safely disabled.
- Replaced raw local `fetch failed` output with an actionable Qwen-offline message containing the configured endpoint and Retry guidance.
- Fixed Files, Diff, Usage, and Settings content pushing the conversation composer outside the viewport; all three desktop columns now own independent bounded scrolling.

All notable changes to Liminal are documented here. The project follows semantic versioning after its first public release.

## 0.1.0 — 2026-11-23

### Added

- Local-first single-agent execution loop with local, cloud, and automatic routing modes.
- Streaming llama.cpp OpenAI-compatible provider with tool calls, cancellation, timeouts, and usage metadata.
- Supported non-interactive Codex CLI adapter with bounded, redacted handoffs.
- Workspace file, search, command, and Git tools with permission enforcement.
- Interactive and headless terminal interfaces with persistent sessions and usage reporting.
- Opt-in portable ANSI TUI with a full-screen execution timeline, keyboard navigation, approvals, highlighted diffs, cancellation, and live context/usage rails.
- Deterministic context compaction, versioned JSON persistence, and local/cloud usage accounting.
- Automated unit, integration, fake-provider, temporary-Git, and CLI end-to-end tests.
- Windows/Linux CI and a bundled CLI package target.

### Security

- Workspace traversal and symlink escape protection.
- Destructive shell-command denial and bounded tool output.
- Cloud handoff redaction for common credentials, private keys, JWTs, and authenticated URLs.

### Fixed

- Request llama.cpp's separated `deepseek` reasoning format, preventing raw `<think>` output and duplicated final answers from reasoning-capable Qwen templates.
- Stream separated local reasoning into an ephemeral TUI row that disappears when the final answer begins; thinking is enabled by default but never persisted.
- Remember accepted approval categories for the current Liminal launch, avoiding repeated write, shell, or cloud prompts while preserving destructive-command denial and restart boundaries.
