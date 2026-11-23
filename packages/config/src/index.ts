import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ModelMode } from '@liminal/shared';

const permissionSchema = z.enum(['allow', 'ask', 'deny']);

export const configSchema = z.object({
  model: z.object({
    mode: z.enum(['auto', 'local', 'cloud']).default('auto'),
    local: z.object({
      baseUrl: z.url().default('http://localhost:8080/v1'),
      model: z.string().min(1).default('qwen-local'),
      contextSize: z.number().int().positive().default(32_768),
      temperature: z.number().min(0).max(2).default(0.2),
      maxTokens: z.number().int().positive().default(4_096),
      enableThinking: z.boolean().default(true),
      requestTimeoutMs: z.number().int().positive().default(120_000),
    }),
    cloud: z.object({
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
    escalateOnProviderFailure: z.boolean().default(true),
  }),
  permissions: z.object({
    read: permissionSchema.default('allow'),
    fileEdits: permissionSchema.default('ask'),
    shell: permissionSchema.default('ask'),
    git: permissionSchema.default('allow'),
    cloud: permissionSchema.default('ask'),
  }),
  context: z.object({
    maxCharacters: z.number().int().positive().default(80_000),
    maxToolOutputCharacters: z.number().int().positive().default(20_000),
  }),
  sessions: z.object({ directory: z.string().default('.liminal/sessions') }),
  logging: z.object({ level: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('warn') }),
});

export type LiminalConfig = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;

export const defaultConfig = (): LiminalConfig => configSchema.parse({
  model: { local: {}, cloud: {} },
  routing: {},
  permissions: {},
  context: {},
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
