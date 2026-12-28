import { createRequire } from 'node:module';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentEvent, GenerationResult, Message, PermissionKind, ProviderKind, ToolContext, ToolResult, ToolSpec } from '@liminal/shared';
import { truncateOutput } from './tools.js';

/** Version of the Liminal plugin API exposed through `PluginContext.apiVersion`. */
export const PLUGIN_API_VERSION = 1;

/** Per-plugin persistent key/value storage (JSON file under `.liminal/plugins/<id>/`). */
export interface PluginStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

class FilePluginStorage implements PluginStorage {
  private cache: Map<string, unknown> | undefined;
  constructor(private readonly file: string) {}
  private async data(): Promise<Map<string, unknown>> {
    if (this.cache) return this.cache;
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(this.file, 'utf8')); } catch { parsed = undefined; }
    this.cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? new Map(Object.entries(parsed as Record<string, unknown>)) : new Map();
    return this.cache;
  }
  private async persist(): Promise<void> {
    const entries = Object.fromEntries(this.cache ?? new Map());
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  }
  async get(key: string): Promise<unknown> { return (await this.data()).get(key); }
  async set(key: string, value: unknown): Promise<void> { (await this.data()).set(key, value); await this.persist(); }
  async delete(key: string): Promise<void> { (await this.data()).delete(key); await this.persist(); }
  async keys(): Promise<string[]> { return [...(await this.data()).keys()]; }
}

/** A custom tool registered by a plugin through `ctx.registerTool`. */
export interface PluginToolSpec {
  name: string;
  description: string;
  /** JSON Schema object, same shape as built-in tool definitions. */
  inputSchema: Record<string, unknown>;
  /** Existing permission category asserted by the plugin; omitted tools use the `plugin` category. */
  permission?: PermissionKind;
  timeoutMs?: number;
  execute(input: unknown, context: ToolContext): Promise<ToolResult>;
}

export interface PluginBeforeModelPayload { messages: Message[]; provider: ProviderKind; }
export interface PluginAfterModelPayload { messages: Message[]; provider: ProviderKind; result: GenerationResult; }
export interface PluginBeforeToolPayload { tool: string; input: unknown; }
export interface PluginAfterToolPayload { tool: string; input: unknown; result: ToolResult; }

/** Everything a plugin receives in `setup(ctx)`. */
export interface PluginContext {
  readonly pluginId: string;
  readonly workspace: string;
  /** Current Liminal plugin API version (PLUGIN_API_VERSION). */
  readonly apiVersion: number;
  /** Options from a `{ package, options }` config entry. */
  readonly options: Record<string, unknown>;
  readonly storage: PluginStorage;
  registerTool(spec: PluginToolSpec): void;
  /** Runs before every model request; hooks may transform `messages` in place. */
  onBeforeModelRequest(hook: (payload: PluginBeforeModelPayload) => void | Promise<void>): void;
  /** Runs after every model request completes. */
  onAfterModelRequest(hook: (payload: PluginAfterModelPayload) => void | Promise<void>): void;
  /** Runs before every tool execution. */
  onBeforeTool(hook: (payload: PluginBeforeToolPayload) => void | Promise<void>): void;
  /** Runs after every tool execution with its result. */
  onAfterTool(hook: (payload: PluginAfterToolPayload) => void | Promise<void>): void;
  /** Receives every engine event (session lifecycle notifications). */
  onSessionEvent(hook: (event: AgentEvent) => void | Promise<void>): void;
}

export type PluginSetup = (context: PluginContext) => void | Promise<void>;

/** A configured plugin source: bare package specifier, relative/absolute path, or `file://` URL. */
export type PluginSourceEntry = string | { package: string; options?: Record<string, unknown> };

export interface PluginIssue { source: string; message: string; }

export interface PluginManagerOptions {
  maxOutput: number;
  /** Reported for load failures, no-op plugins, and hook errors. */
  onIssue?: (issue: PluginIssue) => void;
  /** Fired after a successful hot reload (X4.5). */
  onReload?: (manager: PluginManager) => void;
}

const PLUGIN_DIRECTORY = path.join('.opencode', 'plugins');
const ENTRY_CANDIDATES = ['server.ts', 'index.ts', 'server.mts', 'index.mts', 'server.js', 'index.js', 'server.mjs', 'index.mjs'];
/** OpenCode V2 plugin parts Liminal does not model yet (X4.6): loaded as no-op with a warning. */
const PART_KEYS = new Set(['tui', 'gui', 'part', 'parts', 'client', 'rpc']);

