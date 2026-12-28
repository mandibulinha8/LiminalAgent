import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import type { ApprovalHandler, PermissionKind, PermissionLevel, QuestionHandler, QuestionSpec, ToolContext, ToolDefinition, ToolResult, ToolSpec } from '@liminal/shared';
import type { McpManager } from './mcp.js';
import type { SkillCatalog } from './skills.js';
import type { BackgroundProcessManager } from './background.js';
import { parsePatch, planPatch } from './patch.js';
import { globMatches } from './formatters.js';
import { createWebfetchTool } from './web.js';
import { createWebsearchTool, type WebsearchProvider } from './websearch.js';

const pathInput = z.object({ path: z.string().min(1).describe('Path relative to the active workspace. Do not construct or pass absolute temporary paths.') });
const MAX_DEFAULT = 20_000;

function truncate(value: string, limit = MAX_DEFAULT): { output: string; truncated: boolean } {
  if (value.length <= limit) return { output: value, truncated: false };
  const half = Math.floor((limit - 100) / 2);
  return { output: `${value.slice(0, half)}\n...[truncated ${value.length - half * 2} characters]...\n${value.slice(-half)}`, truncated: true };
}
export { truncate as truncateOutput };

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

/** Ripgrep availability is probed once per process and cached. */
let ripgrepProbe: Promise<boolean> | undefined;
const probeRipgrep = (): Promise<boolean> => {
  ripgrepProbe ??= new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (value: boolean): void => { if (!settled) { settled = true; resolve(value); } };
    const child = spawn('rg', ['--version'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
  return ripgrepProbe;
};

/** Directories skipped by the ripgrep-less fallback (approximates ripgrep's ignore rules). */
const SEARCH_SKIP_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'coverage', 'release', '.liminal', '.next', 'build', 'target']);

/** Bounded workspace walk used when ripgrep is not installed. */
const walkSearchFiles = async (root: string, limit = 5000): Promise<string[]> => {
  const results: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return;
    for (const entry of entries) {
      if (results.length >= limit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!SEARCH_SKIP_DIRECTORIES.has(entry.name)) await walk(full, depth + 1); }
      else if (entry.isFile()) results.push(full);
    }
  };
  await walk(root, 0);
  return results;
};

/** Ripgrep glob semantics: patterns without `/` match the file name at any depth. */
const ripgrepGlobMatches = (pattern: string, relative: string): boolean => {
  if (pattern === '**') return true;
  return pattern.includes('/') ? globMatches(pattern, relative) : globMatches(pattern, relative.split('/').pop() ?? relative);
};

const relativeTo = (workspace: string, file: string): string => path.relative(workspace, file).replace(/\\/g, '/');

/** `rg --files` replacement: workspace-relative paths matching the glob, sorted. */
const globSearchFallback = async (pattern: string, searchRoot: string, workspace: string, limit: number): Promise<ToolResult> => {
  const files = await walkSearchFiles(searchRoot);
  const matches = files.map((file) => relativeTo(workspace, file)).filter((relative) => ripgrepGlobMatches(pattern, relative)).sort();
  const bounded = truncate(matches.join('\n'), limit);
  return { ok: true, output: bounded.output || '(no matches)', truncated: bounded.truncated, metadata: { exitCode: matches.length ? 0 : 1 } };
};

/** `rg -n` replacement: `path:line:text` matches, bounded by maxResults. */
const grepSearchFallback = async (query: string, searchRoot: string, workspace: string, glob: string | undefined, maxResults: number, limit: number): Promise<ToolResult> => {
  let regexp: RegExp | undefined;
  try { regexp = new RegExp(query); } catch { regexp = undefined; }
  const files = await walkSearchFiles(searchRoot);
  const matches: string[] = [];
  for (const file of files) {
    const relative = relativeTo(workspace, file);
    if (glob && !ripgrepGlobMatches(glob, relative)) continue;
    let content: string;
    try { content = await readFile(file, 'utf8'); } catch { continue; }
    const lines = content.split('\n');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? '';
      if (regexp ? regexp.test(line) : line.includes(query)) {
        matches.push(`${relative}:${index + 1}:${line}`);
        if (matches.length >= maxResults) break;
      }
    }
    if (matches.length >= maxResults) break;
  }
  const bounded = truncate(matches.join('\n'), limit);
  return { ok: true, output: bounded.output || '(no matches)', truncated: bounded.truncated, metadata: { exitCode: matches.length ? 0 : 1 } };
};

