import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalOpenAIProvider } from './local.js';

const basaltPropsResponse = {
  default_generation_settings: { n_ctx: 400_000, params: { temperature: 1.0, top_p: 0.95, top_k: 20 } },
  total_slots: 1,
  chat_template_caps: {
    supports_tool_calls: true,
    supports_parallel_tool_calls: true,
    supports_reasoning_effort: true,
    supports_system_role: true,
    supports_preserve_reasoning: true,
  },
};
const basaltModelsResponse = {
  data: [{
    id: 'qwen4-35b-a3b',
    meta: { n_ctx: 400_000 },
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    reasoning: { supported_efforts: ['xhigh', 'high', 'low', 'none'], default_effort: 'xhigh' },
    status: { value: 'loaded' },
    asleep: false,
    context_length: 400_000,
  }],
};
const sseDone = 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

describe('LocalOpenAIProvider basalt compatibility', () => {
  it('detects basalt capabilities from props and model metadata', async () => {
    const fetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/props')) return new Response(JSON.stringify(basaltPropsResponse), { status: 200 });
      if (url.endsWith('/models')) return new Response(JSON.stringify(basaltModelsResponse), { status: 200 });
      if (url.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok', loaded: true, loading: false }), { status: 200 });
      return new Response('{}', { status: 404 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'qwen4-35b-a3b', temperature: 0, maxTokens: 0, timeoutMs: 1000, backend: 'basalt', fetch: fetch as typeof globalThis.fetch });
    const inspection = await provider.inspectContext();
    expect(inspection).toMatchObject({
      ok: true, contextSize: 400_000, temperature: 1, parallelSlots: 1, source: 'props', loading: false,
      capabilities: { toolCalls: true, parallelToolCalls: true, reasoningEffort: true, systemRole: true, preserveReasoning: true, vision: true, reasoningEfforts: ['xhigh', 'high', 'low', 'none'] },
    });
    expect(provider.id).toBe('basalt');
  });

  it('sends the mapped native reasoning effort and drops the deepseek template kwargs', async () => {
    const cases: Array<[('low' | 'balanced' | 'high') | undefined, boolean | undefined, string]> = [
      [undefined, undefined, 'medium'],
      ['low', undefined, 'low'],
      ['balanced', undefined, 'medium'],
      ['high', undefined, 'xhigh'],
      [undefined, false, 'none'],
    ];
    for (const [effort, enableThinking, expected] of cases) {
      let sentBody: Record<string, unknown> = {};
      const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/props')) return new Response(JSON.stringify(basaltPropsResponse), { status: 200 });
        if (url.endsWith('/models')) return new Response(JSON.stringify(basaltModelsResponse), { status: 200 });
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(sseDone, { status: 200 });
      };
      const provider = new LocalOpenAIProvider({
        baseUrl: 'http://test/v1', model: 'qwen4-35b-a3b', temperature: 0, maxTokens: 0, timeoutMs: 1000,
        backend: 'basalt', ...(effort ? { reasoningEffort: effort } : {}), ...(enableThinking === undefined ? {} : { enableThinking }),
        fetch: fetch as typeof globalThis.fetch,
      });
      await provider.generate({ messages: [], workspace: '.' });
      expect(sentBody['reasoning_effort'], `effort ${String(effort)}/thinking ${String(enableThinking)}`).toBe(expected);
      expect(sentBody).not.toHaveProperty('reasoning_format');
      expect(sentBody).not.toHaveProperty('chat_template_kwargs');
    }
  });

  it('keeps the legacy deepseek request format when capabilities are unknown', async () => {
    let sentBody: Record<string, unknown> = {};
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) { sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>; return new Response(sseDone, { status: 200 }); }
      return new Response('{}', { status: 404 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 0, timeoutMs: 1000, backend: 'basalt', reasoningEffort: 'high', fetch: fetch as typeof globalThis.fetch });
    await provider.generate({ messages: [], workspace: '.' });
    expect(sentBody).not.toHaveProperty('reasoning_effort');
    expect(sentBody['reasoning_format']).toBe('deepseek');
    expect(sentBody['chat_template_kwargs']).toEqual({ enable_thinking: true });
  });

  it('waits while the model is loading and then proceeds', async () => {
    let healthCalls = 0;
    const fetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/props')) return new Response('{}', { status: 404 });
      if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'test', status: { value: 'loading' }, asleep: false }] }), { status: 200 });
      if (url.endsWith('/health')) { healthCalls++; return new Response(JSON.stringify({ status: 'ok', loaded: healthCalls > 1, loading: healthCalls <= 1 }), { status: 200 }); }
      return new Response(sseDone, { status: 200 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 0, timeoutMs: 1000, backend: 'basalt', fetch: fetch as typeof globalThis.fetch });
    const progress: string[] = [];
    const result = await provider.generate({ messages: [], workspace: '.' }, (event) => { if (event.type === 'progress') progress.push(event.message); });
    expect(result.content).toBe('OK');
    expect(healthCalls).toBeGreaterThanOrEqual(2);
    expect(progress.some((message) => /loading/i.test(message))).toBe(true);
  });

  it('reports basalt-specific connection errors', async () => {
    const fetch = async () => { throw new TypeError('fetch failed'); };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://127.0.0.1:8080/v1', model: 'test', temperature: 0, maxTokens: 0, timeoutMs: 1000, backend: 'basalt', fetch: fetch as typeof globalThis.fetch });
    await expect(provider.generate({ messages: [], workspace: '.' })).rejects.toThrow('Could not connect to Basalt at http://127.0.0.1:8080/v1. Start the basalt server and try again.');
  });

  it('exposes a reported lack of parallel tool support through capabilities', async () => {
    const fetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/props')) return new Response(JSON.stringify({ chat_template_caps: { supports_parallel_tool_calls: false, supports_reasoning_effort: false } }), { status: 200 });
      if (url.endsWith('/models')) return new Response('{}', { status: 404 });
      return new Response(sseDone, { status: 200 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 0, timeoutMs: 1000, backend: 'basalt', fetch: fetch as typeof globalThis.fetch });
    await provider.generate({ messages: [], workspace: '.' });
    expect(provider.capabilities.parallelToolCalls).toBe(false);
    expect(provider.capabilities.reasoningEffort).toBe(false);
  });

  it('lists server models with context and load state', async () => {
    const fetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/models')) return new Response(JSON.stringify(basaltModelsResponse), { status: 200 });
      return new Response('{}', { status: 404 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'qwen4-35b-a3b', temperature: 0, maxTokens: 0, timeoutMs: 1000, backend: 'basalt', fetch: fetch as typeof globalThis.fetch });
    await expect(provider.listModels()).resolves.toEqual([{ id: 'qwen4-35b-a3b', contextLength: 400_000, loaded: true, asleep: false }]);
  });
});

