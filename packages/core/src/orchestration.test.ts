import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { GenerationRequest, GenerationResult, ModelProvider, OrchestrationEvent } from '@liminal/shared';
import { AgentRegistry } from './agents.js';
import { MultiAgentOrchestrator } from './orchestration.js';
import { SessionStore } from './session.js';

const execFileAsync = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true })).stdout;

class QueueProvider implements ModelProvider {
  readonly id = 'mock'; readonly capabilities = { streaming: true, toolCalling: true, usage: true };
  readonly requests: GenerationRequest[] = [];
  constructor(readonly kind: 'local' | 'cloud', private readonly results: GenerationResult[]) {}
  async generate(request: GenerationRequest): Promise<GenerationResult> {
    this.requests.push(request);
    const result = this.results.shift(); if (!result) throw new Error('No mock result'); return result;
  }
}

/** Provider that dispatches on request content; used where several actors share one provider. */
class DispatchProvider implements ModelProvider {
  readonly id = 'mock'; readonly kind = 'local' as const; readonly capabilities = { streaming: true, toolCalling: true, usage: true };
  readonly requests: GenerationRequest[] = [];
  constructor(private readonly respond: (request: GenerationRequest) => GenerationResult) {}
  async generate(request: GenerationRequest): Promise<GenerationResult> {
    this.requests.push(request);
    return this.respond(request);
  }
}