export function createDefaultTools(maxOutput = MAX_DEFAULT, background?: BackgroundProcessManager, options?: { hasRipgrep?: () => Promise<boolean>; websearch?: WebsearchProvider | undefined }): ToolSpec[] {
  const hasRipgrep = options?.hasRipgrep ?? probeRipgrep;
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
    wrap({ name: 'glob', description: 'Find workspace file paths using a glob pattern (ripgrep when installed, otherwise a built-in walk). Use this instead of shell commands for file discovery.', inputSchema: schema(z.object({ pattern: z.string().min(1), path: z.string().default('.') })) }, 'read', 15_000, async (input, context) => {
      try { const data = z.object({ pattern: z.string().min(1), path: z.string().default('.') }).parse(input); const searchRoot = await safePath(context.workspace, data.path); if (!(await hasRipgrep())) return globSearchFallback(data.pattern, searchRoot, context.workspace, maxOutput); return runProcess('rg', ['--files', '-g', data.pattern, '--', data.path], { ...context, timeoutMs: 15_000 }, { limit: maxOutput, successCodes: [0, 1] }); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'grep', description: 'Search text in workspace files (ripgrep when installed, otherwise a built-in line scan). Use this instead of shell commands when locating symbols or text.', inputSchema: schema(z.object({ query: z.string().min(1), path: z.string().default('.'), glob: z.string().optional(), maxResults: z.number().int().positive().max(1000).default(200) })) }, 'read', 15_000, async (input, context) => {
      try { const data = z.object({ query: z.string().min(1), path: z.string().default('.'), glob: z.string().optional(), maxResults: z.number().int().positive().max(1000).default(200) }).parse(input); const searchRoot = await safePath(context.workspace, data.path); if (!(await hasRipgrep())) return grepSearchFallback(data.query, searchRoot, context.workspace, data.glob, data.maxResults, maxOutput); const args = ['-n', '--no-heading', '--max-count', String(data.maxResults), ...(data.glob ? ['-g', data.glob] : []), '--', data.query, data.path]; return runProcess('rg', args, { ...context, timeoutMs: 15_000 }, { limit: maxOutput, successCodes: [0, 1] }); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'shell', description: 'Run a non-destructive shell command in the workspace for builds, tests, Git, or tasks without a dedicated tool. Destructive command patterns are always denied. For a long-lived command (dev server, watcher) set background: true — it returns an id immediately, keeps running after the call, and reports completion later.', inputSchema: schema(z.object({ command: z.string().min(1), timeoutMs: z.number().int().positive().max(300_000).optional(), background: z.boolean().default(false) })) }, 'shell', 60_000, async (input, context) => {
      try { const data = z.object({ command: z.string().min(1), timeoutMs: z.number().int().positive().max(300_000).optional(), background: z.boolean().default(false) }).parse(input); if (isDestructiveCommand(data.command)) return failure('Destructive shell command denied by policy', 'permission'); const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'; const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', data.command] : ['-c', data.command]; if (data.background) { if (!background) return failure('Background shell is not available in this context', 'validation'); const id = background.start(shell, args, { cwd: context.workspace, workspace: context.workspace, ...(data.timeoutMs ? { timeoutMs: data.timeoutMs } : {}), label: data.command }); return success(`Started background process ${id}: ${data.command}\nIt keeps running after this call returns; you will be notified when it finishes.`, maxOutput, { backgroundId: id }); } return runProcess(shell, args, { ...context, timeoutMs: data.timeoutMs ?? context.timeoutMs }, { limit: maxOutput }); } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
    }),
    wrap({ name: 'git_status', description: 'Show concise Git workspace status.', inputSchema: schema(z.object({})) }, 'git', 15_000, async (_input, context) => runProcess('git', ['status', '--short', '--branch'], context, { limit: maxOutput })),
    wrap({ name: 'git_diff', description: 'Show Git diff, optionally staged.', inputSchema: schema(z.object({ staged: z.boolean().default(false) })) }, 'git', 15_000, async (input, context) => { try { const data = z.object({ staged: z.boolean().default(false) }).parse(input); return runProcess('git', ['diff', ...(data.staged ? ['--staged'] : [])], context, { limit: maxOutput }); } catch (error) { return failure(error, 'validation'); } }),
    createWebfetchTool({ maxOutput }),
    ...(options?.websearch ? [createWebsearchTool(options.websearch, { maxOutput })] : []),
  ];
}

