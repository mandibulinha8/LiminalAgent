import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { loadConfig, type LiminalConfig } from '@liminal/config';
import { AgentEngine, SessionStore, ToolRegistry, createDefaultTools } from '@liminal/core';
import { CodexCliProvider, LocalOpenAIProvider } from '@liminal/providers';
import type { AgentEvent, ApprovalHandler, GenerationRequest, GenerationResult, ModelProvider, ProviderEvent, ToolResult } from '@liminal/shared';

type Availability = 'measured' | 'estimated' | 'unavailable';
interface Metric<T> { value: T | null; availability: Availability; source?: string }
interface BenchmarkManifest {
  id: string;
  prompt?: string;
  steps?: Array<{ prompt: string; task?: string; verification?: { command: string; timeoutMs?: number } }>;
  workspace: string;
  runs?: number;
  mode?: 'local' | 'auto' | 'cloud';
  task?: string;
  verification?: { command: string; timeoutMs?: number };
  runner?: { kind: 'liminal' | 'opencode' | 'command'; command?: string; args?: string[]; model?: string; agent?: string };
  labels?: Record<string, string>;
}
interface RunMetrics {
  reasoningTokens: Metric<number>;
  timeToFirstToolMs: Metric<number>;
  reasoningTokensBetweenToolCalls: Metric<number[]>;
  reasoningTimeMs: Metric<number>;
  codeGenerationTimeMs: Metric<number>;
  promptProcessingTimeMs: Metric<number>;
  toolExecutionTimeMs: Metric<number>;
  generatedTokens: Metric<number>;
  promptTokens: Metric<number>;
  peakContextTokens: Metric<number>;
  toolCalls: Metric<number>;
  invalidOrFailedToolCalls: Metric<number>;
  repeatedToolCalls: Metric<number>;
  promptTokensPerSecond: Metric<number>;
  generationTokensPerSecond: Metric<number>;
  kvCacheReuseTokens: Metric<number>;
  totalExecutionTimeMs: Metric<number>;
  taskCompletionStatus: Metric<'completed' | 'failed'>;
  testsPassed: Metric<number>;
  testsFailed: Metric<number>;
  modelRequests: Metric<number>;
}
interface RunResult {
  schemaVersion: 1;
  benchmarkId: string;
  run: number;
  runner: string;
  startedAt: string;
  workspace: string;
  labels: Record<string, string>;
  effectiveConfiguration: Record<string, unknown>;
  metrics: RunMetrics;
  result: string;
  steps?: Array<{ index: number; prompt: string; result: string; completed: boolean; error?: string; verification?: { command: string; exitCode: number | null; testsPassed: Metric<number>; testsFailed: Metric<number> } }>;
  error?: string;
  verification?: { command: string; exitCode: number | null; stdout: string; stderr: string };
}
interface Statistic { count: number; mean: number; median: number; standardDeviation: number; minimum: number; maximum: number }

const measured = <T>(value: T, source?: string): Metric<T> => ({ value, availability: 'measured', ...(source ? { source } : {}) });
const unavailable = <T>(source: string): Metric<T> => ({ value: null, availability: 'unavailable', source });
const numeric = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const round = (value: number): number => Math.round(value * 1000) / 1000;
const args = process.argv.slice(2);
const command = args[0];
const valueAfter = (flag: string): string | undefined => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined; };
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
};
const csvCell = (value: unknown): string => { const text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value); return `"${text.replace(/"/g, '""')}"`; };

class AllowAll implements ApprovalHandler { async approve(): Promise<boolean> { return true; } isApproved(): boolean { return true; } }
class ObservedProvider implements ModelProvider {
  readonly id: string; readonly kind; readonly capabilities;
  constructor(private readonly inner: ModelProvider, private readonly observe: (event: ProviderEvent) => void) { this.id = inner.id; this.kind = inner.kind; this.capabilities = inner.capabilities; }
  generate(request: GenerationRequest, onEvent?: (event: ProviderEvent) => void): Promise<GenerationResult> {
    return this.inner.generate(request, (event) => { this.observe(event); onEvent?.(event); });
  }
  healthCheck(signal?: AbortSignal) { return this.inner.healthCheck?.(signal) ?? Promise.resolve({ ok: true }); }
}

interface Timeline {
  start: number;
  firstTool?: number;
  reasoningPhaseStart: number | undefined;
  textPhaseStart: number | undefined;
  reasoningDuration: number;
  textDuration: number;
  toolStarted: number[];
  toolDuration: number;
  tools: Array<{ name: string; input: unknown; result?: ToolResult }>;
  promptTokenPeak: number;
}

