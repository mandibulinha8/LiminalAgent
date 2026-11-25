# Electron desktop architecture

Status: first functional vertical slice implemented after explicit desktop approval. Electron remains a separate application boundary and does not enter the CLI artifact.

## Goals

The desktop application must consume the existing core commands and `AgentEvent` stream without moving Electron concerns into `packages/core`. A terminal task and a desktop task should create equivalent sessions, permission requests, routing records, and usage accounting.

## Process boundary

```text
Renderer (untrusted UI)
  ⇅ narrow typed IPC
Electron main process
  ⇅ Agent commands / AgentEvent
packages/core
  ⇅ provider and tool ports
local llama.cpp / Codex CLI / workspace / session store
```

- The main process owns `AgentEngine`, providers, tools, sessions, cancellation controllers, workspace selection, and approval enforcement.
- The renderer displays projected state and submits validated commands. It never receives Node integration, provider credentials, environment variables, unrestricted filesystem access, or raw child-process handles.
- Use `contextIsolation: true`, `nodeIntegration: false`, sandboxed renderers, a fixed preload bridge, a restrictive Content Security Policy, and no remote content in privileged windows.
- External links open through an allowlisted OS handler after explicit user action.

## IPC commands

Keep a discriminated, versioned command schema in a future shared desktop package:

- `workspace.open`
- `session.create`, `session.list`, `session.load`
- `run.start`, `run.cancel`
- `approval.resolve`
- `model.setMode`
- `diff.read`
- `config.read`, `config.update`

Every command includes a request ID. Responses contain either a typed result or a sanitized error. Long-running work returns immediately with a run ID and emits events separately.

## Event projection

Map existing `AgentEvent` values onto a renderer-safe envelope containing `schemaVersion`, `sessionId`, `runId`, sequence number, timestamp, and event. Persisted session state remains authoritative; the renderer can request a snapshot after reconnecting or detecting a sequence gap.

Approval events must pause only the affected run. The main process retains the original validated tool request and accepts only `approve` or `deny` from the renderer; the renderer cannot replace tool inputs during approval.

## Views

### Workspace shell

- Recent projects and explicit folder picker
- Active workspace identity and Git status
- No automatic scanning outside selected roots

### Conversation

- Streaming assistant output and user turns
- Tool cards with bounded inputs/results, duration, and status
- Composer, stop control, retry, and local/auto/cloud selector

### File and diff panel

- Workspace-confined file tree loaded on demand
- Unified or side-by-side diffs
- Clear untracked/staged/unstaged states
- No direct renderer filesystem reads

### Execution timeline

- Provider selections, tool calls, approvals, verification, routing, and errors
- Filters by event kind and local/cloud provider
- Durable links to the corresponding conversation turn

### Usage

- Independent local/cloud request counts and duration
- Reported token metrics only; show “not reported” rather than estimates
- Escalation reasons and task completion state

### Sessions and settings

- Search/resume saved sessions by workspace
- Validated configuration editor with defaults and reset
- Permission policy and cloud-privacy explanation beside risky settings

## State and recovery

- Main-process state is keyed by workspace/session/run IDs, never by renderer window identity.
- One active mutation run per session; read-only views may coexist.
- Window reload requests a session snapshot and re-subscribes from the latest event sequence.
- Application shutdown cancels or explicitly detaches active runs, flushes the session store, and closes providers/tools.
- Schema changes require migrations at the persistence and IPC boundaries.

## Packaging

Desktop packaging is separate from the portable CLI artifact. Native Electron/OpenTUI dependencies must not enter `packages/core` or the CLI tarball. Sign and notarize platform installers, publish checksums, and keep auto-update opt-in until release signing and rollback are established.

## Acceptance gate before implementation

1. CLI session and routing behavior is stable.
2. IPC schemas have threat-model review and contract tests.
3. The selected Electron version supports the project's active Node/toolchain targets.
4. Packaging/signing ownership and update policy are decided.
5. At least one end-to-end desktop test covers approval, cancellation, restart, and session resume.