/** The `skill` tool: loads one discovered skill's instructions into the conversation (filesystem catalog and, optionally, MCP-served skills). */
export const createSkillTool = (catalog: SkillCatalog, options?: { manager?: McpManager }): ToolSpec => ({
  definition: {
    name: 'skill',
    description: 'Load the instructions and bundled resource paths of one available skill into the conversation. Use the exact skill id from the advertised skills list; do not guess. For skills served by MCP servers (ids like "server:skill"), pass the optional uri to load one of the skill\'s listed supporting files.',
    inputSchema: schema(z.object({ id: z.string().min(1), uri: z.string().min(1).optional() })),
  },
  permission: 'read',
  timeoutMs: options?.manager ? 60_000 : 10_000,
  execute: async (input, context) => {
    try {
      const data = z.object({ id: z.string().min(1), uri: z.string().min(1).optional() }).parse(input);
      const loaded = await catalog.renderLoad(data.id, context.workspace);
      if (loaded !== undefined) return success(loaded);
      if (options?.manager) {
        const mcp = await options.manager.loadSkill(data.id, data.uri);
        if (mcp.ok) return success(mcp.output);
        if (!(mcp.errorKind === 'validation' && mcp.error.startsWith('Unknown MCP skill'))) return failure(mcp.error, mcp.errorKind);
      }
      const available = [...catalog.list().map((skill) => skill.id), ...(options?.manager?.skills().map((skill) => skill.id) ?? [])];
      return failure(`Unknown skill: ${data.id}. Available skills: ${available.join(', ') || '(none)'}`, 'validation');
    } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
  },
});

/** X3.7: the `mcp_resource` tool lists or reads the MCP resources served by connected servers. */
export const createMcpResourceTool = (manager: McpManager): ToolSpec => ({
  definition: {
    name: 'mcp_resource',
    description: 'List or read MCP resources served by connected MCP servers. Call without a uri to list every discovered resource (server, uri, name, mime type); pass a uri to read its content. Pass the server too when several servers serve the same uri.',
    inputSchema: schema(z.object({
      uri: z.string().min(1).optional().describe('Resource uri to read. Omit to list all discovered resources.'),
      server: z.string().min(1).optional().describe('Server name filter; disambiguates uris served by several servers.'),
    })),
  },
  permission: 'mcp',
  timeoutMs: 60_000,
  execute: async (input): Promise<ToolResult> => {
    try {
      const data = z.object({ uri: z.string().min(1).optional(), server: z.string().min(1).optional() }).parse(input);
      if (data.uri === undefined) {
        const resources = manager.resources();
        if (!resources.length) return success('No MCP resources discovered yet (a server may still be connecting, or no configured server exposes the resources capability).');
        const lines = resources.map((resource) => `- ${resource.server}: ${resource.uri}${resource.name ? ` (${resource.name})` : ''}${resource.mimeType ? ` [${resource.mimeType}]` : ''}${resource.description ? ` — ${resource.description}` : ''}`);
        return success(lines.join('\n'), undefined, { count: resources.length });
      }
      const read = await manager.readResource(data.server, data.uri);
      if (read.ok) return success(read.output);
      return failure(read.error, read.errorKind);
    } catch (error) { return failure(error, error instanceof z.ZodError ? 'validation' : 'execution'); }
  },
});

/**
 * The `patch` tool (T2): applies a multi-file OpenCode-format patch atomically.
 * Every affected path passes through workspace containment and the existing
 * file-edits permission category (`write`). If any hunk or file operation fails,
 * the whole patch is rolled back to its pre-patch state (all-or-nothing).
 */
