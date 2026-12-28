# Liminal plugins

Plugins extend Liminal in-process (same trust model as OpenCode): only explicit sources
load — the project directory `.opencode/plugins/` plus `plugins` entries in
`liminal.config.json`. Nothing loads automatically from npm dependencies.

- Plugin API version: **1** (`PLUGIN_API_VERSION`, exposed as `ctx.apiVersion`).
- Pinned OpenCode compatibility target: **`@opencode/plugin@2.6.7`** (root devDependency).

## Sources (X4.2)

| Source | Form |
| --- | --- |
| Project directory | `.opencode/plugins/<name>/` — package directory (`package.json` with `name`/`exports`/`main`) or a plain directory with `server.ts`, `index.ts`, or a `.js`/`.mjs` equivalent. Flat script files (`.opencode/plugins/mine.ts`) also load. |
| Config entry (string) | npm package name (`"@acme/liminal-plugin"`), relative path, absolute path, or `file://` URL. |
| Config entry (object) | `{ "package": "<specifier>", "options": { ... } }` — `options` arrives as `ctx.options`. |

Later sources win on id collisions (same precedence as skills/commands). A broken plugin
never prevents startup: its failure is reported as an issue and the rest keep loading.

## Plugin module shapes

```ts
// 1. Native Liminal: a default-exported setup function.
export default (ctx) => { /* ... */ };

// 2. OpenCode V2: Plugin.define({ id, setup }) (identity — same object shape).
import { Plugin } from '@opencode/plugin';
export default Plugin.define({ id: 'my-plugin', setup: async (ctx) => { /* ... */ } });

// 3. Object with an explicit id and optional apiVersion.
export default { id: 'my-plugin', apiVersion: 1, setup: (ctx) => { /* ... */ } };
```

Plugin id: `id` from the module, else `package.json` `name`, else the directory/file basename.
A module without a `setup` export loads as a no-op with a warning. TUI/GUI/RPC parts
(`tui`, `gui`, `part`, `client`, `rpc`) are ignored with a warning (X4.6) — Liminal has no
part model yet.

## Native context (`setup(ctx)`)

| Member | Description |
| --- | --- |
| `ctx.pluginId` | Resolved plugin id. |
| `ctx.workspace` | Workspace root. |
| `ctx.apiVersion` | Current plugin API version (1). |
| `ctx.options` | Options from a `{ package, options }` config entry. |
| `ctx.storage` | Per-plugin persistent KV (`get`/`set`/`delete`/`keys`), stored as JSON in `.liminal/plugins/<id>/storage.json`. |
| `ctx.registerTool(spec)` | Registers `{ name, description, inputSchema (JSON Schema), permission?, timeoutMs?, execute(input, context) }`. Output is truncated to `context.maxToolOutputCharacters`. |
| `ctx.onBeforeModelRequest(hook)` | Before every model request; hooks may transform `payload.messages` in place. |
| `ctx.onAfterModelRequest(hook)` | After every model request, with `payload.result`. |
| `ctx.onBeforeTool(hook)` / `ctx.onAfterTool(hook)` | Around every tool execution (built-ins and plugin tools), with `payload.tool`/`payload.input` (+ `payload.result` after). |
| `ctx.onSessionEvent(hook)` | Every engine event (`AgentEvent`). |

Hook errors are isolated per hook: a failing hook reports an issue and the run continues.

## Permissions (X4.4)

Plugin tools go through the same permission pipeline as built-ins. A tool asserts an
existing category via `permission` (e.g. `'read'`, `'shell'`); tools without one use the
dedicated **`plugin`** category (`permissions.plugin` in config, default `ask`), and the
approval action names the owner: `<tool> (plugin:<id>)`. Denying `plugin` does not block
tools that declare another category explicitly.

## OpenCode V2 compatibility facade (X4.3)

The setup context also carries the OpenCode surface, mapped onto Liminal:

| OpenCode | Liminal mapping |
| --- | --- |
| `ctx.storage.get/set/remove/scan` | Native storage (`remove` → `delete`; `scan` filters `keys` by `prefix`, honors `after`/`limit`). |
| `ctx.tool.add(info)` | `registerTool` — `info.name`/`info.description`/`info.input` (plain JSON Schema) / `info.execute`; `info.options.permission` asserts a category. |
| `ctx.tool.hook('execute.before', cb)` | `onBeforeTool` (payload filled with empty OpenCode-only fields). |
| `ctx.tool.hook('execute.after', cb)` | `onAfterTool` — `status: 'completed' \| 'error'`, `result.output`, `error.message`. |
| `ctx.tool.list()` | Tools registered by this plugin. |
| `ctx.tool.reload()` / `ctx.tool.transform()` | No-op registrations (Liminal reloads via file watching). |
| `ctx.event.subscribe()` | Async iterable of engine events (session lifecycle). |

Tool results: OpenCode `{ output?, content?, metadata? }` (or a bare string) maps to a
Liminal tool result; `content` arrays join their `text` parts. `execute` may be a plain
function or return a Promise; Effect-returning tools work when `effect` is resolvable
from the workspace.

### Known gaps

- TUI/GUI/RPC parts (OpenCode `tui`, `gui`, `part`, `client`, `rpc`) are not modeled — ignored with a warning.
- OpenCode context domains beyond `storage`/`tool`/`event` (`app`, `session`, `shell`, `mcp`, `model`, `provider`, `vcs`, `websearch`, …) are not mapped yet.
- `ctx.tool.transform` pipelines run in OpenCode only; Liminal registers tools as-is.
- OpenCode `execute.before`/`after` payloads include `sessionID`/`agent`/`messageID`/`id`; Liminal fills them with empty strings.

## Hot reload (X4.5)

Liminal watches `.opencode/plugins/` (recursive) and `liminal.config.json`; edits trigger a
debounced reload that re-imports modules, re-runs every `setup`, and swaps plugin tools in
the running registries (CLI and desktop). Plugins are always re-set-up from scratch —
there is no per-plugin "requires restart" state yet.

## Example

`.opencode/plugins/example/index.ts` in this repository is an OpenCode V2
`Plugin.define` plugin (custom tool + `execute.after` hook + storage) that loads in both
OpenCode and Liminal unmodified.
