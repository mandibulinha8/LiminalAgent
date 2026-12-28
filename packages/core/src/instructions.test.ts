import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { buildContext } from './context.js';
import { globToRegExp, InstructionsLoader } from './instructions.js';
import { SessionStore } from './session.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

const isolatedLoader = (workspace: string): InstructionsLoader => new InstructionsLoader({ globalPaths: [path.join(workspace, 'missing-global.md')] });

describe('InstructionsLoader', () => {
  it('loads the project AGENTS.md', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), '# Project\n\nRun pnpm test after changes.', 'utf8');
    const loaded = await isolatedLoader(workspace).load(workspace);
    expect(loaded.sources).toHaveLength(1);
    expect(loaded.sources[0]).toMatchObject({ kind: 'project' });
    expect(loaded.combined).toContain('Run pnpm test after changes.');
  });

  it('prefers AGENTS.md over CLAUDE.md and falls back to CLAUDE.md', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), 'AGENTS WINS', 'utf8');
    await writeFile(path.join(workspace, 'CLAUDE.md'), 'CLAUDE FALLBACK', 'utf8');
    const loader = isolatedLoader(workspace);
    expect((await loader.load(workspace)).combined).toContain('AGENTS WINS');
    await writeFile(path.join(workspace, 'AGENTS.md'), '', 'utf8');
    expect((await loader.load(workspace)).combined).toContain('CLAUDE FALLBACK');
  });

  it('includes the global file before project instructions', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    const globalFile = path.join(workspace, 'global.md');
    await writeFile(globalFile, 'GLOBAL RULES', 'utf8');
    await writeFile(path.join(workspace, 'AGENTS.md'), 'PROJECT RULES', 'utf8');
    const loaded = await new InstructionsLoader({ globalPaths: [globalFile] }).load(workspace);
    expect(loaded.sources.map((source) => source.kind)).toEqual(['global', 'project']);
    expect(loaded.combined.indexOf('GLOBAL RULES')).toBeLessThan(loaded.combined.indexOf('PROJECT RULES'));
  });

  it('skips project instructions when disabled by environment', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), 'SHOULD NOT LOAD', 'utf8');
    const previous = process.env['LIMINAL_DISABLE_PROJECT_CONFIG'];
    process.env['LIMINAL_DISABLE_PROJECT_CONFIG'] = '1';
    try {
      const loaded = await isolatedLoader(workspace).load(workspace);
      expect(loaded.combined).toBe('');
    } finally {
      if (previous === undefined) delete process.env['LIMINAL_DISABLE_PROJECT_CONFIG'];
      else process.env['LIMINAL_DISABLE_PROJECT_CONFIG'] = previous;
    }
  });

  it('resolves configured relative paths, globs, and absolute entries in order', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    await mkdir(path.join(workspace, 'docs', 'sub'), { recursive: true });
    await writeFile(path.join(workspace, 'CONTRIBUTING.md'), 'CONTRIB TEXT', 'utf8');
    await writeFile(path.join(workspace, 'docs', 'a.md'), 'DOC A', 'utf8');
    await writeFile(path.join(workspace, 'docs', 'b.md'), 'DOC B', 'utf8');
    await writeFile(path.join(workspace, 'docs', 'sub', 'c.md'), 'DOC C', 'utf8');
    const loaded = await isolatedLoader(workspace).load(workspace, [
      'CONTRIBUTING.md',
      'docs/*.md',
      path.join(workspace, 'docs', 'sub', 'c.md'),
      'missing.md',
    ]);
    expect(loaded.sources.map((source) => path.basename(source.path))).toEqual(['CONTRIBUTING.md', 'a.md', 'b.md', 'c.md']);
    expect(loaded.combined).toContain('CONTRIB TEXT');
    expect(loaded.combined).toContain('DOC C');
  });

  it('matches glob segments correctly', async () => {
    expect(globToRegExp('docs/*.md').test('docs/a.md')).toBe(true);
    expect(globToRegExp('docs/*.md').test('docs/sub/a.md')).toBe(false);
    expect(globToRegExp('**/*.md').test('docs/sub/a.md')).toBe(true);
    expect(globToRegExp('*.md').test('docs/a.md')).toBe(false);
    expect(globToRegExp('?.md').test('a.md')).toBe(true);
    expect(globToRegExp('?.md').test('ab.md')).toBe(false);
  });

  it('fetches configured URLs and keeps the last content when a fetch fails', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    let fail = false;
    const fetch = (async () => {
      if (fail) throw new TypeError('fetch failed');
      return new Response('URL INSTRUCTIONS', { status: 200 });
    }) as typeof globalThis.fetch;
    const loader = new InstructionsLoader({ globalPaths: [], fetch });
    const first = await loader.load(workspace, ['https://example.com/rules.md']);
    expect(first.combined).toContain('URL INSTRUCTIONS');
    fail = true;
    const second = await loader.load(workspace, ['https://example.com/rules.md']);
    expect(second.combined).toContain('URL INSTRUCTIONS');
  });

  it('deduplicates sources listed twice', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), 'ONLY ONCE', 'utf8');
    const loaded = await isolatedLoader(workspace).load(workspace, ['AGENTS.md']);
    expect(loaded.sources).toHaveLength(1);
  });
});

