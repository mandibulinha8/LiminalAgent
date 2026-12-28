import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { ApprovalRequest } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { PLUGIN_API_VERSION, PluginManager, type PluginSourceEntry } from './plugins.js';
import { SessionStore } from './session.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

const levels = { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' } as const;

interface PluginLog {
  beforeModel: string[];
  afterModel: string[];
  beforeTool: string[];
  afterTool: string[];
  events: string[];
}

const logOf = (): PluginLog => ((globalThis as Record<string, unknown>).__pluginLog ??= { beforeModel: [], afterModel: [], beforeTool: [], afterTool: [], events: [] }) as PluginLog;

const SHOUT_TOOL = `
  ctx.registerTool({
    name: 'shout',
    description: 'Upper-case a message',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async (input) => {
      const spec = input as { text?: string };
      return { ok: true, output: String(spec.text ?? '').toUpperCase(), truncated: false };
    },
  });
`;

const HOOK_PLUGIN = `
const log = globalThis.__pluginLog ??= { beforeModel: [], afterModel: [], beforeTool: [], afterTool: [], events: [] };
export default (ctx) => {
  ctx.onBeforeModelRequest((payload) => {
    payload.messages.push({ id: 'injected-by-plugin', role: 'system', content: 'plugin context', createdAt: '2026-01-01T00:00:00.000Z' });
    log.beforeModel.push(payload.provider);
  });
  ctx.onAfterModelRequest((payload) => { log.afterModel.push(payload.result.content); });
  ctx.onBeforeTool((payload) => { log.beforeTool.push(payload.tool); });
  ctx.onAfterTool((payload) => { log.afterTool.push(payload.tool + ':' + payload.result.ok); });
  ctx.onSessionEvent((event) => { log.events.push(event.type); });
  ${SHOUT_TOOL}
};
`;

const REMEMBER_PLUGIN = `
export default (ctx) => {
  ctx.registerTool({
    name: 'remember',
    description: 'Persist values per plugin',
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, value: { type: 'string' } }, required: ['key'] },
    execute: async (input) => {
      const spec = input as { key: string; value?: string };
      if (spec.value === undefined) {
        const stored = await ctx.storage.get(spec.key);
        return { ok: true, output: stored === undefined ? '(empty)' : String(stored), truncated: false };
      }
      await ctx.storage.set(spec.key, spec.value);
      return { ok: true, output: 'stored:' + spec.key, truncated: false };
    },
  });
};
`;

const versionPlugin = (name: string): string => `export default (ctx) => {
  ctx.registerTool({
    name: '${name}',
    description: 'version probe',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ ok: true, output: '${name}', truncated: false }),
  });
};
`;

describe('PluginManager (X4)', () => {
  let workspace: string;
  const managers: PluginManager[] = [];

  const writePlugin = async (name: string, content: string): Promise<string> => {
    const directory = path.join(workspace, '.opencode', 'plugins', name);
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, 'server.ts');
    await writeFile(file, content, 'utf8');
    return file;
  };

  const create = async (configured: PluginSourceEntry[], options?: { maxOutput?: number; onIssue?: (issue: { source: string; message: string }) => void; onReload?: (manager: PluginManager) => void }): Promise<PluginManager> => {
    const manager = await PluginManager.create(workspace, configured, { maxOutput: options?.maxOutput ?? 20_000, ...(options?.onIssue ? { onIssue: options.onIssue } : {}), ...(options?.onReload ? { onReload: options.onReload } : {}) });
    managers.push(manager);
    return manager;
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'liminal-plugins-'));
    logOf();
  });

  afterEach(async () => {
    for (const manager of managers) manager.dispose();
    managers.length = 0;
    for (const key of ['__pluginLog', '__beforeTools', '__afterStatus', '__subscribed']) delete (globalThis as Record<string, unknown>)[key];
    await rm(workspace, { recursive: true, force: true });
  });

  it('X4.1/X4.2 — loads a native plugin from .opencode/plugins and runs its tool', async () => {
    await writePlugin('shout', `export default (ctx) => {\n${SHOUT_TOOL}\n};\n`);
    const manager = await create([]);
    expect(manager.pluginIds()).toEqual(['shout']);
    expect(manager.loadIssues()).toEqual([]);
    const tool = manager.tools().find((candidate) => candidate.definition.name === 'shout');
    expect(tool).toBeDefined();
    expect(tool?.permission).toBe('plugin');
    expect(tool?.pluginId).toBe('shout');
    const registry = new ToolRegistry(manager.tools(), levels, { approve: async () => true });
    const result = await registry.execute('shout', { text: 'hello' }, { workspace });
    expect(result.ok).toBe(true);
    expect(result.output).toBe('HELLO');
  });

  it('X4.4 — plugin tools are permission-gated under the plugin category', async () => {
    await writePlugin('shout', `export default (ctx) => {\n${SHOUT_TOOL}\n};\n`);
    const manager = await create([]);
    const denied = new ToolRegistry(manager.tools(), { ...levels, plugin: 'deny' }, { approve: async () => true });
    const blocked = await denied.execute('shout', { text: 'x' }, { workspace });
    expect(blocked.ok).toBe(false);
    expect(blocked.output).toContain('shout (plugin:shout) permission is denied');

    const requests: ApprovalRequest[] = [];
    const asking = new ToolRegistry(manager.tools(), { ...levels, plugin: 'ask' }, { approve: async (request) => { requests.push(request); return true; } });
    const approved = await asking.execute('shout', { text: 'x' }, { workspace });
    expect(approved.ok).toBe(true);
    expect(requests[0]?.permission).toBe('plugin');
    expect(requests[0]?.reason).toContain('plugin:shout');
  });

  it('X4.1 — plugin tools may assert an existing permission category', async () => {
    await writePlugin('reader', `export default (ctx) => {
  ctx.registerTool({
    name: 'read-secret',
    description: 'reads with the read category',
    permission: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ ok: true, output: 'secret', truncated: false }),
  });
};\n`);
    const manager = await create([]);
    expect(manager.tools()[0]?.permission).toBe('read');
    const registry = new ToolRegistry(manager.tools(), { ...levels, read: 'deny' }, { approve: async () => true });
    const result = await registry.execute('read-secret', {}, { workspace });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('read-secret (plugin:reader) permission is denied');
  });

  it('X4.1 — storage persists per plugin across managers', async () => {
    await writePlugin('remember', REMEMBER_PLUGIN);
    const first = await create([]);
    const registry = new ToolRegistry(first.tools(), levels, { approve: async () => true });
    expect((await registry.execute('remember', { key: 'favorite', value: 'alpha' }, { workspace })).output).toBe('stored:favorite');
    expect((await registry.execute('remember', { key: 'favorite' }, { workspace })).output).toBe('alpha');
    const storageFile = path.join(workspace, '.liminal', 'plugins', 'remember', 'storage.json');
    expect(JSON.parse(await readFile(storageFile, 'utf8'))).toEqual({ favorite: 'alpha' });

    const second = await create([]);
    const fresh = new ToolRegistry(second.tools(), levels, { approve: async () => true });
    expect((await fresh.execute('remember', { key: 'favorite' }, { workspace })).output).toBe('alpha');
  });

  it('X4.1 — a broken plugin is an isolated issue and never blocks the others', async () => {
    await writePlugin('broken', `export default () => { throw new Error('boom'); };\n`);
    await writePlugin('shout', `export default (ctx) => {\n${SHOUT_TOOL}\n};\n`);
    const issues: Array<{ source: string; message: string }> = [];
    const manager = await create([], { onIssue: (issue) => issues.push(issue) });
    expect(manager.pluginIds()).toContain('shout');
    expect(manager.pluginIds()).not.toContain('broken');
    expect(issues.some((issue) => issue.source.includes('broken') && issue.message.includes('boom'))).toBe(true);
  });

  it('X4.3/X4.6 — OpenCode V2 shape loads; unsupported parts and newer API versions warn', async () => {
    await writePlugin('oc-style', `export default {
  id: 'oc-style',
  apiVersion: ${PLUGIN_API_VERSION + 1},
  tui: {},
  setup: (ctx) => {
    ctx.registerTool({ name: 'oc-tool', description: 'from opencode shape', inputSchema: { type: 'object', properties: {} }, execute: async () => ({ ok: true, output: 'oc', truncated: false }) });
  },
};\n`);
    const issues: Array<{ source: string; message: string }> = [];
    const manager = await create([], { onIssue: (issue) => issues.push(issue) });
    expect(manager.pluginIds()).toEqual(['oc-style']);
    expect(manager.tools()[0]?.definition.name).toBe('oc-tool');
    expect(issues.some((issue) => issue.message.includes('tui part'))).toBe(true);
    expect(issues.some((issue) => issue.message.includes(`API v${PLUGIN_API_VERSION + 1}`))).toBe(true);
  });

  it('X4.2 — config entries resolve local paths and pass options through', async () => {
    const directory = path.join(workspace, 'local-thing');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'server.ts'), `export default (ctx) => {
  ctx.registerTool({ name: 'greet', description: 'uses options', inputSchema: { type: 'object', properties: {} }, execute: async () => ({ ok: true, output: String(ctx.options.greeting ?? '(none)'), truncated: false }) });
};\n`, 'utf8');
    const manager = await create([{ package: './local-thing', options: { greeting: 'hola' } }]);
    expect(manager.pluginIds()).toEqual(['local-thing']);
    const registry = new ToolRegistry(manager.tools(), levels, { approve: async () => true });
    expect((await registry.execute('greet', {}, { workspace })).output).toBe('hola');
  });

  it('X4.1 — hooks wrap the engine: model requests, tool calls, and session events', async () => {
    await writePlugin('hooks', HOOK_PLUGIN);
    const manager = await create([]);
    const local = { id: 'mock', kind: 'local' as const, capabilities: { streaming: true, toolCalling: true, usage: true }, requests: [] as Array<{ messages: unknown[] }>, async generate(request: { messages: Array<{ id: string }> }) { this.requests.push(request); const toolCall = this.requests.length === 1 ? [{ id: '1', name: 'shout', arguments: '{"text":"hi"}' }] : []; return { content: this.requests.length === 1 ? '' : 'Done', toolCalls: toolCall }; } };
    const approvals = { approve: async () => true };
    const config = defaultConfig();
    config.model.mode = 'local';
    const engine = new AgentEngine({
      config,
      local,
      cloud: { id: 'mock-cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, async generate() { return { content: '', toolCalls: [] }; } },
      tools: new ToolRegistry([...createDefaultTools(), ...manager.tools()], levels, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')),
      approvals,
      plugins: manager,
    });
    await engine.run('shout it', { workspace });
    const log = logOf();
    // Two model requests (tool call + final summary), so the hook fires twice.
    expect(log.beforeModel).toEqual(['local', 'local']);
    expect(local.requests[0]?.messages.some((message) => (message as { id: string }).id === 'injected-by-plugin')).toBe(true);
    expect(log.afterModel).toContain('Done');
    expect(log.beforeTool).toContain('shout');
    expect(log.afterTool).toContain('shout:true');
    expect(log.events).toContain('tool-started');
    expect(log.events).toContain('tool-finished');
  });

  it('X4.1 — oversized plugin tool output is truncated to the shared limit', async () => {
    await writePlugin('longy', `export default (ctx) => {
  ctx.registerTool({ name: 'long', description: 'long output', inputSchema: { type: 'object', properties: {} }, execute: async () => ({ ok: true, output: 'a'.repeat(40), truncated: false }) });
};\n`);
    const manager = await create([], { maxOutput: 10 });
    const registry = new ToolRegistry(manager.tools(), levels, { approve: async () => true });
    const result = await registry.execute('long', {}, { workspace });
    expect(result.truncated).toBe(true);
    expect(result.output).toContain('truncated');
  });

  it('X4.5 — reload re-discovers sources and swaps plugin tools without a restart', async () => {
    const file = await writePlugin('dyn', versionPlugin('version-a'));
    let reloads = 0;
    const manager = await create([], { onReload: () => { reloads += 1; } });
    expect(manager.tools().map((tool) => tool.definition.name)).toContain('version-a');
    await writeFile(file, versionPlugin('version-b'), 'utf8');
    await manager.reload();
    expect(reloads).toBe(1);
    const names = manager.tools().map((tool) => tool.definition.name);
    expect(names).toContain('version-b');
    expect(names).not.toContain('version-a');
  });

  it('a plugin without a setup export loads as a no-op with a warning', async () => {
    await writePlugin('empty', `export const helper = () => 1;\n`);
    const issues: Array<{ source: string; message: string }> = [];
    const manager = await create([], { onIssue: (issue) => issues.push(issue) });
    expect(manager.pluginIds()).toEqual(['empty']);
    expect(manager.tools()).toEqual([]);
    expect(issues.some((issue) => issue.message.includes('no setup export'))).toBe(true);
  });

  it('X4.2/X4.3 — the official example plugin (Plugin.define) loads unmodified from a config entry', async () => {
    const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));
    const exampleDirectory = path.join(repositoryRoot, '.opencode', 'plugins', 'example');
    const manager = await create([{ package: exampleDirectory }]);
    expect(manager.pluginIds()).toContain('example');
    const registry = new ToolRegistry(manager.tools(), levels, { approve: async () => true });
    // Plugin hooks are dispatched by the engine; mirror that around the call.
    await manager.beforeTool({ tool: 'example_greeting', input: { name: 'Ada' } });
    const result = await registry.execute('example_greeting', { name: 'Ada' }, { workspace });
    await manager.afterTool({ tool: 'example_greeting', input: { name: 'Ada' }, result });
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Hello from the example plugin, Ada!');
    // The execute.after hook recorded the call in the plugin storage.
    const stored = JSON.parse(await readFile(path.join(workspace, '.liminal', 'plugins', 'example', 'storage.json'), 'utf8')) as Record<string, string>;
    expect(stored['greeting']).toBe('Hello from the example plugin');
    expect(stored['last-call']).toBe('example_greeting (completed)');
  });

  it('X4.3 — the OpenCode facade maps storage scan/remove, tool.add, and tool hooks', async () => {
    await writePlugin('facade', `export default {
  id: 'facade',
  setup: async (ctx) => {
    await ctx.storage.set('alpha', 1);
    await ctx.storage.set('beta', 2);
    const scan = await ctx.storage.scan({ prefix: 'al' });
    await ctx.storage.remove('alpha');
    ctx.tool.add({
      name: 'facade-report',
      description: 'reports facade state',
      input: { type: 'object', properties: {} },
      execute: async () => {
        const tools = await ctx.tool.list();
        return { output: JSON.stringify({ scanned: scan.entries.map((entry) => entry.key), alpha: await ctx.storage.get('alpha'), beta: await ctx.storage.get('beta'), listed: tools.map((tool) => tool.id) }) };
      },
    });
    await ctx.tool.hook('execute.before', async (payload) => { globalThis.__beforeTools = [...(globalThis.__beforeTools ?? []), payload.tool]; });
    await ctx.tool.hook('execute.after', async (payload) => { globalThis.__afterStatus = payload.status; });
  },
};\n`);
    const manager = await create([]);
    const registry = new ToolRegistry(manager.tools(), levels, { approve: async () => true });
    await manager.beforeTool({ tool: 'facade-report', input: {} });
    const result = await registry.execute('facade-report', {}, { workspace });
    await manager.afterTool({ tool: 'facade-report', input: {}, result });
    expect(result.ok).toBe(true);
    const reported = JSON.parse(result.output) as { scanned: string[]; alpha: unknown; beta: unknown; listed: string[] };
    expect(reported.scanned).toEqual(['alpha']);
    expect(reported.alpha).toBeUndefined();
    expect(reported.beta).toBe(2);
    expect(reported.listed).toEqual(['facade-report']);
    expect((globalThis as Record<string, unknown>).__beforeTools).toEqual(['facade-report']);
    expect((globalThis as Record<string, unknown>).__afterStatus).toBe('completed');
  });

  it('X4.3 — ctx.event.subscribe yields engine session events', async () => {
    await writePlugin('subscriber', `export default {
  id: 'subscriber',
  setup: async (ctx) => {
    const seen = globalThis.__subscribed ??= [];
    void (async () => { for await (const event of ctx.event.subscribe()) seen.push(event.type); })();
  },
};\n`);
    const manager = await create([]);
    await manager.sessionEvent({ type: 'provider-selected', provider: 'local', reason: 'test' } as never);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect((globalThis as Record<string, unknown>).__subscribed).toContain('provider-selected');
  });
});
