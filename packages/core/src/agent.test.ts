import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { SessionStore } from './session.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

class QueueProvider implements ModelProvider {
  readonly id = 'mock';
  readonly capabilities: ModelProvider['capabilities'];
  readonly requests: GenerationRequest[] = [];
  constructor(readonly kind: 'local' | 'cloud', private readonly queue: Array<GenerationResult | Error>, capabilities?: Partial<ModelProvider['capabilities']>) {
    this.capabilities = { streaming: true, toolCalling: true, usage: true, ...capabilities };
  }
  async generate(request: GenerationRequest): Promise<GenerationResult> { this.requests.push(request); const value = this.queue.shift(); if (!value) throw new Error('empty queue'); if (value instanceof Error) throw value; return value; }
}

describe('AgentEngine', () => {
  it('persists image attachments and includes them in provider context', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-image-context-'));
    const local = new QueueProvider('local', [{ content: 'I inspected the image.', toolCalls: [] }]);
    const config = defaultConfig(); config.model.mode = 'local'; const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    const attachment = { id: 'image-1', name: 'screen.png', mimeType: 'image/png' as const, dataUrl: 'data:image/png;base64,aW1hZ2U=', size: 5 };
    const result = await engine.run('Describe this screenshot', { workspace, attachments: [attachment] });
    expect(result.session.messages.find((item) => item.role === 'user')?.attachments).toEqual([attachment]);
    expect(local.requests[0]?.messages.some((item) => item.attachments?.[0]?.id === 'image-1')).toBe(true);
  });

  it('creates new sessions in an explicitly selected desktop workspace', async () => {
    const processWorkspace = await mkdtemp(path.join(tmpdir(), 'liminal-process-'));
    const selectedWorkspace = await mkdtemp(path.join(tmpdir(), 'liminal-selected-'));
    process.chdir(processWorkspace);
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local: new QueueProvider('local', [{ content: 'Selected', toolCalls: [] }]), cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(selectedWorkspace, '.sessions')), approvals });
    const result = await engine.run('explain this project', { workspace: selectedWorkspace });
    expect(result.session.workspace).toBe(path.resolve(selectedWorkspace));
  });

  it('supports multiple local tool calls before completion', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agent-')); process.chdir(workspace);
    const local = new QueueProvider('local', [
      { content: '', reasoningContent: 'I should create the requested file.', toolCalls: [{ id: '1', name: 'write_file', arguments: '{"path":"a.txt","content":"ok"}' }] },
      { content: '', toolCalls: [{ id: '2', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      { content: 'Done', toolCalls: [] },
    ]);
    const cloud = new QueueProvider('cloud', []); const config = defaultConfig(); config.permissions.fileEdits = 'allow';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    const result = await engine.run('create a file');
    expect(result.result).toBe('Done'); expect(result.session.usage.localRequests).toBe(3); expect(result.session.toolSummaries).toHaveLength(2);
    expect(local.requests[1]?.messages.some((item) => item.reasoningContent === 'I should create the requested file.')).toBe(true);
    expect(local.requests[1]?.messages.some((item) => item.role === 'tool' && item.content.includes('Wrote'))).toBe(true);
    expect(result.session.messages.find((item) => item.content === 'Done')?.reasoningContent).toBeUndefined();
    expect(local.requests[0]?.messages[0]?.content).toBe(local.requests[1]?.messages[0]?.content);
  });

  it('serializes mutating tools so writes cannot overlap', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-serialized-tools-')); process.chdir(workspace);
    const timeline: string[] = [];
    const delayed = (name: string) => ({ definition: { name, description: name, inputSchema: { type: 'object' } }, permission: 'write' as const, timeoutMs: 1_000, execute: async () => {
      timeline.push(`${name}:start`); await new Promise((resolve) => setTimeout(resolve, 15)); timeline.push(`${name}:end`); return { ok: true, output: name, truncated: false };
    } });
    const local = new QueueProvider('local', [
      { content: '', toolCalls: [{ id: '1', name: 'mutate_one', arguments: '{}' }, { id: '2', name: 'mutate_two', arguments: '{}' }] },
      { content: 'Done', toolCalls: [] },
    ]);
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry([delayed('mutate_one'), delayed('mutate_two')], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await engine.run('mutate safely');
    expect(timeline).toEqual(['mutate_one:start', 'mutate_one:end', 'mutate_two:start', 'mutate_two:end']);
  });

  it('batches independent read-only calls when parallel tool support is unknown or declared', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-parallel-tools-')); process.chdir(workspace);
    const timeline: string[] = [];
    const delayed = (name: string) => ({ definition: { name, description: name, inputSchema: { type: 'object' } }, permission: 'read' as const, timeoutMs: 1_000, execute: async () => {
      timeline.push(`${name}:start`); await new Promise((resolve) => setTimeout(resolve, 15)); timeline.push(`${name}:end`); return { ok: true, output: name, truncated: false };
    } });
    const local = new QueueProvider('local', [
      { content: '', toolCalls: [{ id: '1', name: 'read', arguments: '{}' }, { id: '2', name: 'list', arguments: '{}' }] },
      { content: 'Done', toolCalls: [] },
    ], { parallelToolCalls: true });
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry([delayed('read'), delayed('list')], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await engine.run('inspect in parallel');
    expect(timeline).toEqual(['read:start', 'list:start', 'read:end', 'list:end']);
  });

  it('serializes read-only calls when the provider reports no parallel tool support', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-serial-parallel-')); process.chdir(workspace);
    const timeline: string[] = [];
    const delayed = (name: string) => ({ definition: { name, description: name, inputSchema: { type: 'object' } }, permission: 'read' as const, timeoutMs: 1_000, execute: async () => {
      timeline.push(`${name}:start`); await new Promise((resolve) => setTimeout(resolve, 15)); timeline.push(`${name}:end`); return { ok: true, output: name, truncated: false };
    } });
    const local = new QueueProvider('local', [
      { content: '', toolCalls: [{ id: '1', name: 'read', arguments: '{}' }, { id: '2', name: 'list', arguments: '{}' }] },
      { content: 'Done', toolCalls: [] },
    ], { parallelToolCalls: false });
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry([delayed('read'), delayed('list')], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await engine.run('inspect in sequence');
    expect(timeline).toEqual(['read:start', 'read:end', 'list:start', 'list:end']);
  });

  it('names the configured local backend in outage errors', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-basalt-outage-')); process.chdir(workspace);
    const config = defaultConfig(); config.model.mode = 'local'; config.model.local.backend = 'basalt';
    const local = new QueueProvider('local', [new Error('basalt unavailable')]);
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await expect(engine.run('hard task')).rejects.toThrow('Basalt is unavailable. Start basalt and press Retry');
  });

  it('defers verification commands until file modifications in the same model turn finish', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-verification-order-')); process.chdir(workspace);
    const timeline: string[] = [];
    const tool = (name: string, permission: 'write' | 'shell') => ({ definition: { name, description: name, inputSchema: { type: 'object' } }, permission, timeoutMs: 1_000, execute: async () => { timeline.push(name); return { ok: true, output: name, truncated: false }; } });
    const local = new QueueProvider('local', [
      { content: '', toolCalls: [{ id: 'test', name: 'shell', arguments: '{"command":"npm test"}' }, { id: 'write', name: 'write', arguments: '{"path":"a","content":"x"}' }] },
      { content: 'Done', toolCalls: [] },
    ]);
    const config = defaultConfig(); config.model.mode = 'local'; const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry([tool('shell', 'shell'), tool('write', 'write')], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await engine.run('write and test');
    expect(timeline).toEqual(['write', 'shell']);
    expect(local.requests[1]?.messages.filter((item) => item.role === 'tool').map((item) => item.toolCallId)).toEqual(['test', 'write']);
  });

  it.each(['auto', 'local'] as const)('stops on local provider failure in %s mode without starting Codex', async (mode) => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-route-')); process.chdir(workspace);
    const config = defaultConfig(); config.model.mode = mode; config.routing.requireApprovalBeforeCloud = true;
    const local = new QueueProvider('local', [new Error('local unavailable')]);
    const cloud = new QueueProvider('cloud', [{ content: 'Cloud done', toolCalls: [] }]);
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await expect(engine.run('hard task')).rejects.toThrow('Qwen is unavailable. Start llama.cpp and press Retry');
    expect(local.requests).toHaveLength(1);
    expect(cloud.requests).toHaveLength(0);
  });

  it('redacts secrets from an escalated handoff', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-private-')); process.chdir(workspace);
    const config = defaultConfig(); config.routing.maxLocalAttempts = 1;
    const local = new QueueProvider('local', [{ content: '', toolCalls: [] }]);
    const cloud = new QueueProvider('cloud', [{ content: 'done', toolCalls: [] }]);
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await engine.run('Use sk-proj-abcdefghijklmnopqrstuvwxyz carefully');
    const serialized = JSON.stringify(cloud.requests[0]?.handoff);
    expect(serialized).not.toContain('do-not-send');
    expect(serialized).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(serialized).toContain('REDACTED');
  });

  it('continues locally without corrupting context when cloud escalation is denied', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-denied-cloud-'));
    const config = defaultConfig(); config.routing.maxLocalAttempts = 1;
    const local = new QueueProvider('local', [
      { content: '', toolCalls: [] },
      { content: 'Continued locally', toolCalls: [] },
    ]);
    const approvals = { approve: async () => false };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    const result = await engine.run('fix the issue', { workspace });
    expect(result.result).toBe('Continued locally');
    expect(local.requests[1]?.messages.at(-1)?.role).toBe('user');
    expect(result.session.messages.map((item) => item.role)).toEqual(['user', 'assistant']);
    expect(result.session.messages.some((item) => item.metadata?.['kind'] === 'memory-update')).toBe(false);
  });

  it('presents an execution plan for complex tasks only', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-plan-'));
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const events: any[] = [];
    const engine = new AgentEngine({ config, local: new QueueProvider('local', [{ content: 'done', toolCalls: [] }]), cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, onEvent: (event) => events.push(event) });
    await engine.run('Inspect the interface, change its navigation, add message controls, and verify the complete workflow across the project.', { workspace });
    expect(events.find((event) => event.type === 'execution-plan')?.phases).toHaveLength(3);
  });

  it('honors confirmed phase providers while sharing one session', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-confirmed-plan-'));
    const config = defaultConfig(); config.model.mode = 'auto'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow';
    const approvals = { approve: async () => true };
    const local = new QueueProvider('local', [{ content: 'Inspection findings', toolCalls: [] }]);
    const cloud = new QueueProvider('cloud', [{ content: 'Implementation complete', toolCalls: [] }]);
    const events: any[] = [];
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, onEvent: (event) => events.push(event) });
    const first = await engine.run('Build the feature', { workspace, provider: 'local', phase: { label: 'Inspect', instruction: 'Inspect relevant files' } });
    const second = await engine.run('Build the feature', { workspace, session: first.session, provider: 'cloud', recordObjective: false, phase: { label: 'Implement', instruction: 'Implement from the findings' } });
    expect(second.result).toBe('Implementation complete');
    expect(local.requests).toHaveLength(1); expect(cloud.requests).toHaveLength(1);
    expect(second.session.messages.filter((item) => item.role === 'user')).toHaveLength(1);
    expect(second.session.messages.filter((item) => item.metadata?.['kind'] === 'execution-phase')).toHaveLength(2);
    expect(events.some((event) => event.type === 'execution-plan')).toBe(false);
  });

  it('uses Qwen for conceptual design and passes its brief to Codex for implementation in auto mode', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-hybrid-design-'));
    const config = defaultConfig(); config.model.mode = 'auto'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow';
    const approvals = { approve: async () => true };
    const local = new QueueProvider('local', [{ content: 'Use a strong editorial hierarchy and a responsive split layout.', toolCalls: [] }]);
    const cloud = new QueueProvider('cloud', [{ content: 'Implemented and verified', toolCalls: [] }]);
    const events: any[] = [];
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, onEvent: (event) => events.push(event) });
    const result = await engine.run('Design and implement a polished responsive interface', { workspace, task: 'design' });
    expect(result.result).toBe('Implemented and verified');
    expect(local.requests).toHaveLength(1);
    expect(local.requests[0]?.tools).toBeUndefined();
    expect(cloud.requests).toHaveLength(1);
    expect(cloud.requests[0]?.handoff?.summary).toContain('strong editorial hierarchy');
    expect(events.find((event) => event.type === 'execution-plan')?.phases.map((phase: any) => phase.provider)).toEqual(['local', 'cloud', 'cloud']);
  });

  it('keeps an explicitly assigned local design task on Qwen', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-locked-local-design-'));
    const config = defaultConfig(); config.model.mode = 'auto'; config.permissions.cloud = 'allow';
    const approvalsSeen: string[] = [];
    const approvals = { approve: async (request: any) => { approvalsSeen.push(request.tool); return true; } };
    const local = new QueueProvider('local', [{ content: 'Implemented locally', toolCalls: [] }]);
    const cloud = new QueueProvider('cloud', [{ content: 'Should not run', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    const result = await engine.run('Design and implement the interface', { workspace, provider: 'local', task: 'orchestrated-subagent' });
    expect(result.result).toBe('Implemented locally');
    expect(local.requests).toHaveLength(1);
    expect(cloud.requests).toHaveLength(0);
    expect(approvalsSeen).not.toContain('cloud_handoff');
  });

  it('pauses on exhausted Codex quota and continues the same run with Qwen when approved', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-quota-fallback-'));
    const config = defaultConfig(); config.model.mode = 'cloud'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow';
    const seen: string[] = [];
    const approvals = { approve: async (request: any) => { seen.push(request.tool); return true; } };
    const local = new QueueProvider('local', [{ content: 'Finished locally', toolCalls: [] }]);
    const cloud = new QueueProvider('cloud', [new Error('You have reached your usage limit for Codex')]);
    const events: any[] = [];
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, onEvent: (event) => events.push(event) });
    const result = await engine.run('Implement the change', { workspace });
    expect(result.result).toBe('Finished locally');
    expect(seen).toEqual(['codex_quota_fallback']);
    expect(engine.getMode()).toBe('cloud');
    expect(events.find((event) => event.type === 'routing' && event.event.to === 'local')).toBeTruthy();
  });

  it('stops when Codex quota is exhausted and local fallback is declined', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-quota-stop-'));
    const config = defaultConfig(); config.model.mode = 'cloud'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow';
    const approvals = { approve: async () => false };
    const engine = new AgentEngine({ config, local: new QueueProvider('local', []), cloud: new QueueProvider('cloud', [new Error('Codex quota exceeded')]), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await expect(engine.run('Implement the change', { workspace })).rejects.toThrow('Execution stopped by user');
  });

  it('updates bounded incremental memory after a completed task', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-memory-'));
    const config = defaultConfig(); config.model.mode = 'local'; config.context.strategy = 'incremental';
    const approvals = { approve: async () => true };
    const events: any[] = [];
    const engine = new AgentEngine({ config, local: new QueueProvider('local', [{ content: 'Implemented and verified', toolCalls: [] }]), cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, onEvent: (event) => events.push(event) });
    const result = await engine.run('Update the converter', { workspace });
    expect(result.session.taskState.contextSummary).toContain('Objective: Update the converter');
    expect(result.session.taskState.contextSummary).toContain('Outcome: Implemented and verified');
    expect(result.session.taskState.memoryEntries).toHaveLength(1);
    expect(events.find((event) => event.type === 'memory-updated')).toMatchObject({ entries: 1 });
  });

  it('treats Git verification as skipped outside a Git repository', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-no-git-'));
    const config = defaultConfig(); config.model.mode = 'cloud'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow';
    const approvals = { approve: async () => true };
    const events: any[] = [];
    const engine = new AgentEngine({ config, local: new QueueProvider('local', []), cloud: new QueueProvider('cloud', [{ content: 'done', toolCalls: [] }]), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, onEvent: (event) => events.push(event) });
    await engine.run('work here', { workspace });
    expect(events.find((event) => event.type === 'verification')).toMatchObject({ ok: true, skipped: true });
  });

  it('sends Codex the current follow-up objective and recent conversation', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-follow-up-'));
    const config = defaultConfig(); config.model.mode = 'cloud'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow';
    const approvals = { approve: async () => true };
    const cloud = new QueueProvider('cloud', [{ content: 'first answer', toolCalls: [] }, { content: 'second answer', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local: new QueueProvider('local', []), cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    const first = await engine.run('What is this project?', { workspace });
    await engine.run('Is it complex or simple?', { session: first.session, workspace });
    expect(cloud.requests[1]?.handoff?.objective).toBe('Is it complex or simple?');
    expect(cloud.requests[1]?.handoff?.conversation).toEqual(expect.arrayContaining(['Assistant: first answer', 'User: Is it complex or simple?']));
    expect(cloud.requests[1]?.handoff?.unresolvedProblem).toBe('Is it complex or simple?');
  });

  it('uses Qwen to compact shared context before a bounded Codex handoff', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-compaction-'));
    const config = defaultConfig(); config.model.mode = 'cloud'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow'; config.model.local.contextSize = 3_000; config.model.local.maxTokens = 100;
    const approvals = { approve: async () => true };
    const sessions = new SessionStore(path.join(workspace, '.sessions'));
    const session = await sessions.create(workspace, 'cloud');
    session.messages = Array.from({ length: 14 }, (_, index) => ({ id: `old-${index}`, role: index % 2 ? 'assistant' as const : 'user' as const, content: `${index}: ${'context '.repeat(80)}`, createdAt: new Date().toISOString() }));
    const local = new QueueProvider('local', [{ content: 'Shared compact summary', toolCalls: [], usage: { totalTokens: 42 } }]);
    const cloud = new QueueProvider('cloud', [{ content: 'cloud answer', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions, approvals });
    const result = await engine.run('Current follow-up', { session, workspace });
    expect(local.requests).toHaveLength(1);
    expect(cloud.requests[0]?.handoff?.summary).toBe('Shared compact summary');
    expect(cloud.requests[0]?.handoff?.conversation?.length).toBeLessThanOrEqual(6);
    expect(result.session.taskState.summaryCursor).toBeGreaterThan(0);
    expect(result.session.usage.localTokens.totalTokens).toBe(42);
  });

  it('stops with explicit recovery when Qwen context compaction fails locally', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-compaction-failure-'));
    const config = defaultConfig(); config.model.mode = 'local'; config.model.local.contextSize = 3_000; config.model.local.maxTokens = 100;
    const approvals = { approve: async () => true };
    const sessions = new SessionStore(path.join(workspace, '.sessions'));
    const session = await sessions.create(workspace, 'local');
    session.messages = Array.from({ length: 14 }, (_, index) => ({ id: `old-${index}`, role: 'user' as const, content: 'context '.repeat(80), createdAt: new Date().toISOString() }));
    const cloud = new QueueProvider('cloud', [{ content: 'must not run', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local: new QueueProvider('local', [new Error('Qwen offline')]), cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions, approvals });
    await expect(engine.run('Continue', { session, workspace })).rejects.toThrow('Retry with Qwen or use Codex');
    expect(cloud.requests).toHaveLength(0);
    expect(session.taskState.contextSummary).toBeUndefined();
  });

  it('rejects tool-call markup returned as a context summary', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-invalid-compaction-'));
    const config = defaultConfig(); config.model.mode = 'local'; config.model.local.contextSize = 3_000; config.model.local.maxTokens = 100;
    const approvals = { approve: async () => true };
    const sessions = new SessionStore(path.join(workspace, '.sessions'));
    const session = await sessions.create(workspace, 'local');
    session.messages = Array.from({ length: 14 }, (_, index) => ({ id: `old-${index}`, role: 'user' as const, content: 'context '.repeat(80), createdAt: new Date().toISOString() }));
    const local = new QueueProvider('local', [{ content: '<tool_call><function=shell><parameter=command>Get-ChildItem</parameter></function></tool_call>', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'deny', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions, approvals });
    await expect(engine.run('Continue', { session, workspace })).rejects.toThrow('tool call instead of a factual summary');
    expect(session.taskState.contextSummary).toBeUndefined();
    expect(session.taskState.summaryCursor).toBeUndefined();
  });

  it('discards a previously persisted pseudo-tool-call summary', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-repair-summary-'));
    const config = defaultConfig(); config.model.mode = 'local'; const approvals = { approve: async () => true };
    const sessions = new SessionStore(path.join(workspace, '.sessions')); const session = await sessions.create(workspace, 'local');
    session.messages.push({ id: 'old', role: 'user', content: 'Earlier request', createdAt: new Date().toISOString() });
    session.taskState.contextSummary = '<tool_call><function=read><parameter=file_path>src/app.js</parameter></function></tool_call>';
    session.taskState.summaryCursor = 1;
    const local = new QueueProvider('local', [{ content: 'Continued safely', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'deny', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions, approvals });
    const result = await engine.run('Continue', { session, workspace });
    expect(result.session.taskState.contextSummary).toBeUndefined();
    expect(result.session.taskState.summaryCursor).toBe(0);
    expect(JSON.stringify(local.requests[0]?.messages)).not.toContain('<tool_call>');
  });

  it('uses Codex for compaction after Qwen fails when cloud mode was explicitly selected', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-cloud-compaction-'));
    const config = defaultConfig(); config.model.mode = 'cloud'; config.routing.requireApprovalBeforeCloud = false; config.permissions.cloud = 'allow'; config.model.local.contextSize = 3_000; config.model.local.maxTokens = 100; config.context.strategy = 'incremental';
    const approvals = { approve: async () => true };
    const sessions = new SessionStore(path.join(workspace, '.sessions'));
    const session = await sessions.create(workspace, 'cloud');
    session.messages = Array.from({ length: 14 }, (_, index) => ({ id: `old-${index}`, role: 'user' as const, content: 'context '.repeat(80), createdAt: new Date().toISOString() }));
    const cloud = new QueueProvider('cloud', [{ content: 'Codex compact summary', toolCalls: [] }, { content: 'Cloud task answer', toolCalls: [] }]);
    const engine = new AgentEngine({ config, local: new QueueProvider('local', [new Error('Qwen offline')]), cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions, approvals });
    const result = await engine.run('Continue', { session, workspace });
    expect(cloud.requests).toHaveLength(2);
    expect(result.session.taskState.contextSummary).toContain('Codex compact summary');
    expect(result.session.taskState.contextSummary).toContain('Cloud task answer');
    expect(result.result).toBe('Cloud task answer');
  });

  it('enforces iteration limits and pre-start cancellation', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-limit-')); process.chdir(workspace);
    const config = defaultConfig(); config.model.mode = 'local'; config.routing.maxToolIterations = 2;
    const toolCall = { content: '', toolCalls: [{ id: '1', name: 'read_file', arguments: '{"path":"missing"}' }] };
    const local = new QueueProvider('local', [toolCall, toolCall, { content: 'Reached the limit and summarized completed work', toolCalls: [] }]);
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await expect(engine.run('loop')).resolves.toMatchObject({ result: 'Reached the limit and summarized completed work' });
    expect(local.requests.at(-1)?.tools).toBeUndefined();

    const controller = new AbortController(); controller.abort();
    const cancelledEngine = new AgentEngine({ config, local: new QueueProvider('local', []), cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions2')), approvals });
    await expect(cancelledEngine.run('cancel', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
