import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BackgroundProcessManager, type BackgroundFinishNotification } from './background.js';
import { createDefaultTools, ToolRegistry } from './tools.js';

const waitFor = async (condition: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const levels = { read: 'allow' as const, write: 'allow' as const, shell: 'allow' as const, git: 'allow' as const, cloud: 'ask' as const, mcp: 'allow' as const, plugin: 'allow' as const, web: 'allow' as const };
const approvals = { approve: async () => true };

describe('BackgroundProcessManager', () => {
  it('starts a temporary Node process without blocking and reports completion (T3)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-bg-'));
    const notifications: BackgroundFinishNotification[] = [];
    const manager = new BackgroundProcessManager({ onFinish: (notification) => notifications.push(notification) });
    const started = Date.now();
    const id = manager.start(process.execPath, ['-e', 'setTimeout(() => console.log("bg-done"), 80)'], { cwd: workspace, workspace });
    // start returns immediately: the process is still running.
    expect(Date.now() - started).toBeLessThan(50);
    expect(id).toMatch(/^bg-/);
    expect(manager.list().some((info) => info.id === id && info.status === 'running')).toBe(true);
    await waitFor(() => notifications.length >= 1);
    const notification = notifications[0]!;
    expect(notification.id).toBe(id);
    expect(notification.ok).toBe(true);
    expect(notification.exitCode).toBe(0);
    expect(notification.output).toContain('bg-done');
    // Finished processes leave the running set.
    expect(manager.list().some((info) => info.id === id)).toBe(false);
  });

  it('reports a non-zero exit as failure', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-bg-fail-'));
    const notifications: BackgroundFinishNotification[] = [];
    const manager = new BackgroundProcessManager({ onFinish: (notification) => notifications.push(notification) });
    manager.start(process.execPath, ['-e', 'process.exitCode = 3'], { cwd: workspace, workspace });
    await waitFor(() => notifications.length >= 1);
    expect(notifications[0]!.ok).toBe(false);
    expect(notifications[0]!.exitCode).toBe(3);
  });

  it('cancels a running process explicitly', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-bg-cancel-'));
    const notifications: BackgroundFinishNotification[] = [];
    const manager = new BackgroundProcessManager({ onFinish: (notification) => notifications.push(notification) });
    const id = manager.start(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { cwd: workspace, workspace });
    expect(manager.cancel(id)).toBe(true);
    await waitFor(() => notifications.length >= 1);
    expect(notifications[0]!.ok).toBe(false);
    expect(manager.list().some((info) => info.id === id)).toBe(false);
  });

  it('cancelAll stops every running process', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-bg-cancelall-'));
    const notifications: BackgroundFinishNotification[] = [];
    const manager = new BackgroundProcessManager({ onFinish: (notification) => notifications.push(notification) });
    manager.start(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { cwd: workspace, workspace });
    manager.start(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { cwd: workspace, workspace });
    expect(manager.list()).toHaveLength(2);
    manager.cancelAll();
    await waitFor(() => notifications.length >= 2);
    expect(manager.list()).toHaveLength(0);
  });

  it('spills large output to a file and returns its path', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-bg-file-'));
    const notifications: BackgroundFinishNotification[] = [];
    const manager = new BackgroundProcessManager({ maxInlineCharacters: 50, onFinish: (notification) => notifications.push(notification) });
    manager.start(process.execPath, ['-e', 'console.log("x".repeat(200))'], { cwd: workspace, workspace });
    await waitFor(() => notifications.length >= 1);
    expect(notifications[0]!.ok).toBe(true);
    expect(notifications[0]!.outputFile).toBeTruthy();
    const content = await readFile(notifications[0]!.outputFile!, 'utf8');
    expect(content).toContain('x'.repeat(200));
  });
});

describe('shell tool background mode', () => {
  it('returns immediately with an id and reports completion through the manager (T3)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-bg-tool-'));
    const notifications: BackgroundFinishNotification[] = [];
    const manager = new BackgroundProcessManager({ onFinish: (notification) => notifications.push(notification) });
    const tools = new ToolRegistry(createDefaultTools(20_000, manager), levels, approvals);
    const started = Date.now();
    const result = await tools.execute('shell', { command: 'echo tool-bg-done', background: true }, { workspace });
    expect(Date.now() - started).toBeLessThan(200);
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Started background process');
    expect((result.metadata as { backgroundId: string }).backgroundId).toMatch(/^bg-/);
    await waitFor(() => notifications.length >= 1);
    expect(notifications[0]!.output).toContain('tool-bg-done');
  });

  it('denies destructive background commands and requires a manager for background', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-bg-deny-'));
    const tools = new ToolRegistry(createDefaultTools(), levels, approvals); // no background manager
    const denied = await tools.execute('shell', { command: 'rm -rf /', background: true }, { workspace });
    expect(denied.ok).toBe(false);
    expect(denied.errorKind).toBe('permission');
    const noManager = await tools.execute('shell', { command: 'echo hi', background: true }, { workspace });
    expect(noManager.ok).toBe(false);
    expect(noManager.errorKind).toBe('validation');
  });
});