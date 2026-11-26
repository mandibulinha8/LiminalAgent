import type { GenerationRequest, GenerationResult, ModelProvider, ProviderEvent, ToolCall, Usage } from '@liminal/shared';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export interface LocalProviderOptions {
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  enableThinking?: boolean;
  timeoutMs: number;
  debugTrace?: { directory: string };
  fetch?: typeof globalThis.fetch;
}

type OpenAIChunk = {
  choices?: Array<{ delta?: { content?: string; reasoning_content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string };
};

export interface LocalContextInspection {
  ok: boolean;
  detail?: string;
  contextSize?: number;
  temperature?: number;
  parallelSlots?: number;
  source?: 'props' | 'models';
}

const positiveInteger = (value: unknown): number | undefined => typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
const temperatureValue = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2 ? value : undefined;

const usageFrom = (value: OpenAIChunk['usage']): Usage | undefined => value ? {
  ...(value.prompt_tokens === undefined ? {} : { inputTokens: value.prompt_tokens }),
  ...(value.completion_tokens === undefined ? {} : { outputTokens: value.completion_tokens }),
  ...(value.total_tokens === undefined ? {} : { totalTokens: value.total_tokens }),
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

export class LocalOpenAIProvider implements ModelProvider {
  readonly id = 'llama.cpp';
  readonly kind = 'local' as const;
  readonly capabilities = { streaming: true, toolCalling: true, usage: true };
  private readonly fetcher: typeof globalThis.fetch;

  constructor(private readonly options: LocalProviderOptions) { this.fetcher = options.fetch ?? globalThis.fetch; }

  async inspectContext(signal?: AbortSignal): Promise<LocalContextInspection> {
    const api = this.options.baseUrl.replace(/\/$/, '');
    const root = api.replace(/\/v1$/i, '');
    try {
      const props = await this.fetcher(`${root}/props`, signal ? { signal } : {});
      if (props.ok) {
        const value = await props.json() as any;
        const contextSize = positiveInteger(value?.default_generation_settings?.n_ctx) ?? positiveInteger(value?.n_ctx);
        let parallelSlots = positiveInteger(value?.total_slots) ?? positiveInteger(value?.n_parallel);
        const temperature = temperatureValue(value?.default_generation_settings?.params?.temperature)
          ?? temperatureValue(value?.default_generation_settings?.temperature)
          ?? temperatureValue(value?.temperature);
        if (!parallelSlots) {
          try {
            const slots = await this.fetcher(`${root}/slots`, signal ? { signal } : {});
            const slotValue = slots.ok ? await slots.json() as unknown : undefined;
            if (Array.isArray(slotValue) && slotValue.length) parallelSlots = slotValue.length;
          } catch { /* optional endpoint */ }
        }
        if (contextSize || temperature !== undefined || parallelSlots) {
          const details = [contextSize ? `${contextSize} tokens` : undefined, temperature !== undefined ? `temperature ${temperature}` : undefined, parallelSlots ? `${parallelSlots} parallel slots` : undefined].filter(Boolean);
          return { ok: true, ...(contextSize ? { contextSize } : {}), ...(temperature !== undefined ? { temperature } : {}), ...(parallelSlots ? { parallelSlots } : {}), source: 'props', detail: details.join(', ') };
        }
      }
      try {
        const slots = await this.fetcher(`${root}/slots`, signal ? { signal } : {});
        if (slots.ok) {
          const value = await slots.json() as unknown;
          if (Array.isArray(value) && value.length) return { ok: true, parallelSlots: value.length, source: 'props', detail: `${value.length} parallel slots` };
        }
      } catch { /* older or disabled slots endpoints fall through to model metadata */ }
      const models = await this.fetcher(`${api}/models`, signal ? { signal } : {});
      if (!models.ok) return { ok: false, detail: `HTTP ${models.status}` };
      const value = await models.json() as any;
      const entries = Array.isArray(value?.data) ? value.data : Array.isArray(value?.models) ? value.models : [];
      const selected = entries.find((item: any) => item?.id === this.options.model || item?.model === this.options.model || item?.name === this.options.model) ?? entries[0];
      const contextSize = positiveInteger(selected?.meta?.n_ctx) ?? positiveInteger(selected?.n_ctx) ?? positiveInteger(selected?.architecture?.n_ctx);
      return { ok: true, ...(contextSize ? { contextSize, source: 'models' as const, detail: `${contextSize} tokens` } : { detail: 'Connected; context size not reported' }) };
    } catch (error) { return { ok: false, detail: String(error) }; }
  }

  async healthCheck(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }> {
    return this.inspectContext(signal);
  }

  async generate(request: GenerationRequest, onEvent?: (event: ProviderEvent) => void): Promise<GenerationResult> {
    const trace = this.options.debugTrace ? await ProviderTrace.create(this.options.debugTrace.directory) : undefined;
    const connectionController = new AbortController();
    const connectionTimer = setTimeout(() => connectionController.abort(), this.options.timeoutMs);
    const connectionSignal = request.signal
      ? AbortSignal.any([request.signal, connectionController.signal])
      : connectionController.signal;
    const body = {
      model: this.options.model,
      messages: request.messages.map((message) => ({
        role: message.role,
        content: message.role === 'assistant' && message.toolCalls?.length && !message.content ? null : message.content,
        ...(message.reasoningContent ? { reasoning_content: message.reasoningContent } : {}),
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
        ...(message.toolCalls ? { tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) } : {}),
      })),
      tools: request.tools?.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
      tool_choice: request.tools?.length ? 'auto' : undefined,
      temperature: this.options.temperature,
      ...(this.options.maxTokens > 0 ? { max_tokens: this.options.maxTokens } : {}),
      chat_template_kwargs: { enable_thinking: this.options.enableThinking ?? true },
      reasoning_format: 'deepseek',
      stream: true,
      stream_options: { include_usage: true },
    };
    const endpoint = `${this.options.baseUrl.replace(/\/$/, '')}/chat/completions`;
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
      if (connectionController.signal.aborted) throw new Error(`Qwen did not accept the request within ${Math.max(1, Math.round(this.options.timeoutMs / 1000))} seconds.`);
      const detail = error instanceof Error && error.message !== 'fetch failed' ? ` Details: ${error.message}` : '';
      throw new Error(`Could not connect to Qwen at ${this.options.baseUrl}. Start the llama.cpp server and try again.${detail}`);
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
