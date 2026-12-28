import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { McpServerConfig } from '@liminal/config';
import type { ApprovalHandler, ToolContext, ToolResult, ToolSpec } from '@liminal/shared';
import { parseFrontmatter } from './frontmatter.js';
import { tokenizeCommandArguments } from './commands.js';
import { truncateOutput } from './tools.js';

export type McpServerState = 'connecting' | 'connected' | 'error' | 'awaiting-auth' | 'disabled';

export interface McpServerStatus {
  name: string;
  type: 'local' | 'remote';
  state: McpServerState;
  /** Namespaced tool names currently exposed by this server. */
  tools: string[];
  serverInfo?: { name: string; version: string } | undefined;
  error?: string | undefined;
  warnings: string[];
}

export interface McpManagerEvent {
  type: 'mcp-server-connected' | 'mcp-server-failed' | 'mcp-warning';
  server: string;
  message: string;
}

export interface McpManagerOptions {
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  toolTimeoutMs?: number;
  maxOutputCharacters?: number;
  onEvent?: (event: McpManagerEvent) => void;
  fetch?: typeof globalThis.fetch;
  /** Required to load skills served by MCP servers (SEP-2640 approval gate). */
  approvals?: ApprovalHandler;
}

export interface McpToolEntry {
  server: string;
  originalName: string;
  namespacedName: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** SEP-2640 (`io.modelcontextprotocol/skills`): a skill served over the Resources primitive. */
export interface McpSkillResource {
  uri: string;
  digest: string;
  size: number;
}

export interface McpSkillEntry {
  server: string;
  /** `<server>:<skill-name>` identity; names are labels, not keys. */
  id: string;
  name: string;
  description?: string;
  /** URI of the skill's SKILL.md. */
  uri: string;
  resources: McpSkillResource[] | 'dynamic';
  frontmatter: Record<string, unknown>;
}

export type McpSkillLoadResult = { ok: true; output: string } | { ok: false; error: string; errorKind: 'validation' | 'permission' | 'execution' };

/** X3.7: a resource exposed by a server with the `resources` capability. */
export interface McpResourceEntry {
  server: string;
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

/** X3.7: a prompt argument declared by a server with the `prompts` capability. */
export interface McpPromptArgument {
  name: string;
  required?: boolean;
  description?: string;
}

export interface McpPromptEntry {
  server: string;
  name: string;
  description?: string;
  arguments: McpPromptArgument[];
}

const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const MAX_SKILL_RESOURCES = 512;
const MAX_SKILL_BYTES = 16 * 1024 * 1024;

const skillFingerprint = (entry: McpSkillEntry): string =>
  entry.resources === 'dynamic' ? 'dynamic' : entry.resources.map((resource) => `${resource.uri}|${resource.digest}|${resource.size}`).sort().join(';');

const deepEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null || typeof left !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  if (leftKeys.length !== Object.keys(rightRecord).length) return false;
  return leftKeys.every((key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key]));
};

/** Sentinel error: the remote server asked for authentication (OAuth/sign-in). */
class McpAuthError extends Error {}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface Connection {
  readonly kind: 'local' | 'remote';
  isAlive(): boolean;
  request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): void;
  close(): Promise<void>;
}

const PROTOCOL_VERSION = '2024-11-05';
const CLIENT_INFO = { name: 'liminal', version: '0.1.0' };
const DEFAULT_HANDSHAKE_TIMEOUT = 20_000;
const DEFAULT_REQUEST_TIMEOUT = 30_000;
const DEFAULT_TOOL_TIMEOUT = 120_000;
const MAX_TOOL_PAGES = 20;

const sanitizeNamePart = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'x';

/** MCP result content blocks to text; binary blocks are represented by markers. */
const contentToText = (content: unknown): string => {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') { parts.push(String(item)); continue; }
    const block = item as Record<string, unknown>;
    if (block['type'] === 'text') parts.push(typeof block['text'] === 'string' ? block['text'] : '');
    else if (block['type'] === 'image') parts.push(`[image${typeof block['mimeType'] === 'string' ? ` ${block['mimeType']}` : ''} omitted]`);
    else if (block['type'] === 'audio') parts.push('[audio omitted]');
    else if (block['type'] === 'resource') {
      const resource = block['resource'] as Record<string, unknown> | undefined;
      if (resource && typeof resource['text'] === 'string') parts.push(resource['text']);
      else parts.push(`[resource${resource && typeof resource['uri'] === 'string' ? ` ${resource['uri']}` : ''}]`);
    } else parts.push(JSON.stringify(block));
  }
  return parts.join('\n');
};

/** Resolves `{env:VAR}` placeholders; records missing variable names in `missing`. */
const resolveEnvPlaceholders = (value: string, missing: string[]): string =>
  value.replace(/\{env:([A-Za-z0-9_]+)\}/g, (_match, name: string) => {
    const resolved = process.env[name];
    if (resolved === undefined) { missing.push(name); return ''; }
    return resolved;
  });

