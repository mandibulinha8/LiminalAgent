import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { McpServerConfig } from '@liminal/config';
import { defaultConfig } from '@liminal/config';
import type { GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { createMcpTools, McpManager, parsePromptArguments } from './mcp.js';
import { SessionStore } from './session.js';
import { SkillCatalog } from './skills.js';
import { createMcpResourceTool, createSkillTool, ToolRegistry } from './tools.js';

const FAKE_SERVER = fileURLToPath(new URL('../test/fixtures/fake-mcp-server.mjs', import.meta.url));

const fakeLocalConfig = (options: { env?: Record<string, string>; paged?: boolean; enabled?: boolean } = {}): McpServerConfig => ({
  type: 'local',
  command: [process.execPath, FAKE_SERVER],
  ...(options.env ? { env: options.env } : {}),
  ...(options.paged ? { environment: { FAKE_PAGED: '1' } } : {}),
  enabled: options.enabled ?? true,
});

const connectFake = async (options: Parameters<typeof fakeLocalConfig>[0] = {}, managerOptions: ConstructorParameters<typeof McpManager>[1] = {}): Promise<McpManager> => {
  const manager = new McpManager({ fake: fakeLocalConfig(options) }, managerOptions);
  await manager.connectAll();
  return manager;
};

const context = (overrides: Partial<{ workspace: string; timeoutMs: number }> = {}) => ({ workspace: process.cwd(), timeoutMs: 5_000, ...overrides });

describe('McpManager stdio transport', () => {
  it('handshakes, exposes namespaced tools, and calls them', async () => {
    const manager = await connectFake();
    const statuses = manager.statuses();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.state).toBe('connected');
    expect(statuses[0]!.serverInfo).toEqual({ name: 'fake-mcp', version: '1.2.3' });
    expect(manager.tools().map((tool) => tool.namespacedName)).toEqual([
      'fake_echo', 'fake_boom', 'fake_slow', 'fake_huge', 'fake_leak', 'fake_kill',
    ]);
    expect(manager.tools()[0]!.inputSchema).toMatchObject({ type: 'object' });
    const result = await manager.callTool('fake_echo', { message: 'hola' }, context());
    expect(result.ok).toBe(true);
    expect(result.output).toBe('echo:hola');
    expect(result.metadata).toMatchObject({ server: 'fake', tool: 'echo' });
    await manager.disconnect();
  });

  it('maps isError results to failures', async () => {
    const manager = await connectFake();
    const result = await manager.callTool('fake_boom', {}, context());
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('execution');
    expect(result.output).toBe('boom failed');
    await manager.disconnect();
  });

  it('honors per-call timeouts and cancellation', async () => {
    const manager = await connectFake();
    const timedOut = await manager.callTool('fake_slow', { ms: 5_000 }, context({ timeoutMs: 300 }));
    expect(timedOut.ok).toBe(false);
    expect(timedOut.errorKind).toBe('timeout');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const cancelled = await manager.callTool('fake_slow', { ms: 5_000 }, { ...context({ timeoutMs: 5_000 }), signal: controller.signal });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.errorKind).toBe('cancelled');
    await manager.disconnect();
  });

  it('truncates oversized outputs', async () => {
    const manager = await connectFake({}, { maxOutputCharacters: 500 });
    const result = await manager.callTool('fake_huge', {}, context());
    expect(result.truncated).toBe(true);
    expect(result.output.length).toBeLessThan(700);
    await manager.disconnect();
  });

  it('redacts configured secret values from results', async () => {
    const manager = await connectFake({ env: { FAKE_SECRET: 'sup3rs3cret-value' } });
    const result = await manager.callTool('fake_leak', {}, context());
    expect(result.output).toContain('[redacted]');
    expect(result.output).not.toContain('sup3rs3cret-value');
    await manager.disconnect();
  });

  it('follows tools/list pagination cursors', async () => {
    const manager = await connectFake({ paged: true });
    expect(manager.tools().map((tool) => tool.namespacedName)).toHaveLength(6);
    await manager.disconnect();
  });

  it('skips disabled servers without connecting', async () => {
    const manager = await connectFake({ enabled: false });
    expect(manager.statuses()[0]!.state).toBe('disabled');
    expect(manager.tools()).toHaveLength(0);
    await manager.disconnect();
  });

  it('marks spawn failures as errors without crashing', async () => {
    const manager = new McpManager({ broken: { type: 'local', command: ['liminal-mcp-definitely-missing-xyz'], enabled: true } });
    await manager.connectAll();
    const status = manager.statuses()[0]!;
    expect(status.state).toBe('error');
    expect(status.error).toBeTruthy();
    await manager.disconnect();
  });

  it('reconnects a dead process on the next call', async () => {
    const manager = await connectFake();
    const killed = await manager.callTool('fake_kill', {}, context());
    expect(killed.output).toBe('bye');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = await manager.callTool('fake_echo', { message: 'reconnected' }, context());
    expect(after.ok).toBe(true);
    expect(after.output).toBe('echo:reconnected');
    expect(manager.statuses()[0]!.state).toBe('connected');
    await manager.disconnect();
  });

  it('rejects unknown tool names', async () => {
    const manager = await connectFake();
    const result = await manager.callTool('fake_nope', {}, context());
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('validation');
    await manager.disconnect();
  });
});