describe('LocalOpenAIProvider', () => {
  it('detects the active llama.cpp context from props', async () => {
    const fetch = async (input: string | URL | Request) => new Response(JSON.stringify({ total_slots: 3, default_generation_settings: { n_ctx: 140032, params: { temperature: 0.73 } } }), { status: String(input).endsWith('/props') ? 200 : 404 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.inspectContext()).resolves.toMatchObject({ ok: true, contextSize: 140032, temperature: 0.73, parallelSlots: 3, source: 'props' });
  });

  it('detects a server temperature even when props omits the context size', async () => {
    const fetch = async () => new Response(JSON.stringify({ default_generation_settings: { params: { temperature: 0 } } }), { status: 200 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0.2, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.inspectContext()).resolves.toMatchObject({ ok: true, temperature: 0, source: 'props' });
  });

  it('falls back to the slots endpoint for llama.cpp concurrency', async () => {
    const fetch = async (input: string | URL | Request) => String(input).endsWith('/props')
      ? new Response(JSON.stringify({ default_generation_settings: { n_ctx: 100_000 } }), { status: 200 })
      : new Response(JSON.stringify([{ id: 0 }, { id: 1 }, { id: 2 }]), { status: 200 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0.7, maxTokens: 0, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.inspectContext()).resolves.toMatchObject({ ok: true, contextSize: 100_000, parallelSlots: 3 });
  });

  it('falls back to model metadata when props does not report context', async () => {
    const fetch = async (input: string | URL | Request) => String(input).endsWith('/props')
      ? new Response('{}', { status: 404 })
      : new Response(JSON.stringify({ data: [{ id: 'test', meta: { n_ctx: 65536 } }] }), { status: 200 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.inspectContext()).resolves.toMatchObject({ ok: true, contextSize: 65536, source: 'models' });
  });

  it('assembles streamed text and fragmented tool calls', async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"Checking "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hi "}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_","arguments":"{\\"pa"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"th\\":\\"a\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7,"completion_tokens_details":{"reasoning_tokens":2},"prompt_tokens_details":{"cached_tokens":1}}}\n\ndata: [DONE]\n\n',
    ];
    let sentBody: Record<string, any> | undefined;
    const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, any>;
      return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } }), { status: 200 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    const events: string[] = [];
    const result = await provider.generate({ messages: [
      { id: 'u', role: 'user', content: 'Inspect this', attachments: [{ id: 'image', name: 'sample.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,aW1hZ2U=', size: 5 }], createdAt: new Date().toISOString() },
      { id: 'a', role: 'assistant', content: '', reasoningContent: 'Earlier reasoning', toolCalls: [{ id: 'old', name: 'read', arguments: '{"path":"old"}' }], createdAt: new Date().toISOString() },
    ], workspace: '.' }, (event) => { if (event.type === 'reasoning-delta') events.push(event.delta); });
    expect(result.content).toBe('Hi ');
    expect(result.reasoningContent).toBe('Checking ');
    expect(result.toolCalls[0]).toEqual({ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' });
    expect(result.usage?.totalTokens).toBe(7);
    expect(result.usage?.reasoningTokens).toBe(2);
    expect(result.usage?.cachedInputTokens).toBe(1);
    expect(sentBody?.['chat_template_kwargs']).toEqual({ enable_thinking: true });
    expect(sentBody?.['reasoning_format']).toBe('deepseek');
    expect(sentBody?.['messages']).toMatchObject([
      { content: [{ type: 'text', text: 'Inspect this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }] },
      { content: null, reasoning_content: 'Earlier reasoning' },
    ]);
    expect(events).toEqual(['Checking ']);
  });

  it('omits max_tokens when configured as unlimited', async () => {
    let sentBody: Record<string, unknown> = {};
    const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { status: 200 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 0, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await provider.generate({ messages: [], workspace: '.' });
    expect(sentBody).not.toHaveProperty('max_tokens');
  });

  it('reports HTTP errors with bounded response context', async () => {
    const fetch = async () => new Response('model unavailable', { status: 503 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.generate({ messages: [], workspace: '.' })).rejects.toThrow('HTTP 503: model unavailable');
  });

  it('turns connection failures into an actionable Qwen message', async () => {
    const fetch = async () => { throw new TypeError('fetch failed'); };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://localhost:8080/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.generate({ messages: [], workspace: '.' })).rejects.toThrow('Could not connect to Qwen at http://localhost:8080/v1. Start the llama.cpp server and try again.');
  });

  it('forwards cancellation to the HTTP request', async () => {
    const fetch = async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
    });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    const controller = new AbortController();
    const pending = provider.generate({ messages: [], workspace: '.', signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('applies the configured connection timeout before the server accepts the request', async () => {
    const fetch = async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 10, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.generate({ messages: [], workspace: '.' })).rejects.toThrow('did not accept the request within 1 seconds');
  });

  it('does not time out while Qwen is actively streaming', async () => {
    const fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning_content":"Still thinking"}}]}\n\n'));
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Finished"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          controller.close();
        }, 30);
      },
    }), { status: 200 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 10, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.generate({ messages: [], workspace: '.' })).resolves.toMatchObject({ content: 'Finished' });
  });

  it('records redacted request and streaming diagnostics when provider debug is enabled', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'liminal-provider-debug-'));
    const fetch = async () => new Response('data: {"choices":[{"delta":{"reasoning_content":"Inspecting"}}]}\n\ndata: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { status: 200 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 0, timeoutMs: 1000, debugTrace: { directory }, fetch: fetch as typeof globalThis.fetch });
    await provider.generate({ messages: [{ id: 'u', role: 'user', content: 'Use sk-proj-abcdefghijklmnopqrstuv', createdAt: new Date().toISOString() }], workspace: '.' });
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    const trace = await readFile(path.join(directory, files[0]!), 'utf8');
    expect(trace).toContain('"type":"request"');
    expect(trace).toContain('"type":"stream-chunk"');
    expect(trace).toContain('[REDACTED]');
    expect(trace).not.toContain('sk-proj-abcdefghijklmnopqrstuv');
  });
});