describe('I6 dynamic discovery', () => {
  const nestedWorkspace = async (): Promise<string> => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-nested-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), 'ROOT RULES', 'utf8');
    await mkdir(path.join(workspace, 'packages', 'web', 'src'), { recursive: true });
    await writeFile(path.join(workspace, 'packages', 'web', 'AGENTS.md'), 'WEB PACKAGE RULES', 'utf8');
    await writeFile(path.join(workspace, 'packages', 'web', 'src', 'AGENTS.md'), 'SRC RULES', 'utf8');
    await writeFile(path.join(workspace, 'packages', 'web', 'src', 'x.ts'), 'export const x = 1;', 'utf8');
    return workspace;
  };

  it('loads nested AGENTS.md between the workspace and a file target', async () => {
    const workspace = await nestedWorkspace();
    const loaded = await isolatedLoader(workspace).load(workspace, [], ['packages/web/src/x.ts']);
    expect(loaded.sources.map((source) => source.path)).toEqual([
      path.join(workspace, 'AGENTS.md'),
      path.join(workspace, 'packages', 'web', 'AGENTS.md'),
      path.join(workspace, 'packages', 'web', 'src', 'AGENTS.md'),
    ]);
    expect(loaded.combined).toContain('WEB PACKAGE RULES');
    expect(loaded.combined).toContain('SRC RULES');
  });

  it('directory targets use the directory itself, and repeated targets deduplicate', async () => {
    const workspace = await nestedWorkspace();
    const loaded = await isolatedLoader(workspace).load(workspace, [], ['packages/web', 'packages/web/src/x.ts']);
    expect(loaded.sources.map((source) => source.path)).toEqual([
      path.join(workspace, 'AGENTS.md'),
      path.join(workspace, 'packages', 'web', 'AGENTS.md'),
      path.join(workspace, 'packages', 'web', 'src', 'AGENTS.md'),
    ]);
  });

  it('falls back to CLAUDE.md per nested directory', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-claude-'));
    await mkdir(path.join(workspace, 'pkg'), { recursive: true });
    await writeFile(path.join(workspace, 'pkg', 'CLAUDE.md'), 'CLAUDE NESTED RULES', 'utf8');
    const loaded = await isolatedLoader(workspace).load(workspace, [], ['pkg/deep/file.ts']);
    expect(loaded.sources.map((source) => source.path)).toEqual([path.join(workspace, 'pkg', 'CLAUDE.md')]);
    expect(loaded.combined).toContain('CLAUDE NESTED RULES');
  });

  it('skips targets outside the workspace and respects the disable flag', async () => {
    const workspace = await nestedWorkspace();
    const loader = isolatedLoader(workspace);
    const outside = await loader.load(workspace, [], ['..']);
    expect(outside.sources.map((source) => source.path)).toEqual([path.join(workspace, 'AGENTS.md')]);

    const previous = process.env['LIMINAL_DISABLE_PROJECT_CONFIG'];
    process.env['LIMINAL_DISABLE_PROJECT_CONFIG'] = '1';
    try {
      const disabled = await loader.load(workspace, [], ['packages/web/src/x.ts']);
      expect(disabled.sources).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env['LIMINAL_DISABLE_PROJECT_CONFIG'];
      else process.env['LIMINAL_DISABLE_PROJECT_CONFIG'] = previous;
    }
  });
});

describe('instructions in the agent context', () => {
  it('includes instructions in the system message and ignores empty ones', () => {
    const session = {
      schemaVersion: 1 as const, id: 's', workspace: '/tmp', title: 't', createdAt: '', updatedAt: '', mode: 'local' as const,
      messages: [], routing: [], toolSummaries: [], taskState: { facts: [], unresolvedErrors: [], verifiedOutcomes: [] },
      usage: { localRequests: 0, cloudRequests: 0, cloudEscalations: 0, localDurationMs: 0, cloudDurationMs: 0, localTokens: {}, cloudTokens: {}, escalationReasons: [], completed: false },
    };
    const withInstructions = buildContext(session, 10_000, 'balanced', 'PROJECT INSTRUCTIONS');
    expect(withInstructions[0]?.content).toContain('PROJECT INSTRUCTIONS');
    const without = buildContext(session, 10_000, 'balanced', '   ');
    expect(without[0]?.content).not.toContain('PROJECT INSTRUCTIONS');
  });

  it('keeps instructions in the system prompt after compaction summarises older history', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-instructions-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), 'DURABLE PROJECT RULE', 'utf8');
    const session = {
      schemaVersion: 1 as const, id: 's', workspace, title: 't', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), mode: 'local' as const,
      messages: Array.from({ length: 20 }, (_, index) => ({ id: `m${index}`, role: index % 2 === 0 ? 'user' as const : 'assistant' as const, content: `exchange ${index} with a reasonably long body to accumulate characters ${'x'.repeat(200)}`, createdAt: new Date().toISOString() })),
      routing: [], toolSummaries: [], taskState: { facts: [], unresolvedErrors: [], verifiedOutcomes: [], contextSummary: 'COMPACTED SUMMARY', summaryCursor: 16 },
      usage: { localRequests: 0, cloudRequests: 0, cloudEscalations: 0, localDurationMs: 0, cloudDurationMs: 0, localTokens: {}, cloudTokens: {}, escalationReasons: [], completed: false },
    };
    const context = buildContext(session, 4_000, 'balanced', 'DURABLE PROJECT RULE');
    expect(context[0]?.content).toContain('DURABLE PROJECT RULE');
    expect(context[0]?.content).toContain('COMPACTED SUMMARY');
  });
});

