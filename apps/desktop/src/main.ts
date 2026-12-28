import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { configSchema, loadConfig, type LiminalConfig } from '@liminal/config';
import { AgentEngine, AgentRegistry, BackgroundProcessManager, createDefaultTools, createMcpResourceTool, createMcpTools, createPatchTool, createQuestionTool, createSkillTool, McpManager, MultiAgentOrchestrator, PluginManager, RememberingApprovalHandler, resolveWebsearchProvider, SessionStore, SkillCatalog, ToolRegistry } from '@liminal/core';
import { CodexCliProvider, LocalOpenAIProvider, type LocalContextInspection } from '@liminal/providers';
import type { AgentEvent, ApprovalHandler, ApprovalRequest, ExecutionParticipantUsage, ExecutionRunUsage, MessageAttachment, ModelMode, OrchestrationEvent, OrchestrationPlan, ProviderKind, QueuedRun, QuestionAnswer, QuestionHandler, QuestionSpec, Session, ToolSpec, Usage, UsageLedger } from '@liminal/shared';
import type { DesktopEvent, DesktopSnapshot } from './contracts.js';
import { needsModelPlan } from './planning.js';

let mainWindow: BrowserWindow | undefined;
let workspace = process.cwd();
let workspaceSelected = false;
let config: LiminalConfig;
let engine: AgentEngine;
let sessions: SessionStore;
let activeSession: Session | undefined;
let activeRun: AbortController | undefined;
let activeRunTask: Promise<void> | undefined;
let approvals: RememberingApprovalHandler;
let runtimeTools: ToolRegistry;
let skillCatalog: SkillCatalog | undefined;
let agentRegistry: AgentRegistry | undefined;
/** Agent picked from the composer; wins over the persisted session agent. */
let selectedAgent: string | undefined;
let mcpManager: McpManager | undefined;
let pluginManager: PluginManager | undefined;
let mcpTools: ToolSpec[] = [];
let runtimeGeneration = 0;
let drainQueueAfterRun = true;
let knownWorkspaces: string[] = [];
let localInspection: LocalContextInspection = { ok: false, detail: 'Not checked yet' };
const pendingApprovals = new Map<string, (approved: boolean) => void>();
const pendingQuestions = new Map<string, (answers: QuestionAnswer[] | undefined) => void>();
const pendingOrchestrationPlans = new Map<string, { plan: OrchestrationPlan; resolve: (plan?: OrchestrationPlan) => void }>();
const pendingSubagentRetries = new Map<string, (retry: boolean) => void>();

const usageDelta = (current: Usage, baseline: Usage): Usage => {
  const delta: Usage = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cachedInputTokens'] as const) {
    if (current[key] !== undefined) {
      const previous = baseline[key] ?? 0;
      delta[key] = current[key]! >= previous ? current[key]! - previous : current[key]!;
    }
  }
  return delta;
};

