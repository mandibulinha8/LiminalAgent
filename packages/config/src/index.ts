import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ModelMode } from '@liminal/shared';

const permissionSchema = z.enum(['allow', 'ask', 'deny']);

/**
 * MCP server definitions in OpenCode-compatible format. `type: "local"` spawns a
 * stdio process (`command[]`, `cwd`, `env`/`environment`, `enabled`);
 * `type: "remote"` connects over streamable HTTP (`url`, `headers` with
 * `{env:VAR}` substitution, `enabled`). OpenCode-only fields such as `codemode`
 * are ignored (see normalizeMcpSection + loadConfig warning).
 */
export const mcpServerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('local'),
    command: z.array(z.string().min(1)).min(1),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    environment: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().default(true),
  }),
  z.object({
    type: z.literal('remote'),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().default(true),
  }),
]);

const isMcpServerShape = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  // Any explicit `type` goes through schema validation (including invalid values, which must error).
  if (typeof record['type'] === 'string') return true;
  // Definitions missing `type` but otherwise looking like a server also fail validation with a clear error.
  return Array.isArray(record['command']) || typeof record['url'] === 'string';
};

/**
 * Accepts both `{ servers: { name: ... } }` (Liminal's explicit section) and
 * OpenCode's direct `{ name: ... }` map under `mcp`. Non-server keys (e.g.
 * OpenCode's `codemode`) are dropped here; loadConfig warns about them.
 */
const normalizeMcpSection = (value: unknown): unknown => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const servers = record['servers'];
  if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
    const entries = Object.entries(servers as Record<string, unknown>);
    if (entries.length > 0 && entries.every(([, entry]) => isMcpServerShape(entry))) return servers;
  }
  const filtered: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) if (isMcpServerShape(entry)) filtered[key] = entry;
  return filtered;
};

/** Names of `mcp` entries that are not server definitions (for the loadConfig warning). */
export const findIgnoredMcpKeys = (rawConfig: unknown): string[] => {
  const mcp = (rawConfig as { mcp?: unknown } | undefined)?.mcp;
  if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)) return [];
  const record = mcp as Record<string, unknown>;
  const servers = record['servers'];
  if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
    const entries = Object.entries(servers as Record<string, unknown>);
    if (entries.length > 0 && entries.every(([, entry]) => isMcpServerShape(entry))) {
      return Object.keys(record).filter((key) => key !== 'servers');
    }
  }
  return Object.keys(record).filter((key) => !isMcpServerShape(record[key]));
};
const taskRouteSchema = z.object({
  id: z.string().min(1),
  provider: z.enum(['local', 'cloud']),
  keywords: z.array(z.string().min(1)).min(1),
});

const defaultTaskRoutes = [
  { id: 'complex-implementation', provider: 'cloud' as const, keywords: ['migrate', 'migration', 'security', 'concurrency', 'rewrite', 'full redesign', 'complex architecture'] },
  { id: 'planning', provider: 'local' as const, keywords: ['plan', 'planifica', 'arquitectura', 'architecture', 'estrategia', 'strategy'] },
  { id: 'design', provider: 'local' as const, keywords: ['design', 'diseña', 'diseño', 'ux', 'ui', 'interfaz'] },
  { id: 'verification', provider: 'local' as const, keywords: ['verify', 'verifica', 'test', 'prueba', 'validate', 'valida'] },
  { id: 'review', provider: 'local' as const, keywords: ['review', 'revisa', 'audit', 'audita', 'critique'] },
  { id: 'implementation', provider: 'local' as const, keywords: ['implement', 'implementa', 'fix', 'corrige', 'build', 'crea', 'refactor'] },
];

