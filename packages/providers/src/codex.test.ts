import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexCliProvider } from './codex.js';

async function fakeScript(source: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'liminal-codex-'));
  const file = path.join(directory, 'fake.mjs');
  await writeFile(file, source, 'utf8');
  return file;
}

describe('CodexCliProvider', () => {
  it('uses JSONL output and captures final text and reported usage', async () => {
    const script = await fakeScript(`
      let prompt = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => prompt += chunk);
      process.stdin.on('end', () => {
        if (!process.argv.includes('exec') || !prompt.includes('# Objective')) process.exit(2);
        console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'cloud result'}}));
        console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,output_tokens:7,total_tokens:18}}));
      });
    `);
    const provider = new CodexCliProvider({ executable: process.execPath, prefixArgs: [script], timeoutMs: 2_000 });
    const deltas: string[] = [];
    const result = await provider.generate({
      workspace: process.cwd(), messages: [],
      handoff: { objective: 'fix it', project: 'test', relevantFiles: [], completedWork: [], gitDiff: '', errors: [], verification: [], unresolvedProblem: 'bug' },
    }, (event) => { if (event.type === 'text-delta') deltas.push(event.delta); });
    expect(result.content).toBe('cloud result');
    expect(result.usage?.totalTokens).toBe(18);
    expect(deltas).toEqual(['cloud result']);
  });

  it('reports non-zero exits and supports cancellation', async () => {
    const failing = await fakeScript(`process.stderr.write('authentication required'); process.exit(7);`);
    const failedProvider = new CodexCliProvider({ executable: process.execPath, prefixArgs: [failing], timeoutMs: 2_000 });
    await expect(failedProvider.generate({ workspace: process.cwd(), messages: [] })).rejects.toThrow('authentication required');

    const waiting = await fakeScript(`process.stdin.resume(); setTimeout(() => {}, 10000);`);
    const waitingProvider = new CodexCliProvider({ executable: process.execPath, prefixArgs: [waiting], timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = waitingProvider.generate({ workspace: process.cwd(), messages: [], signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('stops a process at the configured timeout', async () => {
    const waiting = await fakeScript(`process.stdin.resume(); setTimeout(() => {}, 10000);`);
    const provider = new CodexCliProvider({ executable: process.execPath, prefixArgs: [waiting], timeoutMs: 20 });
    await expect(provider.generate({ workspace: process.cwd(), messages: [] })).rejects.toThrow('timed out');
  });
});
