import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ModelMode } from '@liminal/shared';

const permissionSchema = z.enum(['allow', 'ask', 'deny']);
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
  }),
  context: z.object({
    strategy: z.enum(['opencode', 'incremental']).default('opencode'),
    compactionBufferPercent: z.number().min(5).max(40).default(15),
    keepRecentTokens: z.number().int().min(2_000).default(15_000),
    maxToolOutputCharacters: z.number().int().positive().default(20_000),
  }),
  orchestration: z.object({
    enabled: z.boolean().default(true),
    autoDetectLocalSlots: z.boolean().default(true),
    maxLocalAgents: z.number().int().min(1).max(3).default(3),
    maxSubagents: z.number().int().min(1).max(2).default(2),
  }).default({ enabled: true, autoDetectLocalSlots: true, maxLocalAgents: 3, maxSubagents: 2 }),
  sessions: z.object({ directory: z.string().default('.liminal/sessions') }),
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

export const defaultConfig = (): LiminalConfig => configSchema.parse({
  model: { local: {}, cloud: {} },
  routing: {},
  permissions: {},
  context: {},
  orchestration: {},
  sessions: {},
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
      fileConfig = JSON.parse(await readFile(candidate, 'utf8'));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Invalid config at ${candidate}: ${String(error)}`);
    }
  }
  const combined = merge(defaultConfig(), fileConfig);
  if (options?.mode) combined.model.mode = options.mode;
  const parsed = configSchema.safeParse(combined);
  if (!parsed.success) throw new Error(`Invalid Liminal configuration:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
