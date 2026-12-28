import type { GenerationRequest, GenerationResult, ModelProvider, ProviderCapabilities, ProviderEvent, ToolCall, Usage } from '@liminal/shared';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export type LocalBackend = 'llamacpp' | 'basalt' | 'openai-compatible';
export type LocalReasoningEffort = 'low' | 'balanced' | 'high';

export interface LocalProviderOptions {
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  enableThinking?: boolean;
  timeoutMs: number;
  backend?: LocalBackend;
  reasoningEffort?: LocalReasoningEffort;
  debugTrace?: { directory: string };
  fetch?: typeof globalThis.fetch;
}

type OpenAIChunk = {
  choices?: Array<{ delta?: { content?: string; reasoning_content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }>;
  usage?: {
    prompt_tokens?: number; completion_tokens?: number; total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string };
};

export interface LocalRuntimeCapabilities {
  toolCalls?: boolean;
  parallelToolCalls?: boolean;
  reasoningEffort?: boolean;
  systemRole?: boolean;
  preserveReasoning?: boolean;
  reasoningEfforts?: string[];
  vision?: boolean;
  loading?: boolean;
}

export interface LocalContextInspection {
  ok: boolean;
  detail?: string;
  contextSize?: number;
  temperature?: number;
  parallelSlots?: number;
  source?: 'props' | 'models';
  capabilities?: LocalRuntimeCapabilities;
  loading?: boolean;
}

const positiveInteger = (value: unknown): number | undefined => typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
const temperatureValue = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2 ? value : undefined;
const booleanFlag = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined;

const usageFrom = (value: OpenAIChunk['usage']): Usage | undefined => value ? {
  ...(value.prompt_tokens === undefined ? {} : { inputTokens: value.prompt_tokens }),
  ...(value.completion_tokens === undefined ? {} : { outputTokens: value.completion_tokens }),
  ...(value.total_tokens === undefined ? {} : { totalTokens: value.total_tokens }),
  ...(value.completion_tokens_details?.reasoning_tokens === undefined ? {} : { reasoningTokens: value.completion_tokens_details.reasoning_tokens }),
  ...(value.prompt_tokens_details?.cached_tokens === undefined ? {} : { cachedInputTokens: value.prompt_tokens_details.cached_tokens }),
} : undefined;

const secretKey = /authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|password|passwd|secret|cookie/i;
const redactString = (value: string): string => value
  .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  .replace(/\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
  .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|passwd|secret)\s*[=:]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]');
const redact = (value: unknown, key = ''): unknown => {
  if (secretKey.test(key)) return '[REDACTED]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([nextKey, item]) => [nextKey, redact(item, nextKey)]));
  return value;
};

class ProviderTrace {
  private pending: Promise<void> = Promise.resolve();
  private constructor(readonly file: string) {}
  static async create(directory: string): Promise<ProviderTrace | undefined> {
    try {
      await mkdir(directory, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      return new ProviderTrace(path.join(directory, `llama-${stamp}-${randomUUID()}.jsonl`));
    } catch { return undefined; }
  }
  write(type: string, data: unknown): void {
    const line = `${JSON.stringify({ at: new Date().toISOString(), type, data: redact(data) })}\n`;
    this.pending = this.pending.then(() => appendFile(this.file, line, 'utf8')).catch(() => undefined);
  }
  async close(): Promise<void> { await this.pending; }
}

const backendNames = (backend: LocalBackend): { label: string; server: string } => backend === 'basalt'
  ? { label: 'Basalt', server: 'basalt' }
  : backend === 'openai-compatible'
    ? { label: 'the OpenAI-compatible server', server: 'OpenAI-compatible' }
    : { label: 'Qwen', server: 'llama.cpp' };

const CAPS_PROBE_TIMEOUT_MS = 2_500;
const LOADING_POLL_INTERVAL_MS = 1_000;

export class LocalOpenAIProvider implements ModelProvider {
  readonly id: string;
  readonly kind = 'local' as const;
  readonly capabilities: ProviderCapabilities;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly names: { label: string; server: string };
  private capsPromise?: Promise<LocalRuntimeCapabilities>;

