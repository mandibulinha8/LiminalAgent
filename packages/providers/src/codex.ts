import { spawn } from 'node:child_process';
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
    '# Relevant files', handoff.relevantFiles.join('\n') || '(none identified)',
    '# Work already completed', handoff.completedWork.join('\n') || '(none)',
    '# Current git diff', handoff.gitDiff || '(no diff)',
    '# Errors', handoff.errors.join('\n') || '(none)',
    '# Verification', handoff.verification.join('\n') || '(not run)',
    '# Unresolved problem', handoff.unresolvedProblem,
    '# Instructions', 'Work in the current workspace. Solve only the unresolved objective, verify your changes, and return a concise result.',
  ].join('\n\n');
};

export class CodexCliProvider implements ModelProvider {
  readonly id = 'codex-cli';
  readonly kind = 'cloud' as const;
  readonly capabilities = { streaming: true, toolCalling: false, usage: true };
  constructor(private readonly options: CodexProviderOptions) {}

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const result = await this.run([...(this.options.prefixArgs ?? []), '--version'], undefined, process.cwd());
      return result.code === 0 ? { ok: true, detail: result.stdout.trim() } : { ok: false, detail: result.stderr.trim() };
    } catch (error) { return { ok: false, detail: String(error) }; }
  }

  async generate(request: GenerationRequest, onEvent?: (event: ProviderEvent) => void): Promise<GenerationResult> {
    const args = [...(this.options.prefixArgs ?? []), 'exec', '--json', '--ephemeral', '--color', 'never', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--cd', request.workspace];
    if (this.options.model) args.push('--model', this.options.model);
    args.push('-');
    const result = await this.run(args, renderHandoff(request.handoff, request.messages), request.workspace, request.signal, (line) => {
      try {
        const event = JSON.parse(line) as any;
        const text = event.item?.type === 'agent_message' ? event.item.text : event.type === 'agent_message' ? event.text : undefined;
        if (typeof text === 'string' && text) onEvent?.({ type: 'text-delta', delta: text });
      } catch { /* stderr and non-JSON lines are captured for diagnostics */ }
    });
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
      const child = spawn(this.options.executable, args, { cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', lineBuffer = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error(`Codex CLI timed out after ${this.options.timeoutMs}ms`)); }, this.options.timeoutMs);
      const abort = () => { child.kill(); reject(new DOMException('Cloud generation cancelled', 'AbortError')); };
      signal?.addEventListener('abort', abort, { once: true });
      child.on('error', (error) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(error); });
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