/** Line-delimited JSON-RPC over a spawned stdio process. */
class StdioConnection implements Connection {
  readonly kind = 'local' as const;
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private stderrTail = '';
  private nextId = 1;
  private closed = false;
  private exited = false;
  private readonly pending = new Map<number, { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly exitedWaiters: Array<() => void> = [];

  constructor(
    private readonly command: string[],
    private readonly cwd: string | undefined,
    private readonly env: Record<string, string>,
    private readonly onExit: (detail: string) => void,
  ) {}

  start(): void {
    const [executable, ...args] = this.command;
    this.child = spawn(executable!, args, { cwd: this.cwd, env: { ...process.env, ...this.env }, stdio: ['pipe', 'pipe', 'pipe'] as const, windowsHide: true });
    this.child.on('error', (error: NodeJS.ErrnoException) => {
      // Windows resolves .cmd/.bat launchers (npx, npm, ...) only through a shell wrapper.
      if (this.exited || this.closed || process.platform !== 'win32' || !['ENOENT', 'EPERM', 'EINVAL'].includes(error.code ?? '')) {
        this.exited = true;
        this.onExit(`spawn failed: ${error.message}`);
        this.failAll(new Error(`MCP server spawn failed: ${error.message}`));
        return;
      }
      const wrapped = spawn('cmd.exe', ['/d', '/s', '/c', `"${this.command.join(' ')}"`], { cwd: this.cwd, env: { ...process.env, ...this.env }, stdio: ['pipe', 'pipe', 'pipe'] as const, windowsHide: true });
      this.child = wrapped;
      this.attach(wrapped);
    });
    this.attach(this.child);
  }

  private attach(child: ChildProcessWithoutNullStreams): void {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consume(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4_000); });
    child.on('error', (error: Error) => {
      this.exited = true;
      this.onExit(`process error: ${error.message}`);
      this.failAll(error);
      for (const waiter of this.exitedWaiters.splice(0)) waiter();
    });
    child.on('close', (code) => {
      this.exited = true;
      this.onExit(`exited with code ${code ?? -1}${this.stderrTail ? `: ${this.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}`);
      this.failAll(new Error(this.stderrTail.trim() ? `MCP server exited: ${this.stderrTail.trim().split('\n').slice(-1)[0]}` : `MCP server exited (code ${code ?? -1})`));
      for (const waiter of this.exitedWaiters.splice(0)) waiter();
    });
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: JsonRpcMessage;
      try { message = JSON.parse(line) as JsonRpcMessage; } catch { continue; }
      this.handleMessage(message);
    }
  }

  private handleMessage(message: JsonRpcMessage): void {
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const id = Number(message.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`MCP ${pending.method} failed: ${message.error.message ?? 'unknown error'}${message.error.code !== undefined ? ` (code ${message.error.code})` : ''}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method) {
      // Server-initiated requests (e.g. sampling) are not supported yet.
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found: Liminal does not implement server-initiated requests' } });
      return;
    }
    // Notifications from the server are ignored for now.
  }

  isAlive(): boolean { return !this.closed && !this.exited && this.child !== undefined; }

  private send(message: JsonRpcMessage): void {
    const stdin = this.child?.stdin;
    if (!stdin || !stdin.writable) return;
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (!this.isAlive()) return Promise.reject(new Error('MCP server process is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error, value?: unknown): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => {
        this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' });
        settle(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const onAbort = (): void => {
        this.notify('notifications/cancelled', { requestId: id, reason: 'cancelled' });
        settle(new Error(`MCP ${method} cancelled`));
      };
      this.pending.set(id, { method, resolve: (value) => settle(undefined, value), reject: (error) => settle(error), timer });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) { clearTimeout(pending.timer); this.pending.delete(id); pending.reject(error); }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new Error('MCP server connection closed'));
    const child = this.child;
    if (!child) return;
    if (!child.killed) child.stdin.end();
    await Promise.race([
      new Promise<void>((resolve) => { const done = (): void => resolve(); child.once('close', done); if (this.exited) done(); }),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref?.()),
    ]);
    if (!child.killed && child.exitCode === null) child.kill();
  }
}

/** Streamable HTTP transport: POST JSON-RPC, accept JSON or SSE responses. */
class HttpConnection implements Connection {
  readonly kind = 'remote' as const;
  private sessionId: string | undefined;
  private dead = false;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly fetchImpl: typeof globalThis.fetch,
  ) {}

  isAlive(): boolean { return !this.dead; }

