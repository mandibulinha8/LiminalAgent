import path from 'node:path';
import type { LiminalConfig } from '@liminal/config';
import type { AgentEvent, ApprovalHandler, CloudHandoff, GenerationResult, Message, ModelProvider, ProviderKind, Session, ToolResult, Usage } from '@liminal/shared';
import { createId, nowIso } from '@liminal/shared';
import { buildContext } from './context.js';
import { RoutingEngine, type RoutingSignal, type RoutingState } from './routing.js';
import { SessionStore } from './session.js';
import { ToolRegistry } from './tools.js';
import { isSensitivePath, redactSensitiveText } from './privacy.js';

export interface AgentDependencies {
  config: LiminalConfig;
  local: ModelProvider;
  cloud: ModelProvider;
  tools: ToolRegistry;
  sessions: SessionStore;
  approvals: ApprovalHandler;
  onEvent?: (event: AgentEvent) => void;
}

const message = (role: Message['role'], content: string, extras?: Partial<Message>): Message => ({ id: createId(), role, content, createdAt: nowIso(), ...extras });
const addUsage = (target: Usage, usage?: Usage): void => {
  if (!usage) return;
  if (usage.inputTokens !== undefined) target.inputTokens = (target.inputTokens ?? 0) + usage.inputTokens;
  if (usage.outputTokens !== undefined) target.outputTokens = (target.outputTokens ?? 0) + usage.outputTokens;
  if (usage.totalTokens !== undefined) target.totalTokens = (target.totalTokens ?? 0) + usage.totalTokens;
};
const isEnvironmental = (result: ToolResult): boolean => result.errorKind === 'environment' || result.errorKind === 'permission' || result.errorKind === 'cancelled';

export class AgentEngine {
  private readonly router: RoutingEngine;
  constructor(private readonly deps: AgentDependencies) {
    this.router = new RoutingEngine(deps.config.model.mode, deps.config.routing);
  }
  setMode(mode: LiminalConfig['model']['mode']): void { this.router.setMode(mode); }
  getMode(): LiminalConfig['model']['mode'] { return this.router.getMode(); }