const isPathLike = (spec: string): boolean => spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('file://') || /^[A-Za-z]:[\\/]/.test(spec);

const discoverDirectorySources = async (workspace: string): Promise<PluginSourceEntry[]> => {
  const directory = path.join(workspace, ...PLUGIN_DIRECTORY.split(path.sep));
  let entries: string[];
  try { entries = (await readdir(directory)).sort(); } catch { return []; }
  const sources: PluginSourceEntry[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    const full = path.join(directory, entry);
    const info = await stat(full).catch(() => undefined);
    if (!info) continue;
    // A package directory (package.json with name/exports) or a plain local directory
    // with server.ts|index.ts; flat script files load directly.
    if (info.isDirectory() || (info.isFile() && /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry) && !entry.endsWith('.d.ts'))) sources.push(full);
  }
  return sources;
};

const resolveEntryInDirectory = async (directory: string): Promise<string> => {
  const packageFile = path.join(directory, 'package.json');
  let manifest: { name?: unknown; main?: unknown; module?: unknown; exports?: unknown } | undefined;
  try { manifest = JSON.parse(await readFile(packageFile, 'utf8')); } catch { manifest = undefined; }
  const candidates: string[] = [];
  if (manifest && typeof manifest === 'object') {
    const exports = manifest.exports;
    if (typeof exports === 'string') candidates.push(exports);
    else if (exports && typeof exports === 'object') {
      const record = exports as Record<string, unknown>;
      const dot = record['.'] ?? record['default'];
      if (typeof dot === 'string') candidates.push(dot);
      else if (dot && typeof dot === 'object') {
        const conditions = dot as Record<string, unknown>;
        for (const key of ['import', 'default', 'require']) { const value = conditions[key]; if (typeof value === 'string') { candidates.push(value); break; } }
      }
    }
    if (typeof manifest.main === 'string') candidates.push(manifest.main);
    if (typeof manifest.module === 'string') candidates.push(manifest.module);
  }
  candidates.push(...ENTRY_CANDIDATES);
  for (const candidate of candidates) {
    const full = path.resolve(directory, candidate);
    if (await stat(full).then((info) => info.isFile()).catch(() => false)) return full;
  }
  throw new Error(`No entry point in ${directory} (expected package.json main/exports or ${ENTRY_CANDIDATES.slice(0, 2).join('|')})`);
};

const resolveSource = async (entry: PluginSourceEntry, workspace: string): Promise<{ url: string; directory?: string }> => {
  const spec = typeof entry === 'string' ? entry : entry.package;
  if (isPathLike(spec)) {
    const base = spec.startsWith('file://') ? new URL(spec).pathname.replace(/^\/([A-Za-z]:)/, '$1') : path.resolve(workspace, spec);
    const info = await stat(base).catch(() => undefined);
    if (info?.isDirectory()) return { url: pathToFileURL(await resolveEntryInDirectory(base)).href, directory: base };
    if (info?.isFile()) return { url: pathToFileURL(base).href };
    throw new Error(`Plugin source not found: ${spec}`);
  }
  // Bare package specifier: resolve from the workspace, like OpenCode.
  const parent = pathToFileURL(path.join(workspace, 'noop.js')).href;
  const metaResolve = (import.meta as ImportMeta & { resolve?: (spec: string, parent?: string) => string }).resolve;
  try {
    return { url: typeof metaResolve === 'function' ? metaResolve.call(import.meta, spec, parent) : pathToFileURL(createRequire(path.join(workspace, 'noop.cjs')).resolve(spec)).href };
  } catch {
    throw new Error(`Cannot resolve plugin package "${spec}" from ${workspace} (install it in the workspace first)`);
  }
};

interface NormalizedModule {
  setup: PluginSetup;
  id?: string;
  apiVersion?: number;
  parts: string[];
}

