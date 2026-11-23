import type { ModelMode, ProviderKind } from '@liminal/shared';

export interface RoutingState { localAttempts: number; escalated: boolean; consecutiveNoProgress: number; verificationFailures: number; }
export interface RoutingSignal { kind: 'provider-failure' | 'no-progress' | 'verification-failure' | 'environment' | 'permission'; detail: string; }

export class RoutingEngine {
  constructor(private mode: ModelMode, private readonly options: { maxLocalAttempts: number; autoEscalation: boolean; escalateOnProviderFailure: boolean }) {}
  setMode(mode: ModelMode) { this.mode = mode; }
  getMode() { return this.mode; }
  initial(): ProviderKind { return this.mode === 'cloud' ? 'cloud' : 'local'; }
  shouldEscalate(state: RoutingState, signal: RoutingSignal): { yes: boolean; reason?: string } {
    if (this.mode !== 'auto' || !this.options.autoEscalation || state.escalated) return { yes: false };
    if (signal.kind === 'environment' || signal.kind === 'permission') return { yes: false };
    if (signal.kind === 'provider-failure' && !this.options.escalateOnProviderFailure) return { yes: false };
    if (state.localAttempts < this.options.maxLocalAttempts && signal.kind !== 'verification-failure') return { yes: false };
    return { yes: true, reason: `${signal.kind}: ${signal.detail}` };
  }
}