const observeProvider = (timeline: Timeline, event: ProviderEvent): void => {
  const now = performance.now();
  const closeReasoning = () => { if (timeline.reasoningPhaseStart !== undefined) { timeline.reasoningDuration += now - timeline.reasoningPhaseStart; timeline.reasoningPhaseStart = undefined; } };
  const closeText = () => { if (timeline.textPhaseStart !== undefined) { timeline.textDuration += now - timeline.textPhaseStart; timeline.textPhaseStart = undefined; } };
  if (event.type === 'reasoning-delta') { closeText(); timeline.reasoningPhaseStart ??= now; }
  if (event.type === 'text-delta') { closeReasoning(); timeline.textPhaseStart ??= now; }
  if (event.type === 'tool-call-delta') { closeReasoning(); closeText(); timeline.firstTool ??= now; }
  if (event.type === 'done') { closeReasoning(); closeText(); }
};
const observeAgent = (timeline: Timeline, event: AgentEvent): void => {
  const now = performance.now();
  if (event.type === 'tool-started') { timeline.firstTool ??= now; timeline.toolStarted.push(now); timeline.tools.push({ name: event.name, input: event.input }); }
  if (event.type === 'tool-finished') { const started = timeline.toolStarted.shift(); if (started !== undefined) timeline.toolDuration += now - started; const pending = [...timeline.tools].reverse().find((item) => item.name === event.name && !item.result); if (pending) pending.result = event.result; }
};

interface TraceMetrics { reasoningTokens?: number; reasoningPerRequest: number[]; reasoningTexts: string[]; toolCalls: Array<{ name: string; arguments: string }>; promptTokens?: number; peakPromptTokens?: number; generatedTokens?: number; promptMs?: number; predictedMs?: number; promptPerSecond?: number; predictedPerSecond?: number; cacheTokens?: number; requestCount: number }
export const traceMetrics = async (directory: string): Promise<TraceMetrics> => {
  const aggregate: TraceMetrics = { reasoningPerRequest: [], reasoningTexts: [], toolCalls: [], requestCount: 0 };
  let files: string[] = [];
  try { files = (await readdir(directory)).filter((file) => file.endsWith('.jsonl')).sort(); } catch { return aggregate; }
  for (const file of files) {
    const lines = (await readFile(path.join(directory, file), 'utf8')).trim().split(/\r?\n/).filter(Boolean);
    if (lines.some((line) => JSON.parse(line).type === 'request')) aggregate.requestCount++;
    let requestReasoning: number | undefined;
    let reasoningText = '';
    let streamData = '';
    let requestPrompt: number | undefined, requestGenerated: number | undefined, requestPromptMs: number | undefined, requestPredictedMs: number | undefined;
    for (const line of lines) {
      const record = JSON.parse(line) as { type: string; data: unknown };
      if (record.type === 'result') {
        const calls = (record.data as { toolCalls?: unknown })?.toolCalls;
        if (Array.isArray(calls)) for (const call of calls) if (call && typeof call === 'object' && typeof (call as any).name === 'string' && typeof (call as any).arguments === 'string') aggregate.toolCalls.push({ name: (call as any).name, arguments: (call as any).arguments });
      }
      if (record.type === 'stream-chunk' && typeof record.data === 'string') streamData += record.data;
    }
    for (const raw of streamData.split(/\r?\n/)) {
        if (!raw.startsWith('data:') || raw.slice(5).trim() === '[DONE]') continue;
        try {
          const chunk = JSON.parse(raw.slice(5).trim()) as any;
          const usage = chunk.usage;
          const timings = chunk.timings;
          reasoningText += chunk.choices?.[0]?.delta?.reasoning_content ?? '';
          requestReasoning = numeric(usage?.completion_tokens_details?.reasoning_tokens) ?? requestReasoning;
          requestPrompt = numeric(usage?.prompt_tokens) ?? requestPrompt;
          requestGenerated = numeric(usage?.completion_tokens) ?? requestGenerated;
          requestPromptMs = numeric(timings?.prompt_ms) ?? requestPromptMs;
          requestPredictedMs = numeric(timings?.predicted_ms) ?? requestPredictedMs;
          const promptSpeed = numeric(timings?.prompt_per_second); if (promptSpeed !== undefined) aggregate.promptPerSecond = promptSpeed;
          const generationSpeed = numeric(timings?.predicted_per_second); if (generationSpeed !== undefined) aggregate.predictedPerSecond = generationSpeed;
          const cacheTokens = numeric(timings?.cache_n) ?? numeric(usage?.prompt_tokens_details?.cached_tokens); if (cacheTokens !== undefined) aggregate.cacheTokens = cacheTokens;
        } catch { /* malformed provider diagnostics remain unavailable */ }
    }
    if (requestReasoning !== undefined) aggregate.reasoningPerRequest.push(requestReasoning);
    if (reasoningText) aggregate.reasoningTexts.push(reasoningText);
    if (requestPrompt !== undefined) { aggregate.promptTokens = (aggregate.promptTokens ?? 0) + requestPrompt; aggregate.peakPromptTokens = Math.max(aggregate.peakPromptTokens ?? 0, requestPrompt); }
    if (requestGenerated !== undefined) aggregate.generatedTokens = (aggregate.generatedTokens ?? 0) + requestGenerated;
    if (requestPromptMs !== undefined) aggregate.promptMs = (aggregate.promptMs ?? 0) + requestPromptMs;
    if (requestPredictedMs !== undefined) aggregate.predictedMs = (aggregate.predictedMs ?? 0) + requestPredictedMs;
  }
  if (aggregate.reasoningPerRequest.length) aggregate.reasoningTokens = aggregate.reasoningPerRequest.reduce((sum, value) => sum + value, 0);
  if (aggregate.promptTokens !== undefined && aggregate.promptMs) aggregate.promptPerSecond = aggregate.promptTokens / (aggregate.promptMs / 1000);
  if (aggregate.generatedTokens !== undefined && aggregate.predictedMs) aggregate.predictedPerSecond = aggregate.generatedTokens / (aggregate.predictedMs / 1000);
  return aggregate;
};