/** Accepts Liminal native modules (default/named setup function), the OpenCode V2 `Plugin.define({ id, setup })` shape, and CJS interop. */
const normalizeModule = (value: unknown): NormalizedModule | undefined => {
  const candidates: unknown[] = [];
  if (value && typeof value === 'object') {
    const namespace = value as Record<string, unknown>;
    if (typeof namespace['default'] !== 'undefined') candidates.push(namespace['default']);
    candidates.push(namespace);
  } else if (typeof value === 'function') candidates.push(value);
  for (const candidate of candidates) {
    if (typeof candidate === 'function') return { setup: candidate as PluginSetup, parts: [] };
    if (candidate && typeof candidate === 'object') {
      const record = candidate as Record<string, unknown>;
      if (typeof record['setup'] === 'function') {
        const parts = Object.keys(record).filter((key) => PART_KEYS.has(key));
        return {
          setup: record['setup'] as PluginSetup,
          ...(typeof record['id'] === 'string' && record['id'].length ? { id: record['id'] } : {}),
          ...(typeof record['apiVersion'] === 'number' ? { apiVersion: record['apiVersion'] } : {}),
          parts,
        };
      }
    }
  }
  return undefined;
};

const sourceLabel = (entry: PluginSourceEntry): string => (typeof entry === 'string' ? entry : entry.package);

/** X4.3: minimal OpenCode V2 tool description accepted through the compatibility facade. */
interface OpenCodeToolInfo {
  name: string;
  description: string;
  input?: Record<string, unknown>;
  execute: (input: never, context: unknown) => unknown;
  options?: { permission?: string };
}

/** Runs an Effect-returning OpenCode tool when `effect` is resolvable; plain values pass through. */
const runEffect = async (value: unknown): Promise<unknown> => {
  try {
    // Non-literal specifier: `effect` is optional and only needed by Effect-returning tools.
    const effectSpecifier = 'effect';
    const effectModule = await import(effectSpecifier) as { Effect: { runPromise(promise: unknown): Promise<unknown> } };
    return await effectModule.Effect.runPromise(value);
  } catch (error) {
    throw new Error(`Effect-returning plugin tools need "effect" resolvable from the workspace (or return a plain value): ${error instanceof Error ? error.message : String(error)}`);
  }
};

/** Maps an OpenCode tool result (`{ output? | content? | metadata? }` or a string) to a Liminal ToolResult. */
const resultFromOpenCode = async (value: unknown): Promise<ToolResult> => {
  const resolved = value && typeof (value as { pipe?: unknown }).pipe === 'function' ? await runEffect(value) : value;
  if (typeof resolved === 'string') return { ok: true, output: resolved, truncated: false };
  const record = (resolved ?? {}) as { output?: unknown; content?: unknown; metadata?: Record<string, unknown> };
  const text = typeof record.output === 'string'
    ? record.output
    : typeof record.content === 'string'
      ? record.content
      : Array.isArray(record.content)
        ? record.content.map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : String(part))).join('\n')
        : '';
  return { ok: true, output: text, truncated: false, ...(record.metadata ? { metadata: record.metadata } : {}) };
};

/** X4.3: OpenCode `StorageDomain` on top of Liminal per-plugin storage. */
const openCodeStorage = (storage: PluginStorage) => ({
  get: (key: string): Promise<unknown> => storage.get(key),
  set: (key: string, value: unknown): Promise<void> => storage.set(key, value),
  remove: (key: string): Promise<void> => storage.delete(key),
  delete: (key: string): Promise<void> => storage.delete(key),
  keys: (): Promise<string[]> => storage.keys(),
  scan: async (options: { prefix?: string; after?: string; limit?: number } = {}): Promise<{ entries: Array<{ key: string; value: unknown }> }> => {
    const prefix = options.prefix ?? '';
    const keys = (await storage.keys()).filter((key) => key.startsWith(prefix)).sort();
    const filtered = options.after ? keys.filter((key) => key > (options.after ?? '')) : keys;
    const sliced = options.limit && options.limit > 0 ? filtered.slice(0, options.limit) : filtered;
    return { entries: await Promise.all(sliced.map(async (key) => ({ key, value: await storage.get(key) }))) };
  },
});

