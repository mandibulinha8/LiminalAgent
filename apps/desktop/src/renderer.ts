import type { AgentEvent, ExecutionPhase, ExecutionRunUsage, Message, MessageAttachment, ModelMode, OrchestrationEvent, ParallelAgentState, ProviderKind, QuestionAnswer, ToolResult, UsageLedger } from '@liminal/shared';
import type { LiminalConfig } from '@liminal/config';
import type { DesktopSnapshot, SessionSummary, WorkspaceInspection } from './contracts.js';

const $ = <T extends HTMLElement>(selector: string): T => document.querySelector(selector) as T;
const messages = $('#messages');
const prompt = $<HTMLTextAreaElement>('#prompt');
const sendButton = $<HTMLButtonElement>('#send');
const cancelButton = $<HTMLButtonElement>('#cancel-run');
const approval = $('#approval');
let running = false;
let assistant: HTMLElement | undefined;
let assistantText = '';
let reasoningText = '';
let reasoningStarted = 0;
let reasoningLive: HTMLDetailsElement | undefined;
let codexProgressSteps: HTMLElement[] = [];
let codexStarted = 0;
let localStarted = 0;
let activeSessionId: string | undefined;
let sessionsCache: SessionSummary[] = [];
let allSessionsCache: SessionSummary[] = [];
let projectsCache: DesktopSnapshot['projects'] = [];
let currentWorkspace = '';
let sidebarScope: 'project' | 'chats' = 'project';
let lastRun: { objective: string; task?: string; attachments?: MessageAttachment[] } | undefined;
let pendingAttachments: MessageAttachment[] = [];
let workspaceReady = false;
let currentConfig: LiminalConfig;
let currentUsage: UsageLedger | undefined;
let currentExecutionRuns: ExecutionRunUsage[] = [];
let currentLocalHealth: DesktopSnapshot['localHealth'] = { ok: false };
let inspection: WorkspaceInspection | undefined;
let autoFollow = true;
let activeActivityProvider: ProviderKind | undefined;
let runStartActivity: HTMLDetailsElement | undefined;
let queuedRuns: NonNullable<DesktopSnapshot['activeSession']>['queuedRuns'] = [];
let pendingOptimisticMessage: HTMLElement | undefined;
const parallelAgents = new Map<string, ParallelAgentState>();
type AgentTraceEntry = { kind: 'reasoning' | 'message' | 'progress' | 'tool'; title: string; detail: string; status?: 'running' | 'ok' | 'error' };
const parallelAgentTraces = new Map<string, AgentTraceEntry[]>();
const pendingAgentRetries = new Map<string, { id: string; error: string }>();
let agentBoard: HTMLDetailsElement | undefined;
let plannerBlock: HTMLDetailsElement | undefined;
let plannerReasoning = '';
let agentBoardRenderTimer: ReturnType<typeof setTimeout> | undefined;
const MAX_LIVE_TRACE_CHARACTERS = 24_000;

const ensurePlannerBlock = () => {
  if (plannerBlock?.isConnected) return plannerBlock;
  plannerBlock = document.createElement('details'); plannerBlock.className = 'planner-block'; plannerBlock.open = true;
  plannerBlock.innerHTML = '<summary><span class="mini-spinner" aria-hidden="true"></span><strong>Qwen está desgranando la tarea…</strong></summary><p>Analizando componentes, contratos, dependencias y propiedad de archivos.</p><pre hidden></pre>';
  messages.append(plannerBlock); scrollEnd(); return plannerBlock;
};

const ensureAgentBoard = () => {
  if (agentBoard?.isConnected) return agentBoard;
  agentBoard = document.createElement('details');
  agentBoard.id = 'agent-board'; agentBoard.className = 'agent-board'; agentBoard.open = true;
  agentBoard.innerHTML = '<summary><span><strong>Trabajo de subagentes</strong><small>Actividad en paralelo</small></span><span id="agent-board-summary"></span></summary><div id="agent-columns" class="agent-columns"></div>';
  if (assistant?.parentElement === messages) messages.insertBefore(agentBoard, assistant); else messages.append(agentBoard);
  return agentBoard;
};

const pushAgentTrace = (agentId: string, entry: AgentTraceEntry, append = false) => {
  const trace = parallelAgentTraces.get(agentId) ?? [];
  const last = trace.at(-1);
  if (append && last?.kind === entry.kind && last.title === entry.title) {
    last.detail += entry.detail;
    if (last.detail.length > MAX_LIVE_TRACE_CHARACTERS) last.detail = `[...contenido anterior oculto en la vista en vivo...]\n${last.detail.slice(-MAX_LIVE_TRACE_CHARACTERS)}`;
  }
  else trace.push(entry);
  if (trace.length > 120) trace.splice(0, trace.length - 120);
  parallelAgentTraces.set(agentId, trace);
};

const scheduleAgentBoardRender = (immediate = false) => {
  if (immediate) {
    if (agentBoardRenderTimer) clearTimeout(agentBoardRenderTimer);
    agentBoardRenderTimer = undefined; renderAgentBoard(); return;
  }
  if (agentBoardRenderTimer) return;
  // Streaming providers can emit many tiny deltas per second. Rebuilding every
  // agent column for each delta blocks Chromium's renderer while the run itself
  // continues in the main process. Coalesce those deltas into a modest UI rate.
  agentBoardRenderTimer = setTimeout(() => {
    agentBoardRenderTimer = undefined;
    renderAgentBoard();
  }, 120);
};

const renderAgentBoard = () => {
  const agents = [...parallelAgents.values()].sort((left, right) => left.kind === right.kind ? left.id.localeCompare(right.id) : left.kind === 'orchestrator' ? -1 : 1);
  if (!agents.length) { agentBoard?.remove(); agentBoard = undefined; return; }
  const board = ensureAgentBoard();
  const traceScroll = new Map<string, { top: number; follow: boolean }>();
  board.querySelectorAll<HTMLElement>('.agent-column').forEach((column) => {
    const trace = column.querySelector<HTMLElement>('.agent-trace'); const id = column.dataset.agent;
    if (trace && id) traceScroll.set(id, { top: trace.scrollTop, follow: trace.scrollHeight - trace.scrollTop - trace.clientHeight < 24 });
  });
  const workers = agents.filter((agent) => agent.kind === 'subagent');
  const activeWorkers = workers.filter((agent) => agent.status === 'running' || agent.status === 'ready').length;
  const coordinator = agents.find((agent) => agent.kind === 'orchestrator');
  const coordinatorLabel = coordinator?.status === 'running' ? 'integrando' : coordinator?.status === 'completed' ? 'completado' : 'en espera';
  board.querySelector<HTMLElement>('#agent-board-summary')!.textContent = `${activeWorkers} workers activos · coordinador ${coordinatorLabel}`;
  board.querySelector<HTMLElement>('#agent-columns')!.innerHTML = agents.map((agent) => {
    const tokenSum = (agent.usage.inputTokens ?? 0) + (agent.usage.outputTokens ?? 0);
    const tokens = agent.usage.totalTokens ?? (tokenSum || undefined);
    const trace = parallelAgentTraces.get(agent.id) ?? [];
    const activity = trace.length ? trace.map((entry) => `<div class="agent-trace-entry ${entry.kind}" data-status="${entry.status ?? ''}"><span class="trace-dot"></span><div><strong>${escapeHtml(entry.title)}</strong>${entry.detail ? entry.kind === 'tool' ? `<details><summary>Ver detalles</summary><pre>${escapeHtml(entry.detail)}</pre></details>` : `<p>${renderMarkdown(entry.detail)}</p>` : ''}</div></div>`).join('') : '<p class="agent-trace-empty">La actividad aparecerá aquí cuando empiece.</p>';
    const retry = agent.taskId ? pendingAgentRetries.get(agent.taskId) : undefined;
    const retryActions = retry ? `<div class="agent-retry"><p>${escapeHtml(retry.error)}</p><div><button type="button" data-subagent-retry="${escapeHtml(retry.id)}">Reintentar agente</button><button type="button" data-subagent-stop="${escapeHtml(retry.id)}">Detener ejecución</button></div></div>` : '';
    const headerLabel = agent.kind === 'orchestrator' ? 'Orquestador' : agent.id.startsWith('delegated-') ? 'Subagente delegado' : agent.id.replace(/^agent-/, '');
    return `<article class="agent-column" data-agent="${escapeHtml(agent.id)}" data-status="${agent.status}"><header><strong>${escapeHtml(headerLabel)}</strong><span class="agent-model ${agent.provider}">${agent.provider === 'local' ? 'Local · Qwen' : 'Cloud · Codex'}</span></header><p class="agent-task">${escapeHtml(agent.taskLabel)}</p><p class="agent-progress">${escapeHtml(agent.progress ?? 'En espera')}</p><div class="agent-trace" aria-label="Actividad de ${escapeHtml(agent.taskLabel)}">${activity}</div>${retryActions}<div class="agent-metrics"><span class="agent-status">${escapeHtml(agent.status)}</span><span>${tokens?.toLocaleString() ?? 'No reportados'} tokens</span></div></article>`;
  }).join('');
  board.querySelectorAll<HTMLElement>('.agent-column').forEach((column) => {
    const trace = column.querySelector<HTMLElement>('.agent-trace'); const state = column.dataset.agent ? traceScroll.get(column.dataset.agent) : undefined;
    if (!trace || !state) return;
    trace.scrollTop = state.follow ? trace.scrollHeight : Math.min(state.top, trace.scrollHeight - trace.clientHeight);
  });
};

