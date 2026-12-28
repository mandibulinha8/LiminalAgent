import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { AgentEvent, ApprovalHandler, GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { AgentRegistry } from './agents.js';
import { SessionStore } from './session.js';
import { SubagentRunner } from './subagents.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

type ResponseSource = GenerationResult[] | ((request: GenerationRequest, call: number) => GenerationResult);

class QueueProvider implements ModelProvider {
  readonly id = 'mock';
  readonly kind = 'local' as const;
  readonly capabilities: ModelProvider['capabilities'];
  readonly requests: GenerationRequest[] = [];
  private calls = 0;
  constructor(private readonly source: ResponseSource) {
    this.capabilities = { streaming: true, toolCalling: true, usage: true };
  }
  async generate(request: GenerationRequest): Promise<GenerationResult> {
    this.requests.push(request);
    if (Array.isArray(this.source)) { const value = this.source.shift(); if (!value) throw new Error('empty queue'); return value; }
    return this.source(request, this.calls++);
  }
}

const permissionLevels = { read: 'allow' as const, write: 'allow' as const, shell: 'allow' as const, git: 'allow' as const, cloud: 'ask' as const, mcp: 'allow' as const, plugin: 'allow' as const, web: 'allow' as const };
const approvals: ApprovalHandler = { approve: async () => true };

const waitFor = async (condition: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Provider that answers delegated child requests with a report and serves the parent from a list. */
const delegateProvider = (parentResponses: GenerationResult[]): QueueProvider => {
  let call = 0;
  return new QueueProvider((request) => {
    const text = request.messages.map((item) => item.content).join('\n');
    if (text.includes('general subagent')) return { content: 'Child report: delegated work finished.', toolCalls: [] };
    const response = parentResponses[Math.min(call, parentResponses.length - 1)]!;
    call++;
    return response;
  });
};

const setup = async (configured: Parameters<typeof AgentRegistry.discover>[1] = {}, homeSuffix = 'agents') => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-subagents-'));
  const config = defaultConfig();
  config.model.mode = 'local';
  const agents = await AgentRegistry.discover(workspace, configured, { homeDir: path.join(workspace, `.no-home-${homeSuffix}`) });
  const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
  return { workspace, config, agents, sessions };
};

describe('SubagentRunner', () => {
  it('spawns a child in the background, reports completion, and continues the same child conversation (A4)', async () => {
    const { workspace, config, agents, sessions } = await setup();
    const local = new QueueProvider(() => ({ content: 'Child report: task finished.', toolCalls: [] }));
    const events: AgentEvent[] = [];
    const runner = new SubagentRunner({ config, local, cloud: new QueueProvider([]), agents, approvals, sessions, workspace, depth: 0, onEvent: (event) => events.push(event) });
    const tool = runner.tool();
    const started = await tool.execute!({ prompt: 'Do the child task', agent: 'general', description: 'demo task' }, { workspace, timeoutMs: 30_000 });
    expect(started.ok).toBe(true);
    expect(started.output).toContain('started in background session');
    const startedEvent = events.find((event) => event.type === 'subagent-started');
    expect(startedEvent?.agent).toBe('general');
    expect(startedEvent?.description).toBe('demo task');
    const childSessionId = (started.metadata as { sessionID: string }).sessionID;
    expect(childSessionId).toBeTruthy();
    await waitFor(() => events.some((event) => event.type === 'subagent-update' && event.status === 'completed'));
    const report = events.find((event): event is Extract<AgentEvent, { type: 'subagent-update' }> => event.type === 'subagent-update' && event.status === 'completed');
    expect(report?.message).toContain('Child report');
    // Continuation: passing the sessionID keeps the same child conversation.
    const continued = await tool.execute!({ prompt: 'Follow-up on the child task', sessionID: childSessionId }, { workspace, timeoutMs: 30_000 });
    expect(continued.ok).toBe(true);
    await waitFor(() => events.filter((event) => event.type === 'subagent-update' && event.status === 'completed').length >= 2);
    const childSession = await sessions.load(childSessionId);
    expect(childSession?.agent).toBe('general');
    expect(childSession?.messages.some((item) => item.content.includes('Follow-up on the child task'))).toBe(true);
  });

  it('rejects unknown agents, primary agents, exceeded nesting depth, and exceeded run caps (A4/A5)', async () => {
    const { workspace, config, agents, sessions } = await setup({ boss: { mode: 'primary', description: 'Primary only' } });
    const local = new QueueProvider(() => ({ content: 'Child report.', toolCalls: [] }));
    const runner = new SubagentRunner({ config, local, cloud: new QueueProvider([]), agents, approvals, sessions, workspace, depth: 0, cap: 1 });
    const tool = runner.tool();
    const context = { workspace, timeoutMs: 30_000 };
    const unknown = await tool.execute!({ prompt: 'x', agent: 'ghost' }, context);
    expect(unknown.ok).toBe(false);
    expect(unknown.errorKind).toBe('validation');
    expect(unknown.output).toContain('Unknown or disabled agent');
    const primary = await tool.execute!({ prompt: 'x', agent: 'boss' }, context);
    expect(primary.ok).toBe(false);
    expect(primary.output).toContain('primary agent');
    const missingPrompt = await tool.execute!({ agent: 'general' }, context);
    expect(missingPrompt.ok).toBe(false);
    expect(missingPrompt.errorKind).toBe('validation');
    // Cap: one spawn allowed, the second refused.
    const first = await tool.execute!({ prompt: 'First child task' }, context);
    expect(first.ok).toBe(true);
    await waitFor(() => runner.spawnCount >= 1);
    const second = await tool.execute!({ prompt: 'Second child task' }, context);
    expect(second.ok).toBe(false);
    expect(second.errorKind).toBe('permission');
    expect(second.output).toContain('Subagent limit for this run reached');
    // Nesting: a runner at depth 1 cannot spawn under the default maxDepth of 1.
    const deep = new SubagentRunner({ config, local: new QueueProvider([]), cloud: new QueueProvider([]), agents, approvals, sessions, workspace, depth: 1 });
    const refused = await deep.tool().execute!({ prompt: 'x' }, context);
    expect(refused.ok).toBe(false);
    expect(refused.errorKind).toBe('permission');
    expect(refused.output).toContain('nesting limit');
  });

  it('exposes the subagent tool to the engine and forwards the child report (A4)', async () => {
    const { workspace, config, agents, sessions } = await setup();
    const local = delegateProvider([
      { content: '', toolCalls: [{ id: '1', name: 'subagent', arguments: JSON.stringify({ prompt: 'Do the child task', agent: 'general', description: 'demo' }) }] },
      { content: 'Parent finished.', toolCalls: [] },
    ]);
    const events: AgentEvent[] = [];
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), permissionLevels, approvals), sessions, approvals, agents, onEvent: (event) => events.push(event) });
    const result = await engine.run('Delegate the work', { workspace, agent: 'build' });
    expect(result.result).toBe('Parent finished.');
    expect(local.requests[0]?.tools?.map((tool) => tool.name)).toContain('subagent');
    await waitFor(() => events.some((event) => event.type === 'subagent-update' && event.status === 'completed'));
    const report = events.find((event): event is Extract<AgentEvent, { type: 'subagent-update' }> => event.type === 'subagent-update' && event.status === 'completed');
    expect(report?.message).toContain('Child report');
    expect(result.session.agent).toBe('build');
  });
});

