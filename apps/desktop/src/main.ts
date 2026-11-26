import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { configSchema, loadConfig, type LiminalConfig } from '@liminal/config';
import { AgentEngine, createDefaultTools, MultiAgentOrchestrator, RememberingApprovalHandler, SessionStore, ToolRegistry } from '@liminal/core';
import { CodexCliProvider, LocalOpenAIProvider, type LocalContextInspection } from '@liminal/providers';
import type { AgentEvent, ApprovalHandler, ApprovalRequest, ExecutionPhase, ModelMode, OrchestrationPlan, QueuedRun, Session } from '@liminal/shared';
import type { DesktopEvent, DesktopSnapshot } from './contracts.js';
import { groupExecutionPhases, needsModelPlan, parseExecutionPlan } from './planning.js';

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
let runtimeGeneration = 0;
let drainQueueAfterRun = true;
let knownWorkspaces: string[] = [];
let localInspection: LocalContextInspection = { ok: false, detail: 'Not checked yet' };
const pendingApprovals = new Map<string, (approved: boolean) => void>();
const pendingRunPlans = new Map<string, (phases?: ExecutionPhase[]) => void>();
const pendingOrchestrationPlans = new Map<string, { plan: OrchestrationPlan; resolve: (plan?: OrchestrationPlan) => void }>();
const pendingSubagentRetries = new Map<string, (retry: boolean) => void>();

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