const handleOrchestrationEvent = (event: OrchestrationEvent) => {
  if (event.type === 'planner-started') {
    if (assistant?.classList.contains('assistant-pending')) { assistant.remove(); assistant = undefined; assistantText = ''; }
    plannerReasoning = ''; plannerBlock?.remove(); plannerBlock = undefined; ensurePlannerBlock(); return;
  }
  if (event.type === 'planner-reasoning-delta') {
    plannerReasoning += event.delta; const block = ensurePlannerBlock(); const pre = block.querySelector('pre')!;
    pre.hidden = false; pre.textContent = plannerReasoning; pre.scrollTop = pre.scrollHeight; scrollEnd(); return;
  }
  if (event.type === 'planner-retrying') {
    const block = ensurePlannerBlock(); block.querySelector('p')!.textContent = `El primer desglose no era válido (${event.reason}). Qwen está preparando el intento ${event.attempt}.`; return;
  }
  if (event.type === 'planner-finished') {
    if (assistant?.classList.contains('assistant-pending')) { assistant.remove(); assistant = undefined; assistantText = ''; }
    const block = ensurePlannerBlock(); block.open = false;
    block.querySelector('summary')!.innerHTML = `<strong>Plan desgranado en ${event.tasks} ${event.tasks === 1 ? 'responsabilidad' : 'responsabilidades'}</strong>`;
    block.querySelector('p')!.textContent = 'Puedes expandir este bloque para revisar cómo se preparó el plan.'; return;
  }
  if (event.type === 'planner-failed') {
    if (assistant?.classList.contains('assistant-pending')) { assistant.remove(); assistant = undefined; assistantText = ''; }
    const block = ensurePlannerBlock(); block.open = true;
    block.querySelector('summary')!.innerHTML = '<strong>No se pudo preparar el plan</strong>';
    block.querySelector('p')!.textContent = event.reason; return;
  }
  if (event.type === 'orchestration-planned') {
    parallelAgents.clear(); parallelAgentTraces.clear(); pendingAgentRetries.clear(); agentBoard?.remove(); agentBoard = undefined;
    addActivity('Parallel plan created', `${event.tasks.length} tasks · concurrency ${event.concurrency}\n${event.planPath}`, 'ok', 'local');
    for (const task of event.tasks) {
      const waits = (task.dependencyDetails ?? []).map((detail) => `${detail.taskId}: ${detail.requiredArtifact ?? detail.reason}`).join('; ');
      parallelAgents.set(`agent-${task.id}`, { id: `agent-${task.id}`, kind: 'subagent', provider: task.provider, model: task.provider === 'local' ? currentConfig.model.local.model : currentConfig.model.cloud.model ?? 'Codex default', taskId: task.id, taskLabel: task.title, status: task.status, progress: task.dependencies.length ? `Waiting for ${waits || task.dependencies.join(', ')}` : 'Ready to run in parallel', usage: {} });
    }
    scheduleAgentBoardRender(true); return;
  }
  if (event.type === 'parallel-agent-updated') { parallelAgents.set(event.agent.id, event.agent); scheduleAgentBoardRender(); return; }
  if (event.type === 'parallel-agent-event') {
    const current = parallelAgents.get(event.agentId);
    if (current) {
      let progress = current.progress;
      if (event.event.type === 'tool-started') progress = `Running ${event.event.name}`;
      if (event.event.type === 'iteration-completed' && event.event.message.trim()) progress = event.event.message.trim().slice(0, 180);
      if (event.event.type === 'provider-selected') progress = event.event.reason;
      parallelAgents.set(event.agentId, { ...current, ...(progress ? { progress } : {}) });
    }
    if (event.event.type === 'reasoning-delta') pushAgentTrace(event.agentId, { kind: 'reasoning', title: 'Pensando', detail: event.event.delta }, true);
    if (event.event.type === 'text-delta') pushAgentTrace(event.agentId, { kind: 'message', title: current?.provider === 'cloud' ? 'Codex' : 'Qwen', detail: event.event.delta }, true);
    if (event.event.type === 'progress') pushAgentTrace(event.agentId, { kind: 'progress', title: 'Progreso', detail: event.event.message });
    if (event.event.type === 'provider-selected') pushAgentTrace(event.agentId, { kind: 'progress', title: 'Modelo seleccionado', detail: event.event.reason });
    if (event.event.type === 'tool-started') pushAgentTrace(event.agentId, { kind: 'tool', title: `Ejecutando ${event.event.name}`, detail: `Input\n${JSON.stringify(event.event.input, null, 2)}`, status: 'running' });
    if (event.event.type === 'tool-finished') pushAgentTrace(event.agentId, { kind: 'tool', title: `${event.event.name} ${event.event.result.ok ? 'completado' : 'falló'}`, detail: `Input\n${JSON.stringify(event.event.input, null, 2)}\n\nOutput\n${event.event.result.output}`, status: event.event.result.ok ? 'ok' : 'error' });
    if (event.event.type === 'iteration-completed' && event.event.message.trim()) pushAgentTrace(event.agentId, { kind: 'message', title: current?.provider === 'cloud' ? 'Codex' : 'Qwen', detail: event.event.message.trim() });
    scheduleAgentBoardRender(event.event.type === 'tool-finished');
    if (event.event.type === 'tool-finished') addActivity(`${event.agentId}: ${event.event.name} ${event.event.result.ok ? 'completed' : 'failed'}`, event.event.result.output, event.event.result.ok ? 'ok' : 'error', current?.provider);
    return;
  }
  if (event.type === 'integration-started') { addActivity('Final integration started', 'The orchestrator is validating contracts and the combined result.', 'tool', 'local'); return; }
  if (event.type === 'orchestration-finished') {
    assistant ??= addMessage('assistant'); assistant.classList.remove('assistant-pending'); assistantText = event.result; assistant.innerHTML = renderMarkdown(event.result);
    addActivity('Parallel run complete', `${event.reports.length} worker reports integrated`, 'ok', 'local'); scheduleAgentBoardRender(true); if (agentBoard) agentBoard.open = false;
  }
};

const setRunning = (value: boolean) => {
  running = value;
  $('#run-status').textContent = running ? 'Running' : 'Ready';
  prompt.disabled = !workspaceReady;
  sendButton.disabled = !workspaceReady;
  $<HTMLButtonElement>('#attach-image').disabled = !workspaceReady;
  cancelButton.hidden = !running;
  document.querySelectorAll<HTMLButtonElement>('[data-retry-run],[data-retry-cloud]').forEach((button) => { button.disabled = running; });
};
const renderQueue = () => {
  messages.querySelectorAll('.queued-message').forEach((element) => element.remove());
  for (const run of queuedRuns ?? []) {
    const element = document.createElement('section'); element.className = 'queued-message'; element.dataset.queuedRun = run.id;
    element.innerHTML = `<div><span>${escapeHtml(run.objective)}</span><small>En cola${run.attachments?.length ? ` · ${run.attachments.length} ${run.attachments.length === 1 ? 'imagen' : 'imágenes'}` : ''}</small></div><button type="button" data-remove-queued="${run.id}" aria-label="Remove queued message"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`;
    messages.append(element);
  }
  scrollEnd();
};
const retryButton = (canEscalate = false): string => `<div class="run-recovery"><button class="retry-run" type="button" data-retry-run ${running ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6.1 9a7 7 0 0 1 11.5-2L20 12M4 12l2.4 5a7 7 0 0 0 11.5-2"/></svg><span>Retry</span></button>${canEscalate ? `<button class="retry-run cloud-recovery" type="button" data-retry-cloud ${running ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18h10a4 4 0 0 0 .6-8A6 6 0 0 0 6.2 8.3 5 5 0 0 0 7 18Z"/></svg><span>Use Codex</span></button>` : ''}</div>`;
const renderRunError = (detail: string) => {
  assistant ??= addMessage('assistant'); assistant.classList.remove('assistant-pending');
  assistantText = `I couldn't complete that run. ${detail}`;
  assistant.innerHTML = `<div>${renderMarkdown(assistantText.replace('[context-compaction] ', ''))}</div>${retryButton(detail.includes('[context-compaction]'))}`;
  scrollEnd();
};

const escapeHtml = (value: string): string => value.replace(/[&<>'"]/g, (character) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' })[character]!);
const renderMarkdown = (value: string): string => {
  const escaped = escapeHtml(value);
  return escaped
    .replace(/```([\w-]*)\n([\s\S]*?)```/g, (_match, _language: string, code: string) => `<div class="code-bubble"><button class="code-copy" type="button" aria-label="Copy code" title="Copy code"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><span>Copy</span></button><pre class="message-code"><code>${code}</code></pre></div>`)
    .replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/\n/g, '<br>');
};
const copyText = async (text: string): Promise<boolean> => {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through to the legacy path */ }
  try {
    const area = document.createElement('textarea');
    area.value = text; area.style.position = 'fixed'; area.style.opacity = '0';
    document.body.append(area); area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch { return false; }
};
const scrollEnd = () => { if (autoFollow) requestAnimationFrame(() => { messages.scrollTop = messages.scrollHeight; }); };
const resizePrompt = () => { prompt.style.height = 'auto'; prompt.style.height = `${Math.min(prompt.scrollHeight, 170)}px`; };
const renderPendingAttachments = () => {
  const root = $('#composer-attachments'); root.hidden = pendingAttachments.length === 0;
  root.innerHTML = pendingAttachments.map((attachment) => `<figure class="composer-attachment" title="${escapeHtml(attachment.name)}"><img src="${attachment.dataUrl}" alt=""/><button type="button" data-remove-attachment="${escapeHtml(attachment.id)}" aria-label="Quitar ${escapeHtml(attachment.name)}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></figure>`).join('');
};
const fileDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error ?? new Error('No se pudo leer la imagen')); reader.readAsDataURL(file);
});
const addImageFiles = async (files: FileList): Promise<void> => {
  const supported = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
  for (const file of [...files]) {
    if (pendingAttachments.length >= 4) { addActivity('No se añadió la imagen', 'Puedes adjuntar un máximo de 4 imágenes.', 'error'); break; }
    if (!supported.has(file.type)) { addActivity('Formato no compatible', `${file.name}: usa JPEG, PNG, WebP o GIF.`, 'error'); continue; }
    if (file.size > 8 * 1024 * 1024) { addActivity('Imagen demasiado grande', `${file.name} supera el límite de 8 MB.`, 'error'); continue; }
    if (pendingAttachments.reduce((total, item) => total + item.size, 0) + file.size > 20 * 1024 * 1024) { addActivity('Adjuntos demasiado grandes', 'El total de imágenes no puede superar 20 MB.', 'error'); break; }
    pendingAttachments.push({ id: crypto.randomUUID(), name: file.name, mimeType: file.type as MessageAttachment['mimeType'], dataUrl: await fileDataUrl(file), size: file.size });
  }
  renderPendingAttachments();
};
const formatDuration = (milliseconds: number) => {
  const amount = milliseconds < 60_000 ? Math.max(1, Math.round(milliseconds / 1000)) : Math.max(1, Math.round(milliseconds / 60_000));
  const unit = milliseconds < 60_000 ? (amount === 1 ? 'segundo' : 'segundos') : (amount === 1 ? 'minuto' : 'minutos');
  return `${amount} ${unit}`;
};
const reasoningEfforts = ['low', 'balanced', 'high'] as const;
const reasoningEffortCopy = {
  low: { label: 'Low', help: 'Prompts Qwen to inspect minimally and act directly on straightforward work.' },
  balanced: { label: 'Balanced', help: 'Prompts Qwen to match its analysis depth to the task.' },
  high: { label: 'High', help: 'Prompts Qwen to examine constraints, alternatives, and edge cases on complex work.' },
} as const;
const updateReasoningEffortLabel = () => {
  const effort = reasoningEfforts[Number($<HTMLInputElement>('#setting-reasoning-effort').value)] ?? 'balanced';
  $<HTMLOutputElement>('#reasoning-effort-label').value = reasoningEffortCopy[effort].label;
  $('#reasoning-effort-help').textContent = `${reasoningEffortCopy[effort].help} This changes only the system prompt; it never caps reasoning tokens.`;
};

