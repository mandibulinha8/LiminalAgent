import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { CommandRegistry, expandCommandTemplate, mapCommandModel, renderCommand, tokenizeCommandArguments } from './commands.js';
import { createDefaultTools } from './tools.js';
import { SessionStore } from './session.js';
import { ToolRegistry } from './tools.js';

const isolatedHome = async (): Promise<string> => mkdtemp(path.join(tmpdir(), 'liminal-commands-home-'));
const writeCommand = async (file: string, content: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
};

describe('command discovery', () => {
  it('finds global, project, legacy, and nested commands with precedence', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-commands-'));
    const home = await isolatedHome();
    await writeCommand(path.join(home, '.config', 'opencode', 'commands', 'review.md'), 'Global review $ARGUMENTS');
    await writeCommand(path.join(workspace, '.opencode', 'commands', 'review.md'), 'Project review $ARGUMENTS');
    await writeCommand(path.join(workspace, '.opencode', 'commands', 'team', 'deploy.md'), 'Team deploy $ARGUMENTS');
    await writeCommand(path.join(workspace, '.opencode', 'command', 'legacy.md'), 'Legacy command');
    const registry = await CommandRegistry.discover(workspace, {}, { homeDir: home });
    expect(registry.get('review')?.template).toBe('Project review $ARGUMENTS');
    expect(registry.get('team/deploy')?.template).toBe('Team deploy $ARGUMENTS');
    expect(registry.get('legacy')?.template).toBe('Legacy command');
    expect(registry.list().map((command) => command.name)).toEqual(['legacy', 'review', 'team/deploy']);
  });

  it('parses frontmatter fields and the subtask alias', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-commands-'));
    const home = await isolatedHome();
    await writeCommand(path.join(workspace, '.opencode', 'commands', 'audit.md'), `---
description: Audit changes
agent: general
model: codex/gpt-6#high
subagent: false
subtask: true
---

Audit $ARGUMENTS.`);
    await writeCommand(path.join(workspace, '.opencode', 'commands', 'plain.md'), 'Just a body');
    const registry = await CommandRegistry.discover(workspace, {}, { homeDir: home });
    const audit = registry.get('audit');
    expect(audit).toMatchObject({ description: 'Audit changes', agent: 'general', model: 'codex/gpt-6#high', subagent: false });
    expect(registry.get('plain')?.template).toBe('Just a body');
    expect(registry.get('plain')?.description).toBeUndefined();
  });

  it('lets config commands win over files', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-commands-'));
    const home = await isolatedHome();
    await writeCommand(path.join(workspace, '.opencode', 'commands', 'review.md'), 'File review');
    const registry = await CommandRegistry.discover(workspace, { review: { template: 'Config review', description: 'From config' } }, { homeDir: home });
    expect(registry.get('review')).toMatchObject({ template: 'Config review', description: 'From config', source: 'config' });
  });

  it('picks up file edits on the next discovery (hot reload)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-commands-'));
    const home = await isolatedHome();
    const file = path.join(workspace, '.opencode', 'commands', 'review.md');
    await writeCommand(file, 'Old version');
    const first = await CommandRegistry.discover(workspace, {}, { homeDir: home });
    expect(first.get('review')?.template).toBe('Old version');
    await writeCommand(file, 'New version');
    const second = await CommandRegistry.discover(workspace, {}, { homeDir: home });
    expect(second.get('review')?.template).toBe('New version');
  });
});

describe('command argument expansion', () => {
  it('tokenizes quoted arguments', () => {
    expect(tokenizeCommandArguments('src/auth.ts "error handling" simple')).toEqual(['src/auth.ts', 'error handling', 'simple']);
    expect(tokenizeCommandArguments('"" empty')).toEqual(['', 'empty']);
    expect(tokenizeCommandArguments("  multiple   spaces ")).toEqual(['multiple', 'spaces']);
  });

  it('expands $ARGUMENTS exactly as entered', () => {
    expect(expandCommandTemplate('Review $ARGUMENTS for bugs.', '  src/a.ts   "x y"  ')).toBe('Review   src/a.ts   "x y"   for bugs.');
  });

  it('expands positional arguments with quote grouping', () => {
    expect(expandCommandTemplate('Check $1. Focus on $2.', 'src/auth.ts "error handling"')).toBe('Check src/auth.ts. Focus on error handling.');
  });

  it('makes the highest position consume everything after it', () => {
    expect(expandCommandTemplate('A $1 B $2 C $3', 'one two three four five')).toBe('A one B two C three four five');
  });

  it('replaces missing positions with empty strings', () => {
    expect(expandCommandTemplate('X $1 Y $2', 'only')).toBe('X only Y ');
  });

  it('appends arguments after a blank line when no placeholders exist', () => {
    expect(expandCommandTemplate('Explain this code clearly.', 'src/cache.ts')).toBe('Explain this code clearly.\n\nsrc/cache.ts');
    expect(expandCommandTemplate('Explain this code clearly.', '   ')).toBe('Explain this code clearly.');
  });
});

