import type { ModelMode, ProviderKind } from '@liminal/shared';
import type { LiminalConfig } from '@liminal/config';

export interface RoutingState { localAttempts: number; escalated: boolean; consecutiveNoProgress: number; verificationFailures: number; }
export interface RoutingSignal { kind: 'provider-failure' | 'no-progress' | 'verification-failure' | 'environment' | 'permission'; detail: string; }
export interface ProviderSelection { provider: ProviderKind; reason: string; task: string; }

export class RoutingEngine {
  constructor(private mode: ModelMode, private readonly options: LiminalConfig['routing']) {}
  setMode(mode: ModelMode) { this.mode = mode; }
  getMode() { return this.mode; }
  select(objective: string, requestedTask?: string): ProviderSelection {
    if (this.mode === 'local') return { provider: 'local', task: 'forced-local', reason: 'local mode forces Qwen' };
    if (this.mode === 'cloud') return { provider: 'cloud', task: 'forced-cloud', reason: 'cloud mode forces Codex' };
    if (!this.options.taskRouting.enabled) return { provider: 'local', task: this.options.taskRouting.defaultTask, reason: 'auto mode local-first default' };
    if (requestedTask) {
      const requested = this.options.taskRouting.tasks.find((task) => task.id === requestedTask);
      if (requested) return { provider: requested.provider, task: requested.id, reason: `manual task route ${requested.id} → ${requested.provider}` };
    }
    const normalized = objective.toLocaleLowerCase();
    const matched = this.options.taskRouting.tasks.find((task) => task.keywords.some((keyword) => normalized.includes(keyword.toLocaleLowerCase())));
    const task = matched?.id ?? this.options.taskRouting.defaultTask;
    const provider = matched?.provider ?? this.options.taskRouting.defaultProvider;
    return { provider, task, reason: matched ? `task route ${task} → ${provider}` : `default task route ${task} → ${provider}` };
  }
  shouldEscalate(state: RoutingState, signal: RoutingSignal): { yes: boolean; reason?: string } {
    if (this.mode !== 'auto' || !this.options.autoEscalation || state.escalated) return { yes: false };
    if (signal.kind === 'environment' || signal.kind === 'permission' || signal.kind === 'provider-failure') return { yes: false };
    if (state.localAttempts < this.options.maxLocalAttempts && signal.kind !== 'verification-failure') return { yes: false };
    return { yes: true, reason: `${signal.kind}: ${signal.detail}` };
  }
}
