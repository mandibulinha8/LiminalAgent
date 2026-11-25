import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openCodeSessionId, parseOpenCodeTelemetry, statistic, testCounts, traceMetrics } from './index.js';

describe('benchmark metrics', () => {
  it('calculates population statistics', () => {
    expect(statistic([1, 2, 3])).toEqual({ count: 3, mean: 2, median: 2, standardDeviation: 0.816, minimum: 1, maximum: 3 });
  });

  it('parses Node test pass and fail counts', () => {
    const counts = testCounts('ℹ tests 4\nℹ pass 3\nℹ fail 1\n', 1);
    expect(counts.passed).toMatchObject({ value: 3, availability: 'measured' });
    expect(counts.failed).toMatchObject({ value: 1, availability: 'measured' });
  });

  it('reassembles fragmented SSE diagnostics and tool calls', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-benchmark-'));
    const records = [
      { type: 'request', data: {} },
      { type: 'stream-chunk', data: 'data: {"choices":[{"delta":{"reasoning_content":"think"}}],"usa' },
      { type: 'stream-chunk', data: 'ge":{"prompt_tokens":10,"completion_tokens":4,"completion_tokens_details":{"reasoning_tokens":3}},"timings":{"prompt_ms":20,"predicted_ms":40,"cache_n":6}}\n\n' },
      { type: 'result', data: { toolCalls: [{ name: 'read_file', arguments: '{"path":"a"}' }] } },
    ];
    await writeFile(path.join(directory, 'trace.jsonl'), records.map((item) => JSON.stringify(item)).join('\n'), 'utf8');
    await expect(traceMetrics(directory)).resolves.toMatchObject({ requestCount: 1, reasoningTokens: 3, reasoningTexts: ['think'], promptTokens: 10, peakPromptTokens: 10, generatedTokens: 4, cacheTokens: 6, toolCalls: [{ name: 'read_file', arguments: '{"path":"a"}' }] });
  });

  it('extracts OpenCode JSON event telemetry', () => {
    const output = [
      { type: 'tool_use', timestamp: 1100, part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { file: 'a' }, time: { start: 1100, end: 1125 } } } },
      { type: 'step_finish', part: { type: 'step-finish', tokens: { input: 100, output: 20, reasoning: 12, cache: { read: 80 } } } },
    ].map((item) => JSON.stringify(item)).join('\n');
    expect(parseOpenCodeTelemetry(output, 1000)).toMatchObject({ reasoningTokens: 12, promptTokens: 100, generatedTokens: 20, cacheReadTokens: 80, toolCalls: 1, failedTools: 0, repeatedTools: 0, toolTimeMs: 25, firstToolAtMs: 100, requests: 1 });
  });

  it('extracts the OpenCode session used for a follow-up', () => {
    const output = [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_top_level' }),
      JSON.stringify({ type: 'text', part: { text: 'done' } }),
    ].join('\n');
    expect(openCodeSessionId(output)).toBe('ses_top_level');
    expect(openCodeSessionId(JSON.stringify({ type: 'text', data: { sessionID: 'ses_nested' } }))).toBe('ses_nested');
  });
});