const wireSuggestions = (root: ParentNode = document) => root.querySelectorAll<HTMLButtonElement>('[data-prompt]').forEach((button) => button.addEventListener('click', () => {
  prompt.value = button.dataset.prompt ?? ''; resizePrompt(); prompt.focus();
}));

const createEmpty = (): HTMLElement => {
  const section = document.createElement('section'); section.className = 'empty-state'; section.id = 'empty-state';
  section.innerHTML = workspaceReady
    ? '<img class="hero-logo" src="./assets/liminallogo.png" alt="Liminal"/><h2>What are we building?</h2><p>Liminal works inside your project, keeps routine work local, and asks before consequential actions.</p><div class="suggestions"><button data-prompt="Analyze this repository and explain its architecture. Do not modify files.">Understand this codebase<span>Map architecture and boundaries</span></button><button data-prompt="Find the highest-impact improvement in this project and propose an implementation plan.">Plan an improvement<span>Inspect first, then propose</span></button></div>'
    : '<img class="hero-logo" src="./assets/liminallogo.png" alt="Liminal"/><h2>Choose a project</h2><p>Open the project selector in the left sidebar to start working. Liminal will remember it for next time.</p>';
  wireSuggestions(section); return section;
};

const addMessage = (role: 'user' | 'assistant', content = '', id?: string, attachments: MessageAttachment[] = []): HTMLElement => {
  document.querySelector('#empty-state')?.remove();
  const element = document.createElement('div'); element.className = `message ${role}`;
  if (role === 'assistant') element.innerHTML = renderMarkdown(content);
  else {
    const copy = document.createElement('div'); copy.className = 'message-copy'; copy.textContent = content; element.append(copy);
    if (attachments.length) {
      const gallery = document.createElement('div'); gallery.className = 'message-images';
      for (const attachment of attachments) {
        const figure = document.createElement('figure'); const image = document.createElement('img'); const caption = document.createElement('figcaption');
        image.src = attachment.dataUrl; image.alt = attachment.name; caption.textContent = attachment.name;
        figure.append(image, caption); gallery.append(figure);
      }
      element.append(gallery);
    }
  }
  if (id) {
    element.dataset.messageId = id;
    const remove = document.createElement('button');
    remove.className = 'message-delete'; remove.type = 'button'; remove.dataset.deleteMessage = id;
    remove.setAttribute('aria-label', 'Delete message'); remove.title = 'Delete message';
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 7h12M9 7V5h6v2m-8 0 1 12h8l1-12"/></svg>';
    element.append(remove);
  }
  messages.append(element); scrollEnd(); return element;
};

const finalizeReasoning = () => {
  if (!reasoningText) return;
  if (reasoningLive) {
    reasoningLive.open = false;
    reasoningLive.querySelector('summary')!.textContent = `Pensó ${formatDuration(Date.now() - reasoningStarted)}`;
    reasoningLive.querySelector('pre')!.textContent = reasoningText;
  }
  reasoningLive = undefined; reasoningText = ''; reasoningStarted = 0;
};

const finalizeCodexProgress = (finalText?: string) => {
  const last = codexProgressSteps.at(-1);
  if (finalText && last?.dataset.progressText === finalText) last.remove();
  codexProgressSteps = []; codexStarted = 0;
};

const addCodexProgress = (message: string) => {
  if (!message.trim()) return;
  if (!codexStarted) codexStarted = Date.now();
  const step = document.createElement('section'); step.className = 'model-step cloud'; step.dataset.progressText = message;
  step.innerHTML = `<small>Cloud · Codex</small><div>${renderMarkdown(message)}</div>`;
  if (assistant) messages.insertBefore(step, assistant); else messages.append(step);
  codexProgressSteps.push(step); scrollEnd();
};

const finalizeLocalProgress = () => {
  localStarted = 0;
};

const addLocalProgress = (message: string) => {
  if (!message.trim()) return;
  if (!localStarted) localStarted = Date.now();
  const step = document.createElement('section'); step.className = 'model-step local';
  step.innerHTML = `<small>Local · Qwen</small><div>${renderMarkdown(message)}</div>`;
  if (assistant) messages.insertBefore(step, assistant); else messages.append(step);
  scrollEnd();
};

const addExecutionPlan = (phases: Extract<AgentEvent, { type: 'execution-plan' }>['phases']) => {
  const plan = document.createElement('section'); plan.className = 'execution-plan';
  plan.innerHTML = `<strong>Plan de ejecución</strong><ol>${phases.map((phase) => `<li><span>${escapeHtml(phase.label)}</span><small class="plan-provider ${phase.provider}">${phase.provider === 'local' ? 'Local · Qwen' : 'Cloud · Codex'}</small></li>`).join('')}</ol>`;
  if (assistant) messages.insertBefore(plan, assistant); else messages.append(plan);
};

const addCompactionBlock = (event: Extract<AgentEvent, { type: 'context-compacted' }>) => {
  const details = document.createElement('details'); details.className = 'context-block';
  details.innerHTML = `<summary>Contexto compactado · ${event.messages} mensajes · ${event.source === 'local' ? 'Qwen' : 'Codex'}</summary><pre>${escapeHtml(event.summary)}</pre>`;
  messages.append(details); scrollEnd();
};

const addMemoryBlock = (summary: string) => {
  const details = document.createElement('details'); details.className = 'memory-block';
  details.innerHTML = `<summary>Estado actualizado</summary><pre>${escapeHtml(summary)}</pre>`;
  messages.append(details); scrollEnd();
};

const addConceptualDesign = (content: string) => {
  const details = document.createElement('details'); details.className = 'context-block conceptual-design';
  details.innerHTML = `<summary>Dirección conceptual · Qwen</summary><pre>${escapeHtml(content)}</pre>`;
  messages.append(details); scrollEnd();
};

const toolSummary = (name: string, ok: boolean): string => {
  if (!ok) return `Falló ${name}`;
  return ({
    read_file: 'Se leyó un archivo', write_file: 'Se escribió un archivo', edit_file: 'Se editó un archivo',
    list_directory: 'Se exploró una carpeta', search_files: 'Se buscaron archivos', search_content: 'Se buscó contenido',
    run_command: 'Se ejecutó un comando',
    git_status: 'Se consultó el estado de Git', git_diff: 'Se revisaron los cambios de Git',
  } as Record<string, string>)[name] ?? `Se completó ${name}`;
};

const addToolBlock = (name: string, input: unknown, result: ToolResult) => {
  const details = document.createElement('details'); details.className = `tool-block ${result.ok ? 'ok' : 'error'}`;
  const invocation = name === 'run_command' && input && typeof input === 'object' && 'command' in input
    ? String((input as { command: unknown }).command)
    : `${name} ${JSON.stringify(input, null, 2)}`;
  details.innerHTML = `<summary><span class="tool-result-dot ${result.ok ? 'success' : 'failure'}" aria-hidden="true"></span><span>${escapeHtml(toolSummary(name, result.ok))}</span></summary><pre><strong>Comando</strong>\n${escapeHtml(invocation)}\n\n<strong>Output</strong>\n${escapeHtml(result.output || '(sin output)')}</pre>`;
  if (assistant) messages.insertBefore(details, assistant); else messages.append(details);
  scrollEnd();
};

const renderMessages = (rows: Message[]) => {
  messages.innerHTML = '';
  assistant = undefined; assistantText = ''; codexProgressSteps = []; codexStarted = 0;
  reasoningLive = undefined; reasoningText = ''; reasoningStarted = 0;
  const calls = new Map(rows.flatMap((row) => row.toolCalls ?? []).map((call) => [call.id, call]));
  const visible = rows.filter((row) => row.role === 'user' || (row.role === 'assistant' && row.content.trim()) || row.role === 'tool' || row.metadata?.['kind'] === 'memory-update' || row.metadata?.['kind'] === 'conceptual-design' || row.metadata?.['kind'] === 'provider-progress');
  if (!visible.length) messages.append(createEmpty());
  else for (const row of visible) {
    if (row.metadata?.['kind'] === 'memory-update') addMemoryBlock(row.content);
    else if (row.metadata?.['kind'] === 'conceptual-design') addConceptualDesign(row.content.replace(/^Qwen conceptual design brief for this task:\n/, ''));
    else if (row.metadata?.['kind'] === 'provider-progress') addCodexProgress(row.content);
    else if (row.role === 'tool') {
      const call = row.toolCallId ? calls.get(row.toolCallId) : undefined;
      let result: ToolResult;
      try { result = JSON.parse(row.content) as ToolResult; } catch { result = { ok: false, output: row.content, truncated: false, errorKind: 'validation' }; }
      let input: unknown = {};
      try { input = JSON.parse(call?.arguments ?? '{}'); } catch { input = call?.arguments ?? ''; }
      addToolBlock(call?.name ?? 'tool', input, result);
    }
    else addMessage(row.role === 'user' ? 'user' : 'assistant', row.content, row.id, row.attachments);
  }
  scrollEnd();
};

const projectName = (workspace: string): string => workspace.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace;
const renderProjectMenu = () => {
  const root = $('#known-projects');
  root.innerHTML = projectsCache.map((project) => `<button role="menuitem" class="${project.workspace === currentWorkspace ? 'active' : ''}" data-project="${escapeHtml(project.workspace)}" title="${escapeHtml(project.workspace)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h7l2 2h9v10H3z"/></svg><span>${escapeHtml(project.name)}</span></button>`).join('');
  root.querySelectorAll<HTMLButtonElement>('[data-project]').forEach((button) => button.addEventListener('click', async () => {
    closeProjectMenu(); setSidebarScope('project'); applySnapshot(await window.liminal.selectWorkspace(button.dataset.project!));
  }));
};
const closeProjectMenu = () => {
  $('#project-menu').hidden = true;
  $('#project-picker-toggle').setAttribute('aria-expanded', 'false');
};
const toggleProjectMenu = () => {
  const menu = $('#project-menu'); menu.hidden = !menu.hidden;
  $('#project-picker-toggle').setAttribute('aria-expanded', String(!menu.hidden));
  if (!menu.hidden) menu.querySelector<HTMLButtonElement>('button')?.focus();
};
const renderSessions = () => {
  const rows = sidebarScope === 'project' ? sessionsCache : allSessionsCache;
  const query = $<HTMLInputElement>('#session-search').value.trim().toLocaleLowerCase();
  const filtered = rows.filter((row) => `${row.title} ${projectName(row.workspace)}`.toLocaleLowerCase().includes(query));
  const nav = $('#sessions');
  nav.innerHTML = filtered.length ? filtered.map((row) => {
    const active = row.id === activeSessionId && row.workspace === currentWorkspace;
    const project = sidebarScope === 'chats' ? `<small>${escapeHtml(projectName(row.workspace))}</small>` : '';
    return `<div class="session-row"><button class="session ${active ? 'active' : ''}" data-session="${row.id}" data-workspace="${escapeHtml(row.workspace)}" title="${escapeHtml(row.title)}"><span>${escapeHtml(row.title)}</span>${project}</button><button class="session-delete" data-delete="${row.id}" data-workspace="${escapeHtml(row.workspace)}" aria-label="Delete ${escapeHtml(row.title)}"><svg viewBox="0 0 24 24"><path d="M6 7h12M9 7V5h6v2m-8 0 1 12h8l1-12"/></svg></button></div>`;
  }).join('') : '<div class="activity-empty">No matching conversations.</div>';
  nav.querySelectorAll<HTMLButtonElement>('[data-session]').forEach((button) => button.addEventListener('click', async () => applySnapshot(await window.liminal.loadSession(button.dataset.session!, button.dataset.workspace!))));
  nav.querySelectorAll<HTMLButtonElement>('[data-delete]').forEach((button) => button.addEventListener('click', async () => applySnapshot(await window.liminal.deleteSession(button.dataset.delete!, button.dataset.workspace!))));
};

