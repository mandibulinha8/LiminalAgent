import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from './session.js';
import { buildContext } from './context.js';

describe('sessions and context', () => {
  it('persists sessions and preserves durable state under compaction', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-sessions-'));
    const store = new SessionStore(directory);
    const session = await store.create(directory, 'auto');
    session.taskState.objective = 'Keep this objective'; session.taskState.unresolvedErrors = ['important error'];
    session.messages = Array.from({ length: 20 }, (_, index) => ({ id: String(index), role: 'user' as const, content: 'x'.repeat(500), createdAt: new Date().toISOString() }));
    await store.save(session);
    const loaded = await store.load(session.id);
    const context = buildContext(loaded, 2_000);
    expect(context.some((message) => message.content.includes('Keep this objective'))).toBe(true);
    expect(context.some((message) => message.content.includes('important error'))).toBe(true);
  });
});
