# Advanced terminal surface brief

Mode: Operate

## Task

Let a developer issue coding instructions, observe streaming output and tools, approve risk, cancel work, inspect diffs, and understand provider/context/usage state without leaving the keyboard.

## Success

- The active task and next available action are obvious within one glance.
- Local versus cloud execution cannot be mistaken.
- Tool, approval, verification, and failure events remain inspectable after streaming continues.
- Permission scope is explicit: accept once per category for the current launch, then continue without repetitive prompts.
- Narrow terminals remain usable, and no-color output retains all meaning.

## Direction contract

**World:** a coding-flight recorder: continuous trace, compact instrument rails, explicit state marks.

**First viewport:** the header names mode/provider, the center is the chronological execution trace, and the bottom combines telemetry with one decisive composer line.

**Signature interaction:** separated local reasoning grows temporarily as a dim `[thinking]` signal, disappears when the streamed final answer begins, and tool/routing/verification events snap into the trace as immutable checkpoints.

**Raises:**

- From the tabbed reference manual: clear hierarchy through position and type treatment instead of nested panels.
- From the gate board: state changes remain visible after they occur.
- From the type specimen: large contrast between task prose and tiny telemetry, without decorative chrome.

**Risk:** full-screen terminal control can conflict with accessibility tools or unsupported terminals; therefore `--tui` is opt-in and the readline CLI remains complete.