const setSidebarScope = (scope: 'project' | 'chats') => {
  sidebarScope = scope;
  const project = scope === 'project';
  $('#scope-project').classList.toggle('active', project); $('#scope-project').setAttribute('aria-selected', String(project));
  $('#scope-chats').classList.toggle('active', !project); $('#scope-chats').setAttribute('aria-selected', String(!project));
  $('#session-heading').textContent = project ? 'PROJECT CHATS' : 'ALL CHATS';
  $<HTMLInputElement>('#session-search').placeholder = project ? 'Search project chats' : 'Search all chats';
  renderSessions();
};

const setActivityProvider = (item: HTMLDetailsElement, provider?: ProviderKind) => {
  const badge = item.querySelector<HTMLElement>('.activity-provider');
  if (!badge || !provider) return;
  badge.hidden = false;
  badge.className = `activity-provider ${provider}`;
  badge.textContent = provider === 'local' ? 'Local' : 'Cloud';
};

const addActivity = (title: string, detail = '', kind = '', provider = activeActivityProvider): HTMLDetailsElement => {
  $('#activity-list').querySelector('.activity-empty')?.remove();
  const item = document.createElement('details'); item.className = `activity-item ${kind}`;
  item.innerHTML = `<summary><span class="activity-provider" hidden></span><span>${escapeHtml(title)}</span></summary>${detail ? `<pre>${escapeHtml(detail)}</pre>` : ''}`;
  setActivityProvider(item, provider);
  $('#activity-list').append(item);
  return item;
};

const renderUsage = (usage?: UsageLedger) => {
  currentUsage = usage;
  if (!usage) { $('#usage-content').innerHTML = '<div class="panel-loading">Start a conversation to see usage reported by each provider.</div>'; return; }
  const sum = (run: ExecutionRunUsage, key: 'inputTokens' | 'outputTokens' | 'reasoningTokens' | 'cachedInputTokens'): number | undefined => {
    const values = run.participants.map((item) => item.tokens[key]).filter((value): value is number => value !== undefined);
    return values.length ? values.reduce((total, value) => total + value, 0) : undefined;
  };
  const runs = [...currentExecutionRuns].reverse().map((run) => {
    const requests = run.participants.reduce((total, item) => total + item.requests, 0);
    const tools = run.participants.reduce((total, item) => total + item.toolCalls, 0);
    const input = sum(run, 'inputTokens'); const output = sum(run, 'outputTokens'); const reasoning = sum(run, 'reasoningTokens'); const cached = sum(run, 'cachedInputTokens');
    const workers = run.participants.filter((item) => item.role === 'subagent' && item.finishedAt);
    const overlapMs = workers.length >= 2 ? Math.max(0, Math.min(...workers.map((item) => Date.parse(item.finishedAt!))) - Math.max(...workers.map((item) => Date.parse(item.startedAt)))) : undefined;
    const workerSpanMs = workers.length >= 2 ? Math.max(...workers.map((item) => Date.parse(item.finishedAt!))) - Math.min(...workers.map((item) => Date.parse(item.startedAt))) : undefined;
    const overlap = overlapMs !== undefined && workerSpanMs && workerSpanMs > 0 ? `${Math.round(overlapMs / workerSpanMs * 100)}% · ${formatDuration(overlapMs)}` : undefined;
    const participants = run.participants.map((item) => `<tr><td><span class="usage-provider ${item.provider}">${item.provider === 'local' ? 'Local' : 'Cloud'}</span>${escapeHtml(item.label)}</td><td>${formatDuration(item.durationMs)}</td><td>${item.modelDurationMs === undefined ? '—' : formatDuration(item.modelDurationMs)}</td><td>${item.tokens.inputTokens?.toLocaleString() ?? '—'}</td><td>${item.tokens.reasoningTokens?.toLocaleString() ?? '—'}</td><td>${item.tokens.outputTokens?.toLocaleString() ?? '—'}</td><td>${item.requests}</td><td>${item.toolCalls}${item.failedToolCalls ? ` · ${item.failedToolCalls} fallos` : ''}</td></tr>`).join('');
    return `<details class="execution-usage"><summary><span><strong>${run.status === 'completed' ? 'Ejecución completada' : run.status === 'cancelled' ? 'Ejecución cancelada' : 'Ejecución fallida'}</strong><small>${new Date(run.startedAt).toLocaleString()}</small></span><b>${formatDuration(run.totalDurationMs)}</b></summary><div class="execution-totals"><span>Entrada <b>${input?.toLocaleString() ?? 'No reportada'}</b></span><span>Generados <b>${output?.toLocaleString() ?? 'No reportados'}</b></span><span>Reasoning <b>${reasoning?.toLocaleString() ?? 'No reportado'}</b></span><span>KV reutilizada <b>${cached?.toLocaleString() ?? 'No reportada'}</b></span><span>Peticiones <b>${requests}</b></span><span>Herramientas <b>${tools}</b></span><span>Esperando aprobación <b>${formatDuration(run.approvalWaitMs)}</b></span><span>Solapamiento workers <b>${overlap ?? (workers.length < 2 ? 'No aplicable' : 'No reportado')}</b></span></div><div class="usage-table-wrap"><table><thead><tr><th>Participante</th><th>Activo</th><th>Modelo</th><th>Entrada</th><th>Reasoning</th><th>Salida</th><th>Req.</th><th>Tools</th></tr></thead><tbody>${participants || '<tr><td colspan="8">El proveedor no informó métricas por participante.</td></tr>'}</tbody></table></div></details>`;
  }).join('');
  $('#usage-content').innerHTML = `<dl class="usage-grid"><div><dt>Local requests</dt><dd>${usage.localRequests}</dd></div><div><dt>Cloud requests</dt><dd>${usage.cloudRequests}</dd></div><div><dt>Cloud escalations</dt><dd>${usage.cloudEscalations}</dd></div><div><dt>Local tokens</dt><dd>${usage.localTokens.totalTokens?.toLocaleString() ?? 'Not reported'}</dd></div><div><dt>Cloud tokens</dt><dd>${usage.cloudTokens.totalTokens?.toLocaleString() ?? 'Not reported'}</dd></div><div><dt>Status</dt><dd>${usage.completed ? 'Completed' : 'In progress'}</dd></div></dl><div class="execution-history"><h3>Ejecuciones completas</h3>${runs || '<p class="panel-loading">La próxima ejecución se medirá desde el envío hasta que el agente vuelva a estar en reposo.</p>'}</div>`;
};

const renderGrantedPermissions = (granted: DesktopSnapshot['grantedPermissions']) => {
  const permissions = $('#permissions');
  permissions.hidden = granted.length === 0;
  permissions.querySelector('span')!.textContent = granted.length ? `Allowed this launch: ${granted.join(', ')}` : '';
};

const renderMcpStatus = (servers: DesktopSnapshot['mcpServers']) => {
  const list = $('#mcp-list');
  if (!servers.length) {
    list.innerHTML = '<div class="activity-empty">No MCP servers configured. Add them under "mcp.servers" in the project settings file.</div>';
    return;
  }
  list.innerHTML = servers.map((server) => `<div class="mcp-server state-${escapeHtml(server.state)}">
    <div class="mcp-server-head"><strong>${escapeHtml(server.name)}</strong><span class="mcp-server-state">${escapeHtml(server.type)} · ${escapeHtml(server.state)}</span></div>
    ${server.serverInfo ? `<div class="mcp-server-detail">${escapeHtml(server.serverInfo.name)} ${escapeHtml(server.serverInfo.version)}</div>` : ''}
    ${server.tools.length ? `<div class="mcp-server-detail">Tools: ${escapeHtml(server.tools.join(', '))}</div>` : ''}
    ${server.error ? `<div class="mcp-server-error">${escapeHtml(server.error)}</div>` : ''}
    ${server.warnings.length ? `<div class="mcp-server-warning">${escapeHtml(server.warnings.join('; '))}</div>` : ''}
  </div>`).join('');
};

const renderAgentSelect = (value: DesktopSnapshot) => {
  const select = $<HTMLSelectElement>('#agent-select');
  select.innerHTML = value.agents.map((agent) => `<option value="${escapeHtml(agent.id)}" title="${escapeHtml(agent.description ?? agent.source)}">${escapeHtml(agent.name ?? agent.id)}</option>`).join('');
  const active = value.agents.some((agent) => agent.id === value.activeAgent) ? value.activeAgent : value.agents[0]?.id;
  if (active) select.value = active;
  select.disabled = !value.workspaceSelected || value.agents.length === 0;
  const picker = select.closest('.agent-picker');
  if (picker instanceof HTMLElement) picker.hidden = value.agents.length === 0;
};

const populateTaskProfiles = (config: LiminalConfig) => {
  const select = $<HTMLSelectElement>('#task-profile');
  select.innerHTML = '<option value="">Task · Auto</option>' + config.routing.taskRouting.tasks.map((task) => `<option value="${escapeHtml(task.id)}">${escapeHtml(task.id)} · ${task.id === 'design' ? 'Qwen → Codex' : task.provider === 'local' ? 'Qwen' : 'Codex'}</option>`).join('');
};