class ExecutionUsageCollector {
  readonly record: ExecutionRunUsage;
  private readonly participants = new Map<string, ExecutionParticipantUsage>();
  private readonly baselines: UsageLedger;
  private readonly providers = new Map<string, ProviderKind>();
  private readonly lastLedgers = new Map<string, UsageLedger>();
  constructor(run: QueuedRun, baseline: UsageLedger) {
    this.baselines = structuredClone(baseline);
    const now = new Date().toISOString();
    this.record = { id: run.id, objective: run.objective, startedAt: now, finishedAt: now, status: 'completed', totalDurationMs: 0, approvalWaitMs: 0, participants: [] };
  }
  addApprovalWait(durationMs: number): void { this.record.approvalWaitMs += Math.max(0, durationMs); }
  private participant(id: string, label: string, role: ExecutionParticipantUsage['role'], provider: ProviderKind, model?: string): ExecutionParticipantUsage {
    let value = this.participants.get(id);
    if (!value) {
      value = { id, label, role, provider, model: model ?? (provider === 'local' ? config.model.local.model : config.model.cloud.model ?? 'Codex default'), startedAt: new Date().toISOString(), durationMs: 0, requests: 0, toolCalls: 0, failedToolCalls: 0, tokens: {} };
      this.participants.set(id, value);
    }
    return value;
  }
  private updateLedger(id: string, label: string, role: ExecutionParticipantUsage['role'], provider: ProviderKind, ledger: UsageLedger, baseline?: UsageLedger): void {
    const value = this.participant(id, label, role, provider);
    const previousLedger = this.lastLedgers.get(id) ?? baseline;
    const currentTokens = provider === 'local' ? ledger.localTokens : ledger.cloudTokens;
    const previousTokens = previousLedger ? (provider === 'local' ? previousLedger.localTokens : previousLedger.cloudTokens) : {};
    const tokenIncrement = usageDelta(currentTokens, previousTokens);
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cachedInputTokens'] as const) {
      if (tokenIncrement[key] !== undefined) value.tokens[key] = (value.tokens[key] ?? 0) + tokenIncrement[key]!;
    }
    const requests = provider === 'local' ? ledger.localRequests : ledger.cloudRequests;
    const previousRequests = previousLedger ? (provider === 'local' ? previousLedger.localRequests : previousLedger.cloudRequests) : 0;
    value.requests += requests >= previousRequests ? requests - previousRequests : requests;
    const duration = provider === 'local' ? ledger.localDurationMs : ledger.cloudDurationMs;
    const previousDuration = previousLedger ? (provider === 'local' ? previousLedger.localDurationMs : previousLedger.cloudDurationMs) : 0;
    value.modelDurationMs = (value.modelDurationMs ?? 0) + (duration >= previousDuration ? duration - previousDuration : duration);
    this.lastLedgers.set(id, structuredClone(ledger));
  }
  observeAgent(event: AgentEvent, id = 'main', label = 'Agente principal', role: ExecutionParticipantUsage['role'] = 'agent', baseline = this.baselines): void {
    if (event.type === 'provider-selected') {
      this.providers.set(id, event.provider);
      const participant = this.participant(`${id}-${event.provider}`, label, role, event.provider);
      delete participant.finishedAt;
    }
    if (event.type === 'usage-updated') {
      for (const provider of ['local', 'cloud'] as const) {
        const requests = provider === 'local' ? event.usage.localRequests : event.usage.cloudRequests;
        const baseRequests = provider === 'local' ? baseline.localRequests : baseline.cloudRequests;
        if (requests > baseRequests) this.updateLedger(`${id}-${provider}`, label, role, provider, event.usage, baseline);
      }
    }
    const provider = 'provider' in event ? event.provider : this.providers.get(id) ?? 'local';
    if (event.type === 'tool-started') this.participant(`${id}-${provider}`, label, role, provider).toolCalls++;
    if (event.type === 'tool-finished' && !event.result.ok) this.participant(`${id}-${provider}`, label, role, provider).failedToolCalls++;
    if (event.type === 'run-finished' || event.type === 'error') {
      for (const item of this.participants.values()) if (item.id.startsWith(`${id}-`) && !item.finishedAt) item.finishedAt = new Date().toISOString();
    }
  }
  observeOrchestration(event: OrchestrationEvent): void {
    if (event.type === 'planner-finished') {
      const item = this.participant('planner-local', 'Planificador', 'planner', 'local');
      item.tokens = event.usage ?? {}; item.requests = event.requests; item.durationMs = event.durationMs; item.modelDurationMs = event.durationMs; item.finishedAt = new Date().toISOString();
    }
    if (event.type === 'parallel-agent-updated') this.providers.set(event.agent.id, event.agent.provider);
    if (event.type === 'parallel-agent-event') {
      const role = event.agentId === 'orchestrator' ? 'orchestrator' : 'subagent';
      const label = event.agentId === 'orchestrator' ? 'Integración final' : event.agentId.replace(/^agent-/, 'Subagente · ');
      const emptyBaseline: UsageLedger = { localRequests: 0, cloudRequests: 0, cloudEscalations: 0, localDurationMs: 0, cloudDurationMs: 0, localTokens: {}, cloudTokens: {}, escalationReasons: [], completed: false };
      this.observeAgent(event.event, event.agentId, label, role, event.agentId === 'orchestrator' ? this.baselines : emptyBaseline);
    }
  }
  finish(status: ExecutionRunUsage['status']): ExecutionRunUsage {
    const finished = new Date(); const started = Date.parse(this.record.startedAt);
    this.record.finishedAt = finished.toISOString(); this.record.status = status; this.record.totalDurationMs = Math.max(0, finished.getTime() - started);
    for (const item of this.participants.values()) {
      item.finishedAt ??= this.record.finishedAt;
      if (item.role !== 'planner') item.durationMs = Math.max(0, Date.parse(item.finishedAt) - Date.parse(item.startedAt));
    }
    this.record.participants = [...this.participants.values()];
    return this.record;
  }
}

