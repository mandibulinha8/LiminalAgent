import { describe, expect, it } from 'vitest';
import { defaultConfig, configSchema } from './index.js';

describe('configuration', () => {
  it('is local-first in auto mode', () => {
    const config = defaultConfig();
    expect(config.model.mode).toBe('auto');
    expect(config.model.local.baseUrl).toBe('http://localhost:8080/v1');
    expect(config.routing.requireApprovalBeforeCloud).toBe(true);
  });

  it('rejects invalid retry limits', () => {
    expect(() => configSchema.parse({ model: { local: {}, cloud: {} }, routing: { maxLocalAttempts: 0 }, permissions: {}, context: {}, sessions: {}, logging: {} })).toThrow();
  });
});
