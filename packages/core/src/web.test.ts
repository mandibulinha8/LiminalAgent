import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebfetchTool, htmlToMarkdown, htmlToPlainText } from './web.js';
import { ToolRegistry } from './tools.js';

const levels = { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' } as const;

const fetchResponse = (body: string, contentType: string | null, init: { ok?: boolean; status?: number; statusText?: string } = {}): Response => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  statusText: init.statusText ?? 'OK',
  headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) },
  text: async () => body,
} as Response);

describe('web (T4)', () => {
  let workspace: string;

  const setup = async (): Promise<string> => {
    workspace = await mkdtemp(path.join(tmpdir(), 'liminal-web-'));
    return workspace;
  };

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  it('converts html to markdown and plain text', () => {
    const html = `<!doctype html><html><head><title>My Page</title><style>body{color:red}</style><script>evil()</script></head>
      <body><h1>Welcome</h1><p>Hello <strong>world</strong> &amp; <em>friends</em></p>
      <ul><li><a href="/docs">Docs</a></li><li>Second</li></ul>
      <pre><code>const x = 1;</code></pre><img alt="Logo" src="/logo.png"></body></html>`;
    const markdown = htmlToMarkdown(html);
    expect(markdown).toContain('# My Page');
    expect(markdown).toContain('# Welcome');
    expect(markdown).toContain('**world**');
    expect(markdown).toContain('*friends*');
    expect(markdown).toContain('[Docs](/docs)');
    expect(markdown).toContain('- Second');
    expect(markdown).toContain('```\nconst x = 1;\n```');
    expect(markdown).toContain('![Logo](/logo.png)');
    expect(markdown).not.toContain('evil()');
    expect(markdown).not.toContain('color:red');
    expect(markdown).toContain('Hello **world** & *friends*');
    const text = htmlToPlainText(html);
    expect(text).toContain('Welcome');
    expect(text).toContain('[Docs]'.replace('[Docs]', 'Docs'));
    expect(text).not.toContain('**');
    expect(text).not.toContain('script');
  });

  it('fetches a page and returns converted markdown by default', async () => {
    await setup();
    const fetchMock = vi.fn(async (url: unknown, init: RequestInit) => {
      expect(url).toBeInstanceOf(URL);
      expect((init.headers as Record<string, string>)['user-agent']).toContain('Liminal');
      return fetchResponse('<html><body><h1>Hi</h1><p>There</p></body></html>', 'text/html; charset=utf-8');
    });
    vi.stubGlobal('fetch', fetchMock);
    const registry = new ToolRegistry([createWebfetchTool()], levels, { approve: async () => true });
    const result = await registry.execute('webfetch', { url: 'https://example.com' }, { workspace });
    expect(result.ok).toBe(true);
    expect(result.output).toContain('# Hi');
    expect(result.output).toContain('There');
    expect(result.metadata?.url).toBe('https://example.com/');
    expect(result.metadata?.contentType).toBe('text/html');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'follow' });
  });

  it('honors the html and text formats and passes non-html through', async () => {
    await setup();
    const html = '<html><body><h1>T</h1></body></html>';
    vi.stubGlobal('fetch', vi.fn(async () => fetchResponse(html, 'text/html')));
    const registry = new ToolRegistry([createWebfetchTool()], levels, { approve: async () => true });
    const raw = await registry.execute('webfetch', { url: 'https://example.com', format: 'html' }, { workspace });
    expect(raw.output).toBe(html);
    const plain = await registry.execute('webfetch', { url: 'https://example.com', format: 'text' }, { workspace });
    expect(plain.output).toBe('T');

    vi.stubGlobal('fetch', vi.fn(async () => fetchResponse('{"ok":true}', 'application/json')));
    const json = await registry.execute('webfetch', { url: 'https://api.example.com/data' }, { workspace });
    expect(json.output).toBe('{"ok":true}');
    expect(json.metadata?.contentType).toBe('application/json');
  });

  it('rejects binary responses, bad URLs, and failing statuses', async () => {
    await setup();
    const registry = new ToolRegistry([createWebfetchTool()], levels, { approve: async () => true });
    vi.stubGlobal('fetch', vi.fn(async () => fetchResponse('binary-bytes', 'image/png')));
    const binary = await registry.execute('webfetch', { url: 'https://example.com/cat.png' }, { workspace });
    expect(binary.ok).toBe(false);
    expect(binary.output).toContain('Binary response (image/png)');

    vi.stubGlobal('fetch', vi.fn(async () => fetchResponse('x', 'text/html', { ok: false, status: 404, statusText: 'Not Found' })));
    const missing = await registry.execute('webfetch', { url: 'https://example.com/missing' }, { workspace });
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain('HTTP 404');

    const invalid = await registry.execute('webfetch', { url: 'not a url' }, { workspace });
    expect(invalid.ok).toBe(false);
    expect(invalid.errorKind).toBe('validation');
    const ftp = await registry.execute('webfetch', { url: 'ftp://example.com' }, { workspace });
    expect(ftp.output).toContain('http and https');
    const empty = await registry.execute('webfetch', {}, { workspace });
    expect(empty.output).toBe('url is required');
  });

  it('reports timeouts as timeout failures', async () => {
    await setup();
    const slowFetch = vi.fn((_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', slowFetch);
    const registry = new ToolRegistry([createWebfetchTool()], levels, { approve: async () => true });
    const result = await registry.execute('webfetch', { url: 'https://slow.example.com', timeoutMs: 1_000 }, { workspace });
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('timeout');
    expect(result.output).toContain('timed out after 1000ms');
  });

  it('truncates large outputs with a marker', async () => {
    await setup();
    vi.stubGlobal('fetch', vi.fn(async () => fetchResponse('a'.repeat(500), 'text/plain')));
    const registry = new ToolRegistry([createWebfetchTool({ maxOutput: 10 })], levels, { approve: async () => true });
    const result = await registry.execute('webfetch', { url: 'https://example.com/big.txt' }, { workspace });
    expect(result.truncated).toBe(true);
    expect(result.output).toContain('truncated');
  });

  it('gates webfetch under the web permission category', async () => {
    await setup();
    vi.stubGlobal('fetch', vi.fn(async () => fetchResponse('<p>hi</p>', 'text/html')));
    const tool = createWebfetchTool();
    expect(tool.permission).toBe('web');
    expect(tool.definition.description).toContain('untrusted');

    const denied = new ToolRegistry([tool], { ...levels, web: 'deny' }, { approve: async () => true });
    const blocked = await denied.execute('webfetch', { url: 'https://example.com' }, { workspace });
    expect(blocked.ok).toBe(false);
    expect(blocked.output).toContain('webfetch permission is denied');

    const requests: Array<{ permission: string }> = [];
    const asking = new ToolRegistry([tool], { ...levels, web: 'ask' }, { approve: async (request) => { requests.push(request); return true; } });
    const approved = await asking.execute('webfetch', { url: 'https://example.com' }, { workspace });
    expect(approved.ok).toBe(true);
    expect(requests[0]?.permission).toBe('web');
  });

  it('ships with the default tools so every agent can fetch', async () => {
    const { createDefaultTools } = await import('./tools.js');
    expect(createDefaultTools().some((tool) => tool.definition.name === 'webfetch')).toBe(true);
  });
});