let activeUsageCollector: ExecutionUsageCollector | undefined;
const supportedImageTypes = new Set<MessageAttachment['mimeType']>(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const validateImageAttachments = (value: unknown): MessageAttachment[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4) throw new Error('Attach at most 4 images');
  let total = 0;
  return value.map((item, index) => {
    const attachment = item as Partial<MessageAttachment>;
    if (typeof attachment.id !== 'string' || typeof attachment.name !== 'string' || typeof attachment.mimeType !== 'string' || typeof attachment.dataUrl !== 'string' || typeof attachment.size !== 'number') throw new Error(`Invalid image attachment ${index + 1}`);
    if (!supportedImageTypes.has(attachment.mimeType as MessageAttachment['mimeType'])) throw new Error(`Unsupported image type: ${attachment.mimeType}`);
    const prefix = `data:${attachment.mimeType};base64,`;
    if (!attachment.dataUrl.startsWith(prefix)) throw new Error(`Invalid image data: ${attachment.name}`);
    const actualSize = Buffer.from(attachment.dataUrl.slice(prefix.length), 'base64').byteLength;
    if (actualSize !== attachment.size || actualSize > 8 * 1024 * 1024) throw new Error(`${attachment.name} exceeds the 8 MB image limit or is incomplete`);
    total += actualSize;
    if (total > 20 * 1024 * 1024) throw new Error('Attached images exceed the 20 MB total limit');
    return { id: attachment.id.slice(0, 100), name: path.basename(attachment.name).slice(0, 200), mimeType: attachment.mimeType as MessageAttachment['mimeType'], dataUrl: attachment.dataUrl, size: actualSize };
  });
};

app.setAppUserModelId('dev.liminal.desktop');

const registryPath = (): string => path.join(app.getPath('userData'), 'projects.json');
const loadWorkspaceRegistry = async (): Promise<void> => {
  try {
    const value = JSON.parse(await readFile(registryPath(), 'utf8')) as unknown;
    knownWorkspaces = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map((item) => path.resolve(item)) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Could not load project registry', error);
  }
};
const isRuntimeDirectory = (candidate: string): boolean => {
  if (!app.isPackaged) return false;
  const relativeToTemp = path.relative(path.resolve(app.getPath('temp')), path.resolve(candidate));
  return relativeToTemp === '' || (!relativeToTemp.startsWith('..') && !path.isAbsolute(relativeToTemp));
};
const initialWorkspace = async (): Promise<string | undefined> => {
  for (const candidate of knownWorkspaces) {
    if (isRuntimeDirectory(candidate)) continue;
    try { if ((await stat(candidate)).isDirectory()) return candidate; } catch { /* stale project entries are skipped */ }
  }
  return undefined;
};
const rememberWorkspace = async (value: string): Promise<void> => {
  const resolved = path.resolve(value);
  knownWorkspaces = [resolved, ...knownWorkspaces.filter((item) => path.resolve(item) !== resolved)];
  await writeFile(registryPath(), JSON.stringify(knownWorkspaces, null, 2), 'utf8');
};
const storeForWorkspace = async (value: string): Promise<SessionStore> => {
  const resolved = path.resolve(value);
  const projectConfig = resolved === workspace && config ? config : await loadConfig(resolved);
  return new SessionStore(path.resolve(resolved, projectConfig.sessions.directory));
};
const listAllSessions = async () => {
  const groups = await Promise.all(knownWorkspaces.map(async (project) => {
    try { return await (await storeForWorkspace(project)).list(); } catch { return []; }
  }));
  return groups.flat().sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
};
const listEligibleProjects = async () => {
  const projects = await Promise.all(knownWorkspaces.map(async (project) => {
    try {
      const store = await storeForWorkspace(project);
      const summaries = await store.list();
      for (const summary of summaries) if ((await store.load(summary.id)).messages.length > 0) return { workspace: project, name: path.basename(project) };
    } catch { /* missing or unreadable projects stay out of the picker */ }
    return undefined;
  }));
  return projects.filter((project): project is { workspace: string; name: string } => project !== undefined);
};

const send = (event: DesktopEvent): void => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('liminal:event', event);
};

// Background shell processes (T3): completion is surfaced as an activity event.
const backgroundManager = new BackgroundProcessManager({
  onFinish: (notification) => send({ type: 'background', notification }),
});

const denyPendingApprovals = (): void => {
  for (const resolve of pendingApprovals.values()) resolve(false);
  pendingApprovals.clear();
  // T1: dismissed questions cancel the run's pending interaction.
  for (const resolve of pendingQuestions.values()) resolve(undefined);
  pendingQuestions.clear();
};
const cancelPendingRunPlans = (): void => {
  for (const pending of pendingOrchestrationPlans.values()) pending.resolve(undefined);
  pendingOrchestrationPlans.clear();
  for (const resolve of pendingSubagentRetries.values()) resolve(false);
  pendingSubagentRetries.clear();
};

const stopActiveRun = async (drainQueue = false): Promise<void> => {
  drainQueueAfterRun = drainQueue;
  activeRun?.abort();
  denyPendingApprovals();
  cancelPendingRunPlans();
  backgroundManager.cancelAll();
  await activeRunTask;
  drainQueueAfterRun = true;
};

class DesktopApprovals implements ApprovalHandler {
  approve(request: ApprovalRequest): Promise<boolean> {
    const id = randomUUID();
    send({ type: 'approval', id, request });
    return new Promise((resolve) => pendingApprovals.set(id, resolve));
  }
}