describe('Agent profiles in the engine', () => {
  it('resolves model precedence: command override > agent model > session default (X2.6)', async () => {
    const { workspace, config, agents, sessions } = await setup({
      'm-model': { model: 'local/agent-model' },
      'm-effort': { model: 'local/qwen#high' },
    });
    const local = new QueueProvider([
      { content: 'A', toolCalls: [] },
      { content: 'B', toolCalls: [] },
      { content: 'C', toolCalls: [] },
    ]);
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), permissionLevels, approvals), sessions, approvals, agents });
    // (1) The command/run override wins over the agent model.
    await engine.run('a', { workspace, agent: 'm-model', localModel: 'cmd-model' });
    expect(local.requests[0]?.model).toBe('cmd-model');
    // (2) Without an override, the agent's configured model applies (and #high sets the effort).
    await engine.run('b', { workspace, agent: 'm-effort' });
    expect(local.requests[1]?.model).toBe('qwen');
    expect(local.requests[1]?.reasoningEffort).toBe('high');
    // (3) Without either, the session/provider default is used (no per-request model).
    await engine.run('c', { workspace, agent: 'build' });
    expect(local.requests[2]?.model).toBeUndefined();
    expect(local.requests[2]?.reasoningEffort).toBeUndefined();
  });

  it('persists the selected agent across resume and honors default_agent (A3)', async () => {
    const { workspace, config, agents, sessions } = await setup({ custom: { description: 'Custom agent' } });
    const local = new QueueProvider([
      { content: 'First', toolCalls: [] },
      { content: 'Second', toolCalls: [] },
      { content: 'Third', toolCalls: [] },
    ]);
    const makeEngine = () => new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), permissionLevels, approvals), sessions, approvals, agents });
    const first = await makeEngine().run('hello', { workspace, agent: 'custom' });
    expect(first.session.agent).toBe('custom');
    const loaded = await sessions.load(first.session.id);
    expect(loaded.agent).toBe('custom');
    // Resuming without an agent option keeps the persisted agent.
    const second = await makeEngine().run('again', { session: loaded, workspace });
    expect(second.session.agent).toBe('custom');
    // A fresh session falls back to the configured default agent.
    config.default_agent = 'explore';
    const third = await makeEngine().run('fresh', { workspace });
    expect(third.session.agent).toBe('explore');
  });

  it('blocks write tools for the plan agent and hides them from its definitions (A2)', async () => {
    const { workspace, config, agents, sessions } = await setup();
    const local = new QueueProvider((request) => {
      if (request.messages.some((item) => item.role === 'tool')) return { content: 'Acknowledged.', toolCalls: [] };
      return { content: '', toolCalls: [{ id: '1', name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'x' }) }] };
    });
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), permissionLevels, approvals), sessions, approvals, agents });
    const result = await engine.run('Try to write', { workspace, agent: 'plan' });
    expect(result.result).toBe('Acknowledged.');
    const offered = local.requests[0]?.tools?.map((tool) => tool.name) ?? [];
    expect(offered).not.toContain('write');
    expect(offered).not.toContain('edit');
    expect(offered).toContain('read');
    expect(local.requests[1]?.messages.some((item) => item.role === 'tool' && item.content.includes('not available to the active agent'))).toBe(true);
  });

  it('shows only read-only tools to the explore agent (A2)', async () => {
    const { workspace, config, agents, sessions } = await setup();
    const local = new QueueProvider([{ content: 'Inspected.', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), permissionLevels, approvals), sessions, approvals, agents });
    await engine.run('Inspect', { workspace, agent: 'explore' });
    expect(local.requests[0]?.tools?.map((tool) => tool.name).sort()).toEqual(['git_diff', 'git_status', 'glob', 'grep', 'list', 'read']);
  });

  it('ends steps-limited agents with a tool-free summary request (A6)', async () => {
    const { workspace, config, agents, sessions } = await setup({ mini: { steps: 2, description: 'Two-step agent' } });
    const local = new QueueProvider([
      { content: '', toolCalls: [{ id: '1', name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'ok' }) }] },
      { content: 'Summary: wrote a.txt.', toolCalls: [] },
    ]);
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), permissionLevels, approvals), sessions, approvals, agents });
    const result = await engine.run('Create a file', { workspace, agent: 'mini' });
    expect(result.result).toBe('Summary: wrote a.txt.');
    expect(local.requests[0]?.tools?.length).toBeGreaterThan(0);
    // The final step withdraws tools and asks for a text summary.
    expect(local.requests[1]?.tools).toBeUndefined();
    expect(local.requests[1]?.messages.some((item) => item.content.includes('final step'))).toBe(true);
  });
});