const populateSettings = (config: LiminalConfig) => {
  currentConfig = structuredClone(config);
  $<HTMLInputElement>('#setting-endpoint').value = config.model.local.baseUrl;
  $<HTMLSelectElement>('#setting-backend').value = config.model.local.backend;
  $<HTMLInputElement>('#setting-local-model').value = config.model.local.model;
  const autoTemperature = $<HTMLInputElement>('#setting-temperature-auto');
  const temperature = $<HTMLInputElement>('#setting-temperature');
  autoTemperature.checked = config.model.local.autoDetectTemperature;
  temperature.value = String(config.model.local.temperature);
  temperature.disabled = autoTemperature.checked;
  $('#temperature-detection').textContent = autoTemperature.checked
    ? currentLocalHealth.temperature !== undefined ? `Detected ${currentLocalHealth.temperature} via /props.` : `Detection unavailable; using the ${config.model.local.temperature} fallback.`
    : 'Manual override.';
  $<HTMLInputElement>('#setting-max-tokens').value = String(config.model.local.maxTokens);
  $<HTMLInputElement>('#setting-timeout-seconds').value = String(Math.round(config.model.local.requestTimeoutMs / 1000));
  $<HTMLInputElement>('#setting-thinking').checked = config.model.local.enableThinking;
  $<HTMLInputElement>('#setting-reasoning-effort').value = String(Math.max(0, reasoningEfforts.indexOf(config.model.local.reasoningEffort)));
  updateReasoningEffortLabel();
  $<HTMLInputElement>('#setting-task-routing').checked = config.routing.taskRouting.enabled;
  $<HTMLSelectElement>('#setting-default-provider').value = config.routing.taskRouting.defaultProvider;
  $<HTMLInputElement>('#setting-codex-enabled').checked = config.model.cloud.enabled;
  $<HTMLInputElement>('#setting-codex-executable').value = config.model.cloud.executable;
  $<HTMLInputElement>('#setting-codex-model').value = config.model.cloud.model ?? '';
  $<HTMLInputElement>('#setting-cloud-approval').checked = config.routing.requireApprovalBeforeCloud;
  $<HTMLInputElement>('#setting-subagents-enabled').checked = config.orchestration.enabled;
  const slotsAuto = $<HTMLInputElement>('#setting-slots-auto');
  const maxAgents = $<HTMLInputElement>('#setting-max-local-agents');
  slotsAuto.checked = config.orchestration.autoDetectLocalSlots;
  maxAgents.value = String(Math.min(2, config.orchestration.maxLocalAgents));
  maxAgents.disabled = slotsAuto.checked;
  $('#orchestration-detection').textContent = slotsAuto.checked && currentLocalHealth.parallelSlots
    ? `llama.cpp reports ${currentLocalHealth.parallelSlots} slots. Liminal will run at most ${Math.min(2, currentLocalHealth.parallelSlots)} concurrent workers; the coordinator reuses one of those slots.`
    : `Slot detection unavailable or disabled; using the configured limit of ${Math.min(2, config.orchestration.maxLocalAgents)} concurrent workers.`;
  $<HTMLSelectElement>('#setting-context-strategy').value = config.context.strategy;
  $('#context-strategy-help').textContent = config.context.strategy === 'opencode'
    ? 'Keeps literal history until the context nears its limit, then replaces older exchanges with a checkpoint and preserves the recent tail.'
    : 'Updates a bounded durable memory after every completed task and keeps a smaller literal window.';
  const autoContext = $<HTMLInputElement>('#setting-context-auto');
  const contextSize = $<HTMLInputElement>('#setting-context-size');
  autoContext.checked = config.model.local.autoDetectContextSize;
  contextSize.value = String(config.model.local.contextSize);
  contextSize.disabled = autoContext.checked;
  const reserved = (config.model.local.maxTokens || 4_096) + 4_096;
  const available = Math.max(2_048, config.model.local.contextSize - reserved);
  $('#context-detection').textContent = autoContext.checked
    ? currentLocalHealth.contextSize ? `Detected ${currentLocalHealth.contextSize.toLocaleString()} tokens via /${currentLocalHealth.source}. About ${available.toLocaleString()} tokens remain after output and safety reserves.` : `Detection unavailable; using the ${config.model.local.contextSize.toLocaleString()} token fallback.`
    : `Manual override. About ${available.toLocaleString()} tokens remain after output and safety reserves.`;
  $('#task-routes').innerHTML = config.routing.taskRouting.tasks.map((task, index) => `<div class="task-route" data-route="${index}"><strong>${escapeHtml(task.id)}</strong>${task.id === 'design' ? '<span class="route-flow">Qwen → Codex</span>' : `<select aria-label="Provider for ${escapeHtml(task.id)}"><option value="local" ${task.provider === 'local' ? 'selected' : ''}>Qwen</option><option value="cloud" ${task.provider === 'cloud' ? 'selected' : ''}>Codex</option></select>`}<input aria-label="Keywords for ${escapeHtml(task.id)}" value="${escapeHtml(task.keywords.join(', '))}"/></div>`).join('');
  const permissionPairs = [['read','Read files'],['git','Git'],['cloud','Cloud handoff']] as const;
  $('#permission-settings').innerHTML = permissionPairs.map(([key,label]) => `<label>${label}<select data-permission="${key}"><option value="allow" ${config.permissions[key] === 'allow' ? 'selected' : ''}>Allow</option><option value="ask" ${config.permissions[key] === 'ask' ? 'selected' : ''}>Ask once</option><option value="deny" ${config.permissions[key] === 'deny' ? 'selected' : ''}>Deny</option></select></label>`).join('');
  populateTaskProfiles(config);
};

const refreshInspection = async () => {
  inspection = await window.liminal.inspectWorkspace();
  $('#file-list').innerHTML = inspection.files.map((file) => `<button data-file="${escapeHtml(file)}">${escapeHtml(file)}</button>`).join('') || '<div class="panel-loading">This project has no visible files.</div>';
  $('#file-list').querySelectorAll<HTMLButtonElement>('[data-file]').forEach((button) => button.addEventListener('click', async () => {
    if (button.dataset.file?.endsWith('/')) return;
    const preview = $<HTMLPreElement>('#file-preview'); preview.hidden = false; preview.textContent = 'Loading…';
    try { preview.textContent = await window.liminal.readWorkspaceFile(button.dataset.file!); } catch (error) { preview.textContent = String(error); }
  }));
  $('#git-status').textContent = inspection.gitStatus;
  $('#diff-content').textContent = inspection.diff || 'No unstaged changes.';
};

const applySnapshot = (value: DesktopSnapshot) => {
  pendingAttachments = []; renderPendingAttachments();
  activeSessionId = value.activeSession?.id; currentUsage = value.activeSession?.usage; currentExecutionRuns = value.activeSession?.executionRuns ?? []; currentWorkspace = value.workspace; workspaceReady = value.workspaceSelected;
  sessionsCache = value.sessions; allSessionsCache = value.allSessions; projectsCache = value.projects; currentLocalHealth = value.localHealth;
  $('#workspace-name').textContent = value.workspaceName; $('#workspace-path').textContent = value.workspaceSelected ? value.workspace : 'No project selected';
  $('#chat-title').textContent = value.activeSession?.title ?? 'New conversation';
  $<HTMLSelectElement>('#mode').value = value.mode;
  $('#composer-mode').textContent = value.mode === 'auto' ? 'Auto task routing' : value.mode === 'local' ? 'Local only' : 'Cloud · Codex';
  $('#health-dot').classList.toggle('online', value.localHealth.ok);
  $('#health-dot').title = value.localHealth.detail ?? '';
  $('#health-label').textContent = value.localHealth.ok
    ? value.localHealth.loading ? 'Local model loading…' : 'Local model connected'
    : 'Local model offline';
  renderGrantedPermissions(value.grantedPermissions);
  renderMcpStatus(value.mcpServers);
  renderAgentSelect(value);
  $<HTMLButtonElement>('#new-chat').disabled = !workspaceReady;
  renderSessions(); renderProjectMenu(); renderUsage(value.activeSession?.usage); populateSettings(value.config);
  if (value.activeSession) renderMessages(value.activeSession.messages); else { messages.innerHTML = ''; messages.append(createEmpty()); }
  queuedRuns = value.activeSession?.queuedRuns ?? []; renderQueue();
  inspection = undefined;
  setRunning(false);
};

