import type { GenerationRequest, GenerationResult, ModelProvider, ProviderEvent, ToolCall, Usage } from '@liminal/shared';

export interface LocalProviderOptions {
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  enableThinking?: boolean;
  timeoutMs: number;
  fetch?: typeof globalThis.fetch;
}

type OpenAIChunk = {
  choices?: Array<{ delta?: { content?: string; reasoning_content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string };
};

const usageFrom = (value: OpenAIChunk['usage']): Usage | undefined => value ? {
  ...(value.prompt_tokens === undefined ? {} : { inputTokens: value.prompt_tokens }),
  ...(value.completion_tokens === undefined ? {} : { outputTokens: value.completion_tokens }),
  ...(value.total_tokens === undefined ? {} : { totalTokens: value.total_tokens }),
} : undefined;

export class LocalOpenAIProvider implements ModelProvider {
  readonly id = 'llama.cpp';
  readonly kind = 'local' as const;
  readonly capabilities = { streaming: true, toolCalling: true, usage: true };
  private readonly fetcher: typeof globalThis.fetch;

  constructor(private readonly options: LocalProviderOptions) { this.fetcher = options.fetch ?? globalThis.fetch; }

  async healthCheck(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }> {
    try {
      const response = await this.fetcher(`${this.options.baseUrl.replace(/\/$/, '')}/models`, signal ? { signal } : {});
      return response.ok ? { ok: true } : { ok: false, detail: `HTTP ${response.status}` };
    } catch (error) { return { ok: false, detail: String(error) }; }
  }

  async generate(request: GenerationRequest, onEvent?: (event: ProviderEvent) => void): Promise<GenerationResult> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const body = {
      model: this.options.model,
      messages: request.messages.map((message) => ({
        role: message.role,
        content: message.content,
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
        ...(message.toolCalls ? { tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) } : {}),
      })),
      tools: request.tools?.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
      tool_choice: request.tools?.length ? 'auto' : undefined,
      temperature: this.options.temperature,
      max_tokens: this.options.maxTokens,
      chat_template_kwargs: { enable_thinking: this.options.enableThinking ?? true },
      reasoning_format: 'deepseek',
      stream: true,
      stream_options: { include_usage: true },
    };
    const response = await this.fetcher(`${this.options.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    });
    if (!response.ok) throw new Error(`Local provider HTTP ${response.status}: ${(await response.text()).slice(0, 2000)}`);
    if (!response.body) throw new Error('Local provider returned no response body');
    let content = '';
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
      if (choice.delta?.reasoning_content) onEvent?.({ type: 'reasoning-delta', delta: choice.delta.reasoning_content });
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
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    if (buffer.trim()) processLine(buffer);
    onEvent?.({ type: 'done', ...(finishReason ? { finishReason } : {}) });
    return { content, toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call), ...(usage ? { usage } : {}), ...(finishReason ? { finishReason } : {}) };
  }
}