interface ExternalTelemetry { reasoningTokens?: number; promptTokens?: number; generatedTokens?: number; cacheReadTokens?: number; toolCalls?: number; failedTools?: number; repeatedTools?: number; toolTimeMs?: number; reasoningTimeMs?: number; textTimeMs?: number; firstToolAtMs?: number; requests?: number }
export const parseOpenCodeTelemetry = (stdout: string, processStartedAtMs: number): ExternalTelemetry => {
  const result: ExternalTelemetry = {}; const signatures = new Set<string>(); let repeated = 0;
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    let event: any; try { event = JSON.parse(line); } catch { continue; }
    const part = event.part ?? event.data?.part ?? event.data ?? event;
    const type = event.type ?? part.type;
    if (type === 'step_finish' || type === 'step-finish' || part.type === 'step-finish') {
      const tokens = part.tokens ?? event.tokens; result.requests = (result.requests ?? 0) + 1;
      const reasoning = numeric(tokens?.reasoning); if (reasoning !== undefined) result.reasoningTokens = (result.reasoningTokens ?? 0) + reasoning;
      const input = numeric(tokens?.input); if (input !== undefined) result.promptTokens = (result.promptTokens ?? 0) + input;
      const output = numeric(tokens?.output); if (output !== undefined) result.generatedTokens = (result.generatedTokens ?? 0) + output;
      const cache = numeric(tokens?.cache?.read); if (cache !== undefined) result.cacheReadTokens = (result.cacheReadTokens ?? 0) + cache;
    }
    if (type === 'tool_use' || type === 'tool' || part.type === 'tool') {
      result.toolCalls = (result.toolCalls ?? 0) + 1; const state = part.state ?? {}; const signature = `${part.tool ?? part.name ?? 'tool'}:${canonical(state.input ?? part.input ?? {})}`; if (signatures.has(signature)) repeated++; else signatures.add(signature);
      if (state.status === 'error' || state.status === 'failed' || state.error) result.failedTools = (result.failedTools ?? 0) + 1;
      const start = numeric(state.time?.start ?? part.time?.start); const end = numeric(state.time?.end ?? part.time?.end); if (start !== undefined && end !== undefined) result.toolTimeMs = (result.toolTimeMs ?? 0) + (end - start);
      const timestamp = numeric(event.timestamp); if (timestamp !== undefined && result.firstToolAtMs === undefined) result.firstToolAtMs = timestamp - processStartedAtMs;
    }
    if (type === 'reasoning' || part.type === 'reasoning') { const start = numeric(part.time?.start); const end = numeric(part.time?.end); if (start !== undefined && end !== undefined) result.reasoningTimeMs = (result.reasoningTimeMs ?? 0) + (end - start); }
    if (type === 'text' || part.type === 'text') { const start = numeric(part.time?.start); const end = numeric(part.time?.end); if (start !== undefined && end !== undefined) result.textTimeMs = (result.textTimeMs ?? 0) + (end - start); }
  }
  if (result.toolCalls !== undefined) { result.failedTools ??= 0; result.repeatedTools = repeated; }
  return result;
};
export const openCodeSessionId = (stdout: string): string | undefined => {
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    try { const event = JSON.parse(line) as any; const id = event.sessionID ?? event.sessionId ?? event.data?.sessionID ?? event.part?.sessionID; if (typeof id === 'string' && id) return id; } catch { /* non-JSON diagnostics are ignored */ }
  }
  return undefined;
};