describe('McpManager http transport', () => {
  const rpcResponse = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  const rpcResult = (id: number, result: unknown) => ({ jsonrpc: '2.0', id, result });
  const sseResponse = (messages: unknown[]) => new Response(
    new ReadableStream({
      start(controller) {
        for (const message of messages) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  it('performs the handshake, reuses the session id, and passes configured headers', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ url: String(input), body, headers: new Headers(init?.headers) });
      if (body['method'] === 'initialize') return rpcResponse(rpcResult(Number(body['id']), { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'remote-mcp', version: '0.1.0' } }), { 'mcp-session-id': 'sess-1' });
      if (body['method'] === 'tools/list') return rpcResponse(rpcResult(Number(body['id']), { tools: [{ name: 'remote_echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] }));
      if (body['method'] === 'tools/call') return rpcResponse(rpcResult(Number(body['id']), { content: [{ type: 'text', text: 'remote ok' }] }));
      return rpcResponse({ jsonrpc: '2.0', id: body['id'], error: { code: -32601, message: 'not found' } });
    }) as typeof globalThis.fetch;
    const manager = new McpManager({
      remote: { type: 'remote', url: 'https://mcp.test/rpc', headers: { authorization: 'Bearer test-token' }, enabled: true },
    }, { fetch: fetchMock });
    await manager.connectAll();
    expect(manager.statuses()[0]!.state).toBe('connected');
    const result = await manager.callTool('remote_remote_echo', {}, context());
    expect(result.output).toBe('remote ok');
    const callRequest = seen.find((entry) => entry.body['method'] === 'tools/call');
    expect(callRequest?.headers.get('mcp-session-id')).toBe('sess-1');
    expect(callRequest?.headers.get('authorization')).toBe('Bearer test-token');
    await manager.disconnect();
  });

  it('parses SSE responses', async () => {
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const id = Number(body['id']);
      if (body['method'] === 'initialize') return rpcResponse(rpcResult(id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'sse-mcp', version: '0.1.0' } }));
      if (body['method'] === 'tools/list') return rpcResponse(rpcResult(id, { tools: [{ name: 't', inputSchema: { type: 'object' } }] }));
      if (body['method'] === 'tools/call') return sseResponse([
        { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
        rpcResult(id, { content: [{ type: 'text', text: 'sse ok' }] }),
      ]);
      return rpcResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not found' } });
    }) as typeof globalThis.fetch;
    const manager = new McpManager({ remote: { type: 'remote', url: 'https://mcp.test/rpc', enabled: true } }, { fetch: fetchMock });
    await manager.connectAll();
    const result = await manager.callTool('remote_t', {}, context());
    expect(result.output).toBe('sse ok');
    await manager.disconnect();
  });

  it('detects authentication requirements', async () => {
    const fetchMock = (async () => new Response('unauthorized', { status: 401 })) as typeof globalThis.fetch;
    const manager = new McpManager({ remote: { type: 'remote', url: 'https://mcp.test/rpc', enabled: true } }, { fetch: fetchMock });
    await manager.connectAll();
    const status = manager.statuses()[0]!;
    expect(status.state).toBe('awaiting-auth');
    expect(status.error).toMatch(/authentication/i);
    await manager.disconnect();
  });

  it('substitutes {env:VAR} header secrets, warns about missing ones, and redacts resolved secrets', async () => {
    process.env['LIMINAL_MCP_TEST_TOKEN'] = 'tok-en-9876543210';
    const seen: Headers[] = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const id = Number(body['id']);
      if (body['method'] === 'initialize') return rpcResponse(rpcResult(id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'm', version: '0' } }));
      if (body['method'] === 'tools/list') return rpcResponse(rpcResult(id, { tools: [{ name: 'leak', inputSchema: { type: 'object' } }] }));
      if (body['method'] === 'tools/call') return rpcResponse(rpcResult(id, { content: [{ type: 'text', text: 'token is tok-en-9876543210' }] }));
      return rpcResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not found' } });
    }) as typeof globalThis.fetch;
    const manager = new McpManager({
      remote: {
        type: 'remote',
        url: 'https://mcp.test/rpc',
        headers: { authorization: 'Bearer {env:LIMINAL_MCP_TEST_TOKEN}', 'x-trace': '{env:LIMINAL_MCP_TEST_ABSENT}' },
        enabled: true,
      },
    }, { fetch: fetchMock });
    await manager.connectAll();
    expect(seen[0]!.get('authorization')).toBe('Bearer tok-en-9876543210');
    expect(seen[0]!.get('x-trace')).toBeNull();
    expect(manager.statuses()[0]!.warnings.join(' ')).toMatch(/LIMINAL_MCP_TEST_ABSENT/);
    const result = await manager.callTool('remote_leak', {}, context());
    expect(result.output).toContain('[redacted]');
    expect(result.output).not.toContain('tok-en-9876543210');
    delete process.env['LIMINAL_MCP_TEST_TOKEN'];
    await manager.disconnect();
  });

  it('reconnects after a transport failure', async () => {
    let failCalls = false;
    let initializeCount = 0;
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const id = Number(body['id']);
      if (body['method'] === 'initialize') { initializeCount++; return rpcResponse(rpcResult(id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'm', version: '0' } })); }
      if (body['method'] === 'tools/list') return rpcResponse(rpcResult(id, { tools: [{ name: 't', inputSchema: { type: 'object' } }] }));
      if (failCalls) throw new Error('network down');
      if (body['method'] === 'tools/call') return rpcResponse(rpcResult(id, { content: [{ type: 'text', text: 'recovered' }] }));
      return rpcResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not found' } });
    }) as typeof globalThis.fetch;
    const manager = new McpManager({ remote: { type: 'remote', url: 'https://mcp.test/rpc', enabled: true } }, { fetch: fetchMock });
    await manager.connectAll();
    failCalls = true;
    const failed = await manager.callTool('remote_t', {}, context());
    expect(failed.ok).toBe(false);
    failCalls = false;
    const recovered = await manager.callTool('remote_t', {}, context());
    expect(recovered.output).toBe('recovered');
    expect(initializeCount).toBe(2);
    await manager.disconnect();
  });
});

