# OpenTUI compatibility evaluation

Evaluation date: 2026-11-23

## Decision

Defer OpenTUI integration. Keep Liminal's current interactive readline CLI as the supported interface and preserve the typed core event boundary for a later TUI adapter.

## Evidence

- The current official release is `@opentui/core` 0.9.8.
- It provides imperative TypeScript renderables, Flexbox layout, input handling, incremental rendering, a test renderer, and useful agent-UI components including Markdown, code, diff, scrolling, and text input.
- Official prebuilt native packages cover Windows, Linux, and macOS on x64/aarch64.
- The published 0.9.8 package declares `node >=26.4.0` or `bun >=1.3.14`.
- Liminal currently supports Node 22+ and verifies Node 22 and 24 in CI. Raising the minimum to Node 26 would violate the supported-LTS goal and reduce compatibility solely for UI polish.
- OpenTUI uses a native Zig layer. Adopting it also changes packaging from the current portable JavaScript bundle to platform-specific optional/native artifacts.

Official references:

- https://opentui.com/docs/
- https://opentui.com/packages/opentui-core/
- https://github.com/anomalyco/opentui

## Re-evaluation trigger

Reconsider when at least one condition is true:

1. `@opentui/core` supports the active Node LTS used by Liminal's CI matrix.
2. Liminal explicitly adopts Bun as a supported runtime and packaging target.
3. A user accepts separate platform-specific TUI packages while the base CLI remains portable.

## Intended adapter

When compatible, add `apps/tui` as a consumer of `AgentEngine` and `AgentEvent`. Do not move terminal state into `packages/core`. The first layout should include:

- scrollable conversation and execution timeline;
- fixed composer with multiline input and cancellation;
- local/cloud/model status and context/usage footer;
- modal approval prompts;
- Markdown/code output and a diff view;
- keyboard actions mapped to the existing slash-command operations.

The existing readline CLI remains as the headless-compatible fallback.