/** T1: structured questions rendered by the renderer; undefined answers mean dismissed. */
class DesktopQuestions implements QuestionHandler {
  ask(questions: QuestionSpec[]): Promise<QuestionAnswer[] | undefined> {
    const id = randomUUID();
    send({ type: 'question', id, questions });
    return new Promise((resolve) => pendingQuestions.set(id, resolve));
  }
}

const localProvider = (timeoutMs?: number) => new LocalOpenAIProvider({
  ...config.model.local,
  timeoutMs: timeoutMs ?? config.model.local.requestTimeoutMs,
  ...(config.logging.providerDebug.enabled ? { debugTrace: { directory: path.resolve(workspace, config.logging.providerDebug.directory) } } : {}),
});

const confirmOrchestrationPlan = (plan: OrchestrationPlan, signal: AbortSignal): Promise<OrchestrationPlan | undefined> => {
  const id = randomUUID();
  send({ type: 'orchestration-plan', id, plan, reason: 'Qwen inspected the project and divided independent work by component, dependency, contract, and file ownership.' });
  return new Promise((resolve) => {
    const finish = (accepted?: OrchestrationPlan) => { signal.removeEventListener('abort', cancel); pendingOrchestrationPlans.delete(id); resolve(accepted); };
    const cancel = () => finish(undefined);
    pendingOrchestrationPlans.set(id, { plan, resolve: finish });
    signal.addEventListener('abort', cancel, { once: true });
  });
};

const initialize = async (nextWorkspace: string, selected = true): Promise<void> => {
  const generation = ++runtimeGeneration;
  workspace = path.resolve(nextWorkspace);
  workspaceSelected = selected;
  config = await loadConfig(workspace);
  localInspection = await localProvider(2_500).inspectContext(AbortSignal.timeout(2_500));
  if (config.model.local.autoDetectContextSize && localInspection.contextSize) config.model.local.contextSize = localInspection.contextSize;
  if (config.model.local.autoDetectTemperature && localInspection.temperature !== undefined) config.model.local.temperature = localInspection.temperature;
  sessions = new SessionStore(path.resolve(workspace, config.sessions.directory));
  const cloud = new CodexCliProvider({
    executable: config.model.cloud.executable,
    timeoutMs: config.model.cloud.timeoutMs,
    ...(config.model.cloud.model ? { model: config.model.cloud.model } : {}),
  });
  approvals = new RememberingApprovalHandler(new DesktopApprovals());
  skillCatalog = await SkillCatalog.discover(workspace, config.skills);
  agentRegistry = await AgentRegistry.discover(workspace, config.agents);
  if (selectedAgent && !agentRegistry.get(selectedAgent)) selectedAgent = undefined;
  await mcpManager?.disconnect().catch(() => undefined);
  mcpManager = await McpManager.connect(config.mcp, { maxOutputCharacters: config.context.maxToolOutputCharacters, approvals });
  mcpTools = config.permissions.mcp === 'deny' ? [] : [...createMcpTools(mcpManager), createMcpResourceTool(mcpManager)];
  // X4: plugins (.opencode/plugins/ + config `plugins`); a broken plugin warns but never blocks.
  pluginManager?.dispose();
  pluginManager = await PluginManager.create(workspace, config.plugins, {
    maxOutput: config.context.maxToolOutputCharacters,
    onIssue: (issue) => console.warn(`[plugin] ${issue.source}: ${issue.message}`),
    // X4.5 hot reload: swap plugin tools in the running registry.
    onReload: (manager) => { runtimeTools?.replacePluginTools(manager.tools()); },
  });
  runtimeTools = new ToolRegistry([...createDefaultTools(config.context.maxToolOutputCharacters, backgroundManager, { websearch: resolveWebsearchProvider(config.websearch) }), createPatchTool(config.context.maxToolOutputCharacters), createQuestionTool(new DesktopQuestions()), ...(skillCatalog.size || mcpManager.skills().length ? [createSkillTool(skillCatalog, { manager: mcpManager })] : []), ...mcpTools, ...pluginManager.tools()], {
    read: config.permissions.read,
    write: config.permissions.fileEdits,
    shell: config.permissions.shell,
    git: config.permissions.git,
    cloud: config.permissions.cloud,
    mcp: config.permissions.mcp,
    plugin: config.permissions.plugin,
    web: config.permissions.web,
  }, approvals);
  engine = new AgentEngine({
    config,
    local: localProvider(),
    cloud,
    tools: runtimeTools,
    sessions,
    approvals,
    skills: skillCatalog,
    mcp: mcpManager,
    ...(pluginManager ? { plugins: pluginManager } : {}),
    ...(agentRegistry ? { agents: agentRegistry } : {}),
    onEvent: (event: AgentEvent) => {
      activeUsageCollector?.observeAgent(event);
      if (generation === runtimeGeneration && event.type !== 'approval-required') send({ type: 'agent', event });
    },
  });
  pluginManager.watch();
  activeSession = undefined;
  if (workspaceSelected) await rememberWorkspace(workspace);
};

