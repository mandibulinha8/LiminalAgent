import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig, configSchema, loadConfig } from './index.js';

describe('configuration', () => {
  it('is local-first in auto mode', () => {
    const config = defaultConfig();
    expect(config.model.mode).toBe('auto');
    expect(config.model.local.baseUrl).toBe('http://localhost:8080/v1');
    expect(config.model.local.autoDetectTemperature).toBe(true);
    expect(config.model.local.temperature).toBe(0.7);
    expect(config.routing.requireApprovalBeforeCloud).toBe(true);
    expect(config.routing.escalateOnProviderFailure).toBe(false);
    expect(config.routing.taskRouting.defaultProvider).toBe('local');
    expect(config.context).toMatchObject({ strategy: 'opencode', compactionBufferPercent: 15, keepRecentTokens: 15_000 });
    expect(config.orchestration).toMatchObject({ enabled: false, autoDetectLocalSlots: true, maxLocalAgents: 2, maxSubagents: 2 });
  });

  it('rejects invalid retry limits', () => {
    expect(() => configSchema.parse({ model: { local: {}, cloud: {} }, routing: { maxLocalAttempts: 0 }, permissions: {}, context: {}, sessions: {}, logging: {} })).toThrow();
  });

  it('rejects enabling cloud fallback for provider outages', () => {
    expect(() => configSchema.parse({ model: { local: {}, cloud: {} }, routing: { escalateOnProviderFailure: true }, permissions: {}, context: {}, sessions: {}, logging: {} })).toThrow();
  });

  it('defaults the local backend to llama.cpp and accepts basalt and openai-compatible', () => {
    const base = { routing: {}, permissions: {}, context: {}, sessions: {}, logging: {} };
    expect(defaultConfig().model.local.backend).toBe('llamacpp');
    const basalt = configSchema.parse({ ...base, model: { local: { backend: 'basalt' }, cloud: {} } });
    expect(basalt.model.local.backend).toBe('basalt');
    expect(configSchema.parse({ ...base, model: { local: { backend: 'openai-compatible' }, cloud: {} } }).model.local.backend).toBe('openai-compatible');
    expect(() => configSchema.parse({ ...base, model: { local: { backend: 'vllm' }, cloud: {} } })).toThrow();
  });

  it('persists local generation settings and always allows project file edits', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-config-'));
    await writeFile(path.join(workspace, 'liminal.config.json'), JSON.stringify({
      model: { local: { temperature: 0.65, maxTokens: 0, requestTimeoutMs: 420_000, reasoningEffort: 'high' } },
      permissions: { fileEdits: 'ask' },
    }), 'utf8');
    const config = await loadConfig(workspace);
    expect(config.model.local).toMatchObject({ temperature: 0.65, maxTokens: 0, requestTimeoutMs: 420_000, reasoningEffort: 'high' });
    expect(config.permissions.fileEdits).toBe('allow');
    expect(config.permissions.shell).toBe('allow');
  });
});