describe('agent instructions integration', () => {
  it('loads AGENTS.md into the run and applies mid-session edits to the next request', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agent-instructions-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), 'ORIGINAL INSTRUCTIONS', 'utf8');
    const events: Array<{ type: string; sources?: string[] }> = [];
    let mutated = false;
    class MutatingProvider implements ModelProvider {
      readonly id = 'mock';
      readonly kind = 'local' as const;
      readonly capabilities = { streaming: true, toolCalling: true, usage: true };
      readonly requests: GenerationRequest[] = [];
      async generate(request: GenerationRequest): Promise<GenerationResult> {
        this.requests.push(request);
        if (this.requests.length === 1) {
          await writeFile(path.join(workspace, 'AGENTS.md'), 'UPDATED INSTRUCTIONS', 'utf8');
          mutated = true;
          return { content: '', toolCalls: [{ id: '1', name: 'read', arguments: '{"path":"AGENTS.md"}' }] };
        }
        return { content: 'Done', toolCalls: [] };
      }
    }
    const local = new MutatingProvider();
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({
      config, local, cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async () => ({ content: '', toolCalls: [] }) } as ModelProvider,
      tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals,
      instructions: isolatedLoader(workspace),
      onEvent: (event) => { events.push(event as { type: string; sources?: string[] }); },
    });
    const result = await engine.run('read the instructions file', { workspace });
    expect(mutated).toBe(true);
    expect(result.result).toBe('Done');
    expect(local.requests[0]?.messages[0]?.content).toContain('ORIGINAL INSTRUCTIONS');
    expect(local.requests[1]?.messages[0]?.content).toContain('UPDATED INSTRUCTIONS');
    expect(events.some((event) => event.type === 'instructions-updated')).toBe(true);
  });

  it('loads nested AGENTS.md after a tool explores a subdirectory (I6)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agent-nested-'));
    await writeFile(path.join(workspace, 'AGENTS.md'), 'ROOT RULES', 'utf8');
    await mkdir(path.join(workspace, 'packages', 'web', 'src'), { recursive: true });
    await writeFile(path.join(workspace, 'packages', 'web', 'AGENTS.md'), 'WEB PACKAGE RULES', 'utf8');
    await writeFile(path.join(workspace, 'packages', 'web', 'src', 'x.ts'), 'export const x = 1;', 'utf8');
    class ExploreProvider implements ModelProvider {
      readonly id = 'mock';
      readonly kind = 'local' as const;
      readonly capabilities = { streaming: true, toolCalling: true, usage: true };
      readonly requests: GenerationRequest[] = [];
      async generate(request: GenerationRequest): Promise<GenerationResult> {
        this.requests.push(request);
        if (this.requests.length === 1) return { content: '', toolCalls: [{ id: '1', name: 'read', arguments: '{"path":"packages/web/src/x.ts"}' }] };
        return { content: 'Done', toolCalls: [] };
      }
    }
    const local = new ExploreProvider();
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({
      config, local, cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async () => ({ content: '', toolCalls: [] }) } as ModelProvider,
      tools: new ToolRegistry(createDefaultTools(), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals,
      instructions: isolatedLoader(workspace),
    });
    const result = await engine.run('read the file', { workspace });
    expect(result.result).toBe('Done');
    const firstSystem = local.requests[0]?.messages[0]?.content ?? '';
    expect(firstSystem).toContain('ROOT RULES');
    expect(firstSystem).not.toContain('WEB PACKAGE RULES');
    const secondSystem = local.requests[1]?.messages[0]?.content ?? '';
    expect(secondSystem).toContain('ROOT RULES');
    expect(secondSystem).toContain('WEB PACKAGE RULES');
    expect(secondSystem.split('WEB PACKAGE RULES')).toHaveLength(2);
  });
});