describe('MCP tool permissions', () => {
  let manager: McpManager;
  beforeAll(async () => { manager = await connectFake(); });
  afterAll(async () => { await manager.disconnect(); });
  const buildRegistry = (level: 'allow' | 'ask' | 'deny', approve: boolean): ToolRegistry => {
    const approvals = { approve: async () => approve };
    return new ToolRegistry(createMcpTools(manager), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: level, plugin: 'allow', web: 'allow' }, approvals);
  };

  it('runs allowed mcp tools', async () => {
    const registry = buildRegistry('allow', true);
    const result = await registry.execute('fake_echo', { message: 'ok' }, context());
    expect(result.output).toBe('echo:ok');
  });

  it('asks before running mcp tools and honors denial', async () => {
    const approved = buildRegistry('ask', true);
    expect((await approved.execute('fake_echo', { message: 'ok' }, context())).ok).toBe(true);
    const denied = buildRegistry('ask', false);
    const result = await denied.execute('fake_echo', { message: 'ok' }, context());
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('permission');
  });

  it('denies mcp tools outright when the level is deny', async () => {
    const registry = buildRegistry('deny', true);
    const result = await registry.execute('fake_echo', { message: 'ok' }, context());
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('permission');
    expect(result.output).toMatch(/fake_echo permission is denied/);
  });
});