export const createPatchTool = (maxOutput = MAX_DEFAULT): ToolSpec => ({
  definition: {
    name: 'patch',
    description: 'Apply a multi-file patch in OpenCode format in one atomic operation. Sections start with "*** Add File: <path>", "*** Update File: <path>" (with @@ hunks of context/-removed/+added lines), "*** Delete File: <path>", or "*** Move File: <from> -> <to>". Paths are workspace-relative. The patch is all-or-nothing: if any hunk fails to apply, nothing is changed.',
    inputSchema: schema(z.object({ patchText: z.string().min(1).describe('The complete patch text in OpenCode format.') })),
  },
  permission: 'write',
  timeoutMs: 60_000,
  execute: async (input, context): Promise<ToolResult> => {
    try {
      const data = z.object({ patchText: z.string().min(1) }).parse(input);
      const { operations } = parsePatch(data.patchText);
      // Collect every referenced path and resolve it inside the workspace.
      const relativePaths = new Set<string>();
      for (const operation of operations) {
        if (operation.kind === 'move') { relativePaths.add(operation.from); relativePaths.add(operation.to); }
        else relativePaths.add(operation.path);
      }
      const absolute = new Map<string, string>();
      for (const relative of relativePaths) absolute.set(relative, await safePath(context.workspace, relative, true));
      const exists = async (target: string): Promise<boolean> => { try { await stat(target); return true; } catch { return false; } };
      // Snapshot the pre-patch state of every affected path for rollback.
      const snapshots = new Map<string, string | undefined>();
      for (const target of absolute.values()) {
        snapshots.set(target, (await exists(target)) ? await readFile(target, 'utf8') : undefined);
      }
      const view = {
        read: (relative: string): string | undefined => snapshots.get(absolute.get(relative)!),
        exists: (relative: string): boolean => snapshots.get(absolute.get(relative)!) !== undefined,
      };
      // Validate the whole plan (parse errors, duplicate/missing/existing paths, hunk matches)
      // before touching disk. planPatch throws on the first problem.
      const planned = planPatch(data.patchText, view.read, view.exists);
      const rollback = async (): Promise<void> => {
        for (const [target, original] of snapshots) {
          try {
            if (original === undefined) await unlink(target);
            else { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, original, 'utf8'); }
          } catch { /* best-effort restore */ }
        }
      };
      const summary: string[] = [];
      try {
        for (const change of planned) {
          const operation = change.operation;
          if (operation.kind === 'add') {
            const target = absolute.get(operation.path)!;
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, change.content ?? '', 'utf8');
            summary.push(`Added ${operation.path}`);
          } else if (operation.kind === 'update') {
            const target = absolute.get(operation.path)!;
            await writeFile(target, change.content ?? '', 'utf8');
            summary.push(`Updated ${operation.path} (${operation.hunks.length} hunk${operation.hunks.length === 1 ? '' : 's'})`);
          } else if (operation.kind === 'delete') {
            await unlink(absolute.get(operation.path)!);
            summary.push(`Deleted ${operation.path}`);
          } else {
            await mkdir(path.dirname(absolute.get(operation.to)!), { recursive: true });
            await rename(absolute.get(operation.from)!, absolute.get(operation.to)!);
            summary.push(`Moved ${operation.from} -> ${operation.to}`);
          }
        }
      } catch (error) {
        await rollback();
        return failure(`Patch failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`, 'execution');
      }
      return success(`Patch applied (${planned.length} operation${planned.length === 1 ? '' : 's'}):\n${summary.join('\n')}`, maxOutput);
    } catch (error) {
      return failure(error, error instanceof z.ZodError ? 'validation' : 'execution');
    }
  },
});

/** T1: structured question input. Options are suggestions; free text is always accepted. */
const questionInput = z.object({
  questions: z.array(z.object({
    header: z.string().min(1).max(30).describe('Short label for the question (max 30 characters).'),
    prompt: z.string().min(1).describe('The question to ask the user.'),
    options: z.array(z.object({
      label: z.string().min(1)
        .refine((value) => { const words = value.trim().split(/\s+/); return words.length <= 5 && words[0] !== ''; }, { message: 'Option labels must be 1-5 words' })
        .describe('Option label of 1-5 words.'),
      description: z.string().min(1).optional(),
    })).min(1).optional().describe('Suggested answers. The user can always type a free-text answer instead.'),
    multiple: z.boolean().optional().describe('Allow selecting more than one option.'),
  })).min(1).max(4).describe('One to four questions.'),
});

/** Maps a raw terminal answer to the question's answer: numbers select options, anything else is free text. */
export const parseQuestionAnswer = (raw: string, question: QuestionSpec): string => {
  const text = raw.trim();
  if (!question.options?.length || !text) return text;
  const options = question.options;
  const tokens = question.multiple ? text.split(/[,;\s]+/).filter(Boolean) : [text];
  const indexes = tokens.map((token) => /^\d+$/.test(token) ? Number.parseInt(token, 10) - 1 : Number.NaN);
  if (indexes.every((index) => Number.isInteger(index) && index >= 0 && index < options.length)) {
    return indexes.map((index) => options[index]!.label).join(', ');
  }
  return text;
};

