import { describe, expect, it } from 'vitest';
import type { QuestionAnswer, QuestionHandler, QuestionSpec } from '@liminal/shared';
import { createQuestionTool, parseQuestionAnswer, ToolRegistry } from './tools.js';

const denyAll = { read: 'deny', write: 'deny', shell: 'deny', git: 'deny', cloud: 'deny', mcp: 'deny', plugin: 'deny', web: 'deny' } as const;
const workspace = process.cwd();

const answeringHandler = (answers: QuestionAnswer[]): QuestionHandler & { seen: QuestionSpec[][] } => {
  const seen: QuestionSpec[][] = [];
  return { seen, ask: async (questions) => { seen.push(questions); return answers; } };
};

describe('question tool', () => {
  it('asks structured questions and returns the answers without a permission category', async () => {
    const handler = answeringHandler([{ header: 'Scope', answer: 'Option B' }]);
    const registry = new ToolRegistry([createQuestionTool(handler)], denyAll, { approve: async () => true });
    expect(registry.permissionOf('question')).toBeUndefined();
    const result = await registry.execute('question', {
      questions: [{ header: 'Scope', prompt: 'Which scope?', options: [{ label: 'Option A', description: 'the first one' }, { label: 'Option B' }] }],
    }, { workspace });
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Scope: Option B');
    expect(handler.seen).toHaveLength(1);
    expect(handler.seen[0]?.[0]?.header).toBe('Scope');
    expect(handler.seen[0]?.[0]?.options?.[0]?.description).toBe('the first one');
  });

  it('formats multiple questions and multiple selections', async () => {
    const handler = answeringHandler([{ header: 'Colors', answer: 'Red, Blue' }, { header: 'Name', answer: 'free text works' }]);
    const registry = new ToolRegistry([createQuestionTool(handler)], denyAll, { approve: async () => true });
    const result = await registry.execute('question', {
      questions: [
        { header: 'Colors', prompt: 'Pick colors', options: [{ label: 'Red' }, { label: 'Blue' }, { label: 'Green' }], multiple: true },
        { header: 'Name', prompt: 'Any name?' },
      ],
    }, { workspace });
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Colors: Red, Blue\nName: free text works');
    expect(handler.seen[0]?.[1]?.multiple).toBeUndefined();
  });

  it('treats a dismissed question as cancelled', async () => {
    const handler: QuestionHandler = { ask: async () => undefined };
    const registry = new ToolRegistry([createQuestionTool(handler)], denyAll, { approve: async () => true });
    const result = await registry.execute('question', { questions: [{ header: 'Scope', prompt: 'Which scope?' }] }, { workspace });
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('cancelled');
    expect(result.output).toContain('dismissed');
  });

  it('validates headers, option labels, and the questions array', async () => {
    const handler = answeringHandler([]);
    const registry = new ToolRegistry([createQuestionTool(handler)], denyAll, { approve: async () => true });
    const longHeader = await registry.execute('question', { questions: [{ header: 'x'.repeat(31), prompt: 'q' }] }, { workspace });
    expect(longHeader.ok).toBe(false);
    expect(longHeader.errorKind).toBe('validation');
    const longLabel = await registry.execute('question', { questions: [{ header: 'h', prompt: 'q', options: [{ label: 'one two three four five six' }] }] }, { workspace });
    expect(longLabel.ok).toBe(false);
    expect(longLabel.output).toContain('1-5 words');
    const empty = await registry.execute('question', { questions: [] }, { workspace });
    expect(empty.ok).toBe(false);
    const missingPrompt = await registry.execute('question', { questions: [{ header: 'h' }] }, { workspace });
    expect(missingPrompt.ok).toBe(false);
  });

  it('respects the agent allowlist like any other tool', async () => {
    const handler = answeringHandler([{ header: 'h', answer: 'a' }]);
    const registry = new ToolRegistry([createQuestionTool(handler)], denyAll, { approve: async () => true });
    const blocked = await registry.execute('question', { questions: [{ header: 'h', prompt: 'q' }] }, { workspace }, undefined, new Set(['read']));
    expect(blocked.ok).toBe(false);
    expect(blocked.errorKind).toBe('permission');
  });
});

describe('parseQuestionAnswer', () => {
  const withOptions: QuestionSpec = { header: 'h', prompt: 'q', options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }] };

  it('maps numbers to option labels', () => {
    expect(parseQuestionAnswer('2', withOptions)).toBe('Beta');
    expect(parseQuestionAnswer(' 1 ', withOptions)).toBe('Alpha');
  });

  it('joins multiple selections', () => {
    const multiple: QuestionSpec = { ...withOptions, multiple: true };
    expect(parseQuestionAnswer('1, 3', multiple)).toBe('Alpha, Gamma');
    expect(parseQuestionAnswer('2;1', multiple)).toBe('Beta, Alpha');
  });

  it('falls back to free text', () => {
    expect(parseQuestionAnswer('9', withOptions)).toBe('9');
    expect(parseQuestionAnswer('something else entirely', withOptions)).toBe('something else entirely');
    expect(parseQuestionAnswer('1 and a half', withOptions)).toBe('1 and a half');
    expect(parseQuestionAnswer('free text', { header: 'h', prompt: 'q' })).toBe('free text');
  });
});