  async run(objective: string, options?: { session?: Session; signal?: AbortSignal }): Promise<{ session: Session; result: string }> {
    const session = options?.session ?? await this.deps.sessions.create(process.cwd(), this.router.getMode(), objective.slice(0, 80));
    session.mode = this.router.getMode();
    session.taskState.objective ??= objective;
    session.messages.push(message('user', objective));
    this.emit({ type: 'run-started', sessionId: session.id, mode: session.mode });
    const state: RoutingState = { localAttempts: 0, escalated: false, consecutiveNoProgress: 0, verificationFailures: 0 };
    let providerKind = this.router.initial();
    this.emit({ type: 'provider-selected', provider: providerKind, reason: providerKind === 'local' ? 'local-first default' : 'explicit cloud mode' });

    if (providerKind === 'cloud' && !(await this.approveCloud(objective))) throw new Error('Cloud execution was not approved');

    for (let iteration = 0; iteration < this.deps.config.routing.maxToolIterations; iteration++) {
      if (options?.signal?.aborted) throw new DOMException('Agent run cancelled', 'AbortError');
      const provider = providerKind === 'local' ? this.deps.local : this.deps.cloud;
      let result: GenerationResult;
      const started = Date.now();
      try {
        if (providerKind === 'local') state.localAttempts++;
        const handoff = providerKind === 'cloud' ? await this.buildHandoff(session) : undefined;
        const contextMessages = buildContext(session, this.deps.config.context.maxCharacters);
        const contextCharacters = contextMessages.reduce((total, item) => total + item.content.length + JSON.stringify(item.toolCalls ?? []).length, 0);
        this.emit({ type: 'context-status', characters: contextCharacters, maximum: this.deps.config.context.maxCharacters, messages: contextMessages.length });
        result = await provider.generate({
          messages: contextMessages,
          ...(provider.capabilities.toolCalling ? { tools: this.deps.tools.definitions() } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
          workspace: session.workspace,
          ...(handoff ? { handoff } : {}),
        }, (event) => {
          if (event.type === 'text-delta') this.emit({ type: 'text-delta', provider: providerKind, delta: event.delta });
          if (event.type === 'reasoning-delta') this.emit({ type: 'reasoning-delta', provider: providerKind, delta: event.delta });
        });
        this.recordRequest(session, providerKind, Date.now() - started, result.usage);
      } catch (error) {
        this.recordRequest(session, providerKind, Date.now() - started);
        const detail = error instanceof Error ? error.message : String(error);
        session.taskState.unresolvedErrors.push(detail);
        this.emit({ type: 'error', message: detail, recoverable: providerKind === 'local' });
        if (providerKind === 'local') {
          const escalated = await this.maybeEscalate(session, state, { kind: 'provider-failure', detail: `local generation failed after ${state.localAttempts} attempt(s): ${detail}` }, objective);
          if (escalated) { providerKind = 'cloud'; continue; }
          if (state.localAttempts < this.deps.config.routing.maxLocalAttempts) continue;
        }
        await this.deps.sessions.save(session); throw error;
      }

      if (providerKind === 'cloud') {
        session.messages.push(message('assistant', result.content, { metadata: { provider: 'cloud' } }));
        const verification = await this.inspectChanges(session, options?.signal);
        session.taskState.verifiedOutcomes.push(verification);
        session.usage.completed = true;
        await this.deps.sessions.save(session);
        this.emit({ type: 'run-finished', sessionId: session.id, result: result.content, provider: 'cloud' });
        return { session, result: result.content };
      }

      session.messages.push(message('assistant', result.content, { ...(result.toolCalls.length ? { toolCalls: result.toolCalls } : {}), metadata: { provider: 'local' } }));
      if (result.toolCalls.length) {
        state.consecutiveNoProgress = 0;
        for (const call of result.toolCalls) {
          let input: unknown;
          try { input = JSON.parse(call.arguments || '{}'); }
          catch (error) {
            const invalid: ToolResult = { ok: false, output: `Invalid JSON arguments: ${String(error)}`, truncated: false, errorKind: 'validation' };
            session.messages.push(message('tool', JSON.stringify(invalid), { toolCallId: call.id }));
            continue;
          }
          this.emit({ type: 'tool-started', name: call.name, input });
          const toolResult = await this.deps.tools.execute(call.name, input, { workspace: session.workspace, ...(options?.signal ? { signal: options.signal } : {}) }, (request) => this.emit({ type: 'approval-required', request }));
          this.emit({ type: 'tool-finished', name: call.name, result: toolResult });
          session.messages.push(message('tool', JSON.stringify(toolResult), { toolCallId: call.id }));
          session.toolSummaries.push(`${call.name}: ${toolResult.ok ? 'ok' : `${toolResult.errorKind ?? 'error'} - ${toolResult.output.slice(0, 300)}`}`);
          if (!toolResult.ok && !isEnvironmental(toolResult)) session.taskState.unresolvedErrors.push(`${call.name}: ${toolResult.output}`);
        }
        await this.deps.sessions.save(session);
        continue;
      }

      if (result.content.trim()) {
        session.usage.completed = true;
        await this.deps.sessions.save(session);
        this.emit({ type: 'run-finished', sessionId: session.id, result: result.content, provider: 'local' });
        return { session, result: result.content };
      }

      state.consecutiveNoProgress++;
      const escalated = await this.maybeEscalate(session, state, { kind: 'no-progress', detail: 'local model returned neither text nor tool calls' }, objective);
      if (escalated) providerKind = 'cloud';
    }
    const error = `Execution stopped after ${this.deps.config.routing.maxToolIterations} iterations`;
    session.taskState.unresolvedErrors.push(error); await this.deps.sessions.save(session); throw new Error(error);
  }

  private async maybeEscalate(session: Session, state: RoutingState, signal: RoutingSignal, objective: string): Promise<boolean> {
    const decision = this.router.shouldEscalate(state, signal);
    if (!decision.yes || !decision.reason) return false;
    if (!(await this.approveCloud(objective))) return false;
    state.escalated = true; session.usage.cloudEscalations++; session.usage.escalationReasons.push(decision.reason);
    const event = { at: nowIso(), from: 'local' as const, to: 'cloud' as const, reason: decision.reason };
    session.routing.push(event); this.emit({ type: 'routing', event }); return true;
  }

  private async approveCloud(objective: string): Promise<boolean> {
    if (!this.deps.config.routing.requireApprovalBeforeCloud && this.deps.config.permissions.cloud === 'allow') return true;
    if (this.deps.config.permissions.cloud === 'deny') return false;
    if (this.deps.approvals.isApproved?.('cloud')) return true;
    const request = { tool: 'cloud_handoff', permission: 'cloud' as const, input: { objective }, reason: 'Project context and the current Git diff may be sent to Codex' };
    this.emit({ type: 'approval-required', request }); return this.deps.approvals.approve(request);
  }

  private async buildHandoff(session: Session): Promise<CloudHandoff> {
    const diff = await this.deps.tools.execute('git_diff', {}, { workspace: session.workspace });
    const relevantFiles = [...new Set(session.toolSummaries.flatMap((summary) => [...summary.matchAll(/[\w./\\-]+\.[a-zA-Z0-9]+/g)].map((match) => match[0]!)))].filter((file) => !isSensitivePath(file)).slice(0, 30);
    const clean = (value: string) => redactSensitiveText(value, this.deps.config.context.maxToolOutputCharacters);
    return {
      objective: clean(session.taskState.objective ?? ''),
      project: path.basename(session.workspace),
      relevantFiles,
      completedWork: session.toolSummaries.filter((item) => item.endsWith(': ok')).slice(-20).map(clean),
      gitDiff: clean(diff.ok ? diff.output : `(unavailable: ${diff.output})`),
      errors: session.taskState.unresolvedErrors.slice(-10).map(clean),
      verification: session.taskState.verifiedOutcomes.slice(-10).map(clean),
      unresolvedProblem: clean(session.taskState.unresolvedErrors.at(-1) ?? session.taskState.objective ?? 'Complete the requested task'),
    };
  }

  private async inspectChanges(session: Session, signal?: AbortSignal): Promise<string> {
    const status = await this.deps.tools.execute('git_status', {}, { workspace: session.workspace, ...(signal ? { signal } : {}) });
    const text = status.ok ? `Cloud result inspected. Git status:\n${status.output}` : `Cloud result completed; Git status unavailable: ${status.output}`;
    this.emit({ type: 'verification', message: text, ok: status.ok }); return text;
  }

  private recordRequest(session: Session, provider: ProviderKind, duration: number, usage?: Usage): void {
    if (provider === 'local') { session.usage.localRequests++; session.usage.localDurationMs += duration; addUsage(session.usage.localTokens, usage); }
    else { session.usage.cloudRequests++; session.usage.cloudDurationMs += duration; addUsage(session.usage.cloudTokens, usage); }
    this.emit({ type: 'usage-updated', usage: structuredClone(session.usage) });
  }
  private emit(event: AgentEvent): void { this.deps.onEvent?.(event); }
}
