import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebsearchTool, parseDuckDuckGoHtml, resolveWebsearchProvider, type WebsearchProvider, type WebsearchResult, type WebsearchSettings } from './websearch.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

const levels = { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' } as const;

const settings = (overrides: Partial<WebsearchSettings> = {}): WebsearchSettings => ({ enabled: true, provider: 'ddg', maxResults: 5, ...overrides });

const jsonResponse = (body: unknown, init: { ok?: boolean; status?: number; statusText?: string } = {}): Response => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  statusText: init.statusText ?? 'OK',
  json: async () => body,
  text: async () => JSON.stringify(body),
} as Response);

const textResponse = (body: string): Response => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  text: async () => body,
  json: async () => body,
} as Response);

const fakeResults: WebsearchResult[] = [
  { title: 'First result', url: 'https://first.example/', snippet: 'Snippet one' },
  { title: 'Second result', url: 'https://second.example/', snippet: '' },
];

describe('websearch (T5)', () => {
  let workspace: string;

  const setup = async (): Promise<string> => {
    workspace = await mkdtemp(path.join(tmpdir(), 'liminal-websearch-'));
    return workspace;
  };

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  describe('resolveWebsearchProvider', () => {
    it('stays silent unless web search is enabled', () => {
      expect(resolveWebsearchProvider(settings({ enabled: false }), {})).toBeUndefined();
      expect(resolveWebsearchProvider(settings({ enabled: false, provider: 'brave' }), { BRAVE_API_KEY: 'k' })).toBeUndefined();
    });

    it('resolves ddg without any key', () => {
      const provider = resolveWebsearchProvider(settings({ provider: 'ddg' }), {});
      expect(provider?.id).toBe('ddg');
    });

    it('requires a key for brave and exa, from config or environment', () => {
      expect(resolveWebsearchProvider(settings({ provider: 'brave' }), {})).toBeUndefined();
      expect(resolveWebsearchProvider(settings({ provider: 'exa' }), {})).toBeUndefined();
      expect(resolveWebsearchProvider(settings({ provider: 'brave' }), { BRAVE_API_KEY: 'env-key' })?.id).toBe('brave');
      expect(resolveWebsearchProvider(settings({ provider: 'exa' }), { EXA_API_KEY: 'env-key' })?.id).toBe('exa');
      expect(resolveWebsearchProvider(settings({ provider: 'brave', apiKey: 'config-key' }), { BRAVE_API_KEY: 'env-key' })?.id).toBe('brave');
      expect(resolveWebsearchProvider(settings({ provider: 'brave', apiKey: '  ' }), { BRAVE_API_KEY: 'env-key' })?.id).toBe('brave');
    });
  });

  describe('the tool with an injected provider', () => {
    it('formats results as numbered title, URL, and snippet entries', async () => {
      await setup();
      const seen: Array<{ query: string; maxResults?: number | undefined }> = [];
      const provider: WebsearchProvider = {
        id: 'fake',
        search: async (query, maxResults) => { seen.push({ query, maxResults }); return fakeResults; },
      };
      const registry = new ToolRegistry([createWebsearchTool(provider)], levels, { approve: async () => true });
      const result = await registry.execute('websearch', { query: 'liminal agent' }, { workspace });
      expect(result.ok).toBe(true);
      expect(result.output).toContain('1. First result');
      expect(result.output).toContain('https://first.example/');
      expect(result.output).toContain('Snippet one');
      expect(result.output).toContain('2. Second result');
      expect(result.metadata).toMatchObject({ provider: 'fake', query: 'liminal agent', results: 2 });
      expect(seen[0]?.query).toBe('liminal agent');
    });

    it('validates the query, clamps maxResults, and reports empty results', async () => {
      await setup();
      const seen: Array<number | undefined> = [];
      const provider: WebsearchProvider = { id: 'fake', search: async (_query, maxResults) => { seen.push(maxResults); return []; } };
      const registry = new ToolRegistry([createWebsearchTool(provider)], levels, { approve: async () => true });

      const invalid = await registry.execute('websearch', {}, { workspace });
      expect(invalid.ok).toBe(false);
      expect(invalid.errorKind).toBe('validation');

      const clamped = await registry.execute('websearch', { query: 'x', maxResults: 99 }, { workspace });
      expect(clamped.ok).toBe(true);
      expect(clamped.output).toContain('No results for "x" via fake');
      expect(seen.at(-1)).toBe(10);

      const unbounded = await registry.execute('websearch', { query: 'x' }, { workspace });
      expect(unbounded.ok).toBe(true);
      expect(seen.at(-1)).toBeUndefined();
    });

    it('maps provider failures and timeouts to tool failures', async () => {
      await setup();
      const failing: WebsearchProvider = { id: 'fake', search: async () => { throw new Error('upstream 500'); } };
      const registry = new ToolRegistry([createWebsearchTool(failing)], levels, { approve: async () => true });
      const failure = await registry.execute('websearch', { query: 'x' }, { workspace });
      expect(failure.ok).toBe(false);
      expect(failure.output).toContain('fake search failed: upstream 500');

      const timingOut: WebsearchProvider = { id: 'fake', search: async () => { throw new DOMException('aborted', 'TimeoutError'); } };
      const timeoutRegistry = new ToolRegistry([createWebsearchTool(timingOut)], levels, { approve: async () => true });
      const timeout = await timeoutRegistry.execute('websearch', { query: 'x' }, { workspace });
      expect(timeout.ok).toBe(false);
      expect(timeout.errorKind).toBe('timeout');
    });

    it('gates under the web permission category and truncates large outputs', async () => {
      await setup();
      const many: WebsearchResult[] = Array.from({ length: 10 }, (_, index) => ({ title: `Result ${index}`, url: `https://r.example/${index}`, snippet: 'x'.repeat(200) }));
      const provider: WebsearchProvider = { id: 'fake', search: async () => many };
      const tool = createWebsearchTool(provider, { maxOutput: 120 });
      expect(tool.permission).toBe('web');

      const denied = new ToolRegistry([tool], { ...levels, web: 'deny' }, { approve: async () => true });
      const blocked = await denied.execute('websearch', { query: 'x' }, { workspace });
      expect(blocked.ok).toBe(false);
      expect(blocked.output).toContain('websearch permission is denied');

      const bounded = new ToolRegistry([tool], levels, { approve: async () => true });
      const result = await bounded.execute('websearch', { query: 'x' }, { workspace });
      expect(result.ok).toBe(true);
      expect(result.truncated).toBe(true);
    });

    it('is announced only when a provider is passed to the default tools', () => {
      const without = createDefaultTools();
      expect(without.some((tool) => tool.definition.name === 'websearch')).toBe(false);
      expect(without.some((tool) => tool.definition.name === 'webfetch')).toBe(true);

      const withProvider: WebsearchProvider = { id: 'fake', search: async () => [] };
      const withTool = createDefaultTools(20_000, undefined, { websearch: withProvider });
      const websearch = withTool.find((tool) => tool.definition.name === 'websearch');
      expect(websearch).toBeDefined();
      expect(websearch?.permission).toBe('web');
      expect(websearch?.definition.description).toContain('fake');
    });
  });

  describe('providers', () => {
    it('parses the keyless DuckDuckGo html endpoint, decoding redirect links', () => {
      const html = `<div class="results">
        <div class="result results_links results_links_deep web-result first">
          <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=abc">Example <b>Page</b></a>
          <a class="result__snippet" href="#">Snippet <b>one</b> text</a>
        </div>
        <div class="result results_links web-result">
          <a rel="nofollow" class="result__a" href="https://direct.example/other">Direct Result</a>
        </div>
      </div>`;
      const results = parseDuckDuckGoHtml(html);
      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ title: 'Example Page', url: 'https://example.com/page', snippet: 'Snippet one text' });
      expect(results[1]).toEqual({ title: 'Direct Result', url: 'https://direct.example/other', snippet: '' });
    });

    it('queries duckduckgo through fetch and honors maxResults', async () => {
      await setup();
      const fetchMock = vi.fn(async (url: unknown) => {
        expect(String(url)).toContain('html.duckduckgo.com');
        expect(String(url)).toContain('q=liminal');
        return textResponse(`<div class="result"><a class="result__a" href="https://a.example/">A</a></div>
          <div class="result"><a class="result__a" href="https://b.example/">B</a></div>`);
      });
      vi.stubGlobal('fetch', fetchMock);
      const provider = resolveWebsearchProvider(settings({ provider: 'ddg', maxResults: 5 }), {});
      const results = await provider?.search('liminal', 1);
      expect(results).toHaveLength(1);
      expect(results?.[0]?.url).toBe('https://a.example/');
    });

    it('queries the Brave API with its subscription token', async () => {
      await setup();
      const fetchMock = vi.fn(async (url: unknown, init: RequestInit) => {
        expect(String(url)).toContain('api.search.brave.com');
        expect(String(url)).toContain('q=brave%20query');
        expect((init.headers as Record<string, string>)['x-subscription-token']).toBe('brave-key');
        return jsonResponse({ web: { results: [{ title: '<b>Brave</b> Result', url: 'https://brave.example/x', description: 'Desc <i>here</i>' }] } });
      });
      vi.stubGlobal('fetch', fetchMock);
      const provider = resolveWebsearchProvider(settings({ provider: 'brave', apiKey: 'brave-key' }), {});
      const results = await provider?.search('brave query');
      expect(results).toEqual([{ title: 'Brave Result', url: 'https://brave.example/x', snippet: 'Desc here' }]);
    });

    it('queries the Exa API with its key and POST body', async () => {
      await setup();
      const fetchMock = vi.fn(async (url: unknown, init: RequestInit) => {
        expect(String(url)).toBe('https://api.exa.ai/search');
        expect(init.method).toBe('POST');
        expect((init.headers as Record<string, string>)['x-api-key']).toBe('exa-key');
        expect(JSON.parse(String(init.body))).toMatchObject({ query: 'exa query', numResults: 3 });
        return jsonResponse({ results: [{ title: 'Exa Result', url: 'https://exa.example/y', text: 'Exa snippet text' }] });
      });
      vi.stubGlobal('fetch', fetchMock);
      const provider = resolveWebsearchProvider(settings({ provider: 'exa', apiKey: 'exa-key', maxResults: 3 }), {});
      const results = await provider?.search('exa query');
      expect(results).toEqual([{ title: 'Exa Result', url: 'https://exa.example/y', snippet: 'Exa snippet text' }]);
    });

    it('surfaces provider HTTP failures', async () => {
      await setup();
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({}, { ok: false, status: 422, statusText: 'Unprocessable' })));
      const provider = resolveWebsearchProvider(settings({ provider: 'brave', apiKey: 'k' }), {});
      await expect(provider?.search('q')).rejects.toThrow('HTTP 422');
    });
  });
});