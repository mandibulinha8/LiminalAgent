import { describe, expect, it } from 'vitest';
import { LocalOpenAIProvider } from './local.js';

describe('LocalOpenAIProvider', () => {
  it('assembles streamed text and fragmented tool calls', async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"Checking "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hi "}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_","arguments":"{\\"pa"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"th\\":\\"a\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}\n\ndata: [DONE]\n\n',
    ];
    let sentBody: Record<string, any> | undefined;
    const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, any>;
      return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } }), { status: 200 });
    };
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    const events: string[] = [];
    const result = await provider.generate({ messages: [], workspace: '.' }, (event) => { if (event.type === 'reasoning-delta') events.push(event.delta); });
    expect(result.content).toBe('Hi ');
    expect(result.toolCalls[0]).toEqual({ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' });
    expect(result.usage?.totalTokens).toBe(7);
    expect(sentBody?.['chat_template_kwargs']).toEqual({ enable_thinking: true });
    expect(sentBody?.['reasoning_format']).toBe('deepseek');
    expect(events).toEqual(['Checking ']);
  });

  it('reports HTTP errors with bounded response context', async () => {
    const fetch = async () => new Response('model unavailable', { status: 503 });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 1000, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.generate({ messages: [], workspace: '.' })).rejects.toThrow('HTTP 503: model unavailable');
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

  it('applies the configured request timeout', async () => {
    const fetch = async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    const provider = new LocalOpenAIProvider({ baseUrl: 'http://test/v1', model: 'test', temperature: 0, maxTokens: 100, timeoutMs: 10, fetch: fetch as typeof globalThis.fetch });
    await expect(provider.generate({ messages: [], workspace: '.' })).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
