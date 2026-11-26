import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import type { ApprovalHandler, PermissionKind, PermissionLevel, ToolContext, ToolResult, ToolSpec } from '@liminal/shared';

const pathInput = z.object({ path: z.string().min(1).describe('Path relative to the active workspace. Do not construct or pass absolute temporary paths.') });
const MAX_DEFAULT = 20_000;

function truncate(value: string, limit = MAX_DEFAULT): { output: string; truncated: boolean } {
  if (value.length <= limit) return { output: value, truncated: false };
  const half = Math.floor((limit - 100) / 2);
  return { output: `${value.slice(0, half)}\n...[truncated ${value.length - half * 2} characters]...\n${value.slice(-half)}`, truncated: true };
}

function lexicalWorkspacePath(workspace: string, input: string): string {
  const root = path.resolve(workspace);
  const target = path.resolve(root, input);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error(`Path escapes workspace: ${input}. Retry with a workspace-relative path such as "tests/smoke.mjs"; never reconstruct Liminal's temporary directory.`);
  return target;
}

async function safePath(workspace: string, input: string, allowMissing = false): Promise<string> {
  const root = await realpath(path.resolve(workspace));
  const target = lexicalWorkspacePath(root, input);
  try {
    const resolved = await realpath(target);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error(`Path resolves outside workspace: ${input}`);
    return resolved;
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    let parent = path.dirname(target);
    while (parent !== root) {
      try {
        const resolvedParent = await realpath(parent);
        if (resolvedParent !== root && !resolvedParent.startsWith(`${root}${path.sep}`)) throw new Error(`Parent resolves outside workspace: ${input}`);
        return target;
      } catch (parentError) {
        if ((parentError as NodeJS.ErrnoException).code !== 'ENOENT') throw parentError;
        parent = path.dirname(parent);
      }
    }
    return target;
  }
}

function schema<T extends z.ZodType>(value: T): Record<string, unknown> { return z.toJSONSchema(value) as Record<string, unknown>; }
function success(output: string, limit?: number, metadata?: Record<string, unknown>): ToolResult { const bounded = truncate(output, limit); return { ok: true, ...bounded, ...(metadata ? { metadata } : {}) }; }
function failure(error: unknown, errorKind: ToolResult['errorKind'] = 'execution'): ToolResult { return { ok: false, output: error instanceof Error ? error.message : String(error), truncated: false, ...(errorKind ? { errorKind } : {}) }; }

async function runProcess(command: string, args: string[], context: ToolContext, options?: { shell?: boolean; limit?: number; successCodes?: number[] }): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: context.workspace, shell: options?.shell ?? false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const finish = (result: ToolResult) => { if (!settled) { settled = true; clearTimeout(timer); context.signal?.removeEventListener('abort', abort); resolve(result); } };
    const timer = setTimeout(() => { child.kill(); finish({ ok: false, output: `Command timed out after ${context.timeoutMs}ms`, truncated: false, errorKind: 'timeout' }); }, context.timeoutMs);
    const abort = () => { child.kill(); finish({ ok: false, output: 'Command cancelled', truncated: false, errorKind: 'cancelled' }); };
    context.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('error', (error) => finish(failure(error, (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'environment' : 'execution')));
    child.on('close', (code) => {
      const bounded = truncate([stdout, stderr].filter(Boolean).join('\n'), options?.limit);
      const ok = (options?.successCodes ?? [0]).includes(code ?? -1);
      finish({ ok, output: bounded.output || (code === 1 && options?.successCodes?.includes(1) ? '(no matches)' : `(exit ${code ?? -1}, no output)`), truncated: bounded.truncated, ...(ok ? {} : { errorKind: 'execution' as const }), metadata: { exitCode: code ?? -1 } });
    });
  });
}

const destructivePattern = /(^|[\s;&|])(rm|del|erase|remove-item|ri)\b|(^|[\s;&|])(rmdir|rd)\b|\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--|restore\b)|\b(format|shutdown|mkfs|diskpart|clear-disk|initialize-disk)\b|\b(invoke-expression|iex)\b|\b(curl|wget|invoke-webrequest|iwr)\b[^\r\n|]*\|\s*(?:sh|bash|zsh|powershell|pwsh|iex)\b/i;
export const isDestructiveCommand = (command: string): boolean => destructivePattern.test(command);