export const createQuestionTool = (handler: QuestionHandler, maxOutput = MAX_DEFAULT): ToolSpec => ({
  definition: {
    name: 'question',
    description: 'Ask the user structured questions (one to four). Each question has a short header (max 30 characters), a prompt, optional 1-5-word options with descriptions, and optional multiple selection; a free-text answer is always accepted. Use it when a genuine decision blocks progress instead of guessing. Dismissing the question cancels it.',
    inputSchema: schema(questionInput),
  },
  interaction: true,
  timeoutMs: 600_000,
  execute: async (input) => {
    try {
      const data = questionInput.parse(input);
      const answers = await handler.ask(data.questions);
      if (answers === undefined) return { ok: false, output: 'User dismissed the question.', truncated: false, errorKind: 'cancelled' };
      const lines = data.questions.map((question, index) => `${question.header}: ${answers[index]?.answer?.trim() || '(no answer)'}`);
      return success(lines.join('\n'), maxOutput);
    } catch (error) {
      return failure(error, error instanceof z.ZodError ? 'validation' : 'execution');
    }
  },
});

export class ToolRegistry {
  private readonly tools = new Map<string, ToolSpec>();
  private readonly pluginToolNames = new Set<string>();
  private readonly aliases: Record<string, string> = { read_file: 'read', write_file: 'write', edit_file: 'edit', list_directory: 'list', search_files: 'glob', search_content: 'grep', run_command: 'shell' };
  constructor(tools: ToolSpec[], private readonly levels: Record<PermissionKind, PermissionLevel>, private readonly approvals: ApprovalHandler) { for (const tool of tools) this.tools.set(tool.definition.name, tool); }
  /** Tool definitions, optionally restricted to an allowlist of canonical names (agent gating). */
  definitions(allowed?: Set<string>): ToolDefinition[] {
    const all = [...this.tools.values()];
    if (!allowed) return all.map((tool) => tool.definition);
    return all.filter((tool) => allowed.has(tool.definition.name)).map((tool) => tool.definition);
  }
  /** Permission category of a tool (alias-aware), for agent-level policy filtering. */
  permissionOf(name: string): PermissionKind | undefined {
    const tool = this.tools.get(this.aliases[name] ?? name);
    return tool?.permission;
  }
  /** Canonical names of every registered tool (for policy filtering). */
  names(): string[] { return [...this.tools.keys()]; }
  /** X4.5: replace the plugin-owned tools after a hot reload (names previously added here are removed). */
  replacePluginTools(pluginTools: ToolSpec[]): void {
    for (const name of this.pluginToolNames) this.tools.delete(name);
    this.pluginToolNames.clear();
    for (const tool of pluginTools) { this.tools.set(tool.definition.name, tool); this.pluginToolNames.add(tool.definition.name); }
  }
  async execute(name: string, input: unknown, context: Omit<ToolContext, 'timeoutMs'>, onApproval?: (request: Parameters<ApprovalHandler['approve']>[0]) => void, allowed?: Set<string>): Promise<ToolResult> {
    const resolved = this.aliases[name] ?? name;
    const tool = this.tools.get(resolved);
    if (!tool) return failure(`Unknown tool: ${name}`, 'validation');
    if (allowed && !allowed.has(resolved)) return failure(`Tool ${name} is not available to the active agent`, 'permission');
    // Interaction tools (question) carry no permission category and always run.
    if (tool.permission !== undefined) {
      const level = this.levels[tool.permission];
      const action = tool.pluginId ? `${tool.definition.name} (plugin:${tool.pluginId})` : tool.definition.name;
      if (level === 'deny') return failure(`${action} permission is denied`, 'permission');
      if (level === 'ask' && !this.approvals.isApproved?.(tool.permission)) {
        const request = { tool: name, permission: tool.permission, input, reason: `${action} requires ${tool.permission} permission` };
        onApproval?.(request);
        if (!(await this.approvals.approve(request))) return failure('User denied permission', 'permission');
      }
    }
    return tool.execute(input, { ...context, timeoutMs: tool.timeoutMs });
  }
}
