import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Tracks background shell processes (T3). A background process returns control
 * to the model immediately; this manager keeps it alive, captures its output,
 * spills large output to a file, reports completion through `onFinish`, and
 * supports explicit cancellation. No timeout is applied unless one is given.
 */

export interface BackgroundProcessInfo {
  id: string;
  command: string;
  startedAt: string;
  status: 'running' | 'exited';
  exitCode?: number;
}

export interface BackgroundFinishNotification {
  id: string;
  command: string;
  exitCode: number | null;
  ok: boolean;
  output: string;
  /** Set when the output exceeded the inline limit and was written to a file. */
  outputFile?: string;
  error?: string;
}

export interface BackgroundProcessManagerOptions {
  /** Maximum characters kept inline before output is spilled to a file (default 20000). */
  maxInlineCharacters?: number;
  /** Called once when a background process exits (or fails to start). */
  onFinish?: (notification: BackgroundFinishNotification) => void;
}

export interface BackgroundStartOptions {
  cwd: string;
  /** Workspace used to resolve the `.liminal/background` output directory. */
  workspace: string;
  /** Optional explicit timeout; background processes have none by default. */
  timeoutMs?: number;
  /** Human-readable command label for notifications. */
  label?: string;
}

interface Entry {
  child: ChildProcess;
  info: BackgroundProcessInfo;
  chunks: string[];
  workspace: string;
  timer?: NodeJS.Timeout;
  settled: boolean;
}

export class BackgroundProcessManager {
  private readonly processes = new Map<string, Entry>();
  private counter = 0;
  constructor(private readonly options: BackgroundProcessManagerOptions = {}) {}

  /** Starts a detached background process and returns its id immediately. */
  start(command: string, args: string[], options: BackgroundStartOptions): string {
    const id = `bg-${(++this.counter).toString()}-${Date.now().toString(36)}`;
    const child = spawn(command, args, { cwd: options.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const entry: Entry = {
      child,
      info: { id, command: options.label ?? command, startedAt: new Date().toISOString(), status: 'running' },
      chunks: [],
      workspace: options.workspace,
      settled: false,
    };
    this.processes.set(id, entry);
    child.stdout?.on('data', (data: Buffer) => entry.chunks.push(data.toString()));
    child.stderr?.on('data', (data: Buffer) => entry.chunks.push(data.toString()));
    child.on('error', (error) => { void this.settle(id, null, error); });
    child.on('close', (code) => { void this.settle(id, code); });
    if (options.timeoutMs && options.timeoutMs > 0) {
      entry.timer = setTimeout(() => { child.kill(); void this.settle(id, null, new Error(`timed out after ${options.timeoutMs}ms`)); }, options.timeoutMs);
      entry.timer.unref?.();
    }
    child.unref?.();
    return id;
  }

  private async settle(id: string, code: number | null, error?: unknown): Promise<void> {
    const entry = this.processes.get(id);
    if (!entry || entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    const output = entry.chunks.join('');
    const detail = error instanceof Error ? error.message : error ? String(error) : undefined;
    let outputFile: string | undefined;
    const limit = this.options.maxInlineCharacters ?? 20_000;
    if (output.length > limit) {
      outputFile = await this.writeOutput(id, output, entry.info.command, entry.workspace);
    }
    entry.info.status = 'exited';
    if (code !== null) entry.info.exitCode = code;
    this.processes.delete(id);
    this.options.onFinish?.({
      id,
      command: entry.info.command,
      exitCode: code,
      ok: code === 0 && !detail,
      output: outputFile === undefined ? output : `${output.slice(0, 2000)}\n...[full output in ${outputFile}]`,
      ...(outputFile ? { outputFile } : {}),
      ...(detail ? { error: detail } : {}),
    });
  }

  private async writeOutput(id: string, output: string, command: string, workspace: string): Promise<string | undefined> {
    try {
      const directory = path.join(workspace, '.liminal', 'background');
      await mkdir(directory, { recursive: true });
      const file = path.join(directory, `${id}.log`);
      await writeFile(file, `# ${command}\n\n${output}`, 'utf8');
      return file;
    } catch {
      return undefined;
    }
  }

  /** Kills a running background process by id. Returns true when it was running. */
  cancel(id: string): boolean {
    const entry = this.processes.get(id);
    if (!entry || entry.settled) return false;
    entry.child.kill();
    return true;
  }

  /** Kills every running background process (used on run cancellation). */
  cancelAll(): void {
    for (const id of [...this.processes.keys()]) this.cancel(id);
  }

  /** Information about currently running background processes. */
  list(): BackgroundProcessInfo[] {
    return [...this.processes.values()].map((entry) => ({ ...entry.info }));
  }
}