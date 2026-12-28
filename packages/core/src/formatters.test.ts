import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { AgentEvent, GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { formatFile, globMatches, matchFormatter } from './formatters.js';
import { AgentEngine } from './agent.js';
import { SessionStore } from './session.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

// A formatter script that uppercases the target file, plus one that fails.
const FORMATTER_SCRIPT = `import { readFile, writeFile } from 'node:fs/promises';\nconst file = process.argv[2];\nconst content = await readFile(file, 'utf8');\nawait writeFile(file, content.toUpperCase(), 'utf8');\n`;
const FAIL_SCRIPT = `process.exit(1);\n`;

const writeScripts = async (workspace: string): Promise<void> => {
  await writeFile(path.join(workspace, 'format.mjs'), FORMATTER_SCRIPT, 'utf8');
  await writeFile(path.join(workspace, 'fail.mjs'), FAIL_SCRIPT, 'utf8');
};

describe('glob matching', () => {
  it('matches ** across directories and * within a segment', () => {
    expect(globMatches('**/*.ts', 'src/deep/file.ts')).toBe(true);
    expect(globMatches('**/*.ts', 'file.ts')).toBe(true);
    expect(globMatches('*.ts', 'src/deep/file.ts')).toBe(false);
    expect(globMatches('src/**', 'src/a/b.ts')).toBe(true);
    expect(globMatches('src/**', 'lib/a.ts')).toBe(false);
    expect(globMatches('*.json', 'package.json')).toBe(true);
    expect(globMatches('?.ts', 'a.ts')).toBe(true);
    expect(globMatches('?.ts', 'ab.ts')).toBe(false);
  });

  it('matchFormatter returns the first matching command', () => {
    const formatters = { '**/*.ts': 'prettier --write', '**/*.json': 'prettier --write' };
    expect(matchFormatter('src/app.ts', formatters)).toEqual({ glob: '**/*.ts', command: 'prettier --write' });
    expect(matchFormatter('readme.md', formatters)).toBeUndefined();
  });
});

describe('formatFile', () => {
  it('runs the matched formatter and modifies the file (T6)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-fmt-'));
    await writeScripts(workspace);
    await writeFile(path.join(workspace, 'note.txt'), 'hello world', 'utf8');
    const result = await formatFile(workspace, 'note.txt', { '**/*.txt': 'node format.mjs' });
    expect(result.ran).toBe(true);
    expect(result.ok).toBe(true);
    expect(await readFile(path.join(workspace, 'note.txt'), 'utf8')).toBe('HELLO WORLD');
  });

  it('returns ran:false when no formatter matches', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-fmt-none-'));
    const result = await formatFile(workspace, 'note.txt', { '**/*.ts': 'node format.mjs' });
    expect(result.ran).toBe(false);
    expect(result.ok).toBe(false);
  });

  it('captures a failing formatter as a warning without throwing', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-fmt-fail-'));
    await writeScripts(workspace);
    await writeFile(path.join(workspace, 'note.txt'), 'hello', 'utf8');
    const result = await formatFile(workspace, 'note.txt', { '**/*.txt': 'node fail.mjs' });
    expect(result.ran).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    // The file is untouched by a failing formatter.
    expect(await readFile(path.join(workspace, 'note.txt'), 'utf8')).toBe('hello');
  });
});

describe('engine formats after write/edit', () => {
  class QueueProvider implements ModelProvider {
    readonly id = 'mock';
    readonly kind = 'local' as const;
    readonly capabilities = { streaming: true, toolCalling: true, usage: true };
    readonly requests: GenerationRequest[] = [];
    constructor(private readonly results: GenerationResult[]) {}
    async generate(request: GenerationRequest): Promise<GenerationResult> { this.requests.push(request); const value = this.results.shift(); if (!value) throw new Error('empty queue'); return value; }
  }
  const levels = { read: 'allow' as const, write: 'allow' as const, shell: 'allow' as const, git: 'allow' as const, cloud: 'ask' as const, mcp: 'allow' as const, plugin: 'allow' as const, web: 'allow' as const };
  const approvals = { approve: async () => true };

  it('formats a written file and emits a formatted event (T6)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-fmt-engine-'));
    await writeScripts(workspace);
    const config = defaultConfig();
    config.model.mode = 'local';
    config.formatters = { '**/*.txt': 'node format.mjs' };
    const local = new QueueProvider([
      { content: '', toolCalls: [{ id: '1', name: 'write', arguments: JSON.stringify({ path: 'note.txt', content: 'hello world' }) }] },
      { content: 'Done.', toolCalls: [] },
    ]);
    const events: AgentEvent[] = [];
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), levels, approvals), sessions: new SessionStore(path.join(workspace, '.liminal', 'sessions')), approvals, onEvent: (event) => events.push(event) });
    const result = await engine.run('write a note', { workspace });
    expect(result.result).toBe('Done.');
    // The formatter ran on the written file.
    expect(await readFile(path.join(workspace, 'note.txt'), 'utf8')).toBe('HELLO WORLD');
    const formatted = events.find((event): event is Extract<AgentEvent, { type: 'formatted' }> => event.type === 'formatted');
    expect(formatted?.path).toBe('note.txt');
    expect(formatted?.ok).toBe(true);
  });

  it('does not break the run when the formatter is missing/fails', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-fmt-missing-'));
    const config = defaultConfig();
    config.model.mode = 'local';
    // A formatter command that does not exist.
    config.formatters = { '**/*.txt': 'definitely-not-a-real-formatter-xyz' };
    const local = new QueueProvider([
      { content: '', toolCalls: [{ id: '1', name: 'write', arguments: JSON.stringify({ path: 'note.txt', content: 'hello' }) }] },
      { content: 'Done.', toolCalls: [] },
    ]);
    const engine = new AgentEngine({ config, local, cloud: new QueueProvider([]), tools: new ToolRegistry(createDefaultTools(), levels, approvals), sessions: new SessionStore(path.join(workspace, '.liminal', 'sessions')), approvals });
    const result = await engine.run('write a note', { workspace });
    // The run completes normally despite the formatter failure.
    expect(result.result).toBe('Done.');
    expect(await readFile(path.join(workspace, 'note.txt'), 'utf8')).toBe('hello');
  });
});