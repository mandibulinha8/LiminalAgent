import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from './session.js';
import { buildContext } from './context.js';

describe('sessions and context', () => {
  it('serializes concurrent saves and leaves no temporary files behind', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-session-concurrent-'));
    const store = new SessionStore(directory);
    const session = await store.create(directory, 'auto', 'Concurrent save');
    await Promise.all(Array.from({ length: 12 }, (_, index) => {
      session.taskState.facts.push(`fact-${index}`);
      return store.save(session);
    }));
    const loaded = await store.load(session.id);
    expect(loaded.taskState.facts).toContain('fact-11');
    expect((await readdir(directory)).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('persists sessions and preserves durable state under compaction', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-sessions-'));
    const store = new SessionStore(directory);
    const session = await store.create(directory, 'auto');
    session.taskState.objective = 'Keep this objective'; session.taskState.unresolvedErrors = ['important error'];
    session.messages = Array.from({ length: 20 }, (_, index) => ({ id: String(index), role: 'user' as const, content: 'x'.repeat(500), createdAt: new Date().toISOString() }));
    await store.save(session);
    const loaded = await store.load(session.id);
    const context = buildContext(loaded, 2_000);
    expect(context[0]?.content).toContain(`Active workspace: ${directory}`);
    expect(context[0]?.content).toContain('Inspect its files with tools before describing its purpose');
    expect(context.some((message) => message.content.includes('Keep this objective'))).toBe(true);
    expect(context.some((message) => message.content.includes('important error'))).toBe(true);
  });

  it('uses a persisted shared summary instead of resending summarized messages', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-summary-'));
    const store = new SessionStore(directory);
    const session = await store.create(directory, 'auto');
    session.messages = Array.from({ length: 10 }, (_, index) => ({ id: String(index), role: 'user' as const, content: `message-${index}`, createdAt: new Date().toISOString() }));
    session.taskState.contextSummary = 'Earlier decisions and completed work';
    session.taskState.summaryCursor = 7;
    const context = buildContext(session, 10_000);
    expect(context.some((item) => item.content.includes('Earlier decisions'))).toBe(true);
    expect(context.some((item) => item.id === '6')).toBe(false);
    expect(context.some((item) => item.id === '7')).toBe(true);
  });

  it('keeps exactly one leading system message for strict llama.cpp templates', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-system-prefix-'));
    const store = new SessionStore(directory);
    const session = await store.create(directory, 'auto');
    session.taskState.contextSummary = 'Durable checkpoint';
    session.messages.push(
      { id: 'user', role: 'user', content: 'Build the feature', createdAt: new Date().toISOString() },
      { id: 'phase', role: 'system', content: 'Current execution block: inspect', createdAt: new Date().toISOString(), metadata: { kind: 'execution-phase' } },
    );
    const context = buildContext(session, 10_000);
    expect(context.filter((item) => item.role === 'system')).toHaveLength(1);
    expect(context[0]?.role).toBe('system');
    expect(context[0]?.content).toContain('Durable checkpoint');
    expect(context[0]?.content).toContain('Current execution block: inspect');
    expect(context.some((item, index) => index > 0 && item.role === 'system')).toBe(false);
  });

  it('repairs empty and consecutive assistant messages before sending context', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-normalize-'));
    const store = new SessionStore(directory);
    const session = await store.create(directory, 'auto');
    session.messages = [
      { id: 'u', role: 'user', content: 'Continue locally', createdAt: new Date().toISOString() },
      { id: 'a1', role: 'assistant', content: 'First update', createdAt: new Date().toISOString() },
      { id: 'empty', role: 'assistant', content: '', createdAt: new Date().toISOString() },
      { id: 'a2', role: 'assistant', content: 'Second update', createdAt: new Date().toISOString() },
    ];
    const context = buildContext(session, 10_000);
    const assistants = context.filter((item) => item.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.content).toBe('First update\n\nSecond update');
  });

  it('keeps an active tool turn atomic and replays its reasoning exactly once', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-atomic-context-'));
    const session = await new SessionStore(directory).create(directory, 'local');
    session.messages = [
      { id: 'old', role: 'user', content: 'old'.repeat(1_000), createdAt: new Date().toISOString() },
      { id: 'u', role: 'user', content: 'Implement the change', createdAt: new Date().toISOString() },
      { id: 'a', role: 'assistant', content: '', reasoningContent: 'Inspect before editing', toolCalls: [{ id: 'call', name: 'read', arguments: '{"path":"a"}' }], createdAt: new Date().toISOString() },
      { id: 't', role: 'tool', content: 'file contents', toolCallId: 'call', createdAt: new Date().toISOString() },
    ];
    const context = buildContext(session, 1_000);
    expect(context.some((item) => item.id === 'old')).toBe(false);
    expect(context.filter((item) => item.reasoningContent === 'Inspect before editing')).toHaveLength(1);
    expect(context.slice(-3).map((item) => item.id)).toEqual(['u', 'a', 't']);
  });

  it('changes reasoning guidance through the system prompt without a token budget', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-effort-'));
    const session = await new SessionStore(directory).create(directory, 'local');
    const low = buildContext(session, 10_000, 'low')[0]?.content ?? '';
    const high = buildContext(session, 10_000, 'high')[0]?.content ?? '';
    expect(low).toContain('Reasoning effort: low');
    expect(low).toContain('act directly');
    expect(high).toContain('Reasoning effort: high');
    expect(high).toContain('reason thoroughly');
    expect(`${low}${high}`).not.toMatch(/reasoning[_ ]budget|max[_ ]tokens/i);
  });

  it('persists queued runs with the conversation', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-queue-'));
    const store = new SessionStore(directory);
    const session = await store.create(directory, 'auto');
    session.queuedRuns = [{ id: 'queued-1', objective: 'Add dark mode', createdAt: new Date().toISOString() }];
    await store.save(session);
    await expect(store.load(session.id)).resolves.toMatchObject({ queuedRuns: [{ id: 'queued-1', objective: 'Add dark mode' }] });
  });
});
