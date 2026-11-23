# Changelog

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
