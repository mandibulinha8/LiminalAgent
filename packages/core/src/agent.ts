import path from 'node:path';
import type { LiminalConfig } from '@liminal/config';
import type { AgentEvent, ApprovalHandler, CloudHandoff, GenerationResult, MemoryEntry, Message, ModelProvider, ProviderKind, Session, ToolResult, Usage } from '@liminal/shared';
import { createId, nowIso } from '@liminal/shared';
import { buildSharedContext, type SharedContext } from './context.js';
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
const contextBudgetCharacters = (config: LiminalConfig): number => {
  const reservedTokens = (config.model.local.maxTokens || 4_096) + 4_096;
  const usableTokens = Math.max(2_048, config.model.local.contextSize - reservedTokens);
  return usableTokens * 3;
};
class ContextCompactionError extends Error {}
const needsExecutionPlan = (objective: string, task: string): boolean => {
  const actions = objective.match(/\b(add|añade|create|crea|change|cambia|fix|corrige|implement|implementa|verify|verifica|refactor|migrate|migra)\b/gi)?.length ?? 0;
  return task === 'complex-implementation' || objective.length >= 160 || actions >= 2 || objective.split(/\r?\n/).filter(Boolean).length >= 3;
};
const isInterfaceDesignTask = (objective: string, task: string): boolean => task === 'design' || /\b(design|redesign|diseñ[ao]|interfaz|frontend|dashboard|landing page|p[aá]gina web|web app)\b/i.test(objective);
const isCodexQuotaFailure = (detail: string): boolean => /(?:usage|rate|spend|token)[ _-]?(?:limit|quota)|(?:limit|quota) (?:reached|exceeded|exhausted)|insufficient[_ -]?quota|too many requests|no (?:credits|tokens) remaining|credits? exhausted/i.test(detail);

export class AgentEngine {
  private readonly router: RoutingEngine;
  constructor(private readonly deps: AgentDependencies) {
    this.router = new RoutingEngine(deps.config.model.mode, deps.config.routing);
  }
  setMode(mode: LiminalConfig['model']['mode']): void { this.router.setMode(mode); }
  getMode(): LiminalConfig['model']['mode'] { return this.router.getMode(); }