const denyPendingApprovals = (): void => {
  for (const resolve of pendingApprovals.values()) resolve(false);
  pendingApprovals.clear();
};
const cancelPendingRunPlans = (): void => {
  for (const resolve of pendingRunPlans.values()) resolve(undefined);
  pendingRunPlans.clear();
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

const localProvider = (timeoutMs?: number) => new LocalOpenAIProvider({
  ...config.model.local,
  timeoutMs: timeoutMs ?? config.model.local.requestTimeoutMs,
  ...(config.logging.providerDebug.enabled ? { debugTrace: { directory: path.resolve(workspace, config.logging.providerDebug.directory) } } : {}),
});

const proposeExecutionPlan = async (objective: string, signal: AbortSignal): Promise<{ phases: ExecutionPhase[]; reason: string }> => {
  const started = Date.now();
  const planner = new LocalOpenAIProvider({ ...config.model.local, enableThinking: false, maxTokens: 1_200, timeoutMs: config.model.local.requestTimeoutMs });
  const result = await planner.generate({ workspace, signal, messages: [
    { id: 'routing-system', role: 'system', createdAt: new Date().toISOString(), content: `You route phases of a coding task between two providers. Local Qwen is best for repository inspection, planning, summarization, and routine verification. Cloud Codex is best for complex implementation, difficult debugging, broad refactors, and final code review. Use 2 to 4 concrete sequential phases; avoid unnecessary model switching. Return JSON only: {"reason":"one concise sentence","phases":[{"id":"inspect","label":"short user-facing label","instruction":"specific phase objective","provider":"local|cloud"}]}. Never grant permissions or include markdown.` },
    { id: 'routing-user', role: 'user', createdAt: new Date().toISOString(), content: `Cloud enabled: ${config.model.cloud.enabled ? 'yes' : 'no'}\nTask:\n${objective}` },
  ] });
  if (activeSession) {
    activeSession.usage.localRequests++;
    activeSession.usage.localDurationMs += Date.now() - started;
    if (result.usage?.inputTokens !== undefined) activeSession.usage.localTokens.inputTokens = (activeSession.usage.localTokens.inputTokens ?? 0) + result.usage.inputTokens;
    if (result.usage?.outputTokens !== undefined) activeSession.usage.localTokens.outputTokens = (activeSession.usage.localTokens.outputTokens ?? 0) + result.usage.outputTokens;
    if (result.usage?.totalTokens !== undefined) activeSession.usage.localTokens.totalTokens = (activeSession.usage.localTokens.totalTokens ?? 0) + result.usage.totalTokens;
  }
  const parsed = parseExecutionPlan(result.content);
  const cloudAvailable = config.model.cloud.enabled && config.permissions.cloud !== 'deny';
  return { phases: parsed.phases.map((phase) => cloudAvailable ? phase : { ...phase, provider: 'local' as const }), reason: parsed.reason };
};

const confirmExecutionPlan = (plan: { phases: ExecutionPhase[]; reason: string }, signal: AbortSignal): Promise<ExecutionPhase[] | undefined> => {
  const id = randomUUID();
  send({ type: 'run-plan', id, phases: plan.phases, reason: plan.reason });
  return new Promise((resolve) => {
    const finish = (phases?: ExecutionPhase[]) => { signal.removeEventListener('abort', cancel); pendingRunPlans.delete(id); resolve(phases); };
    const cancel = () => finish(undefined);
    pendingRunPlans.set(id, finish);
    signal.addEventListener('abort', cancel, { once: true });
  });
};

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
  runtimeTools = new ToolRegistry(createDefaultTools(config.context.maxToolOutputCharacters), {
    read: config.permissions.read,
    write: config.permissions.fileEdits,
    shell: config.permissions.shell,
    git: config.permissions.git,
    cloud: config.permissions.cloud,
  }, approvals);
  engine = new AgentEngine({
    config,
    local: localProvider(),
    cloud,
    tools: runtimeTools,
    sessions,
    approvals,
    onEvent: (event: AgentEvent) => { if (generation === runtimeGeneration && event.type !== 'approval-required') send({ type: 'agent', event }); },
  });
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
const launchRun = (run: QueuedRun, fromQueue = false): void => {
  const generation = runtimeGeneration;
  activeRun = new AbortController();
  send({ type: 'run-state', running: true });
  if (fromQueue) send({ type: 'queued-run-started', run });
  activeRunTask = (async () => {
    let phases: ExecutionPhase[] | undefined;
    let preparedPlan: OrchestrationPlan | undefined;
    let preparedOrchestrator: MultiAgentOrchestrator | undefined;
    const complex = needsModelPlan(run.objective, run.task);
    const createOrchestrator = () => {
      const cloud = new CodexCliProvider({ executable: config.model.cloud.executable, timeoutMs: config.model.cloud.timeoutMs, ...(config.model.cloud.model ? { model: config.model.cloud.model } : {}) });
      const planner = new LocalOpenAIProvider({ ...config.model.local, enableThinking: true, timeoutMs: config.model.local.requestTimeoutMs });
      return new MultiAgentOrchestrator({
        config, local: localProvider(), planner, cloud, approvals, parentSessions: sessions,
        ...(localInspection.parallelSlots ? { detectedLocalSlots: localInspection.parallelSlots } : {}),
        retryFailedTask: (task, report) => {
          const id = randomUUID();
          send({ type: 'subagent-retry', id, taskId: task.id, title: task.title, error: report.summary });
          return new Promise((resolve) => pendingSubagentRetries.set(id, resolve));
        },
        onEvent: (event) => { if (generation === runtimeGeneration) send({ type: 'orchestration', event }); },
      });
    };
    if (engine.getMode() === 'auto' && complex && config.orchestration.enabled) {
      preparedOrchestrator = createOrchestrator();
      try { preparedPlan = await preparedOrchestrator.prepare(run.objective, workspace, activeRun!.signal); }
      catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new Error(`Qwen could not prepare the subagent plan. ${error instanceof Error ? error.message : String(error)}`);
      }
      preparedPlan = await confirmOrchestrationPlan(preparedPlan, activeRun!.signal);
      if (!preparedPlan) {
        if (activeSession && !activeSession.messages.length && !(activeSession.queuedRuns?.length)) { await sessions.delete(activeSession.id).catch(() => undefined); activeSession = undefined; }
        send({ type: 'run-plan-cancelled' }); return;
      }
    } else if (engine.getMode() === 'auto' && complex) {
      let proposed: { phases: ExecutionPhase[]; reason: string };
      try { proposed = await proposeExecutionPlan(run.objective, activeRun!.signal); }
      catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new Error(`Qwen could not prepare the execution plan. ${error instanceof Error ? error.message : String(error)}`);
      }
      phases = await confirmExecutionPlan(proposed, activeRun!.signal);
      if (!phases) {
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
      const result = await orchestrator.run(run.objective, workspace, activeSession!, activeRun!.signal);
      activeSession = result.session;
      return;
    }
    if (!phases) {
      const result = await engine.run(run.objective, { session: activeSession!, workspace, signal: activeRun!.signal, ...(run.task ? { task: run.task } : {}) });
      activeSession = result.session;
      return;
    }
    const blocks = groupExecutionPhases(phases);
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index]!;
      if (activeRun!.signal.aborted) throw new DOMException('Agent run cancelled', 'AbortError');
      const visiblePhase: ExecutionPhase = { id: `block-${index + 1}`, label: block.label, instruction: block.instruction, provider: block.provider };
      send({ type: 'phase-started', phase: visiblePhase, index, total: blocks.length });
      const result = await engine.run(run.objective, {
        session: activeSession!, workspace, signal: activeRun!.signal, provider: block.provider,
        recordObjective: index === 0, phase: { label: block.label, instruction: block.instruction },
        ...(run.task ? { task: run.task } : {}),
      });
      activeSession = result.session;
    }
  })()
    .then(() => { if (generation === runtimeGeneration && activeSession) send({ type: 'session', session: activeSession }); })
    .catch(async (error) => {
      if (generation !== runtimeGeneration) return;
      if (error instanceof Error && error.name === 'AbortError') { send({ type: 'run-plan-cancelled' }); return; }
      if (activeSession && !activeSession.messages.length && !(activeSession.queuedRuns?.length)) { await sessions.delete(activeSession.id).catch(() => undefined); activeSession = undefined; }
      send({ type: 'agent', event: { type: 'error', message: error instanceof Error ? error.message : String(error), recoverable: true } });
    })
    .finally(async () => {
      if (generation !== runtimeGeneration) return;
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
  const parsed = value as { objective?: unknown; task?: unknown };
  if (typeof parsed?.objective !== 'string' || !parsed.objective.trim()) throw new Error('Write an instruction first');
  if (parsed.task !== undefined && typeof parsed.task !== 'string') throw new Error('Invalid task profile');
  const run: QueuedRun = { id: randomUUID(), objective: parsed.objective.trim(), ...(parsed.task ? { task: parsed.task } : {}), createdAt: new Date().toISOString() };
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
ipcMain.handle('liminal:run-plan-resolve', (_event, value: unknown) => {
  const parsed = value as { id?: unknown; phases?: unknown };
  if (typeof parsed?.id !== 'string') throw new Error('Invalid plan decision');
  const resolve = pendingRunPlans.get(parsed.id);
  if (!resolve) return;
  if (parsed.phases === undefined) { resolve(undefined); return; }
  if (!Array.isArray(parsed.phases)) throw new Error('Invalid execution plan');
  const phases = parsed.phases.map((phase, index) => {
    const item = phase as ExecutionPhase;
    if (typeof item.id !== 'string' || typeof item.label !== 'string' || typeof item.instruction !== 'string' || (item.provider !== 'local' && item.provider !== 'cloud')) throw new Error(`Invalid execution phase ${index + 1}`);
    if (item.provider === 'cloud' && (!config.model.cloud.enabled || config.permissions.cloud === 'deny')) throw new Error('Codex is disabled or denied in settings');
    return { id: item.id.slice(0, 40), label: item.label.slice(0, 100), instruction: item.instruction.slice(0, 800), provider: item.provider };
  });
  if (phases.length < 2 || phases.length > 4) throw new Error('Execution plan must contain 2 to 4 phases');
  if (phases.some((phase) => phase.provider === 'cloud')) approvals.grant('cloud');
  resolve(phases);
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
});