  constructor(private readonly options: LocalProviderOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch;
    const backend: LocalBackend = options.backend ?? 'llamacpp';
    this.id = backend === 'basalt' ? 'basalt' : backend === 'openai-compatible' ? 'openai-compatible' : 'llama.cpp';
    this.names = backendNames(backend);
    this.capabilities = { streaming: true, toolCalling: true, usage: true };
  }

  private get apiRoot(): string { return this.options.baseUrl.replace(/\/$/, ''); }
  private get serverRoot(): string { return this.apiRoot.replace(/\/v1$/i, ''); }

  private detectionSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(CAPS_PROBE_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  /** Best-effort capability probe from the server's own metadata. Cached; never fatal. */
  private async fetchRuntimeCapabilities(signal?: AbortSignal): Promise<LocalRuntimeCapabilities> {
    const caps: LocalRuntimeCapabilities = {};
    const [props, models] = await Promise.allSettled([
      this.fetcher(`${this.serverRoot}/props`, { signal: this.detectionSignal(signal) }).then(async (response) => response.ok ? await response.json() as any : undefined),
      this.fetcher(`${this.apiRoot}/models`, { signal: this.detectionSignal(signal) }).then(async (response) => response.ok ? await response.json() as any : undefined),
    ]);
    if (props.status === 'fulfilled' && props.value && typeof props.value === 'object') {
      const template = (props.value as any).chat_template_caps;
      if (template && typeof template === 'object') {
        const toolCalls = booleanFlag(template.supports_tool_calls);
        const parallel = booleanFlag(template.supports_parallel_tool_calls);
        const effort = booleanFlag(template.supports_reasoning_effort);
        const systemRole = booleanFlag(template.supports_system_role);
        const preserveReasoning = booleanFlag(template.supports_preserve_reasoning);
        if (toolCalls !== undefined) caps.toolCalls = toolCalls;
        if (parallel !== undefined) caps.parallelToolCalls = parallel;
        if (effort !== undefined) caps.reasoningEffort = effort;
        if (systemRole !== undefined) caps.systemRole = systemRole;
        if (preserveReasoning !== undefined) caps.preserveReasoning = preserveReasoning;
      }
    }
    if (models.status === 'fulfilled' && models.value && typeof models.value === 'object') {
      const value = models.value as any;
      const entries = Array.isArray(value?.data) ? value.data : Array.isArray(value?.models) ? value.models : [];
      const selected = entries.find((item: any) => item?.id === this.options.model || item?.model === this.options.model || item?.name === this.options.model) ?? entries[0];
      if (selected && typeof selected === 'object') {
        const efforts = (selected as any).reasoning?.supported_efforts;
        if (Array.isArray(efforts)) {
          const valid = efforts.filter((item: unknown): item is string => typeof item === 'string');
          if (valid.length) caps.reasoningEfforts = valid;
        }
        const modalities = (selected as any).architecture?.input_modalities;
        if (Array.isArray(modalities)) caps.vision = modalities.includes('image');
        const status = (selected as any).status?.value;
        if ((selected as any).asleep === true || (typeof status === 'string' && status !== 'loaded' && status !== 'ready')) caps.loading = true;
      }
    }
    return caps;
  }

  private detectCapabilities(signal?: AbortSignal): Promise<LocalRuntimeCapabilities> {
    this.capsPromise ??= this.fetchRuntimeCapabilities(signal).catch(() => ({} as LocalRuntimeCapabilities));
    return this.capsPromise;
  }

  /** Wait (bounded) while the server reports the model is still loading or asleep. */
  private async waitForModelReady(onEvent?: (event: ProviderEvent) => void, signal?: AbortSignal): Promise<void> {
    const budget = Math.min(Math.max(this.options.timeoutMs, 30_000), 300_000);
    const deadline = Date.now() + budget;
    let announced = false;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Local generation cancelled', 'AbortError');
      let loading = true;
      try {
        const health = await this.fetcher(`${this.serverRoot}/health`, { signal: this.detectionSignal(signal) });
        if (health.ok) {
          const value = await health.json() as any;
          loading = value?.loading === true || value?.loaded === false;
        } else loading = false;
      } catch { loading = false; }
      if (!loading) { this.capsPromise = Promise.resolve({ ...(await this.capsPromise), loading: false }); return; }
      if (!announced) { announced = true; onEvent?.({ type: 'progress', message: `${this.names.label} model is loading; waiting for it to become ready.` }); }
      await delay(LOADING_POLL_INTERVAL_MS);
    }
    throw new Error(`${this.names.label} model is still loading after ${Math.round(budget / 1000)} seconds. Wait for the load to finish and try again.`);
  }