  private buildHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.headers,
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.dead) throw new Error('MCP remote server connection is closed');
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
      this.dead = true;
      throw error instanceof Error ? error : new Error(String(error));
    }
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId) this.sessionId = sessionId;
    if (response.status === 401 || response.status === 403) {
      throw new McpAuthError(`MCP server requires authentication (HTTP ${response.status}); interactive OAuth sign-in is not supported yet`);
    }
    if (!response.ok) throw new Error(`MCP server returned HTTP ${response.status}`);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      return this.readSseResponse(response, id, method, timeoutMs);
    }
    const text = await response.text();
    if (!text.trim()) throw new Error(`MCP ${method} returned an empty response`);
    const message = JSON.parse(text) as JsonRpcMessage;
    if (message.error) throw new Error(`MCP ${method} failed: ${message.error.message ?? 'unknown error'}`);
    return message.result;
  }

  private async readSseResponse(response: Response, id: number, method: string, timeoutMs: number): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error(`MCP ${method} SSE response has no body`);
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separator = buffer.indexOf('\n\n');
        while (separator !== -1) {
          const event = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          separator = buffer.indexOf('\n\n');
          const data = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
          if (!data.trim()) continue;
          let message: JsonRpcMessage;
          try { message = JSON.parse(data) as JsonRpcMessage; } catch { continue; }
          if (message.id === id) {
            if (message.error) throw new Error(`MCP ${method} failed: ${message.error.message ?? 'unknown error'}`);
            return message.result;
          }
          // Other messages on the stream (progress, server requests) are ignored.
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    throw new Error(`MCP ${method} stream ended without a response (timeout ${timeoutMs}ms)`);
  }

  notify(method: string, params?: Record<string, unknown>): void {
    // Notifications carry no id; failures surface on the next request.
    void this.fetchImpl(this.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }),
    }).then(async (response) => { await response.body?.cancel().catch(() => undefined); }).catch(() => undefined);
  }

  async close(): Promise<void> { this.dead = true; }
}

interface ServerEntry {
  name: string;
  config: McpServerConfig;
  status: McpServerStatus;
  connection?: Connection | undefined;
  tools: McpToolEntry[];
  /** X3.7: resources and prompts discovered at handshake (empty without the capability). */
  resources: McpResourceEntry[];
  prompts: McpPromptEntry[];
}

/**
 * Connects configured MCP servers, performs the handshake, exposes their tools
 * with namespaced names (`server_tool`), and routes calls with cancellation,
 * timeouts, output bounds, and secret redaction.
 */
export class McpManager {
  private readonly entries = new Map<string, ServerEntry>();
  private readonly byNamespaced = new Map<string, McpToolEntry>();
  private readonly mcpSkills = new Map<string, McpSkillEntry>();
  private readonly skillApprovals = new Map<string, string>();
  private readonly secrets = new Set<string>();
  private disconnecting = false;

  constructor(
    private readonly configured: Record<string, McpServerConfig>,
    private readonly options: McpManagerOptions = {},
  ) {
    for (const [name, config] of Object.entries(configured)) {
      this.entries.set(name, { name, config, status: { name, type: config.type, state: config.enabled ? 'connecting' : 'disabled', tools: [], warnings: [] }, tools: [], resources: [], prompts: [] });
    }
  }

  static async connect(configured: Record<string, McpServerConfig>, options: McpManagerOptions = {}): Promise<McpManager> {
    const manager = new McpManager(configured, options);
    await manager.connectAll();
    return manager;
  }

  statuses(): McpServerStatus[] { return [...this.entries.values()].map((entry) => ({ ...entry.status, tools: [...entry.status.tools], warnings: [...entry.status.warnings] })); }

  tools(): McpToolEntry[] { return [...this.byNamespaced.values()]; }

  /** Skills served by connected servers via the SEP-2640 extension. */
  skills(): McpSkillEntry[] { return [...this.mcpSkills.values()]; }

  /** System-prompt block advertising MCP-served skills (same shape as the filesystem catalog). */
  renderSkills(): string {
    const advertised = this.skills().filter((skill) => skill.description);
    if (!advertised.length) return '';
    return [
      'Available skills (served by MCP servers): load them with the skill tool using their exact id (server:skill). The user can force-load one by mentioning @<id> in a prompt.',
      ...advertised.map((skill) => `- ${skill.id}: ${skill.description}`),
    ].join('\n');
  }

  /** X3.7: resources exposed by connected servers (servers with the `resources` capability). */
  resources(): McpResourceEntry[] { return [...this.entries.values()].flatMap((entry) => entry.resources); }

  /** X3.7: prompts exposed by connected servers (servers with the `prompts` capability). */
  prompts(): McpPromptEntry[] { return [...this.entries.values()].flatMap((entry) => entry.prompts); }

  /** X3.7: system-prompt block advertising MCP resources as additional context. */
  renderResources(): string {
    const all = this.resources();
    if (!all.length) return '';
    return [
      'MCP resources (additional context served by MCP servers): call the mcp_resource tool without a uri to list them, or pass a uri (plus the server when several servers serve the same uri) to read one.',
      ...all.map((resource) => `- ${resource.server}: ${resource.uri}${resource.name ? ` (${resource.name})` : ''}${resource.mimeType ? ` [${resource.mimeType}]` : ''}${resource.description ? ` — ${resource.description}` : ''}`),
    ].join('\n');
  }

  get toolTimeoutMs(): number { return this.options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT; }

  async connectAll(): Promise<void> {
    await Promise.allSettled([...this.entries.values()].map(async (entry) => {
      if (entry.config.enabled === false) { entry.status.state = 'disabled'; return; }
      await this.connectEntry(entry);
    }));
  }

  private emit(event: McpManagerEvent): void { this.options.onEvent?.(event); }