  async run(objective: string, options?: { session?: Session; signal?: AbortSignal; task?: string; workspace?: string; provider?: ProviderKind; recordObjective?: boolean; phase?: { label: string; instruction: string } }): Promise<{ session: Session; result: string }> {
    const session = options?.session ?? await this.deps.sessions.create(options?.workspace ?? process.cwd(), this.router.getMode(), objective.slice(0, 80));
    session.mode = this.router.getMode();
    session.taskState.objective = objective;
    session.taskState.unresolvedErrors = [];
    if (options?.recordObjective !== false) session.messages.push(message('user', objective));
    if (options?.phase) session.messages.push(message('system', `Current execution block: ${options.phase.label}\n${options.phase.instruction}\nComplete these ordered objectives in one continuous run. Preserve useful findings and results in the shared session for the next provider block.`, { metadata: { kind: 'execution-phase' } }));
    const toolSummaryStart = session.toolSummaries.length;
    const verificationStart = session.taskState.verifiedOutcomes.length;
    this.emit({ type: 'run-started', sessionId: session.id, mode: session.mode });
    const state: RoutingState = { localAttempts: 0, escalated: false, consecutiveNoProgress: 0, verificationFailures: 0 };
    const selection = options?.provider ? { provider: options.provider, task: options.task ?? 'confirmed-phase', reason: `confirmed execution phase → ${options.provider}` } : this.router.select(objective, options?.task);
    // An explicitly assigned provider is a hard boundary. In particular, an
    // orchestrated Local phase must never be rewritten to Cloud by the
    // automatic UI-design route (or any later escalation).
    const hybridDesign = !options?.provider && !options?.phase && this.router.getMode() === 'auto' && isInterfaceDesignTask(objective, selection.task);
    let providerKind: ProviderKind = hybridDesign ? 'cloud' : selection.provider;
    if (!options?.phase && (hybridDesign || needsExecutionPlan(objective, selection.task))) this.emit({ type: 'execution-plan', phases: [
      { label: hybridDesign ? 'Definir la dirección conceptual de la interfaz' : 'Inspeccionar el proyecto y las restricciones afectadas', provider: hybridDesign ? 'local' : providerKind },
      { label: 'Implementar los cambios solicitados', provider: providerKind },
      { label: 'Verificar el resultado y comunicarlo', provider: providerKind },
    ] });
    if (hybridDesign) {
      this.emit({ type: 'provider-selected', provider: 'local', reason: 'Qwen prepares the conceptual design before Codex implementation' });
      const shared = buildSharedContext(session, contextBudgetCharacters(this.deps.config), this.deps.config.model.local.reasoningEffort);
      const planningPrompt = message('user', `Create a concise conceptual design brief for the following interface task. Decide information hierarchy, layout, interaction behavior, visual direction, responsive behavior, accessibility, and important edge cases. Do not write implementation code, do not modify files, and do not claim that work was implemented. Return a concrete brief that another coding agent can implement.\n\nTASK:\n${objective}`);
      const started = Date.now();
      let design: GenerationResult;
      try {
        design = await this.deps.local.generate({ messages: [...shared.prefix, ...shared.recent, planningPrompt], ...(options?.signal ? { signal: options.signal } : {}), workspace: session.workspace }, (event) => {
          if (event.type === 'reasoning-delta') this.emit({ type: 'reasoning-delta', provider: 'local', delta: event.delta });
        });
        this.recordRequest(session, 'local', Date.now() - started, design.usage);
      } catch (error) {
        this.recordRequest(session, 'local', Date.now() - started);
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Qwen could not prepare the conceptual design. ${detail}`);
      }
      if (!design.content.trim()) throw new Error('Qwen returned an empty conceptual design.');
      const brief = `Qwen conceptual design brief for this task:\n${design.content.trim()}`;
      session.messages.push(message('system', brief, { metadata: { kind: 'conceptual-design' } }));
      this.emit({ type: 'conceptual-design', content: design.content.trim() });
      const route = { at: nowIso(), from: 'local' as const, to: 'cloud' as const, reason: 'Conceptual design completed; Codex implements the approved direction' };
      session.routing.push(route); this.emit({ type: 'routing', event: route });
      this.emit({ type: 'provider-selected', provider: 'cloud', reason: 'Codex implements and verifies Qwen’s conceptual design' });
    } else this.emit({ type: 'provider-selected', provider: providerKind, reason: selection.reason });

    if (providerKind === 'cloud' && !this.deps.config.model.cloud.enabled) throw new Error('Codex is disabled in settings');
    if (providerKind === 'cloud' && !(await this.approveCloud(objective))) throw new Error('Cloud execution was not approved');

    for (let iteration = 0; iteration < this.deps.config.routing.maxToolIterations; iteration++) {
      if (options?.signal?.aborted) throw new DOMException('Agent run cancelled', 'AbortError');
      const provider = providerKind === 'local' ? this.deps.local : this.deps.cloud;
      let result: GenerationResult;
      let started = Date.now();
      try {
        if (providerKind === 'local') state.localAttempts++;
        await this.compactContext(session, providerKind, options?.signal);
        const contextMaximum = contextBudgetCharacters(this.deps.config);
        const sharedContext = buildSharedContext(session, contextMaximum, this.deps.config.model.local.reasoningEffort);
        const handoff = providerKind === 'cloud' ? await this.buildHandoff(session, objective, sharedContext) : undefined;
        const contextMessages = [...sharedContext.prefix, ...sharedContext.recent];
        const contextCharacters = contextMessages.reduce((total, item) => total + item.content.length + (item.reasoningContent?.length ?? 0) + JSON.stringify(item.toolCalls ?? []).length, 0);
        const contextIds = new Set(contextMessages.map((item) => item.id));
        const selectedMessages = session.messages.filter((item) => contextIds.has(item.id)).length;
        this.emit({ type: 'context-status', characters: contextCharacters, maximum: contextMaximum, messages: selectedMessages, originalMessages: session.messages.length, compacted: selectedMessages < session.messages.length });
        started = Date.now();
        result = await provider.generate({
          messages: contextMessages,
          ...(provider.capabilities.toolCalling ? { tools: this.deps.tools.definitions() } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
          workspace: session.workspace,
          ...(handoff ? { handoff } : {}),
        }, (event) => {
          if (event.type === 'text-delta') this.emit({ type: 'text-delta', provider: providerKind, delta: event.delta });
          if (event.type === 'reasoning-delta') this.emit({ type: 'reasoning-delta', provider: providerKind, delta: event.delta });
          if (event.type === 'progress') {
            if (providerKind === 'cloud') session.messages.push(message('system', event.message, { metadata: { kind: 'provider-progress', provider: 'cloud' } }));
            this.emit({ type: 'progress', provider: providerKind, message: event.message });
          }
          if (event.type === 'provider-tool') {
            if (providerKind === 'cloud') {
              const id = createId();
              session.messages.push(message('assistant', '', { toolCalls: [{ id, name: event.name, arguments: JSON.stringify(event.input) }], metadata: { provider: 'cloud', kind: 'provider-tool-call' } }));
              session.messages.push(message('tool', JSON.stringify({ ok: event.ok, output: event.output, truncated: false, ...(event.ok ? {} : { errorKind: 'execution' }) }), { toolCallId: id, metadata: { provider: 'cloud' } }));
              session.toolSummaries.push(`${event.name}: ${event.ok ? 'ok' : `error - ${event.output.slice(0, 300)}`}`);
            }
            this.emit({ type: 'provider-tool', provider: providerKind, name: event.name, input: event.input, output: event.output, ok: event.ok });
          }
        });
        if (providerKind === 'local' && result.toolCalls.length) this.emit({ type: 'iteration-completed', provider: 'local', message: result.content, hasToolCalls: true });
        this.recordRequest(session, providerKind, Date.now() - started, result.usage);
      } catch (error) {
        if (!(error instanceof ContextCompactionError)) this.recordRequest(session, providerKind, Date.now() - started);
        const detail = error instanceof Error ? error.message : String(error);
        if (providerKind === 'cloud' && isCodexQuotaFailure(detail)) {
          const request = { tool: 'codex_quota_fallback', permission: 'cloud' as const, input: { objective }, reason: 'Codex quota is exhausted. Continue this execution with Qwen?', remember: false };
          this.emit({ type: 'approval-required', request });
          if (await this.deps.approvals.approve(request)) {
            providerKind = 'local';
            const route = { at: nowIso(), from: 'cloud' as const, to: 'local' as const, reason: 'Codex quota exhausted; user chose to continue with Qwen' };
            session.routing.push(route); this.emit({ type: 'routing', event: route });
            this.emit({ type: 'provider-selected', provider: 'local', reason: route.reason });
            await this.deps.sessions.save(session);
            continue;
          }
          const stopped = 'Codex quota is exhausted. Execution stopped by user.';
          session.taskState.unresolvedErrors.push(stopped);
          await this.deps.sessions.save(session);
          throw new Error(stopped);
        }
        session.taskState.unresolvedErrors.push(detail);
        this.emit({ type: 'error', message: detail, recoverable: providerKind === 'local' });
        if (providerKind === 'local') {
          await this.deps.sessions.save(session);
          if (/did not accept the request within/i.test(detail)) {
            throw new Error(`${detail} Check the server or increase the connection timeout in Settings, then press Retry.`);
          }
          throw new Error(`Qwen is unavailable. Start llama.cpp and press Retry. Endpoint: ${this.deps.config.model.local.baseUrl}. ${detail}`);
        }
        await this.deps.sessions.save(session); throw error;
      }

      if (providerKind === 'cloud') {
        let duplicateProgress = -1;
        for (let index = session.messages.length - 1; index >= 0; index--) {
          const item = session.messages[index];
          if (item?.metadata?.['kind'] === 'provider-progress' && item.content === result.content) { duplicateProgress = index; break; }
        }
        if (duplicateProgress >= 0) session.messages.splice(duplicateProgress, 1);
        session.messages.push(message('assistant', result.content, { metadata: { provider: 'cloud' } }));
        const verification = await this.inspectChanges(session, options?.signal);
        session.taskState.verifiedOutcomes.push(verification);
        this.maybeUpdateIncrementalMemory(session, objective, result.content, 'cloud', toolSummaryStart, verificationStart);
        session.usage.completed = true;
        await this.deps.sessions.save(session);
        this.emit({ type: 'run-finished', sessionId: session.id, result: result.content, provider: 'cloud' });
        return { session, result: result.content };
      }

      if (result.content.trim() || result.toolCalls.length) {
        session.messages.push(message('assistant', result.content, { ...(result.toolCalls.length ? { toolCalls: result.toolCalls, ...(result.reasoningContent ? { reasoningContent: result.reasoningContent } : {}) } : {}), metadata: { provider: 'local' } }));
      }
      if (result.toolCalls.length) {
        state.consecutiveNoProgress = 0;
        const executeCall = async (call: (typeof result.toolCalls)[number]) => {
          let input: unknown;
          try { input = JSON.parse(call.arguments || '{}'); }
          catch (error) {
            const invalid: ToolResult = { ok: false, output: `Invalid JSON arguments: ${String(error)}`, truncated: false, errorKind: 'validation' };
            return { call, result: invalid, message: message('tool', `Tool call failed (validation): ${invalid.output}`, { toolCallId: call.id }) };
          }
          this.emit({ type: 'tool-started', name: call.name, input });
          const toolResult = await this.deps.tools.execute(call.name, input, { workspace: session.workspace, ...(options?.signal ? { signal: options.signal } : {}) }, (request) => this.emit({ type: 'approval-required', request }));
          this.emit({ type: 'tool-finished', name: call.name, input, result: toolResult });
          const content = toolResult.ok ? toolResult.output : `Tool call failed (${toolResult.errorKind ?? 'error'}): ${toolResult.output}`;
          return { call, result: toolResult, message: message('tool', content, { toolCallId: call.id }) };
        };
        const readOnly = new Set(['read', 'read_file', 'list', 'list_directory', 'glob', 'search_files', 'grep', 'search_content', 'git_status', 'git_diff']);
        const mutating = new Set(['write', 'write_file', 'edit', 'edit_file']);
        const isVerification = (call: (typeof result.toolCalls)[number]): boolean => {
          if (call.name !== 'shell' && call.name !== 'run_command') return false;
          try { const command = (JSON.parse(call.arguments || '{}') as { command?: unknown }).command; return typeof command === 'string' && /(?:^|\s)(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\b(?:vitest|jest|pytest)\b|\b(?:cargo|go)\s+test\b/i.test(command); }
          catch { return false; }
        };
        const indexed = result.toolCalls.map((call, index) => ({ call, index }));
        const deferred = indexed.filter(({ call, index }) => isVerification(call) && result.toolCalls.slice(index + 1).some((later) => mutating.has(later.name)));
        const deferredIndexes = new Set(deferred.map(({ index }) => index));
        const scheduled = [...indexed.filter(({ index }) => !deferredIndexes.has(index)), ...deferred];
        const completed = new Map<number, Awaited<ReturnType<typeof executeCall>>>();
        for (let position = 0; position < scheduled.length;) {
          const item = scheduled[position]!;
          if (!readOnly.has(item.call.name)) { completed.set(item.index, await executeCall(item.call)); position++; continue; }
          const batch: typeof scheduled = [];
          while (position < scheduled.length && readOnly.has(scheduled[position]!.call.name)) batch.push(scheduled[position++]!);
          const batchResults = await Promise.all(batch.map(({ call }) => executeCall(call)));
          batch.forEach(({ index }, resultIndex) => completed.set(index, batchResults[resultIndex]!));
        }
        const toolMessages = indexed.map(({ index }) => completed.get(index)!);
        for (const item of toolMessages) {
          session.messages.push(item.message);
          session.toolSummaries.push(`${item.call.name}: ${item.result.ok ? 'ok' : `${item.result.errorKind ?? 'error'} - ${item.result.output.slice(0, 300)}`}`);
          if (!item.result.ok && !isEnvironmental(item.result)) session.taskState.unresolvedErrors.push(`${item.call.name}: ${item.result.output}`);
        }
        await this.deps.sessions.save(session);
        continue;
      }

      if (result.content.trim()) {
        this.maybeUpdateIncrementalMemory(session, objective, result.content, 'local', toolSummaryStart, verificationStart);
        session.usage.completed = true;
        await this.deps.sessions.save(session);
        this.emit({ type: 'run-finished', sessionId: session.id, result: result.content, provider: 'local' });
        return { session, result: result.content };
      }

      state.consecutiveNoProgress++;
      const escalated = options?.provider ? false : await this.maybeEscalate(session, state, { kind: 'no-progress', detail: 'local model returned neither text nor tool calls' }, objective);
      if (escalated) providerKind = 'cloud';
    }
    if (providerKind === 'local' && session.toolSummaries.length > toolSummaryStart) {
      this.emit({ type: 'finalization-started', provider: 'local', reason: 'iteration-limit' });
      const provider = this.deps.local;
      const contextMaximum = contextBudgetCharacters(this.deps.config);
      const shared = buildSharedContext(session, contextMaximum, this.deps.config.model.local.reasoningEffort);
      const closingPrompt = message('user', `The tool-iteration limit has been reached. Do not call any more tools. The work may already be complete. Based on the tool results, return a concise final response that states what was completed, verification performed, and any genuinely unresolved issue. Do not propose or attempt additional work.`);
      const started = Date.now();
      let finalResult: GenerationResult;
      try {
        finalResult = await provider.generate({
          messages: [...shared.prefix, ...shared.recent, closingPrompt],
          ...(options?.signal ? { signal: options.signal } : {}),
          workspace: session.workspace,
        }, (event) => {
          if (event.type === 'text-delta') this.emit({ type: 'text-delta', provider: 'local', delta: event.delta });
          if (event.type === 'reasoning-delta') this.emit({ type: 'reasoning-delta', provider: 'local', delta: event.delta });
        });
        this.recordRequest(session, 'local', Date.now() - started, finalResult.usage);
      } catch (error) {
        this.recordRequest(session, 'local', Date.now() - started);
        const detail = error instanceof Error ? error.message : String(error);
        session.taskState.unresolvedErrors.push(detail); await this.deps.sessions.save(session);
        throw new Error(`Qwen could not produce the final summary after reaching the tool limit. ${detail}`);
      }
      if (finalResult.content.trim()) {
        session.messages.push(message('assistant', finalResult.content, { metadata: { provider: 'local' } }));
        this.maybeUpdateIncrementalMemory(session, objective, finalResult.content, 'local', toolSummaryStart, verificationStart);
        session.usage.completed = true; await this.deps.sessions.save(session);
        this.emit({ type: 'run-finished', sessionId: session.id, result: finalResult.content, provider: 'local' });
        return { session, result: finalResult.content };
      }
    }
    const error = `Execution stopped after ${this.deps.config.routing.maxToolIterations} iterations without a final response`;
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

  private updateIncrementalMemory(session: Session, objective: string, outcome: string, provider: ProviderKind, toolStart: number, verificationStart: number): { latest: string; entries: number } {
    const compact = (value: string, maximum: number) => value.replace(/\s+/g, ' ').trim().slice(0, maximum);
    const entry: MemoryEntry = {
      at: nowIso(), provider,
      objective: compact(objective, 1_000),
      outcome: compact(outcome, 2_000),
      tools: session.toolSummaries.slice(toolStart).slice(-12).map((item) => compact(item, 500)),
      verification: session.taskState.verifiedOutcomes.slice(verificationStart).slice(-6).map((item) => compact(item, 700)),
    };
    const existing = session.taskState.memoryEntries ?? [];
    const legacy: MemoryEntry[] = !existing.length && session.taskState.contextSummary?.trim() ? [{
      at: session.updatedAt, provider: 'local', objective: 'Earlier conversation state',
      outcome: compact(session.taskState.contextSummary, 4_000), tools: [], verification: [],
    }] : [];
    const entries = [...legacy, ...existing, entry].slice(-16);
    const render = (item: MemoryEntry) => [
      `Objective: ${item.objective}`,
      `Provider: ${item.provider === 'local' ? 'Qwen' : 'Codex'}`,
      `Outcome: ${item.outcome}`,
      ...(item.tools.length ? [`Tools: ${item.tools.join(' | ')}`] : []),
      ...(item.verification.length ? [`Verification: ${item.verification.join(' | ')}`] : []),
    ].join('\n');
    while (entries.length > 1 && entries.map(render).join('\n\n').length > 14_000) entries.shift();
    session.taskState.memoryEntries = entries;
    session.taskState.contextSummary = entries.map(render).join('\n\n');
    const recentTarget = Math.max(0, session.messages.length - 8);
    const nextUser = session.messages.findIndex((item, index) => index >= recentTarget && item.role === 'user');
    session.taskState.summaryCursor = Math.max(session.taskState.summaryCursor ?? 0, nextUser >= 0 ? nextUser : recentTarget);
    return { latest: render(entry), entries: entries.length };
  }

  private maybeUpdateIncrementalMemory(session: Session, objective: string, outcome: string, provider: ProviderKind, toolStart: number, verificationStart: number): void {
    if (this.deps.config.context.strategy !== 'incremental') return;
    const memory = this.updateIncrementalMemory(session, objective, outcome, provider, toolStart, verificationStart);
    session.messages.push(message('system', memory.latest, { metadata: { kind: 'memory-update' } }));
    this.emit({ type: 'memory-updated', summary: memory.latest, entries: memory.entries });
  }

  private async approveCloud(objective: string): Promise<boolean> {
    if (!this.deps.config.routing.requireApprovalBeforeCloud && this.deps.config.permissions.cloud === 'allow') return true;
    if (this.deps.config.permissions.cloud === 'deny') return false;
    if (this.deps.approvals.isApproved?.('cloud')) return true;
    const request = { tool: 'cloud_handoff', permission: 'cloud' as const, input: { objective }, reason: 'Project context and the current Git diff may be sent to Codex' };
    this.emit({ type: 'approval-required', request }); return this.deps.approvals.approve(request);
  }

  private async compactContext(session: Session, providerKind: ProviderKind, signal?: AbortSignal): Promise<void> {
    const maximum = contextBudgetCharacters(this.deps.config);
    const cursor = Math.min(session.taskState.summaryCursor ?? 0, session.messages.length);
    const unsummarized = session.messages.slice(cursor);
    const pendingCharacters = unsummarized.reduce((total, item) => total + item.content.length + (item.reasoningContent?.length ?? 0) + JSON.stringify(item.toolCalls ?? []).length, 0);
    const openCodeStyle = this.deps.config.context.strategy === 'opencode';
    const threshold = openCodeStyle ? 1 - this.deps.config.context.compactionBufferPercent / 100 : 0.65;
    const summaryCharacters = session.taskState.contextSummary?.length ?? 0;
    if (unsummarized.length <= 8 || pendingCharacters + summaryCharacters < maximum * threshold) return;

    let latestUser = -1;
    for (let index = session.messages.length - 1; index >= cursor; index--) {
      if (session.messages[index]?.role === 'user') { latestUser = index; break; }
    }
    let proposedBoundary: number;
    if (openCodeStyle) {
      // Keep the configured tail when it fits; tiny test/model windows must still leave room for a useful checkpoint.
      const keepCharacters = Math.min(this.deps.config.context.keepRecentTokens * 3, Math.floor(maximum * 0.35));
      let kept = 0;
      proposedBoundary = session.messages.length;
      for (let index = session.messages.length - 1; index >= cursor; index--) {
        const item = session.messages[index]; if (!item) continue;
        kept += item.content.length + (item.reasoningContent?.length ?? 0) + JSON.stringify(item.toolCalls ?? []).length;
        proposedBoundary = index;
        if (kept >= keepCharacters && item.role === 'user') break;
      }
    } else {
      proposedBoundary = Math.min(session.messages.length - 8, latestUser >= cursor ? latestUser : session.messages.length);
    }
    let latestBoundary = proposedBoundary;
    while (latestBoundary > cursor && session.messages[latestBoundary]?.role !== 'user') latestBoundary--;
    latestBoundary = Math.max(cursor, latestBoundary);
    const chunk: Message[] = [];
    let chunkCharacters = 0;
    const chunkLimit = openCodeStyle ? Number.POSITIVE_INFINITY : Math.max(4_000, Math.floor(maximum * 0.45));
    for (let index = cursor; index < latestBoundary; index++) {
      const item = session.messages[index]; if (!item) continue;
      const size = item.content.length + (item.reasoningContent?.length ?? 0) + JSON.stringify(item.toolCalls ?? []).length;
      if (chunk.length && chunkCharacters + size > chunkLimit) break;
      chunk.push(item); chunkCharacters += size;
    }
    if (!chunk.length) return;

    const previous = session.taskState.contextSummary ?? '';
    const transcript = chunk.map((item) => `${item.role.toUpperCase()}: ${item.content}${item.reasoningContent ? `\nREASONING DECISIONS: ${item.reasoningContent}` : ''}${item.toolCalls?.length ? `\nTOOL CALLS: ${item.toolCalls.map((call) => call.name).join(', ')}` : ''}`).join('\n\n');
    const instruction = `Compact coding-agent history into a concise durable state. Preserve user requirements, decisions, architecture, file paths, changes made, tool outcomes, unresolved problems, verification results, and any reasoning decision still needed for unfinished work. Distill reasoning into conclusions and constraints instead of copying it verbatim. Remove repetition, greetings, and obsolete transient errors. Do not invent facts. Return only the compacted summary.\n\nPREVIOUS SUMMARY:\n${previous || '(none)'}\n\nNEW HISTORY:\n${transcript}`;
    let summary = '';
    let source: 'local' | 'cloud' = 'local';
    const started = Date.now();
    try {
      const result = await this.deps.local.generate({
        workspace: session.workspace,
        ...(signal ? { signal } : {}),
        messages: [
          message('system', 'You compact local coding-agent context. Output a factual concise summary only.'),
          message('user', instruction),
        ],
      });
      this.recordRequest(session, 'local', Date.now() - started, result.usage);
      summary = result.content.trim();
    } catch (localError) {
      this.recordRequest(session, 'local', Date.now() - started);
      if (providerKind !== 'cloud') {
        const detail = localError instanceof Error ? localError.message : String(localError);
        throw new ContextCompactionError(`[context-compaction] Qwen could not compact the conversation: ${detail}. Retry with Qwen or use Codex.`);
      }
      source = 'cloud';
      const cloudStarted = Date.now();
      try {
        const result = await this.deps.cloud.generate({
          workspace: session.workspace,
          ...(signal ? { signal } : {}),
          messages: [message('user', instruction)],
        });
        this.recordRequest(session, 'cloud', Date.now() - cloudStarted, result.usage);
        summary = result.content.trim();
      } catch (cloudError) {
        this.recordRequest(session, 'cloud', Date.now() - cloudStarted);
        const detail = cloudError instanceof Error ? cloudError.message : String(cloudError);
        throw new ContextCompactionError(`[context-compaction] Qwen and Codex could not compact the conversation: ${detail}`);
      }
    }
    if (!summary) throw new ContextCompactionError(`[context-compaction] ${source === 'local' ? 'Qwen' : 'Codex'} returned an empty context summary.`);
    session.taskState.contextSummary = summary;
    session.taskState.summaryCursor = cursor + chunk.length;
    await this.deps.sessions.save(session);
    this.emit({ type: 'context-compacted', summary, source, messages: chunk.length });
  }

  private async buildHandoff(session: Session, objective: string, shared: SharedContext): Promise<CloudHandoff> {
    const diff = await this.deps.tools.execute('git_diff', {}, { workspace: session.workspace });
    const conceptualDesign = [...session.messages].reverse().find((item) => item.metadata?.['kind'] === 'conceptual-design')?.content ?? '';
    const relevantFiles = [...new Set(session.toolSummaries.flatMap((summary) => [...summary.matchAll(/[\w./\\-]+\.[a-zA-Z0-9]+/g)].map((match) => match[0]!)))].filter((file) => !isSensitivePath(file)).slice(0, 30);
    const clean = (value: string) => redactSensitiveText(value, this.deps.config.context.maxToolOutputCharacters);
    return {
      objective: clean(objective),
      project: path.basename(session.workspace),
      summary: clean([shared.summary, conceptualDesign].filter(Boolean).join('\n\n')),
      conversation: shared.recent
        .filter((item) => item.role === 'user' || item.role === 'assistant')
        .slice(-6)
        .map((item) => clean(`${item.role === 'user' ? 'User' : 'Assistant'}: ${item.content}`)),
      relevantFiles,
      completedWork: session.toolSummaries.filter((item) => item.endsWith(': ok')).slice(-20).map(clean),
      gitDiff: clean(diff.ok ? diff.output : `(unavailable: ${diff.output})`),
      errors: session.taskState.unresolvedErrors.slice(-10).map(clean),
      verification: session.taskState.verifiedOutcomes.slice(-10).map(clean),
      unresolvedProblem: clean(objective),
    };
  }

  private async inspectChanges(session: Session, signal?: AbortSignal): Promise<string> {
    const status = await this.deps.tools.execute('git_status', {}, { workspace: session.workspace, ...(signal ? { signal } : {}) });
    if (!status.ok && /not a git repository/i.test(status.output)) {
      const text = 'Cloud result completed. Git verification skipped because this project is not a Git repository.';
      this.emit({ type: 'verification', message: text, ok: true, skipped: true });
      return text;
    }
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