  async inspectContext(signal?: AbortSignal): Promise<LocalContextInspection> {
    const api = this.apiRoot;
    const root = this.serverRoot;
    try {
      const caps = await this.detectCapabilities(signal);
      let reachable = false;
      let httpFailure: string | undefined;
      let propsValue: any;
      try {
        const props = await this.fetcher(`${root}/props`, signal ? { signal } : {});
        if (props.ok) { reachable = true; propsValue = await props.json(); } else httpFailure ??= `HTTP ${props.status}`;
      } catch { /* optional endpoint */ }
      let contextSize: number | undefined;
      let temperature: number | undefined;
      let parallelSlots: number | undefined;
      let source: 'props' | 'models' | undefined;
      if (propsValue && typeof propsValue === 'object') {
        contextSize = positiveInteger(propsValue?.default_generation_settings?.n_ctx) ?? positiveInteger(propsValue?.n_ctx);
        parallelSlots = positiveInteger(propsValue?.total_slots) ?? positiveInteger(propsValue?.n_parallel);
        temperature = temperatureValue(propsValue?.default_generation_settings?.params?.temperature)
          ?? temperatureValue(propsValue?.default_generation_settings?.temperature)
          ?? temperatureValue(propsValue?.temperature);
        if (contextSize || temperature !== undefined || parallelSlots) source = 'props';
      }
      if (!parallelSlots) {
        try {
          const slots = await this.fetcher(`${root}/slots`, signal ? { signal } : {});
          const slotValue = slots.ok ? await slots.json() as unknown : undefined;
          if (Array.isArray(slotValue) && slotValue.length) { parallelSlots = slotValue.length; reachable = true; source ??= 'props'; }
        } catch { /* optional endpoint */ }
      }
      if (!contextSize) {
        try {
          const models = await this.fetcher(`${api}/models`, signal ? { signal } : {});
          if (models.ok) {
            reachable = true;
            const value = await models.json() as any;
            const entries = Array.isArray(value?.data) ? value.data : Array.isArray(value?.models) ? value.models : [];
            const selected = entries.find((item: any) => item?.id === this.options.model || item?.model === this.options.model || item?.name === this.options.model) ?? entries[0];
            const modelContext = positiveInteger(selected?.meta?.n_ctx) ?? positiveInteger(selected?.n_ctx) ?? positiveInteger(selected?.architecture?.n_ctx) ?? positiveInteger(selected?.context_length);
            if (modelContext) { contextSize = modelContext; source ??= 'models'; }
          } else httpFailure ??= `HTTP ${models.status}`;
        } catch { /* model metadata is optional */ }
      }
      let loading: boolean | undefined;
      try {
        const health = await this.fetcher(`${root}/health`, signal ? { signal } : {});
        if (health.ok) {
          reachable = true;
          const value = await health.json() as any;
          if (typeof value?.loading === 'boolean' || typeof value?.loaded === 'boolean') loading = value?.loading === true || value?.loaded === false;
        }
      } catch { /* health endpoint is optional */ }
      if (loading === undefined && caps.loading) loading = true;
      const capsUseful = caps.toolCalls !== undefined || caps.reasoningEffort !== undefined || caps.vision !== undefined || (caps.reasoningEfforts?.length ?? 0) > 0;
      const details = [
        contextSize ? `${contextSize} tokens` : undefined,
        temperature !== undefined ? `temperature ${temperature}` : undefined,
        parallelSlots ? `${parallelSlots} parallel slots` : undefined,
        caps.reasoningEfforts?.length ? `reasoning efforts ${caps.reasoningEfforts.join('/')}` : undefined,
        caps.vision ? 'vision input' : undefined,
        loading ? 'model loading' : undefined,
      ].filter(Boolean);
      if (source || capsUseful || loading !== undefined) {
        return {
          ok: true,
          ...(contextSize ? { contextSize } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(parallelSlots ? { parallelSlots } : {}),
          ...(source ? { source } : {}),
          capabilities: caps,
          ...(loading === undefined ? {} : { loading }),
          detail: details.join(', ') || 'Connected',
        };
      }
      if (reachable) return { ok: true, capabilities: caps, detail: 'Connected; context size not reported' };
      return { ok: false, detail: httpFailure ?? `Could not reach ${api}` };
    } catch (error) { return { ok: false, detail: String(error) }; }
  }

  async healthCheck(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }> {
    return this.inspectContext(signal);
  }

  /** List the models the server reports, for model pickers. Best effort; empty list on failure. */
  async listModels(signal?: AbortSignal): Promise<Array<{ id: string; contextLength?: number; loaded?: boolean; asleep?: boolean }>> {
    try {
      const response = await this.fetcher(`${this.apiRoot}/models`, signal ? { signal } : {});
      if (!response.ok) return [];
      const value = await response.json() as any;
      const entries = Array.isArray(value?.data) ? value.data : Array.isArray(value?.models) ? value.models : [];
      return entries
        .filter((item: any): item is { id: string } => typeof item?.id === 'string' && item.id.length > 0)
        .map((item: any) => ({
          id: item.id,
          ...(positiveInteger(item?.context_length) || positiveInteger(item?.meta?.n_ctx) || positiveInteger(item?.n_ctx) ? { contextLength: positiveInteger(item?.context_length) ?? positiveInteger(item?.meta?.n_ctx) ?? positiveInteger(item?.n_ctx) } : {}),
          ...(typeof item?.status?.value === 'string' ? { loaded: item.status.value === 'loaded' || item.status.value === 'ready' } : {}),
          ...(typeof item?.asleep === 'boolean' ? { asleep: item.asleep } : {}),
        }));
    } catch { return []; }
  }

  async generate(request: GenerationRequest, onEvent?: (event: ProviderEvent) => void): Promise<GenerationResult> {
    const trace = this.options.debugTrace ? await ProviderTrace.create(this.options.debugTrace.directory) : undefined;
    const caps = await this.detectCapabilities(request.signal);
    if (caps.parallelToolCalls !== undefined) this.capabilities.parallelToolCalls = caps.parallelToolCalls;
    if (caps.vision !== undefined) this.capabilities.vision = caps.vision;
    if (caps.reasoningEffort !== undefined) this.capabilities.reasoningEffort = caps.reasoningEffort;
    if (caps.loading) await this.waitForModelReady(onEvent, request.signal);
    const connectionController = new AbortController();
    const connectionTimer = setTimeout(() => connectionController.abort(), this.options.timeoutMs);
    const connectionSignal = request.signal
      ? AbortSignal.any([request.signal, connectionController.signal])
      : connectionController.signal;
    // When the server advertises native reasoning-effort support, use the OpenAI-standard
    // parameter instead of the llama.cpp deepseek template kwargs (verified against basalt).
    // A per-request override (agent model variant) wins over the session setting.
    const effortLevel = request.reasoningEffort ?? this.options.reasoningEffort;
    const nativeEffort = caps.reasoningEffort
      ? this.options.enableThinking === false
        ? 'none'
        : effortLevel === 'low' ? 'low' : effortLevel === 'high' ? 'xhigh' : 'medium'
      : undefined;
    const body = {
      model: request.model ?? this.options.model,
      messages: request.messages.map((message) => ({
        role: message.role,
        content: message.attachments?.length
          ? [{ type: 'text', text: message.content }, ...message.attachments.map((attachment) => ({ type: 'image_url', image_url: { url: attachment.dataUrl } }))]
          : message.role === 'assistant' && message.toolCalls?.length && !message.content ? null : message.content,
        ...(message.reasoningContent ? { reasoning_content: message.reasoningContent } : {}),
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
        ...(message.toolCalls ? { tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) } : {}),
      })),
      tools: request.tools?.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
      tool_choice: request.tools?.length ? 'auto' : undefined,
      temperature: this.options.temperature,
      ...(this.options.maxTokens > 0 ? { max_tokens: this.options.maxTokens } : {}),
      ...(nativeEffort !== undefined
        ? { reasoning_effort: nativeEffort }
        : { chat_template_kwargs: { enable_thinking: this.options.enableThinking ?? true }, reasoning_format: 'deepseek' }),
      stream: true,
      stream_options: { include_usage: true },
    };
    const endpoint = `${this.apiRoot}/chat/completions`;
    if (request.signal?.aborted) throw request.signal.reason ?? new DOMException('Local generation cancelled', 'AbortError');
    const headers = { 'content-type': 'application/json' };
    trace?.write('request', { method: 'POST', url: endpoint, headers, body });
    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal: connectionSignal,
      });
    } catch (error) {
      clearTimeout(connectionTimer);
      trace?.write('request-error', { name: error instanceof Error ? error.name : undefined, message: String(error) });
      await trace?.close();
      if (request.signal?.aborted) throw request.signal.reason ?? new DOMException('Local generation cancelled', 'AbortError');
      if (connectionController.signal.aborted) throw new Error(`${this.names.label} did not accept the request within ${Math.max(1, Math.round(this.options.timeoutMs / 1000))} seconds.`);
      const detail = error instanceof Error && error.message !== 'fetch failed' ? ` Details: ${error.message}` : '';
      throw new Error(`Could not connect to ${this.names.label} at ${this.options.baseUrl}. Start the ${this.names.server} server and try again.${detail}`);
    }
    clearTimeout(connectionTimer);
    trace?.write('response', { status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers.entries()) });
    if (!response.ok) {
      const detail = await response.text(); trace?.write('response-error', detail); await trace?.close();
      throw new Error(`Local provider HTTP ${response.status}: ${detail.slice(0, 2000)}`);
    }
    if (!response.body) { trace?.write('response-error', 'Local provider returned no response body'); await trace?.close(); throw new Error('Local provider returned no response body'); }
    let content = '';
    let reasoningContent = '';
    let finishReason: string | undefined;
    let usage: Usage | undefined;
    const calls = new Map<number, ToolCall>();
    const decoder = new TextDecoder();
    let buffer = '';
    const processLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') return;
      const chunk = JSON.parse(data) as OpenAIChunk;
      if (chunk.error) throw new Error(chunk.error.message ?? 'Local provider error');
      const nextUsage = usageFrom(chunk.usage);
      if (nextUsage) { usage = nextUsage; onEvent?.({ type: 'usage', usage }); }
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.delta?.reasoning_content) { reasoningContent += choice.delta.reasoning_content; onEvent?.({ type: 'reasoning-delta', delta: choice.delta.reasoning_content }); }
      if (choice.delta?.content) { content += choice.delta.content; onEvent?.({ type: 'text-delta', delta: choice.delta.content }); }
      for (const part of choice.delta?.tool_calls ?? []) {
        const current = calls.get(part.index) ?? { id: part.id ?? `call_${part.index}`, name: '', arguments: '' };
        if (part.id) current.id = part.id;
        current.name += part.function?.name ?? '';
        current.arguments += part.function?.arguments ?? '';
        calls.set(part.index, current);
        onEvent?.({ type: 'tool-call-delta', index: part.index, ...(part.id ? { id: part.id } : {}), ...(part.function?.name ? { name: part.function.name } : {}), ...(part.function?.arguments ? { arguments: part.function.arguments } : {}) });
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };
    try {
      for await (const chunk of response.body) {
        const decoded = decoder.decode(chunk, { stream: true });
        trace?.write('stream-chunk', decoded);
        buffer += decoded;
        const lines = buffer.split(/\r?\n/); buffer = lines.pop() ?? '';
        for (const line of lines) processLine(line);
      }
      if (buffer.trim()) processLine(buffer);
    } catch (error) {
      trace?.write('stream-error', { name: error instanceof Error ? error.name : undefined, message: String(error) });
      await trace?.close();
      if (request.signal?.aborted) throw request.signal.reason ?? new DOMException('Local generation cancelled', 'AbortError');
      throw error;
    }
    onEvent?.({ type: 'done', ...(finishReason ? { finishReason } : {}) });
    const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    trace?.write('result', { content, reasoningContent, toolCalls, usage, finishReason });
    await trace?.close();
    return { content, ...(reasoningContent ? { reasoningContent } : {}), toolCalls, ...(usage ? { usage } : {}), ...(finishReason ? { finishReason } : {}) };
  }
}