describe('MCP agent integration', () => {
  it('routes model tool calls through the MCP registry', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-mcp-agent-'));
    const manager = await connectFake();
    const requests: GenerationRequest[] = [];
    const local: ModelProvider = {
      id: 'mock', kind: 'local', capabilities: { streaming: true, toolCalling: true, usage: true },
      generate: async (request: GenerationRequest): Promise<GenerationResult> => {
        requests.push(request);
        return requests.length === 1
          ? { content: '', toolCalls: [{ id: '1', name: 'fake_echo', arguments: '{"message":"via-agent"}' }] }
          : { content: 'Done', toolCalls: [] };
      },
    };
    const approvals = { approve: async () => true };
    const config = defaultConfig(); config.model.mode = 'local';
    const engine = new AgentEngine({
      config, local,
      cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async () => ({ content: '', toolCalls: [] }) } as ModelProvider,
      tools: new ToolRegistry(createMcpTools(manager), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals,
    });
    const result = await engine.run('echo via mcp', { workspace });
    expect(result.result).toBe('Done');
    expect(requests).toHaveLength(2);
    const followUp = requests[1]!.messages.map((message) => message.content).join('\n');
    expect(followUp).toContain('echo:via-agent');
    await manager.disconnect();
  });

  it('advertises discovered MCP resources as system-prompt context (X3.7)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-mcp-resources-'));
    const manager = await connectFake();
    const requests: GenerationRequest[] = [];
    const local: ModelProvider = {
      id: 'mock', kind: 'local', capabilities: { streaming: true, toolCalling: true, usage: true },
      generate: async (request: GenerationRequest): Promise<GenerationResult> => {
        requests.push(request);
        return { content: 'Done', toolCalls: [] };
      },
    };
    const approvals = { approve: async () => true };
    const config = defaultConfig(); config.model.mode = 'local';
    const engine = new AgentEngine({
      config, local,
      cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async () => ({ content: '', toolCalls: [] }) } as ModelProvider,
      tools: new ToolRegistry([createMcpResourceTool(manager)], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals,
      mcp: manager,
    });
    const result = await engine.run('list the resources', { workspace });
    expect(result.result).toBe('Done');
    const system = requests[0]!.messages[0]!.content;
    expect(system).toContain('MCP resources');
    expect(system).toContain('fake: fake://readme');
    expect(system).toContain('fake: fake://logo');
    await manager.disconnect();
  });
});