describe('command shell blocks', () => {
  it('expands placeholders inside blocks and inserts output sequentially', async () => {
    const executed: string[] = [];
    const executor = async (command: string): Promise<string> => { executed.push(command); return `output(${command})`; };
    const rendered = await renderCommand('Diff:\n!`git diff --stat` and !`git log --oneline -$1`\nSummarize $1.', '5', executor);
    expect(executed).toEqual(['git diff --stat', 'git log --oneline -5']);
    expect(rendered).toBe('Diff:\noutput(git diff --stat) and output(git log --oneline -5)\nSummarize 5.');
  });

  it('marks empty shell output explicitly', async () => {
    const rendered = await renderCommand('Result: !`true`', '', async () => '');
    expect(rendered).toBe('Result: (no output)');
  });

  it('routes shell blocks through the shell tool: benign output is inserted, destructive commands are denied by policy', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-commands-shell-'));
    const tools = new ToolRegistry(createDefaultTools(100_000), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, { approve: async () => true });
    const rendered = await renderCommand('Output: !`echo hola`\nDanger: !`rm -rf /`', '', async (command) => {
      const result = await tools.execute('shell', { command }, { workspace });
      return result.ok ? result.output : `(command failed: ${result.output})`;
    });
    expect(rendered).toContain('Output: hola');
    expect(rendered).toContain('Destructive shell command denied by policy');
  });
});

describe('command model mapping', () => {
  it('maps OpenCode-style models onto Liminal providers', () => {
    expect(mapCommandModel(undefined)).toEqual({});
    expect(mapCommandModel('')).toEqual({});
    expect(mapCommandModel('codex/gpt-6')).toEqual({ override: { provider: 'cloud' } });
    expect(mapCommandModel('basalt/qwen4-35b-a3b#high')).toEqual({ override: { localModel: 'qwen4-35b-a3b' } });
    expect(mapCommandModel('qwen4-35b-a3b')).toEqual({ override: { localModel: 'qwen4-35b-a3b' } });
    expect(mapCommandModel('codex/')).toHaveProperty('error');
    expect(mapCommandModel('anthropic/claude-sonnet')).toHaveProperty('error');
  });
});

describe('agent command overrides', () => {
  const buildEngine = (local: ModelProvider, workspace: string) => {
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    return new AgentEngine({
      config, local,
      cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async () => ({ content: 'cloud done', toolCalls: [] }) } as ModelProvider,
      tools: new ToolRegistry([], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals,
    });
  };

  it('passes the local model override to the provider request', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-commands-agent-'));
    const requests: GenerationRequest[] = [];
    const local: ModelProvider = {
      id: 'mock', kind: 'local', capabilities: { streaming: true, toolCalling: true, usage: true },
      generate: async (request: GenerationRequest): Promise<GenerationResult> => { requests.push(request); return { content: 'Done', toolCalls: [] }; },
    };
    const engine = buildEngine(local, workspace);
    await engine.run('test override', { workspace, localModel: 'qwen4-35b-a3b' });
    expect(requests[0]?.model).toBe('qwen4-35b-a3b');
  });

  it('forces the provider for a command without changing the routing mode', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-commands-agent-'));
    const config = defaultConfig(); config.model.mode = 'auto';
    const approvals = { approve: async () => true };
    const localRequests: GenerationRequest[] = [];
    const local: ModelProvider = {
      id: 'mock', kind: 'local', capabilities: { streaming: true, toolCalling: true, usage: true },
      generate: async (request: GenerationRequest): Promise<GenerationResult> => { localRequests.push(request); return { content: 'local done', toolCalls: [] }; },
    };
    let cloudCalls = 0;
    const engine = new AgentEngine({
      config, local,
      cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async (): Promise<GenerationResult> => { cloudCalls++; return { content: 'cloud done', toolCalls: [] }; } } as ModelProvider,
      tools: new ToolRegistry([], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals,
    });
    const result = await engine.run('review this', { workspace, provider: 'cloud', reason: 'custom command /review' });
    expect(result.result).toBe('cloud done');
    expect(cloudCalls).toBe(1);
    expect(localRequests).toHaveLength(0);
  });
});