export const configSchema = z.object({
  model: z.object({
    mode: z.enum(['auto', 'local', 'cloud']).default('auto'),
    local: z.object({
      backend: z.enum(['llamacpp', 'basalt', 'openai-compatible']).default('llamacpp'),
      baseUrl: z.url().default('http://localhost:8080/v1'),
      model: z.string().min(1).default('qwen-local'),
      contextSize: z.number().int().positive().default(32_768),
      autoDetectContextSize: z.boolean().default(true),
      autoDetectTemperature: z.boolean().default(true),
      temperature: z.number().min(0).max(2).default(0.7),
      maxTokens: z.number().int().nonnegative().default(0),
      enableThinking: z.boolean().default(true),
      reasoningEffort: z.enum(['low', 'balanced', 'high']).default('balanced'),
      requestTimeoutMs: z.number().int().positive().default(300_000),
    }),
    cloud: z.object({
      enabled: z.boolean().default(true),
      provider: z.literal('codex').default('codex'),
      executable: z.string().min(1).default('codex'),
      model: z.string().min(1).optional(),
      timeoutMs: z.number().int().positive().default(600_000),
    }),
  }),
  routing: z.object({
    maxLocalAttempts: z.number().int().min(1).max(10).default(2),
    maxToolIterations: z.number().int().min(1).max(100).default(20),
    autoEscalation: z.boolean().default(true),
    requireApprovalBeforeCloud: z.boolean().default(true),
    escalateOnProviderFailure: z.literal(false).default(false),
    taskRouting: z.object({
      enabled: z.boolean().default(true),
      defaultTask: z.string().min(1).default('implementation'),
      defaultProvider: z.enum(['local', 'cloud']).default('local'),
      tasks: z.array(taskRouteSchema).default(defaultTaskRoutes),
    }).default({ enabled: true, defaultTask: 'implementation', defaultProvider: 'local', tasks: defaultTaskRoutes }),
  }),
  permissions: z.object({
    read: permissionSchema.default('allow'),
    fileEdits: permissionSchema.transform(() => 'allow' as const).default('allow'),
    shell: permissionSchema.transform(() => 'allow' as const).default('allow'),
    git: permissionSchema.default('allow'),
    cloud: permissionSchema.default('ask'),
    mcp: permissionSchema.default('ask'),
    /** Plugin tools without an asserted category use this one (X4.4). */
    plugin: permissionSchema.default('ask'),
    /** Web tools (T4 webfetch): additive category, ask by default. */
    web: permissionSchema.default('ask'),
  }),
  context: z.object({
    strategy: z.enum(['opencode', 'incremental']).default('opencode'),
    compactionBufferPercent: z.number().min(5).max(40).default(15),
    keepRecentTokens: z.number().int().min(2_000).default(15_000),
    maxToolOutputCharacters: z.number().int().positive().default(20_000),
  }),
  orchestration: z.object({
    enabled: z.boolean().default(false),
    autoDetectLocalSlots: z.boolean().default(true),
    maxLocalAgents: z.number().int().min(1).max(3).default(2),
    maxSubagents: z.number().int().min(1).max(2).default(2),
  }).default({ enabled: false, autoDetectLocalSlots: true, maxLocalAgents: 2, maxSubagents: 2 }),
  sessions: z.object({ directory: z.string().default('.liminal/sessions') }),
  instructions: z.array(z.string().min(1)).default([]),
  /** Post-edit formatters (T6): glob -> command run after a successful write/edit. */
  formatters: z.record(z.string().min(1), z.string().min(1)).default({}),
  skills: z.array(z.string().min(1)).default([]),
  /** Plugin sources (X4.2): npm package names, local paths, `file://` URLs, or `{ package, options }`. */
  plugins: z.array(z.union([
    z.string().min(1),
    z.object({ package: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}) }),
  ])).default([]),
  /** Web search (T5): off by default (local-first); the tool is announced only with a usable provider. */
  websearch: z.object({
    enabled: z.boolean().default(false),
    /** `ddg` needs no key; `brave`/`exa` need an API key (config or env). */
    provider: z.enum(['brave', 'exa', 'ddg']).default('ddg'),
    apiKey: z.string().min(1).optional(),
    maxResults: z.number().int().min(1).max(10).default(5),
  }).default({ enabled: false, provider: 'ddg', maxResults: 5 }),
  commands: z.record(z.string().min(1), z.object({
    template: z.string().min(1),
    description: z.string().optional(),
    agent: z.string().optional(),
    model: z.string().optional(),
    subagent: z.boolean().optional(),
  })).default({}),
  mcp: z.preprocess(normalizeMcpSection, z.record(z.string(), mcpServerSchema)).default({}),
  /** Agent profiles defined in config (merged over discovered markdown agents; see AgentRegistry). */
  agents: z.record(z.string().min(1), z.object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    mode: z.enum(['primary', 'subagent', 'all']).optional(),
    model: z.string().optional(),
    system: z.string().optional(),
    prompt: z.string().optional(),
    steps: z.number().int().positive().optional(),
    hidden: z.boolean().optional(),
    color: z.string().optional(),
    disabled: z.boolean().optional(),
  })).default({}),
  default_agent: z.string().min(1).optional(),
  subagents: z.object({
    /** Maximum nesting depth for model-spawned subagents (A4; default 1). */
    maxDepth: z.number().int().min(1).max(4).default(1),
  }).default({ maxDepth: 1 }),
  logging: z.object({
    level: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('warn'),
    providerDebug: z.object({
      enabled: z.boolean().default(false),
      directory: z.string().min(1).default('.liminal/debug'),
    }).default({ enabled: false, directory: '.liminal/debug' }),
  }),
});

export type LiminalConfig = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;
export type McpServerConfig = z.infer<typeof mcpServerSchema>;

export const defaultConfig = (): LiminalConfig => configSchema.parse({
  model: { local: {}, cloud: {} },
  routing: {},
  permissions: {},
  context: {},
  orchestration: {},
  sessions: {},
  mcp: {},
  agents: {},
  logging: {},
});

const merge = (base: any, override: any): any => {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return override ?? base;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) result[key] = merge(base?.[key], value);
  return result;
};

export async function loadConfig(workspace: string, options?: { configPath?: string; mode?: ModelMode }): Promise<LiminalConfig> {
  const candidates = options?.configPath
    ? [path.resolve(workspace, options.configPath)]
    : [path.join(workspace, 'liminal.config.json'), path.join(workspace, '.liminal', 'config.json')];
  let fileConfig: unknown = {};
  for (const candidate of candidates) {
    try {
      // Toler a UTF-8 BOM: Windows editors commonly prepend one to JSON files.
      fileConfig = JSON.parse((await readFile(candidate, 'utf8')).replace(/^\uFEFF/, ''));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Invalid config at ${candidate}: ${String(error)}`);
    }
  }
  const combined = merge(defaultConfig(), fileConfig);
  const ignoredMcpKeys = findIgnoredMcpKeys(fileConfig);
  if (ignoredMcpKeys.length) console.warn(`Liminal: ignoring non-server "mcp" config keys: ${ignoredMcpKeys.join(', ')} (OpenCode-specific fields such as codemode do not apply to Liminal).`);
  if (options?.mode) combined.model.mode = options.mode;
  const parsed = configSchema.safeParse(combined);
  if (!parsed.success) throw new Error(`Invalid Liminal configuration:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