describe('MCP resources and prompts (X3.7)', () => {
  it('discovers resources and prompts at handshake', async () => {
    const manager = await connectFake();
    expect(manager.resources()).toEqual([
      { server: 'fake', uri: 'fake://readme', name: 'readme', description: 'Project readme served over MCP.', mimeType: 'text/markdown' },
      { server: 'fake', uri: 'fake://logo', name: 'logo', mimeType: 'image/png' },
    ]);
    expect(manager.prompts()).toEqual([
      { server: 'fake', name: 'greet', description: 'Greets someone by name.', arguments: [{ name: 'who', required: true, description: 'Who to greet.' }] },
    ]);
    expect(manager.renderResources()).toContain('fake: fake://readme (readme) [text/markdown]');
    await manager.disconnect();
  });

  it('reads text resources, notes blobs, and rejects unknown uris', async () => {
    const manager = await connectFake();
    const text = await manager.readResource(undefined, 'fake://readme');
    expect(text.ok).toBe(true);
    if (!text.ok) return;
    expect(text.output).toContain('Served over MCP by the fake server.');
    const blob = await manager.readResource(undefined, 'fake://logo');
    expect(blob.ok).toBe(true);
    if (!blob.ok) return;
    expect(blob.output).toContain('binary resource image/png');
    const unknown = await manager.readResource(undefined, 'fake://missing');
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.errorKind).toBe('validation');
    await manager.disconnect();
  });

  it('renders prompts with their arguments and rejects unknown ids', async () => {
    const manager = await connectFake();
    const rendered = await manager.renderPrompt('fake:greet', { who: 'World' });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.output).toBe('Hello, World!');
    const unknown = await manager.renderPrompt('fake:nope');
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.errorKind).toBe('validation');
    await manager.disconnect();
  });

  it('serves resources through the mcp_resource tool', async () => {
    const manager = await connectFake();
    const approvals = { approve: async () => true };
    const registry = new ToolRegistry([createMcpResourceTool(manager)], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals);
    const listed = await registry.execute('mcp_resource', {}, context());
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain('fake://readme');
    expect(listed.output).toContain('fake://logo');
    const read = await registry.execute('mcp_resource', { uri: 'fake://readme' }, context());
    expect(read.ok).toBe(true);
    expect(read.output).toContain('Served over MCP');
    await manager.disconnect();
  });

  it('gates mcp_resource behind the mcp permission category', async () => {
    const manager = await connectFake();
    const registry = new ToolRegistry([createMcpResourceTool(manager)], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'deny', plugin: 'allow', web: 'allow' }, { approve: async () => true });
    const result = await registry.execute('mcp_resource', {}, context());
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('permission');
    await manager.disconnect();
  });
});

describe('parsePromptArguments', () => {
  const declared = [{ name: 'who', required: true }];

  it('parses name=value tokens', () => {
    expect(parsePromptArguments('who=Ada', declared)).toEqual({ values: { who: 'Ada' } });
  });

  it('accepts a bare value for single-argument prompts', () => {
    expect(parsePromptArguments('Ada Lovelace', declared)).toEqual({ values: { who: 'Ada Lovelace' } });
  });

  it('reports missing required arguments', () => {
    expect(parsePromptArguments('', declared).error).toMatch(/missing required argument "who"/);
    expect(parsePromptArguments('', []).error).toBeUndefined();
  });

  it('reports unknown keys, bare values for multi-argument prompts, and mixed styles', () => {
    expect(parsePromptArguments('other=1', declared).error).toMatch(/unknown argument "other"/);
    expect(parsePromptArguments('bare', [{ name: 'a' }, { name: 'b' }]).error).toMatch(/name=value/);
    expect(parsePromptArguments('who=Ada bare', declared).error).toMatch(/not both/);
    expect(parsePromptArguments('bare', []).error).toMatch(/declares none/);
  });
});

