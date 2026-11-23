import { describe, expect, it } from 'vitest';
import { LocalOpenAIProvider } from './local.js';

const enabled = process.env['LIMINAL_LIVE_LOCAL'] === '1';
describe.skipIf(!enabled)('live llama.cpp integration', () => {
  it('checks health and completes a short generation', async () => {
    const provider = new LocalOpenAIProvider({
      baseUrl: process.env['LIMINAL_LOCAL_BASE_URL'] ?? 'http://localhost:8080/v1',
      model: process.env['LIMINAL_LOCAL_MODEL'] ?? 'qwen-local',
      temperature: 0,
      maxTokens: 64,
      timeoutMs: 30_000,
    });
    const health = await provider.healthCheck();
    expect(health.ok, health.detail).toBe(true);
    const result = await provider.generate({
      workspace: process.cwd(),
      messages: [{ id: 'live-user', role: 'user', content: 'Reply with exactly: LIMINAL_OK', createdAt: new Date().toISOString() }],
    });
    expect(result.content).toContain('LIMINAL_OK');
  });
});