const handleAgentEvent = (event: AgentEvent) => {
  switch (event.type) {
    case 'run-started':
      pendingOptimisticMessage = undefined;
      activeActivityProvider = undefined;
      runStartActivity = addActivity('Run started', event.mode);
      if (!assistant) { assistant = addMessage('assistant'); assistant.classList.add('assistant-pending'); assistant.innerHTML = '<span class="pending-copy"><span class="mini-spinner" aria-hidden="true"></span><span>Working…</span></span>'; }
      break;
    case 'execution-plan': addExecutionPlan(event.phases); scrollEnd(); break;
    case 'conceptual-design': finalizeReasoning(); addConceptualDesign(event.content); break;
    case 'provider-selected':
      finalizeReasoning();
      activeActivityProvider = event.provider;
      if (runStartActivity) setActivityProvider(runStartActivity, event.provider);
      addActivity(`${event.provider === 'local' ? 'Qwen' : 'Codex'} selected`, event.reason, 'ok');
      if (event.provider === 'cloud' && assistant?.classList.contains('assistant-pending')) assistant.innerHTML = '<span class="pending-copy"><span class="mini-spinner" aria-hidden="true"></span><span>Codex está trabajando…</span></span>';
      break;
    case 'context-status': break;
    case 'context-compacted': addCompactionBlock(event); break;
    case 'memory-updated': addMemoryBlock(event.summary); break;
    case 'instructions-updated': addActivity('Instructions updated', event.sources.join(', ')); break;
    case 'reasoning-delta':
      if (!reasoningStarted) reasoningStarted = Date.now();
      reasoningText += event.delta;
      if (!reasoningLive) {
        reasoningLive = document.createElement('details');
        reasoningLive.className = 'reasoning-block';
        reasoningLive.innerHTML = '<summary>Thinking…</summary><pre></pre>';
        if (assistant) messages.insertBefore(reasoningLive, assistant); else messages.append(reasoningLive);
      }
      reasoningLive.querySelector('summary')!.textContent = `Thinking… ${formatDuration(Date.now() - reasoningStarted)}`;
      reasoningLive.querySelector('pre')!.textContent = reasoningText;
      scrollEnd(); break;
    case 'progress': addCodexProgress(event.message); scrollEnd(); break;
    case 'provider-tool': finalizeReasoning(); addToolBlock(event.name, event.input, { ok: event.ok, output: event.output, truncated: false, ...(event.ok ? {} : { errorKind: 'execution' as const }) }); break;
    case 'text-delta':
      // The answer interrupts thinking: close the block so later reasoning starts a new one below.
      finalizeReasoning();
      assistant ??= addMessage('assistant'); assistant.classList.remove('assistant-pending'); assistantText += event.delta; assistant.textContent = assistantText; scrollEnd(); break;
    case 'iteration-completed':
      if (event.provider === 'local') {
        addLocalProgress(event.message);
        if (event.message.trim()) { assistant?.remove(); assistantText = ''; assistant = addMessage('assistant'); assistant.classList.add('assistant-pending'); assistant.innerHTML = '<span class="pending-copy"><span class="mini-spinner" aria-hidden="true"></span><span>Qwen está trabajando…</span></span>'; }
        finalizeReasoning();
      }
      break;
    case 'finalization-started':
      finalizeReasoning();
      addActivity('Preparing final summary', 'Tool iteration limit reached; tools are disabled for this closing response.', 'tool');
      assistant ??= addMessage('assistant'); assistant.classList.add('assistant-pending'); assistant.innerHTML = '<span class="pending-copy"><span class="mini-spinner" aria-hidden="true"></span><span>Qwen está preparando el resumen final…</span></span>';
      assistantText = '';
      break;
    case 'tool-started':
      // A tool call interrupts thinking: close the current block so the next thinking
      // segment renders as its own block below the tool result, in chronological order.
      finalizeReasoning();
      addActivity(event.name, JSON.stringify(event.input, null, 2), 'tool'); break;
    case 'tool-finished': addActivity(event.result.ok ? `${event.name} completed` : `${event.name} failed`, event.result.output, event.result.ok ? 'ok' : 'error'); addToolBlock(event.name, event.input, event.result); break;
    case 'routing': addActivity(event.event.to === 'cloud' ? 'Routed to Codex' : 'Continuing with Qwen', event.event.reason, 'tool'); break;
    case 'subagent-started': {
      // Delegated subagents appear on the parallel-run board, like orchestrated workers.
      const boardId = `delegated-${event.sessionID.slice(0, 8)}`;
      parallelAgents.set(boardId, {
        id: boardId, kind: 'subagent', provider: 'local', model: currentConfig.model.local.model,
        taskLabel: event.description ? `Subagente ${event.agent} · ${event.description}` : `Subagente ${event.agent}`,
        status: 'running', progress: 'Iniciado', usage: {},
      });
      scheduleAgentBoardRender(true);
      addActivity(`Subagente ${event.agent} iniciado`, `Sesión hija ${event.sessionID.slice(0, 8)}${event.description ? ` — ${event.description}` : ''}`, 'tool');
      break;
    }
    case 'subagent-update': {
      const boardId = `delegated-${event.sessionID.slice(0, 8)}`;
      const current = parallelAgents.get(boardId);
      parallelAgents.set(boardId, {
        ...(current ?? { id: boardId, kind: 'subagent' as const, provider: 'local' as const, model: currentConfig.model.local.model, taskLabel: `Subagente ${event.agent}` }),
        status: event.status === 'completed' ? 'completed' as const : event.status === 'failed' ? 'failed' as const : 'running' as const,
        progress: event.message.slice(0, 180), usage: current?.usage ?? {},
      });
      pushAgentTrace(boardId, {
        kind: event.status === 'failed' ? 'progress' : 'message',
        title: `Subagente ${event.agent} · ${event.status}`,
        detail: event.message,
        ...(event.status === 'failed' ? { status: 'error' as const } : event.status === 'completed' ? { status: 'ok' as const } : {}),
      });
      scheduleAgentBoardRender();
      addActivity(`Subagente ${event.agent}: ${event.status}`, event.message, event.status === 'failed' ? 'error' : event.status === 'completed' ? 'ok' : 'tool');
      break;
    }
    case 'usage-updated': renderUsage(event.usage); break;
    case 'formatted': addActivity(`Formatted ${event.path}`, `${event.command} ${event.ok ? '— ok' : `— failed: ${event.error ?? ''}`}`, event.ok ? 'ok' : 'error'); break;
    case 'verification': addActivity(event.skipped ? 'Verification skipped' : event.ok ? 'Changes verified' : 'Verification failed', event.message, event.ok ? 'ok' : 'error'); break;
    case 'error': finalizeReasoning(); finalizeCodexProgress(); finalizeLocalProgress(); addActivity('Run error', event.message, 'error'); renderRunError(event.message); break;
    case 'run-finished': finalizeReasoning(); finalizeCodexProgress(event.result); finalizeLocalProgress(); if (!assistant) assistant = addMessage('assistant'); assistant.classList.remove('assistant-pending'); if (!assistantText && event.result) assistantText = event.result; assistant.innerHTML = renderMarkdown(assistantText || event.result); addActivity('Run complete', event.provider, 'ok'); break;
    default: break;
  }
};

window.liminal.onEvent((value) => {
  if (value.type === 'agent') handleAgentEvent(value.event);
  if (value.type === 'orchestration') handleOrchestrationEvent(value.event);
  if (value.type === 'subagent-retry') {
    pendingAgentRetries.set(value.taskId, { id: value.id, error: value.error });
    pushAgentTrace(`agent-${value.taskId}`, { kind: 'progress', title: 'El agente falló', detail: value.error, status: 'error' });
    renderAgentBoard();
  }
  if (value.type === 'run-state') { setRunning(value.running); if (!running) { finalizeReasoning(); assistant = undefined; assistantText = ''; prompt.focus(); } }
  if (value.type === 'queue-updated') { queuedRuns = value.queuedRuns; renderQueue(); }
  if (value.type === 'queued-run-started') {
    queuedRuns = (queuedRuns ?? []).filter((run) => run.id !== value.run.id); renderQueue();
    autoFollow = true; addMessage('user', value.run.objective); assistant = undefined; assistantText = ''; finalizeReasoning();
  }
  if (value.type === 'background') {
    const notification = value.notification;
    const status = notification.ok ? 'finalizó correctamente' : notification.error ? `falló: ${notification.error}` : `finalizó con código ${notification.exitCode ?? 'null'}`;
    const detail = notification.outputFile ? `${notification.output}\nSalida completa: ${notification.outputFile}` : notification.output.trim();
    addActivity(`Proceso en background · ${notification.command}`, `${status}${detail ? `\n\n${detail.slice(0, 800)}` : ''}`, notification.ok ? 'ok' : 'error');
  }
  if (value.type === 'run-plan') {
    approval.hidden = false;
    approval.classList.add('plan-confirmation');
    const cloudAvailable = currentConfig.model.cloud.enabled && currentConfig.permissions.cloud !== 'deny';
    approval.innerHTML = `<strong>Revisa el plan antes de empezar</strong><p>${escapeHtml(value.reason)}</p><ol>${value.phases.map((phase, index) => `<li><div><span>${escapeHtml(phase.label)}</span><small>${escapeHtml(phase.instruction)}</small></div><label><span class="sr-only">Modelo para ${escapeHtml(phase.label)}</span><select data-plan-provider="${index}"><option value="local" ${phase.provider === 'local' ? 'selected' : ''}>Local · Qwen</option><option value="cloud" ${phase.provider === 'cloud' ? 'selected' : ''} ${cloudAvailable ? '' : 'disabled'}>Cloud · Codex</option></select></label></li>`).join('')}</ol><p class="plan-consent">Al iniciar, autorizas el uso de Codex durante este lanzamiento si alguna fase está asignada a Cloud.</p><div class="approval-actions"><button class="approve" type="button">Iniciar</button><button class="deny" type="button">Cancelar</button></div>`;
    const decide = (accepted: boolean) => {
      const phases: ExecutionPhase[] | undefined = accepted ? value.phases.map((phase, index) => ({ ...phase, provider: approval.querySelector<HTMLSelectElement>(`[data-plan-provider="${index}"]`)?.value === 'cloud' ? 'cloud' : 'local' })) : undefined;
      approval.hidden = true; approval.classList.remove('plan-confirmation'); approval.innerHTML = '';
      if (phases) addExecutionPlan(phases);
      void window.liminal.resolveRunPlan(value.id, phases)
        .then(() => window.liminal.snapshot())
        .then((snapshot) => renderGrantedPermissions(snapshot.grantedPermissions))
        .catch((error) => { addActivity('Plan confirmation failed', String(error), 'error'); setRunning(false); });
    };
    approval.querySelector('.approve')?.addEventListener('click', () => decide(true));
    approval.querySelector('.deny')?.addEventListener('click', () => decide(false));
    approval.querySelector<HTMLSelectElement>('select')?.focus();
  }
  if (value.type === 'orchestration-plan') {
    approval.hidden = false;
    approval.classList.add('plan-confirmation', 'orchestration-confirmation');
    const cloudAvailable = currentConfig.model.cloud.enabled && currentConfig.permissions.cloud !== 'deny';
    approval.innerHTML = `<strong>Revisa el plan real de subagentes</strong><p>${escapeHtml(value.reason)}</p><ol>${value.plan.tasks.map((task, index) => { const waits = (task.dependencyDetails ?? []).map((detail) => `${detail.taskId}: ${detail.reason} [${detail.requiredArtifact ?? 'artefacto no indicado'}]`).join('; '); return `<li><div><span>${escapeHtml(task.title)}</span><small>${escapeHtml(task.objective)}</small>${task.steps?.length ? `<ol class="task-steps">${task.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}</ol>` : ''}<small><b>Archivos:</b> ${escapeHtml(task.ownedPaths.join(', '))}</small><small><b>Ejecución:</b> ${task.dependencies.length ? `Espera · ${escapeHtml(waits)}` : 'Paralela desde el inicio'} · <b>Contratos:</b> ${escapeHtml(task.contractIds.join(', ') || 'ninguno')}</small><small><b>Aceptación:</b> ${escapeHtml(task.acceptance.join('; '))}</small></div><label><span class="sr-only">Modelo para ${escapeHtml(task.title)}</span><select data-orchestration-provider="${index}"><option value="local" ${task.provider === 'local' ? 'selected' : ''}>Local · Qwen</option><option value="cloud" ${task.provider === 'cloud' ? 'selected' : ''} ${cloudAvailable ? '' : 'disabled'}>Cloud · Codex</option></select></label></li>`; }).join('')}</ol><p class="plan-consent">Las interfaces compartidas se resuelven mediante contratos para que los workers empiecen en paralelo. Solo un artefacto generado durante la ejecución puede hacer que una tarea espere. Al iniciar, este plan se guardará en tasks.md.</p><div class="approval-actions"><button class="approve" type="button">Iniciar plan</button><button class="deny" type="button">Cancelar</button></div>`;
    const decide = (accepted: boolean) => {
      const providers = accepted ? value.plan.tasks.map((task, index) => ({ id: task.id, provider: approval.querySelector<HTMLSelectElement>(`[data-orchestration-provider="${index}"]`)?.value === 'cloud' ? 'cloud' as const : 'local' as const })) : undefined;
      approval.hidden = true; approval.classList.remove('plan-confirmation', 'orchestration-confirmation'); approval.innerHTML = '';
      void window.liminal.resolveOrchestrationPlan(value.id, providers)
        .then(() => window.liminal.snapshot())
        .then((snapshot) => renderGrantedPermissions(snapshot.grantedPermissions))
        .catch((error) => { addActivity('Plan confirmation failed', String(error), 'error'); setRunning(false); });
    };
    approval.querySelector('.approve')?.addEventListener('click', () => decide(true));
    approval.querySelector('.deny')?.addEventListener('click', () => decide(false));
    approval.querySelector<HTMLSelectElement>('select')?.focus();
  }
  if (value.type === 'run-plan-cancelled') {
    pendingOptimisticMessage?.remove(); pendingOptimisticMessage = undefined;
    assistant?.remove(); assistant = undefined; assistantText = '';
    addActivity('Plan cancelled', 'No execution phase was started.', 'tool');
  }
  if (value.type === 'phase-started') {
    pendingOptimisticMessage = undefined;
    if (assistant?.classList.contains('assistant-pending')) assistant.remove();
    assistant = undefined; assistantText = ''; finalizeReasoning();
    assistant = addMessage('assistant'); assistant.classList.add('assistant-pending');
    assistant.innerHTML = `<span class="pending-copy"><span class="mini-spinner" aria-hidden="true"></span><span>${value.phase.provider === 'local' ? 'Qwen' : 'Codex'} · ${escapeHtml(value.phase.label)}…</span></span>`;
    addActivity(`Execution block ${value.index + 1}/${value.total}`, value.phase.label, 'tool');
  }
  if (value.type === 'session') { activeSessionId = value.session.id; $('#chat-title').textContent = value.session.title; currentUsage = value.session.usage; currentExecutionRuns = value.session.executionRuns ?? []; renderUsage(currentUsage); void window.liminal.snapshot().then((snapshot) => { sessionsCache = snapshot.sessions; allSessionsCache = snapshot.allSessions; projectsCache = snapshot.projects; renderSessions(); renderProjectMenu(); }); }
  if (value.type === 'approval') {
    approval.classList.remove('plan-confirmation');
    approval.hidden = false; approval.innerHTML = `<strong>Allow ${escapeHtml(value.request.permission)} for this launch?</strong><p>${escapeHtml(value.request.tool)} · ${escapeHtml(value.request.reason)}</p><div class="approval-actions"><button class="approve">Allow</button><button class="deny">Deny</button></div>`;
    if (value.request.tool === 'codex_quota_fallback') approval.innerHTML = `<strong>Codex no tiene cuota disponible</strong><p>¿Quieres continuar esta ejecución con Qwen o detenerla?</p><div class="approval-actions"><button class="approve">Continuar con Qwen</button><button class="deny">Detener</button></div>`;
    const decide = (approved: boolean) => {
      approval.hidden = true; approval.innerHTML = '';
      void window.liminal.resolveApproval(value.id, approved)
        .then(() => window.liminal.snapshot())
        .then((snapshot) => renderGrantedPermissions(snapshot.grantedPermissions))
        .catch((error) => addActivity('Approval failed', String(error), 'error'));
      addActivity(approved ? 'Permission allowed' : 'Permission denied', value.request.permission, approved ? 'ok' : 'error');
    };
    approval.querySelector('.approve')?.addEventListener('click', () => decide(true)); approval.querySelector('.deny')?.addEventListener('click', () => decide(false));
  }
  if (value.type === 'question') {
    // T1: structured questions — option buttons (single or multiple) plus free text.
    approval.classList.remove('plan-confirmation');
    approval.hidden = false;
    approval.innerHTML = `<strong>${value.questions.length > 1 ? `${value.questions.length} questions from Liminal` : 'A question from Liminal'}</strong>`
      + value.questions.map((question, index) => `<div class="question-block" data-question="${index}"><p><b>${escapeHtml(question.header)}</b> — ${escapeHtml(question.prompt)}</p>${question.options?.length ? `<div class="question-options">${question.options.map((option, optionIndex) => `<button type="button" class="question-option" data-option="${optionIndex}"${question.multiple ? ' data-multiple' : ''}><span>${escapeHtml(option.label)}</span>${option.description ? `<small>${escapeHtml(option.description)}</small>` : ''}</button>`).join('')}</div>` : ''}<input type="text" class="question-free" placeholder="Or type an answer…" /></div>`).join('')
      + `<div class="approval-actions"><button class="approve">Submit</button><button class="deny">Dismiss</button></div>`;
    const finish = (answers: QuestionAnswer[] | undefined, activity: string): void => {
      approval.hidden = true; approval.innerHTML = '';
      void window.liminal.resolveQuestion(value.id, answers)
        .then(() => addActivity('Question', activity, 'ok'))
        .catch((error) => addActivity('Question failed', String(error), 'error'));
    };
    approval.querySelectorAll<HTMLButtonElement>('.question-option').forEach((button) => {
      button.addEventListener('click', () => {
        const block = button.closest<HTMLElement>('[data-question]');
        if (!block) return;
        if (button.dataset.multiple !== undefined) { button.classList.toggle('selected'); return; }
        block.querySelectorAll('.question-option').forEach((other) => other.classList.remove('selected'));
        button.classList.add('selected');
      });
    });
    approval.querySelector('.approve')?.addEventListener('click', () => {
      const answers: QuestionAnswer[] = value.questions.map((question, index) => {
        const block = approval.querySelector(`[data-question="${index}"]`);
        const free = block?.querySelector<HTMLInputElement>('.question-free')?.value.trim() ?? '';
        const selected = [...(block?.querySelectorAll<HTMLButtonElement>('.question-option.selected') ?? [])]
          .map((button) => question.options?.[Number(button.dataset.option)]?.label)
          .filter((label): label is string => label !== undefined);
        const parts = selected.length ? [selected.join(', '), free].filter(Boolean) : [free];
        return { header: question.header, answer: parts.join('; ') };
      });
      finish(answers, answers.map((answer) => `${answer.header}: ${answer.answer || '(no answer)'}`).join('\n'));
    });
    approval.querySelector('.deny')?.addEventListener('click', () => finish(undefined, 'dismissed'));
  }
});