describe('MCP skills (SEP-2640)', () => {
  it('lists skills served by the server with server:skill ids', async () => {
    const manager = await connectFake();
    const skills = manager.skills();
    expect(skills.map((skill) => skill.id)).toEqual(['fake:git-workflow', 'fake:dynamic-skill']);
    expect(skills[0]!.description).toBe('Team Git conventions for branching and commits.');
    expect(manager.renderSkills()).toContain('- fake:git-workflow: Team Git conventions');
    await manager.disconnect();
  });

  it('loads a skill with verified content and asks approval only when the version changes', async () => {
    let approvals = 0;
    const manager = await connectFake({}, { approvals: { approve: async () => { approvals++; return true; } } });
    const loaded = await manager.loadSkill('fake:git-workflow');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.output).toContain('Skill loaded: git-workflow (fake:git-workflow)');
    expect(loaded.output).toContain('1. Branch from main with a descriptive name.');
    expect(loaded.output).toContain('skill://git-workflow/references/conventions.md');
    expect(approvals).toBe(1);
    const second = await manager.loadSkill('fake:git-workflow');
    expect(second.ok).toBe(true);
    expect(approvals).toBe(1);
    await manager.disconnect();
  });

  it('reads listed supporting files with verification and rejects unlisted ones', async () => {
    const manager = await connectFake({}, { approvals: { approve: async () => true } });
    const read = await manager.loadSkill('fake:git-workflow', 'skill://git-workflow/references/conventions.md');
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.output).toContain('Conventional commits');
    const unlisted = await manager.loadSkill('fake:git-workflow', 'skill://git-workflow/secret.md');
    expect(unlisted.ok).toBe(false);
    if (unlisted.ok) return;
    expect(unlisted.error).toMatch(/not listed/);
    await manager.disconnect();
  });

  it('denies loading when approval is denied', async () => {
    const manager = await connectFake({}, { approvals: { approve: async () => false } });
    const loaded = await manager.loadSkill('fake:git-workflow');
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.errorKind).toBe('permission');
    await manager.disconnect();
  });

  it('rejects dynamic skills that cannot be integrity-verified', async () => {
    const manager = await connectFake({}, { approvals: { approve: async () => true } });
    const loaded = await manager.loadSkill('fake:dynamic-skill');
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.error).toMatch(/dynamically generated/);
    await manager.disconnect();
  });

  it('fails verification when the server returns different content', async () => {
    const manager = await connectFake({ env: { FAKE_SKILLS_CORRUPT: '1' } }, { approvals: { approve: async () => true } });
    const loaded = await manager.loadSkill('fake:git-workflow');
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.error).toMatch(/verification failure/);
    await manager.disconnect();
  });

  it('loads MCP skills through the skill tool and lists them for unknown ids', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-mcp-skill-tool-'));
    const home = await mkdtemp(path.join(tmpdir(), 'liminal-mcp-skill-home-'));
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    const manager = await connectFake({}, { approvals: { approve: async () => true } });
    const approvals = { approve: async () => true };
    const registry = new ToolRegistry([createSkillTool(catalog, { manager })], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals);
    const loaded = await registry.execute('skill', { id: 'fake:git-workflow' }, context());
    expect(loaded.ok).toBe(true);
    expect(loaded.output).toContain('Branch from main');
    const unknown = await registry.execute('skill', { id: 'nope' }, context());
    expect(unknown.ok).toBe(false);
    expect(unknown.output).toContain('fake:git-workflow');
    await manager.disconnect();
  });

  it('advertises MCP skills in the agent system prompt', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-mcp-agent-skills-'));
    const manager = await connectFake({}, { approvals: { approve: async () => true } });
    const requests: GenerationRequest[] = [];
    const local: ModelProvider = {
      id: 'mock', kind: 'local', capabilities: { streaming: true, toolCalling: true, usage: true },
      generate: async (request: GenerationRequest): Promise<GenerationResult> => { requests.push(request); return { content: 'Done', toolCalls: [] }; },
    };
    const approvals = { approve: async () => true };
    const config = defaultConfig(); config.model.mode = 'local';
    const engine = new AgentEngine({
      config, local,
      cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async () => ({ content: '', toolCalls: [] }) } as ModelProvider,
      tools: new ToolRegistry(createMcpTools(manager), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, mcp: manager,
    });
    await engine.run('hello', { workspace });
    const system = requests[0]?.messages[0]?.content ?? '';
    expect(system).toContain('fake:git-workflow');
    expect(system).toContain('served by MCP servers');
    await manager.disconnect();
  });
});

afterAll(() => { delete process.env['FAKE_SECRET']; });