const snapshot = async (): Promise<DesktopSnapshot> => {
  const listedSessions = await sessions.list();
  return {
    workspace,
    workspaceName: workspaceSelected ? path.basename(workspace) : 'Choose a project',
    workspaceSelected,
    mode: engine.getMode(),
    sessions: workspaceSelected ? listedSessions.filter((session) => path.resolve(session.workspace) === workspace) : [],
    allSessions: await listAllSessions(),
    projects: await listEligibleProjects(),
    ...(activeSession ? { activeSession } : {}),
    grantedPermissions: approvals.granted(),
    localHealth: localInspection,
    mcpServers: mcpManager?.statuses() ?? [],
    agents: agentRegistry?.list().filter((item) => !item.hidden) ?? [],
    activeAgent: selectedAgent ?? activeSession?.agent ?? config.default_agent ?? 'build',
    config,
  };
};

const createWindow = async (): Promise<void> => {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 820,
    minHeight: 620,
    title: 'Liminal',
    icon: path.join(import.meta.dirname, 'assets', 'liminalsmall.png'),
    backgroundColor: '#f7f6f2',
    show: false,
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/(docs\.liminal\.dev|github\.com)\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  await mainWindow.loadFile(path.join(import.meta.dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow?.show());
};

ipcMain.handle('liminal:snapshot', snapshot);
ipcMain.handle('liminal:workspace-open', async () => {
  const choice = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'], title: 'Open a project in Liminal' });
  if (choice.canceled || !choice.filePaths[0]) return undefined;
  await stopActiveRun();
  await initialize(choice.filePaths[0]);
  return snapshot();
});
ipcMain.handle('liminal:workspace-select', async (_event, value: unknown) => {
  if (typeof value !== 'string') throw new Error('Invalid project path');
  const target = path.resolve(value);
  if (!knownWorkspaces.some((item) => path.resolve(item) === target)) throw new Error('Unknown project');
  await stopActiveRun();
  await initialize(target);
  return snapshot();
});
ipcMain.handle('liminal:session-new', async () => { activeSession = undefined; return snapshot(); });
ipcMain.handle('liminal:session-load', async (_event, value: unknown) => {
  const parsed = value as { id?: unknown; workspace?: unknown };
  if (typeof parsed?.id !== 'string' || typeof parsed.workspace !== 'string') throw new Error('Invalid session selection');
  const targetWorkspace = path.resolve(parsed.workspace);
  if (targetWorkspace !== workspace) { await stopActiveRun(); await initialize(targetWorkspace); }
  const loaded = await sessions.load(parsed.id);
  if (path.resolve(loaded.workspace) !== workspace) throw new Error('Session belongs to another workspace');
  activeSession = loaded;
  // Resuming preserves the session's agent; the composer override follows it.
  selectedAgent = loaded.agent;
  engine.setMode(loaded.mode);
  return snapshot();
});
ipcMain.handle('liminal:session-delete', async (_event, value: unknown) => {
  const parsed = value as { id?: unknown; workspace?: unknown };
  if (typeof parsed?.id !== 'string' || typeof parsed.workspace !== 'string') throw new Error('Invalid session selection');
  await (await storeForWorkspace(parsed.workspace)).delete(parsed.id);
  if (activeSession?.id === parsed.id && path.resolve(parsed.workspace) === workspace) activeSession = undefined;
  return snapshot();
});
ipcMain.handle('liminal:message-delete', async (_event, value: unknown) => {
  if (typeof value !== 'string') throw new Error('Invalid message identifier');
  if (activeRun) throw new Error('Stop the active run before deleting a message');
  if (!activeSession) throw new Error('No active conversation');
  const target = activeSession.messages.find((item) => item.id === value);
  if (!target || (target.role !== 'user' && target.role !== 'assistant')) throw new Error('Message not found');
  const toolCallIds = new Set(target.toolCalls?.map((call) => call.id) ?? []);
  activeSession.messages = activeSession.messages.filter((item) => item.id !== value && !(item.toolCallId && toolCallIds.has(item.toolCallId)));
  delete activeSession.taskState.contextSummary;
  delete activeSession.taskState.memoryEntries;
  activeSession.taskState.summaryCursor = 0;
  await sessions.save(activeSession);
  return snapshot();
});
ipcMain.handle('liminal:mode-set', (_event, mode: unknown) => {
  if (mode !== 'auto' && mode !== 'local' && mode !== 'cloud') throw new Error('Invalid model mode');
  engine.setMode(mode as ModelMode);
  config.model.mode = mode as ModelMode;
  return engine.getMode();
});
ipcMain.handle('liminal:agent-select', async (_event, value: unknown) => {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new Error('Invalid agent selection');
  const id = typeof value === 'string' && value.trim() ? value.trim() : undefined;
  if (id && !agentRegistry?.get(id)) throw new Error(`Unknown or disabled agent: ${id}`);
  selectedAgent = id;
  // Selecting an agent persists on the session but never changes its model mode.
  if (activeSession) {
    if (id) activeSession.agent = id; else delete activeSession.agent;
    await sessions.save(activeSession);
  }
  return snapshot();
});
const launchRun = (run: QueuedRun, fromQueue = false): void => {
  const generation = runtimeGeneration;
  const usageCollector = new ExecutionUsageCollector(run, activeSession!.usage);
  activeUsageCollector = usageCollector;
  let runStatus: ExecutionRunUsage['status'] = 'completed';
  activeRun = new AbortController();
  send({ type: 'run-state', running: true });
  if (fromQueue) send({ type: 'queued-run-started', run });
  activeRunTask = (async () => {
    let preparedPlan: OrchestrationPlan | undefined;
    let preparedOrchestrator: MultiAgentOrchestrator | undefined;
    const complex = needsModelPlan(run.objective, run.task);
    const createOrchestrator = () => {
      const cloud = new CodexCliProvider({ executable: config.model.cloud.executable, timeoutMs: config.model.cloud.timeoutMs, ...(config.model.cloud.model ? { model: config.model.cloud.model } : {}) });
      const planner = new LocalOpenAIProvider({ ...config.model.local, enableThinking: true, timeoutMs: config.model.local.requestTimeoutMs });
      return new MultiAgentOrchestrator({
        config, local: localProvider(), planner, cloud, approvals, parentSessions: sessions,
        ...(agentRegistry ? { agents: agentRegistry } : {}),
        ...(skillCatalog ? { skills: skillCatalog } : {}),
        ...(mcpManager ? { mcpManager } : {}),
        ...(mcpTools.length ? { mcpTools } : {}),
        ...(localInspection.parallelSlots ? { detectedLocalSlots: localInspection.parallelSlots } : {}),
        retryFailedTask: (task, report) => {
          const id = randomUUID();
          send({ type: 'subagent-retry', id, taskId: task.id, title: task.title, error: report.summary });
          return new Promise((resolve) => pendingSubagentRetries.set(id, resolve));
        },
        onEvent: (event) => {
          usageCollector.observeOrchestration(event);
          if (generation === runtimeGeneration) send({ type: 'orchestration', event });
        },
      });
    };
    if (engine.getMode() === 'auto' && complex && config.orchestration.enabled) {
      preparedOrchestrator = createOrchestrator();
      try { preparedPlan = await preparedOrchestrator.prepare(run.objective, workspace, activeRun!.signal, run.attachments); }
      catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new Error(`Qwen could not prepare the subagent plan. ${error instanceof Error ? error.message : String(error)}`);
      }
      const approvalStarted = Date.now();
      preparedPlan = await confirmOrchestrationPlan(preparedPlan, activeRun!.signal);
      usageCollector.addApprovalWait(Date.now() - approvalStarted);
      if (!preparedPlan) {
        runStatus = 'cancelled';
        if (activeSession && !activeSession.messages.length && !(activeSession.queuedRuns?.length)) { await sessions.delete(activeSession.id).catch(() => undefined); activeSession = undefined; }
        send({ type: 'run-plan-cancelled' }); return;
      }
    }
    if (preparedPlan && preparedOrchestrator) {
      const result = await preparedOrchestrator.execute(preparedPlan, workspace, activeSession!, activeRun!.signal);
      activeSession = result.session;
      return;
    }
    const useSubagents = config.orchestration.enabled && engine.getMode() === 'local' && complex;
    if (useSubagents) {
      const orchestrator = createOrchestrator();
      const result = await orchestrator.run(run.objective, workspace, activeSession!, activeRun!.signal, run.attachments);
      activeSession = result.session;
      return;
    }
    const result = await engine.run(run.objective, { session: activeSession!, workspace, signal: activeRun!.signal, ...(run.task ? { task: run.task } : {}), ...(run.attachments?.length ? { attachments: run.attachments } : {}), ...(selectedAgent ? { agent: selectedAgent } : {}) });
    activeSession = result.session;
  })()
    .then(() => { if (generation === runtimeGeneration && activeSession) send({ type: 'session', session: activeSession }); })
    .catch(async (error) => {
      if (generation !== runtimeGeneration) return;
      if (error instanceof Error && error.name === 'AbortError') { runStatus = 'cancelled'; send({ type: 'run-plan-cancelled' }); return; }
      runStatus = 'failed';
      if (activeSession && !activeSession.messages.length && !(activeSession.queuedRuns?.length)) { await sessions.delete(activeSession.id).catch(() => undefined); activeSession = undefined; }
      send({ type: 'agent', event: { type: 'error', message: error instanceof Error ? error.message : String(error), recoverable: true } });
    })
    .finally(async () => {
      if (generation !== runtimeGeneration) return;
      if (activeSession) {
        activeSession.executionRuns ??= [];
        activeSession.executionRuns.push(usageCollector.finish(runStatus));
        if (activeSession.executionRuns.length > 100) activeSession.executionRuns.splice(0, activeSession.executionRuns.length - 100);
        await sessions.save(activeSession);
        send({ type: 'session', session: activeSession });
      }
      if (activeUsageCollector === usageCollector) activeUsageCollector = undefined;
      activeRun = undefined; activeRunTask = undefined;
      const next = drainQueueAfterRun ? activeSession?.queuedRuns?.shift() : undefined;
      if (next && activeSession) {
        await sessions.save(activeSession);
        send({ type: 'queue-updated', queuedRuns: [...(activeSession.queuedRuns ?? [])] });
        launchRun(next, true);
      } else send({ type: 'run-state', running: false });
    });
};
ipcMain.handle('liminal:run-start', async (_event, value: unknown) => {
  if (!workspaceSelected) throw new Error('Choose a project before starting a run');
  const parsed = value as { objective?: unknown; task?: unknown; attachments?: unknown };
  if ((typeof parsed?.objective !== 'string' || !parsed.objective.trim()) && !(Array.isArray(parsed?.attachments) && parsed.attachments.length)) throw new Error('Write an instruction or attach an image first');
  if (parsed.task !== undefined && typeof parsed.task !== 'string') throw new Error('Invalid task profile');
  const attachments = validateImageAttachments(parsed.attachments);
  const objective = typeof parsed.objective === 'string' && parsed.objective.trim() ? parsed.objective.trim() : 'Inspect the attached image and respond appropriately.';
  const run: QueuedRun = { id: randomUUID(), objective, ...(parsed.task ? { task: parsed.task } : {}), ...(attachments.length ? { attachments } : {}), createdAt: new Date().toISOString() };
  if (!activeSession) activeSession = await sessions.create(workspace, engine.getMode(), run.objective.slice(0, 80));
  if (activeRun) {
    activeSession.queuedRuns ??= [];
    if (activeSession.queuedRuns.length >= 3) throw new Error('The queue is full (maximum 3 messages)');
    activeSession.queuedRuns.push(run); await sessions.save(activeSession);
    send({ type: 'queue-updated', queuedRuns: [...activeSession.queuedRuns] });
    return { runId: run.id, queued: true };
  }
  launchRun(run);
  return { runId: run.id, queued: false };
});
ipcMain.handle('liminal:queue-remove', async (_event, value: unknown) => {
  if (typeof value !== 'string' || !activeSession) return;
  activeSession.queuedRuns = (activeSession.queuedRuns ?? []).filter((run) => run.id !== value);
  await sessions.save(activeSession);
  send({ type: 'queue-updated', queuedRuns: [...activeSession.queuedRuns] });
});
ipcMain.handle('liminal:run-cancel', async () => { await stopActiveRun(true); });
ipcMain.handle('liminal:approval-resolve', (_event, value: unknown) => {
  const parsed = value as { id?: unknown; approved?: unknown };
  if (typeof parsed?.id !== 'string' || typeof parsed.approved !== 'boolean') throw new Error('Invalid approval decision');
  pendingApprovals.get(parsed.id)?.(parsed.approved);
  pendingApprovals.delete(parsed.id);
});
ipcMain.handle('liminal:question-resolve', (_event, value: unknown) => {
  const parsed = value as { id?: unknown; answers?: unknown };
  if (typeof parsed?.id !== 'string') throw new Error('Invalid question decision');
  const answers = Array.isArray(parsed.answers) ? parsed.answers as QuestionAnswer[] : undefined;
  pendingQuestions.get(parsed.id)?.(answers);
  pendingQuestions.delete(parsed.id);
});
ipcMain.handle('liminal:orchestration-plan-resolve', (_event, value: unknown) => {
  const parsed = value as { id?: unknown; providers?: unknown };
  if (typeof parsed?.id !== 'string') throw new Error('Invalid orchestration plan decision');
  const pending = pendingOrchestrationPlans.get(parsed.id);
  if (!pending) return;
  if (parsed.providers === undefined) { pending.resolve(undefined); return; }
  if (!Array.isArray(parsed.providers) || parsed.providers.length !== pending.plan.tasks.length) throw new Error('Invalid orchestration provider assignments');
  const assignments = new Map<string, 'local' | 'cloud'>();
  for (const raw of parsed.providers) {
    const item = raw as { id?: unknown; provider?: unknown };
    if (typeof item.id !== 'string' || (item.provider !== 'local' && item.provider !== 'cloud')) throw new Error('Invalid orchestration provider assignment');
    if (!pending.plan.tasks.some((task) => task.id === item.id)) throw new Error(`Unknown orchestration task: ${item.id}`);
    if (item.provider === 'cloud' && (!config.model.cloud.enabled || config.permissions.cloud === 'deny')) throw new Error('Codex is disabled or denied in settings');
    assignments.set(item.id, item.provider);
  }
  if (assignments.size !== pending.plan.tasks.length) throw new Error('Each orchestration task requires one provider assignment');
  const accepted: OrchestrationPlan = { ...pending.plan, tasks: pending.plan.tasks.map((task) => ({ ...task, provider: assignments.get(task.id)! })) };
  if (accepted.tasks.some((task) => task.provider === 'cloud')) approvals.grant('cloud');
  pending.resolve(accepted);
});
ipcMain.handle('liminal:subagent-retry-resolve', (_event, value: unknown) => {
  const parsed = value as { id?: unknown; retry?: unknown };
  if (typeof parsed?.id !== 'string' || typeof parsed.retry !== 'boolean') throw new Error('Invalid subagent retry decision');
  const resolve = pendingSubagentRetries.get(parsed.id);
  if (!resolve) return;
  pendingSubagentRetries.delete(parsed.id); resolve(parsed.retry);
});
ipcMain.handle('liminal:permissions-clear', async () => { approvals.clear(); return snapshot(); });
ipcMain.handle('liminal:local-test', async (_event, value: unknown) => {
  const settings = value as { baseUrl?: unknown; model?: unknown };
  if (typeof settings?.baseUrl !== 'string' || typeof settings.model !== 'string' || !settings.model.trim()) throw new Error('Endpoint and model are required');
  new URL(settings.baseUrl);
  return new LocalOpenAIProvider({ ...config.model.local, baseUrl: settings.baseUrl, model: settings.model, timeoutMs: 5_000 }).inspectContext(AbortSignal.timeout(5_000));
});
ipcMain.handle('liminal:local-models', async (_event, value: unknown) => {
  const settings = value as { baseUrl?: unknown };
  if (typeof settings?.baseUrl !== 'string') throw new Error('Endpoint is required');
  new URL(settings.baseUrl);
  return new LocalOpenAIProvider({ ...config.model.local, baseUrl: settings.baseUrl, timeoutMs: 5_000 }).listModels(AbortSignal.timeout(5_000));
});
ipcMain.handle('liminal:workspace-inspect', async () => {
  if (!workspaceSelected) throw new Error('Choose a project before inspecting files');
  const context = { workspace };
  const [files, diff, status] = await Promise.all([
    runtimeTools.execute('list_directory', { path: '.', recursive: true, maxEntries: 1000 }, context),
    runtimeTools.execute('git_diff', {}, context),
    runtimeTools.execute('git_status', {}, context),
  ]);
  return { files: files.ok ? files.output.split(/\r?\n/).filter(Boolean) : [], diff: diff.output, gitStatus: status.output };
});
ipcMain.handle('liminal:file-read', async (_event, filePath: unknown) => {
  if (typeof filePath !== 'string') throw new Error('Invalid file path');
  const result = await runtimeTools.execute('read_file', { path: filePath, maxCharacters: 100_000 }, { workspace });
  if (!result.ok) throw new Error(result.output);
  return result.output;
});
ipcMain.handle('liminal:config-save', async (_event, value: unknown) => {
  if (!workspaceSelected) throw new Error('Choose a project before saving settings');
  if (activeRun) throw new Error('Stop the active run before changing settings');
  const next = configSchema.parse(value);
  const sessionId = activeSession?.id;
  await writeFile(path.join(workspace, 'liminal.config.json'), JSON.stringify(next, null, 2), 'utf8');
  await initialize(workspace);
  if (sessionId) activeSession = await sessions.load(sessionId).catch(() => undefined);
  return snapshot();
});

app.whenReady().then(async () => {
  await loadWorkspaceRegistry();
  const firstWorkspace = await initialWorkspace();
  if (firstWorkspace) await initialize(firstWorkspace);
  else {
    const placeholder = path.join(app.getPath('userData'), 'empty-workspace');
    await mkdir(placeholder, { recursive: true });
    await initialize(placeholder, false);
  }
  await createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) void createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  drainQueueAfterRun = false;
  activeRun?.abort();
  denyPendingApprovals();
  void mcpManager?.disconnect().catch(() => undefined);
});
