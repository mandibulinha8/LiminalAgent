import { spawn } from 'node:child_process';

/**
 * Post-edit formatters (T6). After a successful `write`/`edit`, the engine runs
 * the formatter configured for the file's glob (`formatters: { "<glob>": "<command>" }`).
 * A formatter error is only ever a warning — it never fails the run.
 */

export interface FormatterResult {
  /** Whether a formatter matched and was executed. */
  ran: boolean;
  command?: string;
  ok: boolean;
  output?: string;
  error?: string;
}

/**
 * Glob matcher: `**` spans zero or more path segments, `*`/`?` match within a
 * single segment (never crossing `/`). Built segment-by-segment so a leading
 * double-star prefix matches files at the root as well as in nested folders.
 */
const globToRegExp = (pattern: string): RegExp => {
  const segments = pattern.replace(/\\/g, '/').split('/');
  let regex = '^';
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const isLast = index === segments.length - 1;
    if (segment === '**') {
      // `**` matches zero or more whole segments.
      regex += isLast ? '.*' : '(?:[^/]+/)*';
      continue;
    }
    regex += segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    if (!isLast) regex += '/';
  }
  return new RegExp(`${regex}$`);
};

export const globMatches = (pattern: string, relativePath: string): boolean =>
  globToRegExp(pattern.replace(/\\/g, '/')).test(relativePath.replace(/\\/g, '/'));

/** Returns the configured formatter command for a path, or undefined when none match. */
export const matchFormatter = (relativePath: string, formatters: Record<string, string>): { glob: string; command: string } | undefined => {
  const normalized = relativePath.replace(/\\/g, '/');
  for (const [glob, command] of Object.entries(formatters ?? {})) {
    if (command?.trim() && globMatches(glob, normalized)) return { glob, command: command.trim() };
  }
  return undefined;
};

const quoteForShell = (value: string, win32: boolean): string =>
  win32 ? `"${value.replace(/"/g, '\\"')}"` : `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Runs the matched formatter for `relativePath` in the workspace. The command is
 * executed through the platform shell interpreter (so `npx`/`pnpm`/`.cmd` shims
 * resolve) with the file path appended. Resolves with a result object; never throws.
 */
export const formatFile = async (
  workspace: string,
  relativePath: string,
  formatters: Record<string, string>,
  signal?: AbortSignal,
  timeoutMs = 60_000,
): Promise<FormatterResult> => {
  const match = matchFormatter(relativePath, formatters);
  if (!match) return { ran: false, ok: false };
  const win32 = process.platform === 'win32';
  const shell = win32 ? 'powershell.exe' : '/bin/sh';
  const fullCommand = `${match.command} ${quoteForShell(relativePath.replace(/\\/g, '/'), win32)}`;
  const args = win32 ? ['-NoProfile', '-NonInteractive', '-Command', fullCommand] : ['-c', fullCommand];
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, args, { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ran: true, command: match.command, ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: FormatterResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(result);
    };
    const timer = setTimeout(() => { child.kill(); finish({ ran: true, command: match.command, ok: false, error: `formatter timed out after ${timeoutMs}ms` }); }, timeoutMs);
    const abort = (): void => { child.kill(); finish({ ran: true, command: match.command, ok: false, error: 'formatter cancelled' }); };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('error', (error) => finish({ ran: true, command: match.command, ok: false, error: error.message }));
    child.on('close', (code) => {
      const ok = code === 0;
      const output = [stdout, stderr].filter((part) => part.trim()).join('\n').trim();
      finish({ ran: true, command: match.command, ok, ...(output ? { output } : {}), ...(!ok ? { error: `formatter exited with code ${code ?? 'null'}` } : {}) });
    });
  });
};