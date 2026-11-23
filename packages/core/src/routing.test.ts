import { describe, expect, it } from 'vitest';
import { RoutingEngine } from './routing.js';

describe('routing', () => {
  const state = { localAttempts: 2, escalated: false, consecutiveNoProgress: 0, verificationFailures: 0 };
  it('never escalates local mode', () => expect(new RoutingEngine('local', { maxLocalAttempts: 2, autoEscalation: true, escalateOnProviderFailure: true }).shouldEscalate(state, { kind: 'provider-failure', detail: 'x' }).yes).toBe(false));
  it('escalates eligible auto failures at the limit', () => expect(new RoutingEngine('auto', { maxLocalAttempts: 2, autoEscalation: true, escalateOnProviderFailure: true }).shouldEscalate(state, { kind: 'provider-failure', detail: 'x' }).yes).toBe(true));
  it('does not escalate environmental failures', () => expect(new RoutingEngine('auto', { maxLocalAttempts: 2, autoEscalation: true, escalateOnProviderFailure: true }).shouldEscalate(state, { kind: 'environment', detail: 'missing rg' }).yes).toBe(false));
});
