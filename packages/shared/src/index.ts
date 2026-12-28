export type ModelMode = 'auto' | 'local' | 'cloud';
export type ProviderKind = 'local' | 'cloud';
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  dataUrl: string;
  size: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface Message {
  id: string;
  role: MessageRole;
  content: string;
  createdAt: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  reasoningContent?: string;
  attachments?: MessageAttachment[];
  metadata?: Record<string, unknown>;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
}

export interface ProviderCapabilities {
  streaming: boolean;
  toolCalling: boolean;
  usage: boolean;
  /** Server-declared support for concurrent tool calls; undefined means unknown. */
  parallelToolCalls?: boolean;
  /** Server-declared image input support. */
  vision?: boolean;
  /** Server-declared native reasoning-effort parameter support. */
  reasoningEffort?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface GenerationRequest {
  messages: Message[];
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  workspace: string;
  handoff?: CloudHandoff;
  /** Optional per-request local model name override (e.g. custom commands, agent profiles). */
  model?: string;
  /** Optional per-request reasoning-effort override from an agent model variant (`#low`/`#high`). */
  reasoningEffort?: 'low' | 'balanced' | 'high';
}

export type ProviderEvent =
  | { type: 'text-delta'; delta: string }
  | { type: 'reasoning-delta'; delta: string }
  | { type: 'progress'; message: string }
  | { type: 'provider-tool'; name: string; input: unknown; output: string; ok: boolean }
  | { type: 'tool-call-delta'; index: number; id?: string; name?: string; arguments?: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; finishReason?: string };

export interface GenerationResult {
  content: string;
  reasoningContent?: string;
  toolCalls: ToolCall[];
  usage?: Usage;
  finishReason?: string;
}

export interface ModelProvider {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;
  generate(request: GenerationRequest, onEvent?: (event: ProviderEvent) => void): Promise<GenerationResult>;
  healthCheck?(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }>;
}

export type PermissionLevel = 'allow' | 'ask' | 'deny';
export type PermissionKind = 'read' | 'write' | 'shell' | 'git' | 'cloud' | 'mcp' | 'plugin' | 'web';

export interface ToolContext {
  workspace: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  truncated: boolean;
  errorKind?: 'validation' | 'permission' | 'environment' | 'execution' | 'timeout' | 'cancelled';
  metadata?: Record<string, unknown>;
}

export interface ToolSpec {
  definition: ToolDefinition;
  /** Permission category. Interaction tools omit it and skip permission levels entirely. */
  permission?: PermissionKind;
  /** Marks a user-interaction tool (e.g. question): interaction, not workspace access. */
  interaction?: boolean;
  /** Owning plugin id for tools registered through a plugin (X4.4 `plugin:<id>` action). */
  pluginId?: string;
  timeoutMs: number;
  destructive?: boolean;
  execute(input: unknown, context: ToolContext): Promise<ToolResult>;
}

export interface QuestionOption {
  label: string;
  description?: string | undefined;
}

export interface QuestionSpec {
  /** Short label for the question (max 30 characters). */
  header: string;
  prompt: string;
  options?: QuestionOption[] | undefined;
  multiple?: boolean | undefined;
}

export interface QuestionAnswer {
  header: string;
  answer: string;
}

/** Structured questions to the user; resolving with undefined means dismissed/cancelled. */
export interface QuestionHandler {
  ask(questions: QuestionSpec[]): Promise<QuestionAnswer[] | undefined>;
}

export interface ApprovalRequest {
  tool: string;
  permission: PermissionKind;
  input: unknown;
  reason: string;
  remember?: boolean;
}

export interface ApprovalHandler {
  approve(request: ApprovalRequest): Promise<boolean>;
  isApproved?(permission: PermissionKind): boolean;
}

export interface CloudHandoff {
  objective: string;
  project: string;
  summary?: string;
  conversation?: string[];
  relevantFiles: string[];
  completedWork: string[];
  gitDiff: string;
  errors: string[];
  verification: string[];
  unresolvedProblem: string;
}

export interface RoutingEvent {
  at: string;
  from?: ProviderKind;
  to: ProviderKind;
  reason: string;
}

export interface UsageLedger {
  localRequests: number;
  cloudRequests: number;
  cloudEscalations: number;
  localDurationMs: number;
  cloudDurationMs: number;
  localTokens: Usage;
  cloudTokens: Usage;
  escalationReasons: string[];
  completed: boolean;
}

export interface ExecutionParticipantUsage {
  id: string;
  label: string;
  role: 'planner' | 'agent' | 'subagent' | 'orchestrator';
  provider: ProviderKind;
  model: string;
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  modelDurationMs?: number;
  requests: number;
  toolCalls: number;
  failedToolCalls: number;
  tokens: Usage;
}

export interface ExecutionRunUsage {
  id: string;
  objective: string;
  startedAt: string;
  finishedAt: string;
  status: 'completed' | 'failed' | 'cancelled';
  totalDurationMs: number;
  approvalWaitMs: number;
  participants: ExecutionParticipantUsage[];
}

export interface MemoryEntry {
  at: string;
  objective: string;
  outcome: string;
  provider: ProviderKind;
  tools: string[];
  verification: string[];
}

export interface QueuedRun {
  id: string;
  objective: string;
  task?: string;
  createdAt: string;
  attachments?: MessageAttachment[];
}

export interface ExecutionPhase {
  id: string;
  label: string;
  instruction: string;
  provider: ProviderKind;
}

export type SubagentTaskStatus = 'pending' | 'ready' | 'running' | 'blocked' | 'completed' | 'failed';
export interface SharedWorkContract { id: string; description: string; ownerTaskId: string; consumers: string[]; acceptance: string[]; }
export interface SubagentTask {
  id: string; title: string; objective: string; provider: ProviderKind; dependencies: string[];
  dependencyDetails?: Array<{ taskId: string; kind: 'contract' | 'artifact'; reason: string; requiredArtifact?: string }>;
  ownedPaths: string[]; contractIds: string[]; steps?: string[]; acceptance: string[]; status: SubagentTaskStatus;
}
export interface SubagentReport {
  taskId: string; status: 'completed' | 'blocked' | 'failed' | 'change-request'; summary: string;
  changedFiles: string[]; verification: string[]; blockers: string[];
  requests: Array<{ targetTaskId?: string; contractId?: string; reason: string; proposedChange?: string }>;
}
export interface ParallelAgentState {
  id: string; kind: 'orchestrator' | 'subagent'; provider: ProviderKind; model: string; taskId?: string;
  taskLabel: string; status: SubagentTaskStatus | 'waiting'; progress?: string; usage: Usage;
}
export interface OrchestrationPlan { id: string; objective: string; attachments?: MessageAttachment[]; contracts: SharedWorkContract[]; tasks: SubagentTask[]; }

export interface Session {
  schemaVersion: 1;
  id: string;
  workspace: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  mode: ModelMode;
  /** Agent profile selected for this session (persisted across resumes). */
  agent?: string;
  messages: Message[];
  routing: RoutingEvent[];
  toolSummaries: string[];
  queuedRuns?: QueuedRun[];
  executionRuns?: ExecutionRunUsage[];
  taskState: { objective?: string; facts: string[]; unresolvedErrors: string[]; verifiedOutcomes: string[]; contextSummary?: string; summaryCursor?: number; memoryEntries?: MemoryEntry[] };
  usage: UsageLedger;
}

export type AgentEvent =
  | { type: 'run-started'; sessionId: string; mode: ModelMode }
  | { type: 'execution-plan'; phases: Array<{ label: string; provider: ProviderKind }> }
  | { type: 'conceptual-design'; content: string }
  | { type: 'provider-selected'; provider: ProviderKind; reason: string }
  | { type: 'text-delta'; provider: ProviderKind; delta: string }
  | { type: 'reasoning-delta'; provider: ProviderKind; delta: string }
  | { type: 'progress'; provider: ProviderKind; message: string }
  | { type: 'provider-tool'; provider: ProviderKind; name: string; input: unknown; output: string; ok: boolean }
  | { type: 'iteration-completed'; provider: ProviderKind; message: string; hasToolCalls: boolean }
  | { type: 'finalization-started'; provider: ProviderKind; reason: 'iteration-limit' }
  | { type: 'tool-started'; name: string; input: unknown }
  | { type: 'approval-required'; request: ApprovalRequest }
  | { type: 'tool-finished'; name: string; input: unknown; result: ToolResult }
  | { type: 'routing'; event: RoutingEvent }
  | { type: 'context-status'; characters: number; maximum: number; messages: number; originalMessages: number; compacted: boolean }
  | { type: 'context-compacted'; summary: string; source: 'local' | 'cloud'; messages: number }
  | { type: 'memory-updated'; summary: string; entries: number }
  | { type: 'instructions-updated'; sources: string[] }
  | { type: 'subagent-started'; sessionID: string; agent: string; description?: string }
  | { type: 'subagent-update'; sessionID: string; agent: string; status: 'running' | 'completed' | 'failed'; message: string }
  | { type: 'formatted'; path: string; command: string; ok: boolean; output?: string; error?: string }
  | { type: 'usage-updated'; usage: UsageLedger }
  | { type: 'verification'; message: string; ok: boolean; skipped?: boolean }
  | { type: 'error'; message: string; recoverable: boolean }
  | { type: 'run-finished'; sessionId: string; result: string; provider: ProviderKind };

export type OrchestrationEvent =
  | { type: 'planner-started' }
  | { type: 'planner-reasoning-delta'; delta: string }
  | { type: 'planner-retrying'; reason: string; attempt: number }
  | { type: 'planner-finished'; tasks: number; usage?: Usage; durationMs: number; requests: number }
  | { type: 'planner-failed'; reason: string }
  | { type: 'orchestration-planned'; runId: string; planPath: string; tasks: SubagentTask[]; contracts: SharedWorkContract[]; concurrency: number }
  | { type: 'parallel-agent-updated'; runId: string; agent: ParallelAgentState }
  | { type: 'parallel-agent-event'; runId: string; agentId: string; taskId: string; event: AgentEvent }
  | { type: 'integration-started'; runId: string }
  | { type: 'orchestration-finished'; runId: string; reports: SubagentReport[]; result: string };

export const createId = (): string => crypto.randomUUID();
export const nowIso = (): string => new Date().toISOString();

export const emptyUsageLedger = (): UsageLedger => ({
  localRequests: 0,
  cloudRequests: 0,
  cloudEscalations: 0,
  localDurationMs: 0,
  cloudDurationMs: 0,
  localTokens: {},
  cloudTokens: {},
  escalationReasons: [],
  completed: false,
});