describe('MultiAgentOrchestrator', () => {
  it('uses a Git worktree, overlays dirty state, integrates output, and removes the worktree', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-git-worktree-'));
    await git(workspace, ['init', '-q']); await git(workspace, ['config', 'user.name', 'Liminal Test']); await git(workspace, ['config', 'user.email', 'liminal@test.invalid']);
    await writeFile(path.join(workspace, 'input.txt'), 'committed', 'utf8'); await git(workspace, ['add', 'input.txt']); await git(workspace, ['commit', '-qm', 'initial']);
    await writeFile(path.join(workspace, 'input.txt'), 'dirty working state', 'utf8');
    const config = defaultConfig(); config.model.mode = 'local';
    const local = new QueueProvider('local', [
      { content: JSON.stringify({ contracts: [], tasks: [{ id: 'worker', title: 'Worktree component', objective: 'Read input and create output', provider: 'local', dependencies: [], ownedPaths: ['output.txt'], contractIds: [], steps: ['Read current input', 'Create output', 'Verify output'], acceptance: ['output exists'] }] }), toolCalls: [] },
      { content: '', toolCalls: [{ id: 'read', name: 'read', arguments: JSON.stringify({ path: 'input.txt' }) }] },
      { content: '', toolCalls: [{ id: 'write', name: 'write', arguments: JSON.stringify({ path: 'output.txt', content: 'from worktree' }) }] },
      { content: 'Worktree task complete.', toolCalls: [] },
      { content: 'Integration verified.', toolCalls: [] },
    ]);
    const events: OrchestrationEvent[] = [];
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions')); const parent = await sessions.create(workspace, 'local');
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions, onEvent: (event) => events.push(event) });
    await orchestrator.run('Create output from the current dirty input', workspace, parent);
    expect(JSON.stringify(local.requests[2]?.messages)).toContain('dirty working state');
    expect(await readFile(path.join(workspace, 'output.txt'), 'utf8')).toBe('from worktree');
    expect(events.some((event) => event.type === 'parallel-agent-updated' && event.agent.progress?.includes('Git worktree'))).toBe(true);
    const worktrees = await git(workspace, ['worktree', 'list', '--porcelain']);
    expect(worktrees.match(/^worktree /gm)).toHaveLength(1);
  });

  it('rejects a generic one-line implementation plan and asks for concrete ordered steps', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-plan-detail-repair-'));
    const config = defaultConfig();
    const local = new QueueProvider('local', [
      { content: JSON.stringify({ contracts: [], tasks: [{ id: 'all', title: 'Implement complete requested work', objective: 'Do everything', provider: 'local', dependencies: [], ownedPaths: ['**'], contractIds: [], acceptance: ['done'] }] }), toolCalls: [] },
      { content: JSON.stringify({ contracts: [], tasks: [{ id: 'store', title: 'Domain state and persistence', objective: 'Build the state and persistence boundary', provider: 'local', dependencies: [], ownedPaths: ['src/store/**'], contractIds: [], steps: ['Define the state contract', 'Implement persistence behavior', 'Test invalid and valid state transitions'], acceptance: ['state tests pass'] }] }), toolCalls: [] },
    ]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions });
    const plan = await orchestrator.prepare('Build a complete stateful application', workspace);
    expect(plan.tasks[0]).toMatchObject({ id: 'store', steps: expect.arrayContaining(['Define the state contract']) });
    expect(local.requests).toHaveLength(2);
    expect(local.requests[1]?.messages.at(-1)?.content).toContain('3-7 concrete ordered steps');
  });

  it('turns an interface-only dependency into a shared contract and parallel work', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-plan-contract-repair-'));
    const config = defaultConfig();
    const local = new QueueProvider('local', [{ content: JSON.stringify({ contracts: [], tasks: [
      { id: 'logic', title: 'Data model and persistence', objective: 'Implement the data layer', provider: 'local', dependencies: [], ownedPaths: ['src/store/**'], contractIds: [], steps: ['Inspect storage requirements', 'Implement the data model', 'Test CRUD behavior'], acceptance: ['CRUD works'] },
      { id: 'ui', title: 'Interface', objective: 'Implement the interface against the data layer', provider: 'local', dependencies: ['logic'], ownedPaths: ['src/ui/**'], contractIds: [], steps: ['Inspect the data contract', 'Implement interface states', 'Verify UI integration'], acceptance: ['UI consumes the store'] },
    ] }), toolCalls: [] }]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions });
    const plan = await orchestrator.prepare('Build a complete application', workspace);
    expect(plan.tasks).toHaveLength(2);
    expect(plan.contracts).toHaveLength(1);
    expect(plan.contracts[0]).toMatchObject({ ownerTaskId: 'logic', consumers: ['ui'] });
    expect(plan.tasks[1]?.contractIds).toContain(plan.contracts[0]?.id);
    expect(plan.tasks[1]?.dependencies).toEqual([]);
    expect(local.requests).toHaveLength(1);
  });

  it('asks Qwen to repair a plan that exceeds the worker limit', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-plan-repair-'));
    const config = defaultConfig();
    const task = (id: string, ownedPath: string) => ({ id, title: id, objective: id, provider: 'local', dependencies: [], ownedPaths: [ownedPath], contractIds: [], steps: ['Inspect inputs', 'Implement component', 'Verify component'], acceptance: ['done'] });
    const local = new QueueProvider('local', [
      { content: JSON.stringify({ contracts: [], tasks: [task('a', 'a/**'), task('b', 'b/**'), task('c', 'c/**')] }), toolCalls: [] },
      { content: JSON.stringify({ contracts: [], tasks: [task('a', 'a/**'), task('b', 'b/**')] }), toolCalls: [] },
    ]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions });
    const plan = await orchestrator.prepare('Build components', workspace);
    expect(plan.tasks).toHaveLength(2);
    expect(local.requests).toHaveLength(2);
    expect(local.requests[1]?.messages.at(-1)?.content).toContain('plan was rejected');
  });

  it('plans, isolates, validates ownership, integrates, and verifies a worker task', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-orchestration-'));
    const config = defaultConfig(); config.model.mode = 'local'; config.orchestration.maxSubagents = 2;
    const local = new QueueProvider('local', [
      { content: JSON.stringify({ contracts: [], tasks: [{ id: 'feature', title: 'Create feature file', objective: 'Create src/feature.txt', provider: 'local', dependencies: [], ownedPaths: ['src/feature.txt'], contractIds: [], steps: ['Inspect the target', 'Create the feature file', 'Verify its contents'], acceptance: ['File contains ready'] }] }), toolCalls: [] },
      { content: '', toolCalls: [{ id: 'write', name: 'write', arguments: JSON.stringify({ path: 'src/feature.txt', content: 'ready' }) }] },
      { content: 'Implemented the feature file.', toolCalls: [] },
      { content: 'Integration verified.', toolCalls: [] },
    ]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const parent = await sessions.create(workspace, 'local', 'Orchestration test');
    const events: OrchestrationEvent[] = [];
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions, detectedLocalSlots: 3, onEvent: (event) => events.push(event) });
    const result = await orchestrator.run('Build the feature and verify it', workspace, parent);
    expect(await readFile(path.join(workspace, 'src', 'feature.txt'), 'utf8')).toBe('ready');
    expect(result.reports[0]).toMatchObject({ taskId: 'feature', status: 'completed', changedFiles: ['src/feature.txt'] });
    expect(events.find((event) => event.type === 'orchestration-planned')).toMatchObject({ concurrency: 2 });
    expect(events.at(-1)?.type).toBe('orchestration-finished');
  });

  it('falls back to one safe worker after repeated overlapping ownership', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-overlap-'));
    const config = defaultConfig();
    const invalid = { content: JSON.stringify({ contracts: [], tasks: [
      { id: 'a', title: 'A', objective: 'A', provider: 'local', dependencies: [], ownedPaths: ['src/**'], contractIds: [], steps: ['Inspect A', 'Implement A', 'Verify A'], acceptance: ['done'] },
      { id: 'b', title: 'B', objective: 'B', provider: 'local', dependencies: [], ownedPaths: ['src/ui/**'], contractIds: [], steps: ['Inspect B', 'Implement B', 'Verify B'], acceptance: ['done'] },
    ] }), toolCalls: [] };
    const local = new QueueProvider('local', [invalid, invalid]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions });
    const plan = await orchestrator.prepare('Parallel work', workspace);
    expect(plan.tasks).toHaveLength(1);
    expect(plan.tasks[0]?.ownedPaths).toEqual(['**']);
    expect(local.requests).toHaveLength(2);
  });

  it('discards shell changes outside the assigned ownership', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-shell-isolation-'));
    const config = defaultConfig(); config.model.mode = 'local';
    const local = new QueueProvider('local', [
      { content: JSON.stringify({ contracts: [], tasks: [{ id: 'safe', title: 'Safe file', objective: 'Only edit safe.txt', provider: 'local', dependencies: [], ownedPaths: ['safe.txt'], contractIds: [], steps: ['Inspect safe file', 'Apply safe edit', 'Verify ownership'], acceptance: ['safe'] }] }), toolCalls: [] },
      { content: '', toolCalls: [{ id: 'shell', name: 'shell', arguments: JSON.stringify({ command: `node -e "require('fs').writeFileSync('other.txt','bad')"` }) }] },
      { content: 'Done', toolCalls: [] },
    ]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const parent = await sessions.create(workspace, 'local');
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions });
    await expect(orchestrator.run('Do isolated work', workspace, parent)).rejects.toThrow('modified unowned paths');
    await expect(readFile(path.join(workspace, 'other.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retries only the failed worker in a clean workspace when the user requests it', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-worker-retry-'));
    const config = defaultConfig(); config.model.mode = 'local';
    const local = new QueueProvider('local', [
      { content: JSON.stringify({ contracts: [], tasks: [{ id: 'safe', title: 'Safe component', objective: 'Create safe.txt', provider: 'local', dependencies: [], ownedPaths: ['safe.txt'], contractIds: [], steps: ['Inspect the target', 'Create the assigned file', 'Verify the result'], acceptance: ['safe file exists'] }] }), toolCalls: [] },
      { content: '', toolCalls: [{ id: 'bad', name: 'write', arguments: JSON.stringify({ path: 'other.txt', content: 'bad' }) }] },
      { content: 'Incorrect attempt', toolCalls: [] },
      { content: '', toolCalls: [{ id: 'good', name: 'write', arguments: JSON.stringify({ path: 'safe.txt', content: 'ready' }) }] },
      { content: 'Corrected attempt', toolCalls: [] },
      { content: 'Integration verified.', toolCalls: [] },
    ]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const parent = await sessions.create(workspace, 'local');
    const retryRequests: string[] = [];
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions, retryFailedTask: async (task) => { retryRequests.push(task.id); return true; } });
    const result = await orchestrator.run('Create the safe component', workspace, parent);
    expect(retryRequests).toEqual(['safe']);
    expect(await readFile(path.join(workspace, 'safe.txt'), 'utf8')).toBe('ready');
    await expect(readFile(path.join(workspace, 'other.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]).toMatchObject({ taskId: 'safe', status: 'completed' });
  });

  it('forwards a cross-owner change request to the responsible worker instead of failing', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-owner-handoff-'));
    const config = defaultConfig(); config.model.mode = 'local';
    const plan = { contracts: [{ id: 'a-to-b', description: 'A supplies requirements to B', ownerTaskId: 'a', consumers: ['b'], acceptance: ['B applies the requirement'] }], tasks: [
      { id: 'a', title: 'Requirements component', objective: 'Create a.txt and request the required b.txt value', provider: 'local', dependencies: [], ownedPaths: ['a.txt'], contractIds: [], steps: ['Inspect requirements', 'Create A output', 'Verify the handoff'], acceptance: ['A exists'] },
      { id: 'b', title: 'Owned output component', objective: 'Maintain b.txt', provider: 'local', dependencies: ['a'], dependencyDetails: [{ taskId: 'a', kind: 'artifact' as const, reason: 'B requires the concrete value requested by A during execution', requiredArtifact: 'The completed a.txt change request' }], ownedPaths: ['b.txt'], contractIds: ['a-to-b'], steps: ['Read the handoff', 'Apply the owned change', 'Verify B output'], acceptance: ['B contains requested value'] },
    ] };
    const local = new QueueProvider('local', [
      { content: JSON.stringify(plan), toolCalls: [] },
      { content: '', toolCalls: [
        { id: 'a', name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'ready' }) },
        { id: 'foreign', name: 'write', arguments: JSON.stringify({ path: 'b.txt', content: 'from-a' }) },
      ] },
      { content: 'A completed and requested B.', toolCalls: [] },
      { content: '', toolCalls: [{ id: 'b', name: 'write', arguments: JSON.stringify({ path: 'b.txt', content: 'from-a' }) }] },
      { content: 'B applied the owner request.', toolCalls: [] },
      { content: 'Integration verified.', toolCalls: [] },
    ]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const parent = await sessions.create(workspace, 'local');
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions });
    const result = await orchestrator.run('Build the two contracted outputs', workspace, parent);
    expect(await readFile(path.join(workspace, 'a.txt'), 'utf8')).toBe('ready');
    expect(await readFile(path.join(workspace, 'b.txt'), 'utf8')).toBe('from-a');
    expect(result.reports.find((report) => report.taskId === 'a')?.requests[0]).toMatchObject({ targetTaskId: 'b' });
    expect(JSON.stringify(local.requests[3]?.messages)).toContain('Requested content for b.txt');
  });

  it('extends ownership for an unassigned shared manifest without crossing another task boundary', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-shared-manifest-'));
    const config = defaultConfig(); config.model.mode = 'local';
    const local = new QueueProvider('local', [
      { content: JSON.stringify({ contracts: [], tasks: [{ id: 'logic', title: 'Logic and tests', objective: 'Implement source and test script', provider: 'local', dependencies: [], ownedPaths: ['src/**'], contractIds: [], steps: ['Inspect source structure', 'Implement logic and test script', 'Run tests'], acceptance: ['tests run'] }] }), toolCalls: [] },
      { content: '', toolCalls: [
        { id: 'source', name: 'write', arguments: JSON.stringify({ path: 'src/index.js', content: 'export const ready = true;' }) },
        { id: 'manifest', name: 'write', arguments: JSON.stringify({ path: 'package.json', content: '{"scripts":{"test":"node --test"}}' }) },
      ] },
      { content: 'Implemented logic and test configuration.', toolCalls: [] },
      { content: 'Integration verified.', toolCalls: [] },
    ]);
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const parent = await sessions.create(workspace, 'local');
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions });
    const result = await orchestrator.run('Implement logic and tests', workspace, parent);
    expect(await readFile(path.join(workspace, 'package.json'), 'utf8')).toContain('node --test');
    expect(result.plan.tasks[0]?.ownedPaths).toContain('package.json');
    expect(result.reports[0]?.requests[0]).toMatchObject({ proposedChange: expect.stringContaining('package.json') });
  });

  it('lets orchestrated workers delegate but caps them at maxSubagents (A5)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-orchestrated-cap-'));
    const config = defaultConfig(); config.model.mode = 'local';
    // orchestration.maxSubagents defaults to 2; workers inherit that cap for the subagent tool.
    let workerCalls = 0;
    const local = new DispatchProvider((request) => {
      const text = request.messages.map((item) => item.content).join('\n');
      if (text.includes('general subagent')) return { content: 'Child report: delegated work finished.', toolCalls: [] };
      if (text.includes('definitive flat coding-agent work plan')) return { content: JSON.stringify({ contracts: [], tasks: [{ id: 'worker', title: 'Capped delegation component', objective: 'Implement the bounded component with concrete ordered steps and verify it', provider: 'local', dependencies: [], ownedPaths: ['output.txt'], contractIds: [], steps: ['Inspect the workspace', 'Create the component output', 'Verify the output file'], acceptance: ['output.txt exists'] }] }), toolCalls: [] };
      if (text.includes('You are subagent worker in a flat orchestration')) {
        workerCalls++;
        if (workerCalls <= 3) return { content: '', toolCalls: [{ id: `w${workerCalls}`, name: 'subagent', arguments: JSON.stringify({ prompt: `Spawn child ${workerCalls}`, agent: 'general' }) }] };
        return { content: 'Worker done.', toolCalls: [] };
      }
      if (text.includes('Perform final integration')) return { content: 'Integration verified.', toolCalls: [] };
      throw new Error('Unexpected orchestration request');
    });
    const agents = await AgentRegistry.discover(workspace, {}, { homeDir: path.join(workspace, '.no-home') });
    const sessions = new SessionStore(path.join(workspace, '.liminal', 'sessions'));
    const parent = await sessions.create(workspace, 'local');
    const orchestrator = new MultiAgentOrchestrator({ config, local, cloud: new QueueProvider('cloud', []), approvals: { approve: async () => true }, parentSessions: sessions, agents });
    const result = await orchestrator.run('Create the capped component', workspace, parent);
    expect(result.reports[0]).toMatchObject({ taskId: 'worker', status: 'completed' });
    const workerRequests = local.requests.filter((request) => request.messages.some((item) => item.content.includes('You are subagent worker in a flat orchestration')));
    // The worker sees the delegation tool and exhausts the inherited cap on the third attempt.
    expect(workerRequests[0]?.tools?.map((tool) => tool.name)).toContain('subagent');
    expect(workerRequests).toHaveLength(4);
    expect(workerRequests[3]?.messages.some((item) => item.role === 'tool' && item.content.includes('Subagent limit for this run reached'))).toBe(true);
  });
});