/** X4.3: OpenCode `ToolDomain` (add/hook/list/reload/transform) over the Liminal registration and tool hooks. */
const openCodeToolDomain = (
  addTool: (spec: PluginToolSpec) => void,
  infos: OpenCodeToolInfo[],
  context: PluginContext,
) => ({
  add: (info: OpenCodeToolInfo): void => {
    addTool({
      name: info.name,
      description: info.description,
      inputSchema: (info.input ?? {}) as Record<string, unknown>,
      ...(info.options?.permission ? { permission: info.options.permission as PermissionKind } : {}),
      execute: async (input, toolContext) => {
        const stubContext = {
          sessionID: '', agent: '', messageID: '', id: '',
          signal: toolContext.signal ?? new AbortController().signal,
          progress: async () => {},
          codemode: false,
        };
        return resultFromOpenCode(await info.execute(input as never, stubContext));
      },
    });
  },
  hook: async (name: string, callback: (payload: Record<string, unknown>) => void | Promise<void>): Promise<{ dispose: () => Promise<void> }> => {
    if (name === 'execute.before') {
      context.onBeforeTool((payload) => callback({ tool: payload.tool, input: payload.input, sessionID: '', agent: '', messageID: '', id: '', codemode: false }));
    } else if (name === 'execute.after') {
      context.onAfterTool((payload) => callback({
        tool: payload.tool,
        input: payload.input,
        sessionID: '', agent: '', messageID: '', id: '', codemode: false,
        status: payload.result.ok ? 'completed' : 'error',
        result: { output: payload.result.output },
        ...(payload.result.ok ? {} : { error: { message: payload.result.output } }),
      }));
    }
    return { dispose: async () => {} };
  },
  list: async (): Promise<Array<OpenCodeToolInfo & { id: string }>> => infos.map((info) => ({ ...info, id: info.name })),
  reload: async (): Promise<void> => {},
  transform: async (): Promise<{ dispose: () => Promise<void> }> => ({ dispose: async () => {} }),
});

/** X4.3: async iterator of engine events for `ctx.event.subscribe()`. */
class PluginEventStream {
  private readonly buffered: AgentEvent[] = [];
  private pending: ((result: IteratorResult<AgentEvent>) => void) | undefined;
  private finished = false;

  push(event: AgentEvent): void {
    if (this.pending) { const resolve = this.pending; this.pending = undefined; resolve({ done: false, value: event }); return; }
    this.buffered.push(event);
  }

  close(): void {
    this.finished = true;
    const resolve = this.pending; this.pending = undefined;
    resolve?.({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    return {
      next: (): Promise<IteratorResult<AgentEvent>> => {
        const buffered = this.buffered.shift();
        if (buffered !== undefined) return Promise.resolve({ done: false, value: buffered });
        if (this.finished) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => { this.pending = resolve; });
      },
    };
  }
}

const derivePluginId = async (entry: PluginSourceEntry, resolved: { directory?: string }, module: NormalizedModule | undefined): Promise<string> => {
  if (module?.id) return module.id;
  if (resolved.directory) {
    try {
      const manifest = JSON.parse(await readFile(path.join(resolved.directory, 'package.json'), 'utf8')) as { name?: unknown };
      if (typeof manifest.name === 'string' && manifest.name.length) return manifest.name;
    } catch { /* no manifest */ }
    return path.basename(resolved.directory);
  }
  const spec = sourceLabel(entry);
  if (!isPathLike(spec)) return spec;
  const base = spec.startsWith('file://') ? new URL(spec).pathname : spec;
  return path.basename(base).replace(/\.(?:ts|mts|cts|js|mjs|cjs)$/, '');
};

const wrapPluginTool = (spec: PluginToolSpec, pluginId: string, maxOutput: number): ToolSpec => ({
  definition: { name: spec.name, description: spec.description, inputSchema: spec.inputSchema },
  permission: spec.permission ?? 'plugin',
  pluginId,
  timeoutMs: spec.timeoutMs ?? 120_000,
  execute: async (input, context) => {
    const result = await spec.execute(input, context);
    if (!result.truncated && result.output.length > maxOutput) return { ...result, ...truncateOutput(result.output, maxOutput) };
    return result;
  },
});

interface LoadedPlugin {
  id: string;
  source: string;
  tools: ToolSpec[];
  stream: PluginEventStream;
}

interface HookEntry<T> { owner: string; hook: (payload: T) => void | Promise<void>; }

interface PluginHooks {
  beforeModel: HookEntry<PluginBeforeModelPayload>[];
  afterModel: HookEntry<PluginAfterModelPayload>[];
  beforeTool: HookEntry<PluginBeforeToolPayload>[];
  afterTool: HookEntry<PluginAfterToolPayload>[];
  session: HookEntry<AgentEvent>[];
}

/**
 * X4: plugin discovery, loading, and dispatch.
 *
 * Sources: `<workspace>/.opencode/plugins/` (package directories or local TS/JS files) plus
 * config `plugins` entries (npm package names, local paths, `file://` URLs, or `{ package, options }`).
 * A broken plugin never prevents startup: its failure is reported as an issue. Plugins may declare
 * `id`, an OpenCode-style `{ id, setup }` default export, or a plain setup function; unsupported
 * TUI/GUI/RPC parts are ignored with a warning (X4.6).
 */
export class PluginManager {
  private readonly configured: PluginSourceEntry[];
  private readonly plugins: LoadedPlugin[] = [];
  private readonly issues: PluginIssue[] = [];
  private readonly hooks: PluginHooks = { beforeModel: [], afterModel: [], beforeTool: [], afterTool: [], session: [] };
  private readonly watchers: FSWatcher[] = [];
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private reloading = false;
  private disposed = false;

