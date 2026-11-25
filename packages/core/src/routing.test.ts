import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import { RoutingEngine } from './routing.js';

describe('routing', () => {
  const state = { localAttempts: 2, escalated: false, consecutiveNoProgress: 0, verificationFailures: 0 };
  const options = () => defaultConfig().routing;
  it('never escalates local mode', () => expect(new RoutingEngine('local', options()).shouldEscalate(state, { kind: 'no-progress', detail: 'x' }).yes).toBe(false));
  it('never escalates a local provider failure in auto mode', () => expect(new RoutingEngine('auto', options()).shouldEscalate(state, { kind: 'provider-failure', detail: 'x' }).yes).toBe(false));
  it('escalates eligible no-progress signals at the limit', () => expect(new RoutingEngine('auto', options()).shouldEscalate(state, { kind: 'no-progress', detail: 'x' }).yes).toBe(true));
  it('does not escalate environmental failures', () => expect(new RoutingEngine('auto', options()).shouldEscalate(state, { kind: 'environment', detail: 'missing rg' }).yes).toBe(false));
  it('selects providers through transparent ordered task routes in auto mode', () => {
    const config = options();
    config.taskRouting.tasks = [{ id: 'design', provider: 'cloud', keywords: ['diseña'] }];
    const router = new RoutingEngine('auto', config);
    expect(router.select('Diseña la interfaz')).toMatchObject({ provider: 'cloud', task: 'design' });
    expect(router.select('Explica el proyecto')).toMatchObject({ provider: 'local', task: 'implementation' });
  });
  it('ignores task routes in forced local and cloud modes', () => {
    const config = options(); config.taskRouting.defaultProvider = 'cloud';
    expect(new RoutingEngine('local', config).select('anything').provider).toBe('local');
    expect(new RoutingEngine('cloud', config).select('anything').provider).toBe('cloud');
  });
  it('honors a manual task profile before keyword matching in auto mode', () => {
    const config = options();
    config.taskRouting.tasks = [{ id: 'review', provider: 'cloud', keywords: ['review'] }];
    expect(new RoutingEngine('auto', config).select('implement this', 'review')).toMatchObject({ provider: 'cloud', task: 'review' });
  });
});
