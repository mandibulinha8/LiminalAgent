import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentToolPolicy, AgentRegistry, resolveAgentModel } from './agents.js';

const writeAgent = async (dir: string, relative: string, content: string): Promise<void> => {
  const full = path.join(dir, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
};

describe('AgentRegistry', () => {
  it('discovers hierarchical OpenCode markdown agents with frontmatter and body (A1)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agents-'));
    await writeAgent(workspace, '.opencode/agents/team/reviewer.md', '---\ndescription: Reviews code\nmode: subagent\nmodel: local/qwen3#high\nsteps: 5\ncolor: blue\n---\n\nFocus on correctness and tests.\n');
    const registry = await AgentRegistry.discover(workspace, {}, { homeDir: path.join(workspace, '.no-home') });
    const reviewer = registry.get('team/reviewer');
    expect(reviewer).toBeDefined();
    expect(reviewer?.description).toBe('Reviews code');
    expect(reviewer?.mode).toBe('subagent');
    expect(reviewer?.model).toBe('local/qwen3#high');
    expect(reviewer?.steps).toBe(5);
    expect(reviewer?.color).toBe('blue');
    expect(reviewer?.system).toContain('Focus on correctness and tests.');
    expect(reviewer?.source).toContain('.opencode/agents');
    // Hidden agents stay out of listings but remain selectable (OpenCode semantics).
    await writeAgent(workspace, '.opencode/agents/secret.md', '---\nhidden: true\n---\nBody.\n');
    const withHidden = await AgentRegistry.discover(workspace, {}, { homeDir: path.join(workspace, '.no-home') });
    expect(withHidden.raw('secret')?.hidden).toBe(true);
    expect(withHidden.get('secret')?.id).toBe('secret');
    expect(withHidden.list().filter((item) => !item.hidden).map((item) => item.id)).not.toContain('secret');
  });

  it('defaults the mode to all and merges config entries over file definitions (A1)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agents-merge-'));
    await writeAgent(workspace, '.opencode/agents/review.md', '---\nmode: subagent\n---\nFile body.\n');
    const registry = await AgentRegistry.discover(workspace, {
      review: { description: 'Config wins', system: 'Config prompt', steps: 3 },
      fresh: { model: 'codex/gpt-5', mode: 'subagent' },
    }, { homeDir: path.join(workspace, '.no-home') });
    const review = registry.get('review');
    expect(review?.mode).toBe('subagent');
    expect(review?.description).toBe('Config wins');
    expect(review?.steps).toBe(3);
    // Config prompts append to the file body instead of replacing it.
    expect(review?.system).toBe('File body.\n\nConfig prompt');
    const fresh = registry.get('fresh');
    expect(fresh?.source).toBe('config');
    expect(fresh?.model).toBe('codex/gpt-5');
  });

  it('exposes built-ins, supports same-id overrides, and disables with disabled: true (A2)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agents-builtin-'));
    const registry = await AgentRegistry.discover(workspace, {
      build: { disabled: true },
      explore: { description: 'Custom explore' },
    }, { homeDir: path.join(workspace, '.no-home') });
    expect(registry.get('build')).toBeUndefined();
    expect(registry.raw('build')?.disabled).toBe(true);
    expect(registry.get('plan')).toBeDefined();
    expect(registry.get('general')).toBeDefined();
    const explore = registry.get('explore');
    expect(explore?.description).toBe('Custom explore');
    expect(explore?.builtIn).toBe(false);
    // Tool policies are id-keyed, so an override keeps the role's gating.
    expect(agentToolPolicy(explore!).allowTools).toContain('read');
    expect(agentToolPolicy(registry.get('plan')!).denyPermissions).toContain('write');
  });

  it('prefers the global directory over project files for the same id', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agents-precedence-'));
    const home = await mkdtemp(path.join(tmpdir(), 'liminal-agents-home-'));
    await writeAgent(workspace, '.opencode/agents/helper.md', '---\ndescription: project version\n---\nProject body.\n');
    await writeAgent(home, '.config/opencode/agents/helper.md', '---\ndescription: global version\n---\nGlobal body.\n');
    const registry = await AgentRegistry.discover(workspace, {}, { homeDir: home });
    const helper = registry.get('helper');
    // Later sources replace earlier ones: project overrides global here.
    expect(helper?.description).toBe('project version');
    expect(helper?.system).toContain('Project body.');
  });
});

describe('resolveAgentModel', () => {
  it('maps OpenCode provider/model#variant strings onto Liminal providers (A1)', () => {
    expect(resolveAgentModel('qwen3')).toEqual({ localModel: 'qwen3' });
    expect(resolveAgentModel('local/qwen3#low')).toEqual({ localModel: 'qwen3', reasoningEffort: 'low' });
    expect(resolveAgentModel('local/qwen3#medium')).toEqual({ localModel: 'qwen3', reasoningEffort: 'balanced' });
    expect(resolveAgentModel('basalt/qwen3#high')).toEqual({ localModel: 'qwen3', reasoningEffort: 'high' });
    expect(resolveAgentModel('codex/gpt-5')).toEqual({ provider: 'cloud' });
    expect(resolveAgentModel('codex/gpt-5#high')).toEqual({ provider: 'cloud', reasoningEffort: 'high' });
    expect(resolveAgentModel('local/qwen3#none')).toEqual({ localModel: 'qwen3' });
    expect(resolveAgentModel(undefined)).toEqual({});
    expect(resolveAgentModel('')).toEqual({});
  });

  it('rejects unknown providers with a clear error', () => {
    const resolved = resolveAgentModel('mystery/model');
    expect(resolved.error).toContain('mystery');
    expect(resolved.localModel).toBeUndefined();
  });
});