  private createConnection(entry: ServerEntry): Connection {
    if (entry.config.type === 'local') {
      const local = entry.config;
      const env: Record<string, string> = { ...(local.environment ?? {}), ...(local.env ?? {}) };
      for (const value of Object.values(env)) if (value.length >= 8) this.secrets.add(value);
      const connection = new StdioConnection(
        local.command,
        local.cwd ? path.resolve(local.cwd) : undefined,
        env,
        (detail) => {
          if (this.disconnecting) return;
          entry.status.error = detail;
          // An unexpected exit must surface as an error state, not a stale "connected".
          if (entry.status.state === 'connected') entry.status.state = 'error';
        },
      );
      connection.start();
      return connection;
    }
    const remote = entry.config;
    const missing: string[] = [];
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(remote.headers ?? {})) {
      // Both the resolved env values and the full header values can be secrets.
      for (const match of value.matchAll(/\{env:([A-Za-z0-9_]+)\}/g)) {
        const resolvedEnv = process.env[match[1]!];
        if (resolvedEnv !== undefined && resolvedEnv.length >= 8) this.secrets.add(resolvedEnv);
      }
      const resolved = resolveEnvPlaceholders(value, missing);
      if (resolved.length >= 8) this.secrets.add(resolved);
      if (resolved) headers[key] = resolved;
    }
    for (const name of missing) {
      entry.status.warnings.push(`header references missing environment variable {env:${name}}`);
      this.emit({ type: 'mcp-warning', server: entry.name, message: `header references missing environment variable {env:${name}}` });
    }
    return new HttpConnection(remote.url, headers, this.options.fetch ?? globalThis.fetch);
  }

  private async connectEntry(entry: ServerEntry): Promise<void> {
    const connection = this.createConnection(entry);
    entry.connection = connection;
    try {
      const result = await connection.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT) as { serverInfo?: { name?: unknown; version?: unknown }; capabilities?: { extensions?: Record<string, unknown>; resources?: unknown; prompts?: unknown } } | undefined;
      const info = result?.serverInfo;
      if (info?.name || info?.version) entry.status.serverInfo = { name: String(info.name ?? ''), version: String(info.version ?? '') };
      connection.notify('notifications/initialized');
      const tools = await this.listTools(connection, entry);
      entry.tools = tools;
      entry.status.tools = tools.map((tool) => tool.namespacedName);
      entry.status.state = 'connected';
      entry.status.error = undefined;
      if (result?.capabilities?.extensions && SKILLS_EXTENSION in result.capabilities.extensions) await this.refreshSkills(connection, entry);
      // X3.7: resources and prompts are optional capabilities; discovery failure is a warning.
      if (result?.capabilities?.resources) await this.refreshResources(connection, entry);
      if (result?.capabilities?.prompts) await this.refreshPrompts(connection, entry);
      this.emit({ type: 'mcp-server-connected', server: entry.name, message: `connected; ${tools.length} tool${tools.length === 1 ? '' : 's'} exposed` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.status.state = error instanceof McpAuthError ? 'awaiting-auth' : 'error';
      entry.status.error = message;
      this.emit({ type: 'mcp-server-failed', server: entry.name, message });
      await connection.close().catch(() => undefined);
      entry.connection = undefined;
    }
  }

  private async listTools(connection: Connection, entry: ServerEntry): Promise<McpToolEntry[]> {
    const used = new Map<string, number>();
    const tools: McpToolEntry[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await connection.request('tools/list', cursor ? { cursor } : {}, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT) as { tools?: unknown[]; nextCursor?: string } | undefined;
      for (const item of (result?.tools ?? [])) {
        if (!item || typeof item !== 'object') continue;
        const tool = item as Record<string, unknown>;
        if (typeof tool['name'] !== 'string' || !tool['name']) continue;
        const namespaced = this.namespacedName(entry.name, tool['name'], used);
        tools.push({
          server: entry.name,
          originalName: tool['name'],
          namespacedName: namespaced,
          ...(typeof tool['description'] === 'string' && tool['description'] ? { description: tool['description'] } : {}),
          inputSchema: tool['inputSchema'] && typeof tool['inputSchema'] === 'object' ? tool['inputSchema'] as Record<string, unknown> : { type: 'object', properties: {} },
        });
      }
      if (typeof result?.nextCursor !== 'string' || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
    for (const tool of tools) this.byNamespaced.set(tool.namespacedName, tool);
    return tools;
  }

  /** SEP-2640 discovery: enumerate the server's skills without fetching any content. */
  private async refreshSkills(connection: Connection, entry: ServerEntry): Promise<void> {
    try {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const result = await connection.request('skills/list', cursor ? { cursor } : {}, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT) as { skills?: unknown[]; nextCursor?: string } | undefined;
        for (const item of result?.skills ?? []) {
          const parsed = this.parseSkillEntry(entry.name, item);
          if (!parsed) continue;
          // Names are labels, not keys: disambiguate collisions instead of dropping entries.
          let id = parsed.id;
          let suffix = 2;
          while (this.mcpSkills.has(id)) id = `${parsed.id}-${suffix++}`;
          this.mcpSkills.set(id, { ...parsed, id });
        }
        if (typeof result?.nextCursor !== 'string' || !result.nextCursor) break;
        cursor = result.nextCursor;
      }
    } catch (error) {
      entry.status.warnings.push(`skills discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** X3.7: enumerate the server's resources (resources/list, paginated). */
  private async refreshResources(connection: Connection, entry: ServerEntry): Promise<void> {
    try {
      entry.resources = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const result = await connection.request('resources/list', cursor ? { cursor } : {}, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT) as { resources?: unknown[]; nextCursor?: string } | undefined;
        for (const item of result?.resources ?? []) {
          if (!item || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          if (typeof record['uri'] !== 'string' || !record['uri']) continue;
          const resource: McpResourceEntry = { server: entry.name, uri: record['uri'] };
          if (typeof record['name'] === 'string' && record['name']) resource.name = record['name'];
          if (typeof record['description'] === 'string' && record['description']) resource.description = record['description'];
          if (typeof record['mimeType'] === 'string' && record['mimeType']) resource.mimeType = record['mimeType'];
          entry.resources.push(resource);
        }
        if (typeof result?.nextCursor !== 'string' || !result.nextCursor) break;
        cursor = result.nextCursor;
      }
    } catch (error) {
      entry.status.warnings.push(`resource discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** X3.7: enumerate the server's prompts with their declared arguments (prompts/list, paginated). */
  private async refreshPrompts(connection: Connection, entry: ServerEntry): Promise<void> {
    try {
      entry.prompts = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const result = await connection.request('prompts/list', cursor ? { cursor } : {}, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT) as { prompts?: unknown[]; nextCursor?: string } | undefined;
        for (const item of result?.prompts ?? []) {
          if (!item || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          if (typeof record['name'] !== 'string' || !record['name']) continue;
          const argumentsValue: McpPromptArgument[] = Array.isArray(record['arguments'])
            ? record['arguments'].flatMap((arg) => {
              if (!arg || typeof arg !== 'object') return [];
              const argRecord = arg as Record<string, unknown>;
              if (typeof argRecord['name'] !== 'string' || !argRecord['name']) return [];
              const argument: McpPromptArgument = { name: argRecord['name'] };
              if (typeof argRecord['required'] === 'boolean') argument.required = argRecord['required'];
              if (typeof argRecord['description'] === 'string' && argRecord['description']) argument.description = argRecord['description'];
              return [argument];
            })
            : [];
          const prompt: McpPromptEntry = { server: entry.name, name: record['name'], arguments: argumentsValue };
          if (typeof record['description'] === 'string' && record['description']) prompt.description = record['description'];
          entry.prompts.push(prompt);
        }
        if (typeof result?.nextCursor !== 'string' || !result.nextCursor) break;
        cursor = result.nextCursor;
      }
    } catch (error) {
      entry.status.warnings.push(`prompt discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private parseSkillEntry(server: string, item: unknown): McpSkillEntry | undefined {
    if (!item || typeof item !== 'object') return undefined;
    const record = item as Record<string, unknown>;
    if (typeof record['uri'] !== 'string' || !record['uri']) return undefined;
    const frontmatter = record['frontmatter'];
    if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) return undefined;
    const frontmatterRecord = frontmatter as Record<string, unknown>;
    if (typeof frontmatterRecord['name'] !== 'string' || !frontmatterRecord['name']) return undefined;
    const resources = record['resources'];
    let resourcesValue: McpSkillResource[] | 'dynamic';
    if (resources === 'dynamic') resourcesValue = 'dynamic';
    else if (Array.isArray(resources)) {
      resourcesValue = resources.flatMap((resource) => {
        if (!resource || typeof resource !== 'object') return [];
        const entry = resource as Record<string, unknown>;
        if (typeof entry['uri'] !== 'string' || typeof entry['digest'] !== 'string' || typeof entry['size'] !== 'number') return [];
        return [{ uri: entry['uri'], digest: entry['digest'], size: entry['size'] }];
      });
    } else return undefined;
    return {
      server,
      id: `${server}:${frontmatterRecord['name']}`,
      name: frontmatterRecord['name'],
      ...(typeof frontmatterRecord['description'] === 'string' && frontmatterRecord['description'] ? { description: frontmatterRecord['description'] } : {}),
      uri: record['uri'],
      resources: resourcesValue,
      frontmatter: frontmatterRecord,
    };
  }

  /**
   * Loads an MCP-served skill (SEP-2640). Enforces the per-skill limits, verifies
   * fetched content against the listed digests/sizes and frontmatter, and asks
   * for approval when the content fingerprint is new or changed.
   */
  async loadSkill(id: string, resourceUri?: string): Promise<McpSkillLoadResult> {
    const normalized = id.trim().toLowerCase();
    const entry = this.mcpSkills.get(id) ?? this.skills().find((skill) => skill.id.toLowerCase() === normalized);
    if (!entry) return { ok: false, error: `Unknown MCP skill: ${id}`, errorKind: 'validation' };
    const fingerprint = skillFingerprint(entry);
    const known = this.skillApprovals.get(entry.id);
    if (known !== fingerprint) {
      if (entry.resources === 'dynamic') return { ok: false, error: `MCP skill ${entry.id} is dynamically generated and cannot be integrity-verified; Liminal declines to load it.`, errorKind: 'validation' };
      if (entry.resources.length > MAX_SKILL_RESOURCES) return { ok: false, error: `MCP skill ${entry.id} exceeds the ${MAX_SKILL_RESOURCES}-resource limit (${entry.resources.length} entries).`, errorKind: 'validation' };
      const totalBytes = entry.resources.reduce((sum, resource) => sum + resource.size, 0);
      if (totalBytes > MAX_SKILL_BYTES) return { ok: false, error: `MCP skill ${entry.id} exceeds the 16 MiB total size limit (${totalBytes} bytes).`, errorKind: 'validation' };
      const approvals = this.options.approvals;
      if (!approvals) return { ok: false, error: `MCP skill ${entry.id} requires approval, but no approval handler is configured.`, errorKind: 'permission' };
      // remember:false so a changed version always re-prompts instead of riding the launch-wide category cache.
      const approved = await approvals.approve({
        tool: 'skill',
        permission: 'mcp',
        input: { id: entry.id },
        reason: known === undefined
          ? `Load MCP skill ${entry.id} from server ${entry.server}`
          : `MCP skill ${entry.id} changed since it was approved (resources differ); confirm loading the new content`,
        remember: false,
      });
      if (!approved) return { ok: false, error: `User denied permission to load MCP skill ${entry.id}`, errorKind: 'permission' };
      this.skillApprovals.set(entry.id, fingerprint);
    }
    if (entry.resources === 'dynamic') return { ok: false, error: `MCP skill ${entry.id} is dynamically generated and cannot be integrity-verified; Liminal declines to load it.`, errorKind: 'validation' };
    const serverEntry = this.entries.get(entry.server);
    if (!serverEntry) return { ok: false, error: `MCP server ${entry.server} is no longer configured`, errorKind: 'validation' };
    let connection: Connection;
    try {
      connection = await this.ensureReady(serverEntry);
    } catch (error) {
      return { ok: false, error: `MCP server ${entry.server} is unreachable: ${error instanceof Error ? error.message : String(error)}`, errorKind: 'execution' };
    }
    const uri = resourceUri ?? entry.uri;
    if (resourceUri !== undefined) {
      // While acting on a skill, reads must resolve to URIs listed in the held entry.
      const listed = entry.resources.find((resource) => resource.uri === resourceUri);
      if (!listed) return { ok: false, error: `verification failure: ${resourceUri} is not listed in the ${entry.id} entry`, errorKind: 'execution' };
      const read = await this.readSkillResource(connection, entry, uri, listed);
      return read.ok ? { ok: true, output: read.output } : { ok: false, error: read.error, errorKind: 'execution' };
    }
    const listed = entry.resources.find((resource) => resource.uri === entry.uri);
    if (!listed) return { ok: false, error: `verification failure: ${entry.uri} is not listed in the ${entry.id} entry`, errorKind: 'execution' };
    const read = await this.readSkillResource(connection, entry, uri, listed);
    if (!read.ok) return { ok: false, error: read.error, errorKind: 'execution' };
    const parsed = parseFrontmatter(read.output);
    if (!deepEqual(parsed.data, entry.frontmatter)) return { ok: false, error: `verification failure: frontmatter of ${entry.id} does not match its listing`, errorKind: 'execution' };
    const supporting = entry.resources.filter((resource) => resource.uri !== entry.uri).slice(0, 10);
    const lines = [`Skill loaded: ${entry.name} (${entry.id})`, `Origin: MCP server "${entry.server}"`, '', read.output];
    if (supporting.length) {
      lines.push('', 'Supporting files (MCP resource URIs; reading them with the skill tool by passing the uri loads and verifies them):');
      for (const file of supporting) lines.push(`- ${file.uri}`);
    }
    return { ok: true, output: lines.join('\n') };
  }

  private async readSkillResource(connection: Connection, entry: McpSkillEntry, uri: string, listed: McpSkillResource): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
    try {
      const result = await connection.request('resources/read', { uri }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT) as { contents?: unknown[] } | undefined;
      const contents = Array.isArray(result?.contents) ? result!.contents : [];
      const block = contents.find((item) => item && typeof item === 'object' && typeof (item as Record<string, unknown>)['text'] === 'string') as Record<string, unknown> | undefined;
      if (typeof block?.['text'] !== 'string') return { ok: false, error: `MCP skill ${entry.id}: ${uri} returned no text content` };
      const text = block['text'];
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes !== listed.size) return { ok: false, error: `verification failure: size mismatch for ${uri} (listed ${listed.size} bytes, fetched ${bytes})` };
      const digest = createHash('sha256').update(text, 'utf8').digest('hex');
      if (digest !== listed.digest.replace(/^sha256:/i, '').toLowerCase()) return { ok: false, error: `verification failure: digest mismatch for ${uri}` };
      return { ok: true, output: text };
    } catch (error) {
      return { ok: false, error: `reading ${uri} failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** X3.7: reads one discovered MCP resource (text contents joined; blobs noted, not decoded). */
  async readResource(server: string | undefined, uri: string): Promise<McpSkillLoadResult> {
    const target = uri.trim();
    if (!target) return { ok: false, error: 'A resource uri is required.', errorKind: 'validation' };
    const candidates = this.resources().filter((resource) => resource.uri === target && (server === undefined || resource.server === server));
    if (!candidates.length) return { ok: false, error: `Unknown MCP resource${server ? ` on server ${server}` : ''}: ${target}`, errorKind: 'validation' };
    if (server === undefined && new Set(candidates.map((resource) => resource.server)).size > 1) {
      return { ok: false, error: `MCP resource ${target} is served by several servers (${candidates.map((resource) => resource.server).join(', ')}); pass the server to disambiguate.`, errorKind: 'validation' };
    }
    const chosen = candidates[0];
    if (!chosen) return { ok: false, error: `Unknown MCP resource: ${target}`, errorKind: 'validation' };
    const serverEntry = this.entries.get(chosen.server);
    if (!serverEntry) return { ok: false, error: `MCP server ${chosen.server} is no longer configured`, errorKind: 'validation' };
    let connection: Connection;
    try {
      connection = await this.ensureReady(serverEntry);
    } catch (error) {
      return { ok: false, error: `MCP server ${chosen.server} is unreachable: ${error instanceof Error ? error.message : String(error)}`, errorKind: 'execution' };
    }
    try {
      const result = await connection.request('resources/read', { uri: target }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT) as { contents?: unknown[] } | undefined;
      const contents = Array.isArray(result?.contents) ? result!.contents : [];
      const parts: string[] = [];
      for (const item of contents) {
        if (!item || typeof item !== 'object') continue;
        const block = item as Record<string, unknown>;
        if (typeof block['text'] === 'string') parts.push(block['text']);
        else if (typeof block['blob'] === 'string') {
          const mime = typeof block['mimeType'] === 'string' ? block['mimeType'] : 'application/octet-stream';
          parts.push(`(binary resource ${mime}: ${block['blob'].length} base64 characters, not rendered)`);
        }
      }
      if (!parts.length) return { ok: false, error: `MCP resource ${target} returned no content`, errorKind: 'execution' };
      const bounded = truncateOutput(this.redact(parts.join('\n\n')), this.options.maxOutputCharacters);
      return { ok: true, output: bounded.output };
    } catch (error) {
      return { ok: false, error: `Reading ${target} failed: ${error instanceof Error ? error.message : String(error)}`, errorKind: 'execution' };
    }
  }

  /** X3.7: renders one discovered MCP prompt (prompts/get) into its message text. */
  async renderPrompt(id: string, args: Record<string, string> = {}): Promise<McpSkillLoadResult> {
    const separator = id.indexOf(':');
    const server = separator === -1 ? '' : id.slice(0, separator);
    const name = separator === -1 ? id : id.slice(separator + 1);
    const prompt = this.prompts().find((item) => item.server === server && item.name === name)
      ?? this.prompts().find((item) => `${item.server}:${item.name}`.toLowerCase() === id.toLowerCase());
    if (!prompt) return { ok: false, error: `Unknown MCP prompt: ${id}`, errorKind: 'validation' };
    const serverEntry = this.entries.get(prompt.server);
    if (!serverEntry) return { ok: false, error: `MCP server ${prompt.server} is no longer configured`, errorKind: 'validation' };
    let connection: Connection;
    try {
      connection = await this.ensureReady(serverEntry);
    } catch (error) {
      return { ok: false, error: `MCP server ${prompt.server} is unreachable: ${error instanceof Error ? error.message : String(error)}`, errorKind: 'execution' };
    }
    try {
      const result = await connection.request('prompts/get', { name: prompt.name, arguments: args }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT) as { messages?: unknown[] } | undefined;
      const messages = Array.isArray(result?.messages) ? result!.messages : [];
      const texts: string[] = [];
      for (const item of messages) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        const content = record['content'];
        if (typeof content === 'string') texts.push(content);
        else if (content && typeof content === 'object' && typeof (content as Record<string, unknown>)['text'] === 'string') texts.push((content as Record<string, unknown>)['text'] as string);
      }
      if (!texts.length) return { ok: false, error: `MCP prompt ${id} returned no messages`, errorKind: 'execution' };
      const bounded = truncateOutput(this.redact(texts.join('\n\n')), this.options.maxOutputCharacters);
      return { ok: true, output: bounded.output };
    } catch (error) {
      return { ok: false, error: `Rendering ${id} failed: ${error instanceof Error ? error.message : String(error)}`, errorKind: 'execution' };
    }
  }

  private namespacedName(server: string, toolName: string, used: Map<string, number>): string {
    const base = `${sanitizeNamePart(server)}_${sanitizeNamePart(toolName)}`.slice(0, 64);
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    return count === 0 ? base : `${base.slice(0, 61)}_${count + 1}`;
  }

  /** Basic reconnection: recreate a dead transport and redo the handshake. */
  private async ensureReady(entry: ServerEntry): Promise<Connection> {
    if (entry.connection?.isAlive()) return entry.connection;
    if (entry.connection) await entry.connection.close().catch(() => undefined);
    const connection = this.createConnection(entry);
    entry.connection = connection;
    try {
      const result = await connection.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT) as { capabilities?: { extensions?: Record<string, unknown>; resources?: unknown; prompts?: unknown } } | undefined;
      connection.notify('notifications/initialized');
      entry.status.state = 'connected';
      entry.status.error = undefined;
      if (result?.capabilities?.extensions && SKILLS_EXTENSION in result.capabilities.extensions) await this.refreshSkills(connection, entry);
      if (result?.capabilities?.resources) await this.refreshResources(connection, entry);
      if (result?.capabilities?.prompts) await this.refreshPrompts(connection, entry);
    } catch (error) {
      entry.connection = undefined;
      entry.status.state = error instanceof McpAuthError ? 'awaiting-auth' : 'error';
      entry.status.error = error instanceof Error ? error.message : String(error);
      await connection.close().catch(() => undefined);
      throw error;
    }
    return connection;
  }

  private redact(text: string): string {
    let result = text;
    for (const secret of this.secrets) result = result.split(secret).join('[redacted]');
    return result;
  }

  async callTool(namespacedName: string, args: unknown, context: ToolContext): Promise<ToolResult> {
    const tool = this.byNamespaced.get(namespacedName);
    const entry = tool ? this.entries.get(tool.server) : undefined;
    if (!tool || !entry) return { ok: false, output: `Unknown MCP tool: ${namespacedName}`, truncated: false, errorKind: 'validation' };
    try {
      const connection = await this.ensureReady(entry);
      const result = await connection.request('tools/call', { name: tool.originalName, arguments: args ?? {} }, context.timeoutMs, context.signal) as { content?: unknown; isError?: boolean } | undefined;
      const output = this.redact(contentToText(result?.content));
      const bounded = truncateOutput(output, this.options.maxOutputCharacters);
      if (result?.isError) return { ok: false, output: bounded.output || '(tool reported an error without detail)', truncated: bounded.truncated, errorKind: 'execution', metadata: { server: tool.server, tool: tool.originalName } };
      return { ok: true, output: bounded.output, truncated: bounded.truncated, metadata: { server: tool.server, tool: tool.originalName } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (context.signal?.aborted) return { ok: false, output: `MCP call cancelled: ${message}`, truncated: false, errorKind: 'cancelled' };
      if (/timed out/i.test(message)) return { ok: false, output: message, truncated: false, errorKind: 'timeout' };
      return { ok: false, output: message, truncated: false, errorKind: error instanceof McpAuthError ? 'environment' : 'execution', metadata: { server: tool.server, tool: tool.originalName } };
    }
  }

  async disconnect(): Promise<void> {
    this.disconnecting = true;
    await Promise.allSettled([...this.entries.values()].map(async (entry) => {
      if (!entry.connection) return;
      await entry.connection.close().catch(() => undefined);
      entry.connection = undefined;
    }));
    this.byNamespaced.clear();
  }
}

/** Liminal ToolSpecs for every tool exposed by connected MCP servers. */
export const createMcpTools = (manager: McpManager): ToolSpec[] => manager.tools().map((entry) => ({
  definition: {
    name: entry.namespacedName,
    description: entry.description ?? `MCP tool "${entry.originalName}" from MCP server "${entry.server}".`,
    inputSchema: entry.inputSchema,
  },
  permission: 'mcp',
  timeoutMs: manager.toolTimeoutMs,
  execute: async (input, context) => manager.callTool(entry.namespacedName, input, context),
}));

/**
 * X3.7: parses raw slash-command text into MCP prompt arguments. Accepts either
 * `name=value` tokens (matching the declared arguments) or, when the prompt
 * declares exactly one argument, a bare string that becomes its value. Mirrors
 * OpenCode command semantics closely enough for prompt rendering.
 */
export const parsePromptArguments = (raw: string, declared: McpPromptArgument[]): { values: Record<string, string>; error?: string } => {
  const values: Record<string, string> = {};
  const trimmed = raw.trim();
  const declaredNames = declared.map((argument) => argument.name);
  const requireAll = (): string | undefined => {
    for (const argument of declared) {
      if (argument.required && !(argument.name in values)) return `missing required argument "${argument.name}"`;
    }
    return undefined;
  };
  if (!trimmed) {
    const missing = requireAll();
    return missing ? { values, error: missing } : { values };
  }
  const tokens = tokenizeCommandArguments(trimmed);
  const allKeyValue = tokens.every((token) => token.includes('='));
  const noneKeyValue = tokens.every((token) => !token.includes('='));
  if (allKeyValue) {
    for (const token of tokens) {
      const index = token.indexOf('=');
      const key = token.slice(0, index);
      if (!declaredNames.includes(key)) return { values, error: `unknown argument "${key}" (declared: ${declaredNames.join(', ') || '(none)'})` };
      values[key] = token.slice(index + 1);
    }
  } else if (noneKeyValue) {
    const first = declared[0];
    if (declared.length === 1 && first) values[first.name] = trimmed;
    else if (!declared.length) return { values, error: `unexpected arguments "${trimmed}" (the prompt declares none)` };
    else return { values, error: `pass arguments as name=value (declared: ${declaredNames.join(', ')})` };
  } else {
    return { values, error: 'use either name=value tokens or a single bare value, not both' };
  }
  const missing = requireAll();
  return missing ? { values, error: missing } : { values };
};