const runProcess = async (executable: string, processArgs: string[], cwd: string, timeoutMs = 600_000): Promise<{ exitCode: number | null; stdout: string; stderr: string }> => new Promise((resolve) => {
  const child = spawn(executable, processArgs, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', done = false;
  const finish = (exitCode: number | null) => { if (!done) { done = true; clearTimeout(timer); resolve({ exitCode, stdout, stderr }); } };
  const timer = setTimeout(() => { child.kill(); finish(null); }, timeoutMs);
  child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); }); child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
  child.on('error', (error) => { stderr += String(error); finish(null); }); child.on('close', finish);
});
export const testCounts = (output: string, exitCode: number | null): { passed: Metric<number>; failed: Metric<number> } => {
  const vitest = output.match(/Tests\s+(\d+) passed(?:\s*\|\s*(\d+) failed)?/i);
  if (vitest) return { passed: measured(Number(vitest[1]), 'verification output'), failed: measured(Number(vitest[2] ?? 0), 'verification output') };
  const jest = output.match(/Tests:\s+(?:(\d+) failed,\s*)?(?:(\d+) passed)/i);
  if (jest) return { passed: measured(Number(jest[2] ?? 0), 'verification output'), failed: measured(Number(jest[1] ?? 0), 'verification output') };
  const tapPassed = output.match(/^# pass\s+(\d+)/mi); const tapFailed = output.match(/^# fail\s+(\d+)/mi);
  if (tapPassed || tapFailed) return { passed: measured(Number(tapPassed?.[1] ?? 0), 'TAP verification output'), failed: measured(Number(tapFailed?.[1] ?? 0), 'TAP verification output') };
  const nodePassed = output.match(/^.*\bpass\s+(\d+)\s*$/mi); const nodeFailed = output.match(/^.*\bfail\s+(\d+)\s*$/mi);
  if (nodePassed || nodeFailed) return { passed: measured(Number(nodePassed?.[1] ?? 0), 'Node test output'), failed: measured(Number(nodeFailed?.[1] ?? 0), 'Node test output') };
  return { passed: unavailable('verification output did not expose test counts'), failed: exitCode && exitCode !== 0 ? measured(1, 'verification exit code; exact count unavailable') : unavailable('verification output did not expose test counts') };
};

const effectiveConfig = (config: LiminalConfig, inspection: { temperature?: number }, runner: string): Record<string, unknown> => ({
  runner,
  mode: config.model.mode,
  model: config.model.local.model,
  endpoint: config.model.local.baseUrl,
  contextSize: config.model.local.contextSize,
  temperature: config.model.local.autoDetectTemperature && inspection.temperature !== undefined ? inspection.temperature : config.model.local.temperature,
  maxTokens: config.model.local.maxTokens,
  enableThinking: config.model.local.enableThinking,
  reasoningEffort: config.model.local.reasoningEffort,
  reasoningFormat: 'deepseek',
  sampling: { temperature: config.model.local.temperature, topP: null, topPAvailability: 'unavailable', maxTokens: config.model.local.maxTokens || null },
  quantization: null,
  quantizationAvailability: 'unavailable',
});

const executeLiminal = async (manifest: BenchmarkManifest, workspace: string, run: number, output: string): Promise<RunResult> => {
  const startedAt = new Date().toISOString();
  const traceDirectory = path.join(output, 'traces'); await mkdir(traceDirectory, { recursive: true });
  const config = await loadConfig(workspace, { ...(manifest.mode ? { mode: manifest.mode } : {}) });
  const probe = new LocalOpenAIProvider({ ...config.model.local, timeoutMs: 5_000 });
  const inspection = await probe.inspectContext(AbortSignal.timeout(5_000));
  if (config.model.local.autoDetectTemperature && inspection.temperature !== undefined) config.model.local.temperature = inspection.temperature;
  const start = performance.now();
  const timeline: Timeline = { start, reasoningPhaseStart: undefined, textPhaseStart: undefined, reasoningDuration: 0, textDuration: 0, toolStarted: [], toolDuration: 0, tools: [], promptTokenPeak: 0 };
  const local = new ObservedProvider(new LocalOpenAIProvider({ ...config.model.local, timeoutMs: config.model.local.requestTimeoutMs, debugTrace: { directory: traceDirectory } }), (event) => observeProvider(timeline, event));
  const cloud = new ObservedProvider(new CodexCliProvider({ executable: config.model.cloud.executable, timeoutMs: config.model.cloud.timeoutMs, ...(config.model.cloud.model ? { model: config.model.cloud.model } : {}) }), (event) => observeProvider(timeline, event));
  const approvals = new AllowAll();
  const sessions = new SessionStore(path.join(output, 'sessions'));
  const tools = new ToolRegistry(createDefaultTools(config.context.maxToolOutputCharacters), { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'allow', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals);
  const engine = new AgentEngine({ config, local, cloud, tools, sessions, approvals, onEvent: (event) => observeAgent(timeline, event) });
  const steps = manifest.steps?.length ? manifest.steps : manifest.prompt ? [{ prompt: manifest.prompt, ...(manifest.task ? { task: manifest.task } : {}) }] : [];
  if (!steps.length) throw new Error('Benchmark manifest requires prompt or at least one step');
  let result = '', error: string | undefined; let completed = true; let session: Awaited<ReturnType<AgentEngine['run']>>['session'] | undefined; let agentExecutionDuration = 0;
  const stepResults: NonNullable<RunResult['steps']> = [];
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    const stepStarted = performance.now();
    try {
      const execution = await engine.run(step.prompt, { workspace, ...(session ? { session } : {}), ...(step.task ? { task: step.task } : {}) });
      agentExecutionDuration += performance.now() - stepStarted;
      session = execution.session; result = execution.result;
      let stepVerification: NonNullable<RunResult['steps']>[number]['verification'];
      if (step.verification) {
        const check = await runProcess(process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', step.verification.command] : ['-c', step.verification.command], workspace, step.verification.timeoutMs);
        const stepCounts = testCounts(`${check.stdout}\n${check.stderr}`, check.exitCode); stepVerification = { command: step.verification.command, exitCode: check.exitCode, testsPassed: stepCounts.passed, testsFailed: stepCounts.failed }; if (check.exitCode !== 0) completed = false;
      }
      stepResults.push({ index: index + 1, prompt: step.prompt, result: execution.result, completed: true, ...(stepVerification ? { verification: stepVerification } : {}) });
    } catch (cause) {
      agentExecutionDuration += performance.now() - stepStarted;
      error = cause instanceof Error ? cause.message : String(cause); completed = false; stepResults.push({ index: index + 1, prompt: step.prompt, result: '', completed: false, error }); break;
    }
  }
  const traces = await traceMetrics(traceDirectory);
  const reasoningTokenSource = traces.reasoningTokens !== undefined ? 'provider usage.completion_tokens_details.reasoning_tokens' : undefined;
  let invalid = 0; const signatures = traces.toolCalls.map((item) => { try { return `${item.name}:${canonical(JSON.parse(item.arguments || '{}'))}`; } catch { invalid++; return `${item.name}:INVALID:${item.arguments}`; } });
  const seen = new Set<string>(); let repeats = 0; for (const signature of signatures) { if (seen.has(signature)) repeats++; else seen.add(signature); }
  const failed = timeline.tools.filter((item) => item.result && !item.result.ok).length + invalid;
  let verification: RunResult['verification']; let counts = { passed: unavailable<number>('no verification command configured'), failed: unavailable<number>('no verification command configured') };
  if (manifest.verification) { verification = { command: manifest.verification.command, ...(await runProcess(process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', manifest.verification.command] : ['-c', manifest.verification.command], workspace, manifest.verification.timeoutMs)) }; counts = testCounts(`${verification.stdout}\n${verification.stderr}`, verification.exitCode); completed = completed && verification.exitCode === 0; }
  const reasoningTime = timeline.reasoningDuration > 0 ? measured(round(timeline.reasoningDuration), 'provider reasoning delta phases') : unavailable<number>('provider emitted no timed reasoning deltas');
  const codeTime = timeline.textDuration > 0 ? measured(round(timeline.textDuration), 'provider text delta phases') : unavailable<number>('provider emitted no timed text deltas');
  const metrics: RunMetrics = {
    reasoningTokens: traces.reasoningTokens !== undefined ? measured(traces.reasoningTokens, reasoningTokenSource) : unavailable('provider did not expose reasoning token counts'),
    timeToFirstToolMs: timeline.firstTool !== undefined ? measured(round(timeline.firstTool - start), 'agent event timestamps') : unavailable('no tool call occurred'),
    reasoningTokensBetweenToolCalls: traces.reasoningPerRequest.length ? measured(traces.reasoningPerRequest, 'provider usage per request') : unavailable('provider did not expose per-request reasoning tokens'),
    reasoningTimeMs: reasoningTime, codeGenerationTimeMs: codeTime,
    promptProcessingTimeMs: traces.promptMs !== undefined ? measured(traces.promptMs, 'llama.cpp timings.prompt_ms') : unavailable('provider did not expose prompt timing'),
    toolExecutionTimeMs: measured(round(timeline.toolDuration), 'agent tool event timestamps'),
    generatedTokens: traces.generatedTokens !== undefined ? measured(traces.generatedTokens, 'provider usage.completion_tokens') : unavailable('provider did not expose generated tokens'),
    promptTokens: traces.promptTokens !== undefined ? measured(traces.promptTokens, 'provider usage.prompt_tokens') : unavailable('provider did not expose prompt tokens'),
    peakContextTokens: traces.peakPromptTokens !== undefined ? measured(traces.peakPromptTokens, 'maximum provider usage.prompt_tokens across requests') : unavailable('provider did not expose per-request prompt tokens'),
    toolCalls: measured(traces.toolCalls.length, 'provider assembled tool calls'), invalidOrFailedToolCalls: measured(failed, 'invalid JSON or failed agent tool results'), repeatedToolCalls: measured(repeats, 'identical canonical name and arguments'),
    promptTokensPerSecond: traces.promptPerSecond !== undefined ? measured(traces.promptPerSecond, 'llama.cpp timings.prompt_per_second') : unavailable('provider did not expose prompt speed'),
    generationTokensPerSecond: traces.predictedPerSecond !== undefined ? measured(traces.predictedPerSecond, 'llama.cpp timings.predicted_per_second') : unavailable('provider did not expose generation speed'),
    kvCacheReuseTokens: traces.cacheTokens !== undefined ? measured(traces.cacheTokens, 'provider cache telemetry') : unavailable('provider did not expose KV cache reuse'),
    totalExecutionTimeMs: measured(round(agentExecutionDuration), 'sum of monotonic agent-run intervals; benchmark verification excluded'), taskCompletionStatus: measured(completed ? 'completed' : 'failed', 'agent and verification outcome'),
    testsPassed: counts.passed, testsFailed: counts.failed, modelRequests: measured(traces.requestCount, 'provider debug request records'),
  };
  return { schemaVersion: 1, benchmarkId: manifest.id, run, runner: 'liminal', startedAt, workspace, labels: manifest.labels ?? {}, effectiveConfiguration: effectiveConfig(config, inspection, 'liminal'), metrics, result, steps: stepResults, ...(error ? { error } : {}), ...(verification ? { verification } : {}) };
};

const executeExternal = async (manifest: BenchmarkManifest, workspace: string, run: number): Promise<RunResult> => {
  const runner = manifest.runner?.kind ?? 'opencode'; const startedAt = new Date().toISOString(); const epochStart = Date.now();
  const executable = manifest.runner?.command ?? (runner === 'opencode' ? 'opencode' : '');
  if (!executable) throw new Error('command runner requires runner.command');
  const steps = manifest.steps?.length ? manifest.steps : manifest.prompt ? [{ prompt: manifest.prompt, ...(manifest.task ? { task: manifest.task } : {}) }] : []; if (!steps.length) throw new Error('Benchmark manifest requires a prompt');
  if (runner === 'command' && steps.length > 1) throw new Error('Generic command runners cannot guarantee multi-step session continuity');
  let sessionID: string | undefined, combinedStdout = '', combinedStderr = '', completed = true, elapsed = 0; const stepResults: NonNullable<RunResult['steps']> = [];
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    const externalArgs = runner === 'opencode'
      ? ['run', '--format', 'json', '--auto', ...(index === 0 ? [] : ['--session', sessionID!]), ...(manifest.runner?.model ? ['--model', manifest.runner.model] : []), ...(manifest.runner?.agent ? ['--agent', manifest.runner.agent] : []), step.prompt]
      : (manifest.runner?.args ?? []).map((item) => item.replaceAll('{workspace}', workspace).replaceAll('{prompt}', step.prompt));
    const stepStart = performance.now(); const execution = await runProcess(executable, externalArgs, workspace); elapsed += performance.now() - stepStart; combinedStdout += `${execution.stdout}\n`; combinedStderr += `${execution.stderr}\n`;
    if (execution.exitCode !== 0) { completed = false; stepResults.push({ index: index + 1, prompt: step.prompt, result: execution.stdout, completed: false, error: execution.stderr || `exit ${execution.exitCode}` }); break; }
    if (runner === 'opencode' && index === 0) { sessionID = openCodeSessionId(execution.stdout); if (!sessionID && steps.length > 1) { completed = false; stepResults.push({ index: 1, prompt: step.prompt, result: execution.stdout, completed: false, error: 'OpenCode JSON output did not expose a session ID for the follow-up' }); break; } }
    let stepVerification: NonNullable<RunResult['steps']>[number]['verification'];
    if (step.verification) { const check = await runProcess(process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', step.verification.command] : ['-c', step.verification.command], workspace, step.verification.timeoutMs); const stepCounts = testCounts(`${check.stdout}\n${check.stderr}`, check.exitCode); stepVerification = { command: step.verification.command, exitCode: check.exitCode, testsPassed: stepCounts.passed, testsFailed: stepCounts.failed }; if (check.exitCode !== 0) completed = false; }
    stepResults.push({ index: index + 1, prompt: step.prompt, result: execution.stdout, completed: true, ...(stepVerification ? { verification: stepVerification } : {}) });
  }
  const telemetry = runner === 'opencode' ? parseOpenCodeTelemetry(combinedStdout, epochStart) : {};
  let verification: RunResult['verification']; let counts = { passed: unavailable<number>('no verification command configured'), failed: unavailable<number>('no verification command configured') };
  if (manifest.verification) { verification = { command: manifest.verification.command, ...(await runProcess(process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', manifest.verification.command] : ['-c', manifest.verification.command], workspace, manifest.verification.timeoutMs)) }; counts = testCounts(`${verification.stdout}\n${verification.stderr}`, verification.exitCode); completed = completed && verification.exitCode === 0; }
  const no = (name: string) => unavailable<number>(`${runner} output adapter did not expose ${name}`);
  return { schemaVersion: 1, benchmarkId: manifest.id, run, runner, startedAt, workspace, labels: manifest.labels ?? {}, effectiveConfiguration: { runner, command: executable, ...(manifest.runner?.model ? { model: manifest.runner.model } : {}), ...(manifest.runner?.agent ? { agent: manifest.runner.agent } : {}), sessionContinuity: steps.length > 1 ? 'explicit --session' : 'single-step' }, metrics: {
    reasoningTokens: telemetry.reasoningTokens !== undefined ? measured(telemetry.reasoningTokens, 'OpenCode step_finish tokens.reasoning') : no('reasoning tokens'), timeToFirstToolMs: telemetry.firstToolAtMs !== undefined ? measured(telemetry.firstToolAtMs, 'OpenCode event timestamp') : no('first tool timing'), reasoningTokensBetweenToolCalls: unavailable('OpenCode CLI output did not expose reasoning tokens per tool interval'), reasoningTimeMs: telemetry.reasoningTimeMs !== undefined ? measured(telemetry.reasoningTimeMs, 'OpenCode reasoning part timestamps') : no('reasoning time'), codeGenerationTimeMs: telemetry.textTimeMs !== undefined ? measured(telemetry.textTimeMs, 'OpenCode text part timestamps') : no('code generation time'), promptProcessingTimeMs: no('prompt processing time'), toolExecutionTimeMs: telemetry.toolTimeMs !== undefined ? measured(telemetry.toolTimeMs, 'OpenCode tool state timestamps') : no('tool execution time'), generatedTokens: telemetry.generatedTokens !== undefined ? measured(telemetry.generatedTokens, 'OpenCode step_finish tokens.output') : no('generated tokens'), promptTokens: telemetry.promptTokens !== undefined ? measured(telemetry.promptTokens, 'OpenCode step_finish tokens.input') : no('prompt tokens'), peakContextTokens: no('peak context'), toolCalls: telemetry.toolCalls !== undefined ? measured(telemetry.toolCalls, 'OpenCode tool events') : no('tool calls'), invalidOrFailedToolCalls: telemetry.failedTools !== undefined ? measured(telemetry.failedTools, 'OpenCode failed tool states') : no('failed tool calls'), repeatedToolCalls: telemetry.repeatedTools !== undefined ? measured(telemetry.repeatedTools, 'identical canonical OpenCode tool inputs') : no('repeated tool calls'), promptTokensPerSecond: no('prompt speed'), generationTokensPerSecond: no('generation speed'), kvCacheReuseTokens: telemetry.cacheReadTokens !== undefined ? measured(telemetry.cacheReadTokens, 'OpenCode step_finish tokens.cache.read') : no('KV reuse'), totalExecutionTimeMs: measured(round(elapsed), 'monotonic benchmark clock'), taskCompletionStatus: measured(completed ? 'completed' : 'failed', 'process and verification exit codes'), testsPassed: counts.passed, testsFailed: counts.failed, modelRequests: telemetry.requests !== undefined ? measured(telemetry.requests, 'OpenCode step_finish events') : no('request count'),
  }, result: combinedStdout, steps: stepResults, ...(!completed ? { error: combinedStderr.trim() || 'OpenCode run or verification failed' } : {}), ...(verification ? { verification } : {}) };
};

export const statistic = (values: number[]): Statistic => { const sorted = [...values].sort((a, b) => a - b); const mean = values.reduce((sum, value) => sum + value, 0) / values.length; const median = sorted.length % 2 ? sorted[Math.floor(sorted.length / 2)]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2; return { count: values.length, mean: round(mean), median: round(median), standardDeviation: round(Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length)), minimum: sorted[0]!, maximum: sorted.at(-1)! }; };
const aggregate = (runs: RunResult[]): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(runs[0]?.metrics ?? {}) as Array<keyof RunMetrics>) {
    const metrics = runs.map((run) => run.metrics[key]); const values = metrics.flatMap((metric) => metric.availability === 'measured' && typeof metric.value === 'number' ? [metric.value] : []);
    const completed = metrics.filter((metric) => metric.value === 'completed').length;
    result[key] = values.length ? statistic(values) : key === 'taskCompletionStatus' ? { completed, failed: metrics.length - completed, completionRate: metrics.length ? completed / metrics.length : 0 } : { measured: metrics.filter((metric) => metric.availability === 'measured').length, unavailable: metrics.filter((metric) => metric.availability === 'unavailable').length };
  }
  return result;
};
const writeCsv = async (file: string, runs: RunResult[]): Promise<void> => {
  const metricKeys = Object.keys(runs[0]?.metrics ?? {}) as Array<keyof RunMetrics>; const headers = ['benchmarkId','run','runner','startedAt','labels','effectiveConfiguration',...metricKeys.flatMap((key) => [`${key}.value`,`${key}.availability`,`${key}.source`])];
  const rows = runs.map((run) => [run.benchmarkId,run.run,run.runner,run.startedAt,run.labels,run.effectiveConfiguration,...metricKeys.flatMap((key) => [run.metrics[key].value,run.metrics[key].availability,run.metrics[key].source ?? ''])]);
  await writeFile(file, [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\n'), 'utf8');
};

const main = async (): Promise<void> => {
  if (command === 'run') {
    const manifestPath = valueAfter('--manifest'); if (!manifestPath) throw new Error('Usage: benchmark run --manifest FILE [--runs N] [--output DIR]');
    const manifest = JSON.parse(await readFile(path.resolve(manifestPath), 'utf8')) as BenchmarkManifest; const runs = Number(valueAfter('--runs') ?? manifest.runs ?? 3); if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
    const base = path.resolve(path.dirname(path.resolve(manifestPath)), manifest.workspace); await stat(base);
    const output = path.resolve(valueAfter('--output') ?? path.join('benchmarks','results',`${manifest.id}-${new Date().toISOString().replace(/[:.]/g,'-')}`)); await mkdir(output, { recursive: true });
    const results: RunResult[] = [];
    for (let run = 1; run <= runs; run++) { const workspace = path.join(output, 'workspaces', `run-${run}`); await rm(workspace, { recursive: true, force: true }); await mkdir(path.dirname(workspace), { recursive: true }); await cp(base, workspace, { recursive: true, force: true }); const runOutput = path.join(output, `run-${run}`); await mkdir(runOutput, { recursive: true }); const result = (manifest.runner?.kind ?? 'liminal') === 'liminal' ? await executeLiminal(manifest, workspace, run, runOutput) : await executeExternal(manifest, workspace, run); results.push(result); await writeFile(path.join(runOutput, 'result.json'), JSON.stringify(result, null, 2), 'utf8'); process.stdout.write(`run ${run}/${runs}: ${result.metrics.taskCompletionStatus.value}\n`); }
    const report = { schemaVersion: 1, manifest, generatedAt: new Date().toISOString(), runs: results, aggregate: aggregate(results) }; await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2), 'utf8'); await writeCsv(path.join(output, 'runs.csv'), results); process.stdout.write(`${output}\n`); return;
  }
  if (command === 'compare') {
    const outputFlag = args.indexOf('--output'); const reports = args.slice(1, outputFlag >= 0 ? outputFlag : undefined); if (reports.length < 2) throw new Error('Usage: benchmark compare REPORT_A REPORT_B [...] [--output FILE]');
    const values = await Promise.all(reports.map(async (file) => ({ file: path.resolve(file), report: JSON.parse(await readFile(path.resolve(file), 'utf8')) as { aggregate: Record<string, unknown>; manifest: BenchmarkManifest } })));
    const baseline = values[0]!; const numericMean = (entry: unknown): number | null => entry && typeof entry === 'object' && 'mean' in entry && typeof (entry as { mean?: unknown }).mean === 'number' ? (entry as { mean: number }).mean : null;
    const metricNames = [...new Set(values.flatMap((item) => Object.keys(item.report.aggregate)))];
    const table = values.map((item) => ({ file: item.file, id: item.report.manifest.id, labels: item.report.manifest.labels ?? {}, metrics: Object.fromEntries(metricNames.map((metric) => { const value = numericMean(item.report.aggregate[metric]); const base = numericMean(baseline.report.aggregate[metric]); return [metric, { mean: value, deltaFromBaseline: value !== null && base !== null ? round(value - base) : null, percentFromBaseline: value !== null && base !== null && base !== 0 ? round((value - base) / base * 100) : null }]; })) }));
    const comparison = { generatedAt: new Date().toISOString(), baseline: baseline.file, reports: table }; const output = path.resolve(valueAfter('--output') ?? 'benchmarks/results/comparison.json'); await mkdir(path.dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(comparison, null, 2), 'utf8');
    const comparisonCsv = output.replace(/\.json$/i, '.csv'); const headers = ['file','id','labels',...metricNames.flatMap((metric) => [`${metric}.mean`,`${metric}.deltaFromBaseline`,`${metric}.percentFromBaseline`])]; const rows = table.map((item) => [item.file,item.id,item.labels,...metricNames.flatMap((metric) => { const entry = item.metrics[metric]!; return [entry.mean,entry.deltaFromBaseline,entry.percentFromBaseline]; })]); await writeFile(comparisonCsv, [headers,...rows].map((row) => row.map(csvCell).join(',')).join('\n'), 'utf8'); process.stdout.write(`${output}\n${comparisonCsv}\n`); return;
  }
  throw new Error('Usage: benchmark <run|compare>');
};
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); process.exitCode = 1; });