const switchPanel = async (id: string) => {
  document.querySelectorAll('.panel-view').forEach((view) => view.classList.toggle('active', view.id === id));
  document.querySelectorAll<HTMLButtonElement>('[data-panel]').forEach((button) => button.classList.toggle('active', button.dataset.panel === id));
  $('#panel-title').textContent = ({'activity-view':'Activity','files-view':'Files','diff-view':'Changes','mcp-view':'MCP servers','usage-view':'Usage','settings-view':'Settings'} as Record<string,string>)[id] ?? 'Workspace';
  if ((id === 'files-view' || id === 'diff-view') && !inspection) await refreshInspection();
};

const beginRun = async (objective: string, task?: string, showUser = true) => {
  const attachments = showUser ? [...pendingAttachments] : [...(lastRun?.attachments ?? [])];
  if (!workspaceReady) return;
  if (running) {
    try { await window.liminal.startRun(objective, task, attachments); prompt.value = ''; pendingAttachments = []; renderPendingAttachments(); resizePrompt(); prompt.focus(); }
    catch (error) { addActivity('Could not queue message', error instanceof Error ? error.message : String(error), 'error'); }
    return;
  }
  lastRun = { objective, ...(task ? { task } : {}), ...(attachments.length ? { attachments } : {}) };
  parallelAgents.clear(); parallelAgentTraces.clear(); renderAgentBoard(); plannerBlock = undefined; plannerReasoning = '';
  document.querySelectorAll('[data-retry-run]').forEach((button) => button.remove());
  setRunning(true);
  autoFollow = true; const optimisticMessage = showUser ? addMessage('user', objective, undefined, attachments) : undefined; pendingOptimisticMessage = optimisticMessage; assistant = undefined; assistantText = ''; finalizeReasoning();
  if ($<HTMLSelectElement>('#mode').value === 'auto' && (objective.length >= 160 || objective.split(/\r?\n/).filter(Boolean).length >= 3)) { assistant = addMessage('assistant'); assistant.classList.add('assistant-pending'); assistant.innerHTML = '<span class="pending-copy"><span class="mini-spinner" aria-hidden="true"></span><span>Qwen está preparando el plan…</span></span>'; }
  if (showUser) { prompt.value = ''; resizePrompt(); }
  try { await window.liminal.startRun(objective, task, attachments); pendingAttachments = []; renderPendingAttachments(); }
  catch (error) {
    optimisticMessage?.remove();
    const detail = error instanceof Error ? error.message : String(error);
    addActivity('Could not start', detail, 'error');
    assistant = undefined; renderRunError(`I couldn't start it: ${detail}`);
    if (showUser) { prompt.value = objective; resizePrompt(); }
    setRunning(false); prompt.focus();
  }
};
$('#composer').addEventListener('submit', (event) => {
  event.preventDefault();
  const objective = prompt.value.trim(); if (!objective && !pendingAttachments.length) return;
  void beginRun(objective, $<HTMLSelectElement>('#task-profile').value || undefined);
});
$<HTMLButtonElement>('#attach-image').addEventListener('click', () => $<HTMLInputElement>('#image-input').click());
$<HTMLInputElement>('#image-input').addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) void addImageFiles(input.files).catch((error) => addActivity('No se pudo adjuntar la imagen', String(error), 'error'));
  input.value = '';
});
$('#composer-attachments').addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-remove-attachment]');
  if (!button) return;
  pendingAttachments = pendingAttachments.filter((attachment) => attachment.id !== button.dataset.removeAttachment); renderPendingAttachments(); prompt.focus();
});
messages.addEventListener('click', (event) => {
  const retry = (event.target as Element).closest<HTMLButtonElement>('[data-subagent-retry],[data-subagent-stop]');
  if (!retry) return;
  const id = retry.dataset.subagentRetry ?? retry.dataset.subagentStop!;
  const shouldRetry = retry.dataset.subagentRetry !== undefined;
  for (const [taskId, pending] of pendingAgentRetries) if (pending.id === id) pendingAgentRetries.delete(taskId);
  renderAgentBoard();
  void window.liminal.resolveSubagentRetry(id, shouldRetry).catch((error) => addActivity('Could not resolve subagent retry', String(error), 'error'));
});
messages.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-retry-run]');
  if (!button || running || !lastRun) return;
  const request = lastRun; button.remove(); void beginRun(request.objective, request.task, false);
});
messages.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-delete-message]');
  if (!button || running) return;
  if (!window.confirm('Delete this message from the conversation history?')) return;
  void window.liminal.deleteMessage(button.dataset.deleteMessage!).then(applySnapshot).catch((error) => addActivity('Could not delete message', String(error), 'error'));
});
messages.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-retry-cloud]');
  if (!button || running || !lastRun) return;
  const request = lastRun; button.closest('.run-recovery')?.remove();
  void window.liminal.setMode('cloud').then((mode) => {
    $<HTMLSelectElement>('#mode').value = mode;
    $('#composer-mode').textContent = 'Cloud · Codex';
    return beginRun(request.objective, request.task, false);
  }).catch((error) => addActivity('Could not escalate', String(error), 'error'));
});
cancelButton.addEventListener('click', () => { if (running) void window.liminal.cancelRun(); });
messages.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-remove-queued]');
  if (!button) return;
  void window.liminal.removeQueuedRun(button.dataset.removeQueued!).catch((error) => addActivity('Could not remove queued message', String(error), 'error'));
});
prompt.addEventListener('input', resizePrompt);
messages.addEventListener('scroll', () => { autoFollow = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80; }, { passive: true });
prompt.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $<HTMLFormElement>('#composer').requestSubmit(); } });
$('#session-search').addEventListener('input', () => renderSessions());
$('#scope-project').addEventListener('click', () => setSidebarScope('project'));
$('#scope-chats').addEventListener('click', () => setSidebarScope('chats'));
$('#new-chat').addEventListener('click', async () => applySnapshot(await window.liminal.newSession()));
$('#project-picker-toggle').addEventListener('click', toggleProjectMenu);
$('#open-workspace').addEventListener('click', async () => { closeProjectMenu(); const value = await window.liminal.openWorkspace(); if (value) { setSidebarScope('project'); applySnapshot(value); } });
document.addEventListener('click', (event) => { if (!(event.target as Element).closest('.project-picker')) closeProjectMenu(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('#project-menu').hidden) { closeProjectMenu(); $<HTMLButtonElement>('#project-picker-toggle').focus(); } });
$('#activity-toggle').addEventListener('click', () => { const panel = $('#activity'); const open = panel.classList.toggle('open'); $('#activity-toggle').setAttribute('aria-expanded', String(open)); });
$('#activity-close').addEventListener('click', () => { $('#activity').classList.remove('open'); $('#activity-toggle').setAttribute('aria-expanded', 'false'); $('#activity-toggle').focus(); });
$('#permissions-clear').addEventListener('click', async () => applySnapshot(await window.liminal.clearPermissions()));
document.querySelectorAll<HTMLButtonElement>('[data-panel]').forEach((button) => button.addEventListener('click', () => void switchPanel(button.dataset.panel!)));
$<HTMLSelectElement>('#mode').addEventListener('change', async (event) => { const mode = await window.liminal.setMode((event.target as HTMLSelectElement).value as ModelMode); $('#composer-mode').textContent = mode === 'auto' ? 'Auto task routing' : mode === 'local' ? 'Local only' : 'Cloud · Codex'; });
$<HTMLSelectElement>('#agent-select').addEventListener('change', (event) => {
  const select = event.target as HTMLSelectElement;
  window.liminal.selectAgent(select.value || undefined)
    .then((snapshot) => applySnapshot(snapshot))
    .catch((error: unknown) => addActivity('Agent selection failed', error instanceof Error ? error.message : String(error), 'error'));
});
$('#test-local').addEventListener('click', async () => {
  $('#connection-result').textContent = 'Testing…';
  try {
    const result = await window.liminal.testLocal({ baseUrl: $<HTMLInputElement>('#setting-endpoint').value, model: $<HTMLInputElement>('#setting-local-model').value });
    const extras = [
      result.contextSize ? `${result.contextSize.toLocaleString()} context tokens` : undefined,
      result.temperature !== undefined ? `temperature ${result.temperature}` : undefined,
      result.parallelSlots ? `${result.parallelSlots} parallel slots` : undefined,
      result.capabilities?.reasoningEfforts?.length ? `reasoning ${result.capabilities.reasoningEfforts.join('/')}` : undefined,
      result.capabilities?.vision ? 'vision input' : undefined,
      result.loading ? 'model loading' : undefined,
    ].filter(Boolean);
    $('#connection-result').textContent = result.ok ? `Local model is connected${extras.length ? ` · ${extras.join(' · ')}` : ''}.` : `Connection failed: ${result.detail ?? 'unknown error'}`;
    if (result.contextSize && $<HTMLInputElement>('#setting-context-auto').checked) {
      $<HTMLInputElement>('#setting-context-size').value = String(result.contextSize);
      $('#context-detection').textContent = `Detected ${result.contextSize.toLocaleString()} tokens via /${result.source}. Save settings to use it.`;
    }
    if (result.temperature !== undefined && $<HTMLInputElement>('#setting-temperature-auto').checked) {
      $<HTMLInputElement>('#setting-temperature').value = String(result.temperature);
      $('#temperature-detection').textContent = `Detected ${result.temperature} via /props. Save settings to use it.`;
    }
  } catch (error) { $('#connection-result').textContent = error instanceof Error ? error.message : String(error); }
});
$('#list-local-models').addEventListener('click', async () => {
  $('#connection-result').textContent = 'Listing models…';
  try {
    const models = await window.liminal.listLocalModels($<HTMLInputElement>('#setting-endpoint').value);
    $<HTMLDataListElement>('#local-model-list').innerHTML = models
      .map((model) => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.id)}${model.contextLength ? ` · ${model.contextLength.toLocaleString()} ctx` : ''}${model.loaded ? ' · loaded' : ''}${model.asleep ? ' · asleep' : ''}</option>`)
      .join('');
    $('#connection-result').textContent = models.length ? `${models.length} model${models.length === 1 ? '' : 's'} reported by the server; suggestions appear on the Model field.` : 'The server reported no models.';
  } catch (error) { $('#connection-result').textContent = error instanceof Error ? error.message : String(error); }
});
$<HTMLInputElement>('#setting-context-auto').addEventListener('change', (event) => {
  const automatic = (event.target as HTMLInputElement).checked;
  $<HTMLInputElement>('#setting-context-size').disabled = automatic;
  $('#context-detection').textContent = automatic ? 'The active llama.cpp context will be detected when settings are saved.' : 'Manual override enabled. Enter the context window started by llama.cpp.';
});
$<HTMLInputElement>('#setting-temperature-auto').addEventListener('change', (event) => {
  const automatic = (event.target as HTMLInputElement).checked;
  $<HTMLInputElement>('#setting-temperature').disabled = automatic;
  $('#temperature-detection').textContent = automatic ? 'The active llama.cpp temperature will be detected when settings are saved.' : 'Manual override enabled.';
});
$<HTMLInputElement>('#setting-reasoning-effort').addEventListener('input', updateReasoningEffortLabel);
// Copy buttons live inside freshly rendered markdown anywhere in the page, so
// handle them with one delegated listener on the document.
document.addEventListener('click', (event) => {
  const button = event.target instanceof Element ? event.target.closest('.code-copy') : null;
  if (!(button instanceof HTMLButtonElement)) return;
  const text = button.closest('.code-bubble')?.querySelector('pre')?.textContent ?? '';
  void copyText(text).then((copied) => {
    button.classList.toggle('copied', copied);
    const label = button.querySelector('span');
    if (label) label.textContent = copied ? 'Copied' : 'Error';
    setTimeout(() => { button.classList.remove('copied'); if (label) label.textContent = 'Copy'; }, 1_500);
  });
});
$<HTMLInputElement>('#setting-slots-auto').addEventListener('change', (event) => {
  const automatic = (event.target as HTMLInputElement).checked;
  $<HTMLInputElement>('#setting-max-local-agents').disabled = automatic;
  $('#orchestration-detection').textContent = automatic ? 'The active llama.cpp slot count will be detected when settings are saved; no more than two workers will generate concurrently.' : 'Manual concurrent-worker limit enabled. The coordinator does not reserve another slot.';
});
$<HTMLSelectElement>('#setting-context-strategy').addEventListener('change', (event) => {
  $('#context-strategy-help').textContent = (event.target as HTMLSelectElement).value === 'opencode'
    ? 'Keeps literal history until the context nears its limit, then replaces older exchanges with a checkpoint and preserves the recent tail.'
    : 'Updates a bounded durable memory after every completed task and keeps a smaller literal window.';
});
$('#settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const next = structuredClone(currentConfig);
  next.model.local.baseUrl = $<HTMLInputElement>('#setting-endpoint').value;
  next.model.local.backend = $<HTMLSelectElement>('#setting-backend').value as 'llamacpp' | 'basalt' | 'openai-compatible';
  next.model.local.model = $<HTMLInputElement>('#setting-local-model').value;
  next.model.local.autoDetectTemperature = $<HTMLInputElement>('#setting-temperature-auto').checked;
  next.model.local.temperature = Number($<HTMLInputElement>('#setting-temperature').value);
  next.model.local.maxTokens = Number($<HTMLInputElement>('#setting-max-tokens').value);
  next.model.local.requestTimeoutMs = Number($<HTMLInputElement>('#setting-timeout-seconds').value) * 1000;
  next.model.local.enableThinking = $<HTMLInputElement>('#setting-thinking').checked;
  next.model.local.reasoningEffort = reasoningEfforts[Number($<HTMLInputElement>('#setting-reasoning-effort').value)] ?? 'balanced';
  next.model.local.autoDetectContextSize = $<HTMLInputElement>('#setting-context-auto').checked;
  next.model.local.contextSize = Number($<HTMLInputElement>('#setting-context-size').value);
  next.context.strategy = $<HTMLSelectElement>('#setting-context-strategy').value as 'opencode' | 'incremental';
  next.orchestration.enabled = $<HTMLInputElement>('#setting-subagents-enabled').checked;
  next.orchestration.autoDetectLocalSlots = $<HTMLInputElement>('#setting-slots-auto').checked;
  next.orchestration.maxLocalAgents = Number($<HTMLInputElement>('#setting-max-local-agents').value);
  next.model.cloud.enabled = $<HTMLInputElement>('#setting-codex-enabled').checked;
  next.model.cloud.executable = $<HTMLInputElement>('#setting-codex-executable').value;
  const cloudModel = $<HTMLInputElement>('#setting-codex-model').value.trim();
  if (cloudModel) next.model.cloud.model = cloudModel; else delete next.model.cloud.model;
  next.routing.requireApprovalBeforeCloud = $<HTMLInputElement>('#setting-cloud-approval').checked;
  next.routing.taskRouting.enabled = $<HTMLInputElement>('#setting-task-routing').checked;
  next.routing.taskRouting.defaultProvider = $<HTMLSelectElement>('#setting-default-provider').value as 'local' | 'cloud';
  next.routing.taskRouting.tasks = [...document.querySelectorAll<HTMLElement>('[data-route]')].map((row, index) => { const task = next.routing.taskRouting.tasks[index]!; return { ...task, provider: task.id === 'design' ? 'cloud' as const : row.querySelector('select')!.value as 'local'|'cloud', keywords: row.querySelector('input')!.value.split(',').map((value) => value.trim()).filter(Boolean) }; });
  document.querySelectorAll<HTMLSelectElement>('[data-permission]').forEach((select) => { (next.permissions as unknown as Record<string,string>)[select.dataset.permission!] = select.value; });
  next.permissions.fileEdits = 'allow';
  next.permissions.shell = 'allow';
  $('#settings-result').textContent = 'Saving…';
  try { applySnapshot(await window.liminal.saveConfig(next)); $('#settings-result').textContent = 'Saved'; } catch (error) { $('#settings-result').textContent = error instanceof Error ? error.message : String(error); }
});
wireSuggestions();
void window.liminal.snapshot().then(applySnapshot).catch((error) => addActivity('Startup failed', String(error), 'error'));

