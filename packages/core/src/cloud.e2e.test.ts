import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import { CodexCliProvider } from '@liminal/providers';
import type { GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { SessionStore } from './session.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

const exec = promisify(execFile);
class UnusedLocalProvider implements ModelProvider {
  readonly id = 'unused'; readonly kind = 'local' as const;
  readonly capabilities = { streaming: true, toolCalling: true, usage: false };
  async generate(request: GenerationRequest): Promise<GenerationResult> { void request; throw new Error('local provider must not be called in cloud mode'); }
}

describe('cloud Git end-to-end', () => {
  it('runs a fake Codex executable in the workspace and inspects its Git changes', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-cloud-git-'));
    await writeFile(path.join(workspace, 'tracked.txt'), 'before\n', 'utf8');
    await exec('git', ['init'], { cwd: workspace });
    await exec('git', ['config', 'user.email', 'liminal@example.invalid'], { cwd: workspace });
    await exec('git', ['config', 'user.name', 'Liminal Test'], { cwd: workspace });
    await exec('git', ['add', 'tracked.txt'], { cwd: workspace });
    await exec('git', ['commit', '-m', 'initial'], { cwd: workspace });

    const script = path.join(workspace, 'fake-codex.mjs');
    await writeFile(script, `
      import { writeFile } from 'node:fs/promises';
      let prompt = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => prompt += chunk);
      process.stdin.on('end', async () => {
        if (!prompt.includes('# Objective')) process.exit(3);
        await writeFile('tracked.txt', 'after\\n', 'utf8');
        console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Updated tracked.txt'}}));
      });
    `, 'utf8');

    const config = defaultConfig();
    config.model.mode = 'cloud'; config.permissions.cloud = 'allow'; config.routing.requireApprovalBeforeCloud = false;
    const approvals = { approve: async () => true };
    const tools = new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals);
    const engine = new AgentEngine({
      config,
      local: new UnusedLocalProvider(),
      cloud: new CodexCliProvider({ executable: process.execPath, prefixArgs: [script], timeoutMs: 2_000 }),
      tools,
      sessions: new SessionStore(path.join(workspace, '.sessions')),
      approvals,
    });
    const session = await new SessionStore(path.join(workspace, '.sessions')).create(workspace, 'cloud');
    const result = await engine.run('Update the tracked file', { session });
    expect(result.result).toBe('Updated tracked.txt');
    expect(await readFile(path.join(workspace, 'tracked.txt'), 'utf8')).toBe('after\n');
    expect(result.session.taskState.verifiedOutcomes.at(-1)).toContain('M tracked.txt');
    expect(result.session.usage.cloudRequests).toBe(1);
    expect(result.session.usage.localRequests).toBe(0);
  });
});
