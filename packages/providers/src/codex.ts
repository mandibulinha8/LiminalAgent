import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CloudHandoff, GenerationRequest, GenerationResult, ModelProvider, ProviderEvent } from '@liminal/shared';

export interface CodexProviderOptions {
  executable: string;
  model?: string;
  timeoutMs: number;
  /** Arguments placed before Codex arguments; intended for wrappers and adapter tests. */
  prefixArgs?: string[];
}

const renderHandoff = (handoff: CloudHandoff | undefined, messages: GenerationRequest['messages']): string => {
  if (!handoff) return messages.at(-1)?.content ?? '';
  return [
    '# Objective', handoff.objective,
    '# Project', handoff.project,
    '# Compacted shared context', handoff.summary || '(no compacted context yet)',
    '# Recent conversation', handoff.conversation?.join('\n\n') || '(no prior conversation)',
    '# Relevant files', handoff.relevantFiles.join('\n') || '(none identified)',
    '# Work already completed', handoff.completedWork.join('\n') || '(none)',
    '# Current git diff', handoff.gitDiff || '(no diff)',
    '# Errors', handoff.errors.join('\n') || '(none)',
    '# Verification', handoff.verification.join('\n') || '(not run)',
    '# Unresolved problem', handoff.unresolvedProblem,
    '# Instructions', 'Answer the current objective directly. Use the recent conversation only as context. Work in the current workspace when inspection or changes are needed, verify any changes, and return a concise result.',
  ].join('\n\n');
};

const windowsExecutable = (executable: string): string => executable.toLowerCase().endsWith('.exe') ? executable : `${executable}.exe`;

const emitCodexTool = (event: any, onEvent?: (event: ProviderEvent) => void): void => {
  if (event?.type !== 'item.completed' || !event.item) return;
  const item = event.item;
  if (item.type === 'command_execution') {
    const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
    onEvent?.({ type: 'provider-tool', name: 'run_command', input: { command: item.command ?? '' }, output: String(item.aggregated_output ?? item.output ?? ''), ok: item.status !== 'failed' && (exitCode === undefined || exitCode === 0) });
  } else if (item.type === 'file_change') {
    onEvent?.({ type: 'provider-tool', name: 'edit_file', input: item.changes ?? item.files ?? {}, output: String(item.output ?? item.status ?? 'File changes applied'), ok: item.status !== 'failed' });
  } else if (item.type === 'mcp_tool_call') {
    onEvent?.({ type: 'provider-tool', name: String(item.tool ?? item.name ?? 'mcp_tool'), input: item.arguments ?? item.input ?? {}, output: String(item.result ?? item.output ?? item.error ?? ''), ok: item.status !== 'failed' && !item.error });
  } else if (item.type === 'web_search') {
    onEvent?.({ type: 'provider-tool', name: 'web_search', input: { query: item.query ?? '' }, output: String(item.output ?? item.status ?? 'Search completed'), ok: item.status !== 'failed' });
  }
};