  private constructor(private readonly workspace: string, configured: PluginSourceEntry[], private readonly options: PluginManagerOptions) {
    this.configured = [...configured];
  }

  static async create(workspace: string, configured: PluginSourceEntry[], options: PluginManagerOptions): Promise<PluginManager> {
    const manager = new PluginManager(workspace, configured, options);
    await manager.load();
    return manager;
  }

  /** Re-discovers sources, re-imports modules (cache-busted), and re-runs every setup. */
  async load(): Promise<void> {
    for (const plugin of this.plugins) plugin.stream.close();
    this.plugins.length = 0;
    this.issues.length = 0;
    this.hooks.beforeModel.length = 0; this.hooks.afterModel.length = 0;
    this.hooks.beforeTool.length = 0; this.hooks.afterTool.length = 0; this.hooks.session.length = 0;
    const discovered = await discoverDirectorySources(this.workspace);
    const sources = [...discovered, ...this.configured];
    // Later sources win on id collision (same precedence rule as skills/commands).
    const byId = new Map<string, LoadedPlugin>();
    for (const source of sources) {
      try {
        const plugin = await this.loadPlugin(source);
        const previous = byId.get(plugin.id);
        if (previous) {
          const index = this.plugins.indexOf(previous);
          if (index >= 0) this.plugins.splice(index, 1);
        }
        byId.set(plugin.id, plugin);
        this.plugins.push(plugin);
      } catch (error) {
        this.report({ source: sourceLabel(source), message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private report(issue: PluginIssue): void {
    this.issues.push(issue);
    this.options.onIssue?.(issue);
  }

  private async loadPlugin(entry: PluginSourceEntry): Promise<LoadedPlugin> {
    const resolved = await resolveSource(entry, this.workspace);
    const bust = this.reloading ? `${resolved.url}${resolved.url.includes('?') ? '&' : '?'}liminal-reload=${Date.now()}` : resolved.url;
    const imported = await import(bust);
    const module = normalizeModule(imported);
    const id = await derivePluginId(entry, resolved, module);
    if (!module) {
      this.report({ source: sourceLabel(entry), message: `plugin "${id}" has no setup export — loaded as a no-op` });
      return { id, source: sourceLabel(entry), tools: [], stream: new PluginEventStream() };
    }
    if (module.apiVersion !== undefined && module.apiVersion > PLUGIN_API_VERSION) {
      this.report({ source: sourceLabel(entry), message: `plugin "${id}" targets API v${module.apiVersion} but Liminal exposes v${PLUGIN_API_VERSION} — loaded with best effort` });
    }
    if (module.parts.length) {
      this.report({ source: sourceLabel(entry), message: `plugin "${id}": ${module.parts.join(', ')} part${module.parts.length > 1 ? 's' : ''} ignored (TUI/GUI/RPC parts are not modeled yet)` });
    }
    const tools: PluginToolSpec[] = [];
    const infos: OpenCodeToolInfo[] = [];
    const seen = new Set<string>();
    const addTool = (spec: PluginToolSpec): void => {
      if (!spec.name || typeof spec.name !== 'string') throw new Error('Plugin tools need a name');
      if (seen.has(spec.name)) throw new Error(`Duplicate tool name in plugin "${id}": ${spec.name}`);
      seen.add(spec.name);
      tools.push(spec);
      infos.push({ name: spec.name, description: spec.description, input: spec.inputSchema, execute: spec.execute as never, ...(spec.permission ? { options: { permission: spec.permission } } : {}) });
    };
    const storage = new FilePluginStorage(path.join(this.workspace, '.liminal', 'plugins', id.replace(/[^\w.-]+/g, '_'), 'storage.json'));
    const stream = new PluginEventStream();
    const context: PluginContext = {
      pluginId: id,
      workspace: this.workspace,
      apiVersion: PLUGIN_API_VERSION,
      options: (typeof entry === 'object' && entry.options) || {},
      storage,
      registerTool: addTool,
      onBeforeModelRequest: (hook) => { this.hooks.beforeModel.push({ owner: id, hook }); },
      onAfterModelRequest: (hook) => { this.hooks.afterModel.push({ owner: id, hook }); },
      onBeforeTool: (hook) => { this.hooks.beforeTool.push({ owner: id, hook }); },
      onAfterTool: (hook) => { this.hooks.afterTool.push({ owner: id, hook }); },
      onSessionEvent: (hook) => { this.hooks.session.push({ owner: id, hook }); },
    };
    // X4.3: the OpenCode V2 facade is merged into the setup context, so plugins written
    // against `@opencode/plugin` (tool.add, storage.scan/remove, event.subscribe, tool.hook)
    // run unmodified; Liminal-native plugins keep using the native surface.
    const setupContext: PluginContext & Record<string, unknown> = {
      ...context,
      storage: openCodeStorage(storage),
      tool: openCodeToolDomain(addTool, infos, context),
      event: { subscribe: (): AsyncIterable<AgentEvent> => stream },
    };
    await module.setup(setupContext);
    return { id, source: sourceLabel(entry), tools: tools.map((spec) => wrapPluginTool(spec, id, this.options.maxOutput)), stream };
  }

  /** Registered plugin tools (permission-gated like built-ins: declared category or the `plugin` category). */
  tools(): ToolSpec[] { return this.plugins.flatMap((plugin) => plugin.tools); }
  pluginIds(): string[] { return this.plugins.map((plugin) => plugin.id); }
  loadIssues(): PluginIssue[] { return [...this.issues]; }

  private async runHooks<T>(entries: HookEntry<T>[], payload: T): Promise<void> {
    for (const entry of entries) {
      try { await entry.hook(payload); } catch (error) { this.report({ source: entry.owner, message: `hook failed: ${error instanceof Error ? error.message : String(error)}` }); }
    }
  }

  async beforeModelRequest(payload: PluginBeforeModelPayload): Promise<void> { await this.runHooks(this.hooks.beforeModel, payload); }
  async afterModelRequest(payload: PluginAfterModelPayload): Promise<void> { await this.runHooks(this.hooks.afterModel, payload); }
  async beforeTool(payload: PluginBeforeToolPayload): Promise<void> { await this.runHooks(this.hooks.beforeTool, payload); }
  async afterTool(payload: PluginAfterToolPayload): Promise<void> { await this.runHooks(this.hooks.afterTool, payload); }
  async sessionEvent(event: AgentEvent): Promise<void> {
    for (const plugin of this.plugins) plugin.stream.push(event);
    await this.runHooks(this.hooks.session, event);
  }

  /** X4.5: re-run discovery + load and notify the app so it can swap tools without a restart. */
  async reload(): Promise<void> {
    this.reloading = true;
    try {
      // Re-read configured entries from the config file so config changes apply on reload too.
      const { loadConfig } = await import('@liminal/config');
      const fresh = await loadConfig(this.workspace);
      this.configured.length = 0;
      this.configured.push(...fresh.plugins);
      await this.load();
    } finally {
      this.reloading = false;
    }
    this.options.onReload?.(this);
  }

  /** Watches `.opencode/plugins/` and `liminal.config.json`; changes trigger a debounced reload. */
  watch(): void {
    if (this.disposed) return;
    const schedule = (): void => {
      if (this.disposed || this.reloadTimer) return;
      this.reloadTimer = setTimeout(() => {
        this.reloadTimer = undefined;
        void this.reload().catch((error) => this.report({ source: 'plugins', message: `reload failed: ${error instanceof Error ? error.message : String(error)}` }));
      }, 250);
      this.reloadTimer.unref?.();
    };
    const directory = path.join(this.workspace, ...PLUGIN_DIRECTORY.split(path.sep));
    const attach = (target: string, options?: { recursive?: boolean }): void => {
      try {
        const watcher = watch(target, options ?? {}, schedule);
        // Unref'd so a short-lived CLI process can still exit between runs.
        watcher.unref?.();
        this.watchers.push(watcher);
      } catch { /* missing or unsupported */ }
    };
    attach(directory, { recursive: true });
    attach(path.join(this.workspace, 'liminal.config.json'));
  }

  dispose(): void {
    this.disposed = true;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    for (const plugin of this.plugins) plugin.stream.close();
    for (const watcher of this.watchers) watcher.close();
    this.watchers.length = 0;
  }
}
