# In-memory issue tracker

Implement `createTracker()` in `src/tracker.js` without external dependencies.

The initial API must provide:

- `add({ title, description?, labels? })`
- `update(id, patch)`
- `remove(id)`
- `get(id)`
- `list(filters?)`
- `snapshot()`
- `exportJSON()`
- `importJSON(json)`

Titles must be non-empty after trimming. Status is one of `todo`, `in-progress`, or `done` and starts as `todo`. Labels are unique, trimmed strings. IDs are monotonically increasing positive integers and must never be reused after deletion. Returned issues and snapshots must not expose mutable internal state.

`list()` supports `status`, `label`, and case-insensitive `search` across title and description. Multiple filters combine with AND semantics. Import must validate all data atomically: invalid JSON or records must leave existing state unchanged.