/** Resolve editor-bundled Codex on Windows, whose directory is often absent from Electron's PATH. */
export const resolveCodexExecutable = (executable: string, environment: NodeJS.ProcessEnv = process.env): string => {
  if (process.platform !== 'win32' || /[\\/]/.test(executable)) return executable;
  const fileName = windowsExecutable(executable);
  for (const directory of (environment.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory.replace(/^"|"$/g, ''), fileName);
    if (existsSync(candidate)) return candidate;
  }
  if (executable.toLowerCase() !== 'codex') return executable;
  const home = environment.USERPROFILE;
  if (!home) return executable;
  const architecture = process.arch === 'arm64' ? 'windows-arm64' : 'windows-x86_64';
  const extensionRoots = ['.vscode/extensions', '.vscode-insiders/extensions', '.cursor/extensions'];
  for (const relativeRoot of extensionRoots) {
    const root = path.join(home, relativeRoot);
    if (!existsSync(root)) continue;
    const extensions = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('openai.chatgpt-'))
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    for (const extension of extensions) {
      const candidate = path.join(root, extension, 'bin', architecture, 'codex.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
  return executable;
};

export class CodexCliProvider implements ModelProvider {
  readonly id = 'codex-cli';
  readonly kind = 'cloud' as const;
  readonly capabilities = { streaming: true, toolCalling: false, usage: true };
  private readonly executable: string;
  constructor(private readonly options: CodexProviderOptions) {
    this.executable = resolveCodexExecutable(options.executable);
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const result = await this.run([...(this.options.prefixArgs ?? []), '--version'], undefined, process.cwd());
      return result.code === 0 ? { ok: true, detail: result.stdout.trim() } : { ok: false, detail: result.stderr.trim() };
    } catch (error) { return { ok: false, detail: String(error) }; }
  }

  async generate(request: GenerationRequest, onEvent?: (event: ProviderEvent) => void): Promise<GenerationResult> {
    const args = [...(this.options.prefixArgs ?? []), 'exec', '--json', '--ephemeral', '--color', 'never', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--cd', request.workspace];
    if (this.options.model) args.push('--model', this.options.model);
    const attachments = [...new Map(request.messages.flatMap((message) => message.attachments ?? []).map((attachment) => [attachment.id, attachment])).values()];
    let imageDirectory: string | undefined;
    if (attachments.length) {
      imageDirectory = await mkdtemp(path.join(tmpdir(), 'liminal-codex-images-'));
      for (const [index, attachment] of attachments.entries()) {
        const extension = ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' } as const)[attachment.mimeType];
        const prefix = `data:${attachment.mimeType};base64,`;
        const imagePath = path.join(imageDirectory, `${index + 1}${extension}`);
        await writeFile(imagePath, Buffer.from(attachment.dataUrl.slice(prefix.length), 'base64'));
        args.push('--image', imagePath);
      }
    }
    args.push('-');
    let result: { code: number; stdout: string; stderr: string };
    try {
      result = await this.run(args, renderHandoff(request.handoff, request.messages), request.workspace, request.signal, (line) => {
        try {
          const event = JSON.parse(line) as any;
          emitCodexTool(event, onEvent);
          const text = event.item?.type === 'agent_message' ? event.item.text : event.type === 'agent_message' ? event.text : undefined;
          if (typeof text === 'string' && text) onEvent?.({ type: 'progress', message: text });
        } catch { /* stderr and non-JSON lines are captured for diagnostics */ }
      });
    } finally {
      if (imageDirectory) await rm(imageDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
    if (result.code !== 0) throw new Error(`Codex CLI exited with ${result.code}: ${result.stderr.slice(-4000) || result.stdout.slice(-4000)}`);
    let content = '';
    let usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
    for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
      try {
        const event = JSON.parse(line) as any;
        const text = event.item?.type === 'agent_message' ? event.item.text : event.type === 'agent_message' ? event.text : undefined;
        if (typeof text === 'string') content = text;
        const rawUsage = event.usage ?? event.token_usage;
        if (rawUsage) usage = {
          ...(typeof rawUsage.input_tokens === 'number' ? { inputTokens: rawUsage.input_tokens } : {}),
          ...(typeof rawUsage.output_tokens === 'number' ? { outputTokens: rawUsage.output_tokens } : {}),
          ...(typeof rawUsage.total_tokens === 'number' ? { totalTokens: rawUsage.total_tokens } : {}),
        };
      } catch { /* ignore */ }
    }
    if (!content) content = 'Codex completed without a textual final response.';
    if (usage) onEvent?.({ type: 'usage', usage });
    onEvent?.({ type: 'done', finishReason: 'stop' });
    return { content, toolCalls: [], ...(usage ? { usage } : {}), finishReason: 'stop' };
  }

  private run(args: string[], stdin: string | undefined, cwd: string, signal?: AbortSignal, onLine?: (line: string) => void): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, args, { cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', lineBuffer = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error(`Codex CLI timed out after ${this.options.timeoutMs}ms`)); }, this.options.timeoutMs);
      const abort = () => { child.kill(); reject(new DOMException('Cloud generation cancelled', 'AbortError')); };
      signal?.addEventListener('abort', abort, { once: true });
      child.on('error', (error) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        const detail = (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? `Codex executable not found: ${this.options.executable}. Install Codex or set an absolute executable path in Settings.`
          : error.message;
        reject(new Error(detail, { cause: error }));
      });
      child.stdout.on('data', (data: Buffer) => {
        const value = data.toString(); stdout += value; lineBuffer += value;
        const lines = lineBuffer.split(/\r?\n/); lineBuffer = lines.pop() ?? '';
        for (const line of lines) if (line) onLine?.(line);
      });
      child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
      child.on('close', (code) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (lineBuffer) onLine?.(lineBuffer);
        resolve({ code: code ?? -1, stdout, stderr });
      });
      if (stdin !== undefined) child.stdin.end(stdin); else child.stdin.end();
    });
  }
}
