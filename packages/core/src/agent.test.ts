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
  readonly id = 'mock'; readonly capabilities = { streaming: true, toolCalling: true, usage: true };
  readonly requests: GenerationRequest[] = [];
  constructor(readonly kind: 'local' | 'cloud', private readonly queue: Array<GenerationResult | Error>) {}
  async generate(request: GenerationRequest): Promise<GenerationResult> { this.requests.push(request); const value = this.queue.shift(); if (!value) throw new Error('empty queue'); if (value instanceof Error) throw value; return value; }
}

describe('AgentEngine', () => {
  it('supports multiple local tool calls before completion', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agent-')); process.chdir(workspace);
    const local = new QueueProvider('local', [
      { content: '', toolCalls: [{ id: '1', name: 'write_file', arguments: '{"path":"a.txt","content":"ok"}' }] },
      { content: '', toolCalls: [{ id: '2', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      { content: 'Done', toolCalls: [] },
    ]);
    const cloud = new QueueProvider('cloud', []); const config = defaultConfig(); config.permissions.fileEdits = 'allow';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    const result = await engine.run('create a file');
    expect(result.result).toBe('Done'); expect(result.session.usage.localRequests).toBe(3); expect(result.session.toolSummaries).toHaveLength(2);
  });

  it('escalates once after the configured local failure limit', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-route-')); process.chdir(workspace);
    const config = defaultConfig(); config.routing.maxLocalAttempts = 2; config.routing.requireApprovalBeforeCloud = true;
    const local = new QueueProvider('local', [new Error('local unavailable'), new Error('still unavailable')]);
    const cloud = new QueueProvider('cloud', [{ content: 'Cloud done', toolCalls: [] }]);
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    const result = await engine.run('hard task');
    expect(result.result).toBe('Cloud done');
    expect(result.session.usage.cloudEscalations).toBe(1);
    expect(result.session.usage.localRequests).toBe(2);
    expect(result.session.usage.cloudRequests).toBe(1);
    expect(result.session.taskState.verifiedOutcomes.at(-1)).toContain('Cloud result');
  });

  it('redacts secrets from an escalated handoff', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-private-')); process.chdir(workspace);
    const config = defaultConfig(); config.routing.maxLocalAttempts = 1;
    const local = new QueueProvider('local', [new Error('API_TOKEN=do-not-send')]);
    const cloud = new QueueProvider('cloud', [{ content: 'done', toolCalls: [] }]);
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud, tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await engine.run('Use sk-proj-abcdefghijklmnopqrstuvwxyz carefully');
    const serialized = JSON.stringify(cloud.requests[0]?.handoff);
    expect(serialized).not.toContain('do-not-send');
    expect(serialized).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(serialized).toContain('REDACTED');
  });

  it('enforces iteration limits and pre-start cancellation', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-limit-')); process.chdir(workspace);
    const config = defaultConfig(); config.model.mode = 'local'; config.routing.maxToolIterations = 2;
    const toolCall = { content: '', toolCalls: [{ id: '1', name: 'read_file', arguments: '{"path":"missing"}' }] };
    const local = new QueueProvider('local', [toolCall, toolCall]);
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions')), approvals });
    await expect(engine.run('loop')).rejects.toThrow('stopped after 2 iterations');

    const controller = new AbortController(); controller.abort();
    const cancelledEngine = new AgentEngine({ config, local: new QueueProvider('local', []), cloud: new QueueProvider('cloud', []), tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask' }, approvals), sessions: new SessionStore(path.join(workspace, '.sessions2')), approvals });
    await expect(cancelledEngine.run('cancel', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