export function createDefaultTools(maxOutput = MAX_DEFAULT): ToolSpec[] {
  const wrap = (definition: ToolSpec['definition'], permission: PermissionKind, timeoutMs: number, execute: ToolSpec['execute'], destructive = false): ToolSpec => ({ definition, permission, timeoutMs, execute, ...(destructive ? { destructive } : {}) });
  return [
    wrap({ name: 'read', description: 'Read a UTF-8 text file inside the workspace. Use maxCharacters for large files and read only what is needed.', inputSchema: schema(pathInput.extend({ maxCharacters: z.number().int().positive().optional() })) }, 'read', 10_000, async (input, context) => {
      try { const data = pathInput.extend({ maxCharacters: z.number().int().positive().optional() }).parse(input); return success(await readFile(await safePath(context.workspace, data.path), 'utf8'), data.maxCharacters ?? maxOutput); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'write', description: 'Write a complete UTF-8 file inside the workspace, creating parent directories. The path must be workspace-relative, never an absolute temporary path. Prefer edit when changing a small part of an existing file.', inputSchema: schema(pathInput.extend({ content: z.string() })) }, 'write', 10_000, async (input, context) => {
      try { const data = pathInput.extend({ content: z.string() }).parse(input); const target = await safePath(context.workspace, data.path, true); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, data.content, 'utf8'); return success(`Wrote ${Buffer.byteLength(data.content)} bytes to ${data.path}`); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'edit', description: 'Replace an exact text occurrence in a UTF-8 workspace file. The old text must uniquely identify the intended location unless replaceAll is true.', inputSchema: schema(pathInput.extend({ oldText: z.string().min(1), newText: z.string(), replaceAll: z.boolean().default(false) })) }, 'write', 10_000, async (input, context) => {
      try { const data = pathInput.extend({ oldText: z.string().min(1), newText: z.string(), replaceAll: z.boolean().default(false) }).parse(input); const target = await safePath(context.workspace, data.path); const current = await readFile(target, 'utf8'); const count = current.split(data.oldText).length - 1; if (!count) return failure('oldText was not found', 'validation'); if (!data.replaceAll && count !== 1) return failure(`oldText matched ${count} times; provide a unique match or set replaceAll`, 'validation'); const next = data.replaceAll ? current.split(data.oldText).join(data.newText) : current.replace(data.oldText, data.newText); await writeFile(target, next, 'utf8'); return success(`Updated ${data.path} (${data.replaceAll ? count : 1} replacement${count === 1 ? '' : 's'})`); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'list', description: 'List directory entries inside the workspace. Use recursive only when the full tree is genuinely needed.', inputSchema: schema(pathInput.extend({ recursive: z.boolean().default(false), maxEntries: z.number().int().positive().max(5000).default(500) })) }, 'read', 10_000, async (input, context) => {
      try { const data = pathInput.extend({ recursive: z.boolean().default(false), maxEntries: z.number().int().positive().max(5000).default(500) }).parse(input); const base = await safePath(context.workspace, data.path); const results: string[] = []; const walk = async (dir: string, prefix: string): Promise<void> => { for (const entry of await readdir(dir, { withFileTypes: true })) { if (results.length >= data.maxEntries) return; const label = `${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`; results.push(label); if (data.recursive && entry.isDirectory() && !entry.isSymbolicLink()) await walk(path.join(dir, entry.name), `${prefix}${entry.name}/`); } }; await walk(base, ''); return success(results.join('\n') || '(empty)', maxOutput, { entryCount: results.length, limitReached: results.length >= data.maxEntries }); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'glob', description: 'Find workspace file paths using a ripgrep glob pattern. Use this instead of shell commands for file discovery.', inputSchema: schema(z.object({ pattern: z.string().min(1), path: z.string().default('.') })) }, 'read', 15_000, async (input, context) => {
      try { const data = z.object({ pattern: z.string().min(1), path: z.string().default('.') }).parse(input); await safePath(context.workspace, data.path); return runProcess('rg', ['--files', '-g', data.pattern, '--', data.path], { ...context, timeoutMs: 15_000 }, { limit: maxOutput, successCodes: [0, 1] }); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'grep', description: 'Search text in workspace files using ripgrep. Use this instead of shell commands when locating symbols or text.', inputSchema: schema(z.object({ query: z.string().min(1), path: z.string().default('.'), glob: z.string().optional(), maxResults: z.number().int().positive().max(1000).default(200) })) }, 'read', 15_000, async (input, context) => {
      try { const data = z.object({ query: z.string().min(1), path: z.string().default('.'), glob: z.string().optional(), maxResults: z.number().int().positive().max(1000).default(200) }).parse(input); await safePath(context.workspace, data.path); const args = ['-n', '--no-heading', '--max-count', String(data.maxResults), ...(data.glob ? ['-g', data.glob] : []), '--', data.query, data.path]; return runProcess('rg', args, { ...context, timeoutMs: 15_000 }, { limit: maxOutput, successCodes: [0, 1] }); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'shell', description: 'Run a non-destructive shell command in the workspace for builds, tests, Git, or tasks without a dedicated tool. Destructive command patterns are always denied.', inputSchema: schema(z.object({ command: z.string().min(1), timeoutMs: z.number().int().positive().max(300_000).optional() })) }, 'shell', 60_000, async (input, context) => {
      try { const data = z.object({ command: z.string().min(1), timeoutMs: z.number().int().positive().max(300_000).optional() }).parse(input); if (isDestructiveCommand(data.command)) return failure('Destructive shell command denied by policy', 'permission'); const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'; const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', data.command] : ['-c', data.command]; return runProcess(shell, args, { ...context, timeoutMs: data.timeoutMs ?? context.timeoutMs }, { limit: maxOutput }); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'git_status', description: 'Show concise Git workspace status.', inputSchema: schema(z.object({})) }, 'git', 15_000, async (_input, context) => runProcess('git', ['status', '--short', '--branch'], context, { limit: maxOutput })),
    wrap({ name: 'git_diff', description: 'Show Git diff, optionally staged.', inputSchema: schema(z.object({ staged: z.boolean().default(false) })) }, 'git', 15_000, async (input, context) => { try { const data = z.object({ staged: z.boolean().default(false) }).parse(input); return runProcess('git', ['diff', ...(data.staged ? ['--staged'] : [])], context, { limit: maxOutput }); } catch (error) { return failure(error, 'validation'); } }),
  ];
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolSpec>();
  private readonly aliases: Record<string, string> = { read_file: 'read', write_file: 'write', edit_file: 'edit', list_directory: 'list', search_files: 'glob', search_content: 'grep', run_command: 'shell' };
  constructor(tools: ToolSpec[], private readonly levels: Record<PermissionKind, PermissionLevel>, private readonly approvals: ApprovalHandler) { for (const tool of tools) this.tools.set(tool.definition.name, tool); }
  definitions() { return [...this.tools.values()].map((tool) => tool.definition); }
  async execute(name: string, input: unknown, context: Omit<ToolContext, 'timeoutMs'>, onApproval?: (request: Parameters<ApprovalHandler['approve']>[0]) => void): Promise<ToolResult> {
    const tool = this.tools.get(this.aliases[name] ?? name);
    if (!tool) return failure(`Unknown tool: ${name}`, 'validation');
    const level = this.levels[tool.permission];
    if (level === 'deny') return failure(`${tool.permission} permission is denied`, 'permission');
    if (level === 'ask' && !this.approvals.isApproved?.(tool.permission)) {
      const request = { tool: name, permission: tool.permission, input, reason: `${name} requires ${tool.permission} permission` };
      onApproval?.(request);
      if (!(await this.approvals.approve(request))) return failure('User denied permission', 'permission');
    }
    return tool.execute(input, { ...context, timeoutMs: tool.timeoutMs });
  }
}
