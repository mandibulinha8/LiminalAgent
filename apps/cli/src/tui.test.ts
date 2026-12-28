import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ReadStream, WriteStream } from 'node:tty';
import { emptyUsageLedger } from '@liminal/shared';
import type { QuestionSpec } from '@liminal/shared';
import { boundOperational, NativeTui, renderFrame, shouldUseTui, timelineLineCount, type FrameState } from './tui.js';

const base = (): FrameState => ({ mode: 'auto', provider: 'local', workspace: '/work/liminal', session: '123456789', timeline: [], input: '', inputLabel: '›', scrollOffset: 0, running: false, thinking: undefined });

describe('native TUI frame', () => {
  it('renders status, timeline, telemetry, and input without relying on color', () => {
    const usage = emptyUsageLedger(); usage.localRequests = 2; usage.localTokens.totalTokens = 120;
    const frame = renderFrame({ ...base(), usage, context: { characters: 500, maximum: 1000, messages: 3 }, timeline: [{ tag: 'tool', text: 'read_file package.json', tone: 'warning' }], input: 'fix tests' }, 100, 20, false);
    expect(frame).toContain('LIMINAL  AUTO  LOCAL');
    expect(frame).toContain('[tool] read_file package.json');
    expect(frame).toContain('L2/C0');
    expect(frame).toContain('50% ctx');
    expect(frame).toContain('fix tests');
    expect(frame).not.toContain('\x1b[');
  });

  it('drops secondary header detail on narrow terminals and remains bounded by rows', () => {
    const frame = renderFrame({ ...base(), timeline: Array.from({ length: 30 }, (_, index) => ({ tag: 'event', text: `line ${index}`, tone: 'plain' as const })) }, 40, 10, false);
    expect(frame).not.toContain('liminal ');
    expect(frame.split('\n')).toHaveLength(10);
    expect(frame).toContain('line 29');
  });

  it('never renders beyond tiny terminal dimensions', () => {
    for (const [columns, rows] of [[12, 1], [12, 2], [20, 3], [24, 6]] as const) {
      const frame = renderFrame({ ...base(), timeline: [{ tag: 'event', text: 'a long operational event that must wrap', tone: 'plain' }] }, columns, rows, false);
      const lines = frame.split('\n');
      expect(lines).toHaveLength(rows);
      expect(lines.every((line) => line.length <= columns)).toBe(true);
    }
  });

  it('bounds a long workspace name and preserves essential narrow help', () => {
    const frame = renderFrame({ ...base(), workspace: `/work/${'very-long-workspace-name-'.repeat(10)}` }, 72, 8, false);
    expect(frame.split('\n').every((line) => line.length <= 72)).toBe(true);
    const narrow = renderFrame(base(), 20, 6, false);
    expect(narrow).toContain('^C cancel');
    expect(narrow).toContain('/help');
    for (const width of [12, 13, 14]) {
      const tiny = renderFrame(base(), width, 5, false);
      expect(tiny).toContain('^C'); expect(tiny).toContain('/help');
    }
  });

  it('uses semantic telemetry boundaries and the committed input tone', () => {
    const frame = renderFrame({ ...base(), input: 'hello' }, 80, 10, true);
    expect(frame.replaceAll('not reported', '')).not.toContain('not rep');
    expect(frame).toContain('\x1b[97m');
  });

  it('bounds operational output and chooses the fallback deterministically', () => {
    expect(boundOperational('x'.repeat(300), 100)).toContain('[truncated');
    expect(shouldUseTui(true, true, true)).toBe(true);
    expect(shouldUseTui(true, false, true)).toBe(false);
    expect(shouldUseTui(false, true, true)).toBe(false);
  });

  it('counts wrapped timeline lines rather than event items', () => {
    const state = { ...base(), timeline: [{ tag: 'tool', text: 'x'.repeat(80), tone: 'plain' as const }] };
    expect(timelineLineCount(state, 30)).toBeGreaterThan(1);
  });

  it('shows reasoning ephemerally and removes it when final text begins', () => {
    class FakeInput extends EventEmitter { isTTY = true; setRawMode() {} resume() {} }
    class FakeOutput extends EventEmitter { isTTY = true; columns = 60; rows = 10; write() { return true; } }
    const tui = new NativeTui(new FakeInput() as unknown as ReadStream, new FakeOutput() as unknown as WriteStream, '/work', 'local');
    tui.onEvent({ type: 'reasoning-delta', provider: 'local', delta: 'Inspecting the repository…' });
    expect(tui.snapshot().thinking).toBe('Inspecting the repository…');
    expect(renderFrame(tui.snapshot(), 60, 10, false)).toContain('[thinking] Inspecting');
    tui.onEvent({ type: 'text-delta', provider: 'local', delta: 'Final answer' });
    expect(tui.snapshot().thinking).toBeUndefined();
    tui.onEvent({ type: 'reasoning-delta', provider: 'local', delta: 'late reasoning' });
    expect(tui.snapshot().thinking).toBeUndefined();
    const frame = renderFrame(tui.snapshot(), 60, 10, false);
    expect(frame).not.toContain('[thinking]'); expect(frame).toContain('[assistant] Final answer');
  });

  it('clears reasoning on errors, cancellation cleanup, new runs, and clamps scroll', () => {
    class FakeInput extends EventEmitter { isTTY = true; setRawMode() {} resume() {} }
    class FakeOutput extends EventEmitter { isTTY = true; columns = 30; rows = 8; write() { return true; } }
    const input = new FakeInput();
    const tui = new NativeTui(input as unknown as ReadStream, new FakeOutput() as unknown as WriteStream, '/work', 'local');
    tui.start();
    tui.onEvent({ type: 'reasoning-delta', provider: 'local', delta: 'x'.repeat(500) });
    input.emit('keypress', '', { name: 'pageup' });
    expect(tui.snapshot().scrollOffset).toBeGreaterThan(0);
    tui.onEvent({ type: 'text-delta', provider: 'local', delta: 'done' });
    expect(tui.snapshot().thinking).toBeUndefined(); expect(tui.snapshot().scrollOffset).toBe(0);

    tui.onEvent({ type: 'context-status', characters: 10, maximum: 100, messages: 1, originalMessages: 1, compacted: false });
    tui.onEvent({ type: 'reasoning-delta', provider: 'local', delta: 'retry thought' });
    tui.onEvent({ type: 'error', message: 'cancelled', recoverable: false });
    expect(tui.snapshot().thinking).toBeUndefined();

    tui.onEvent({ type: 'run-started', sessionId: 'next', mode: 'local' });
    tui.onEvent({ type: 'reasoning-delta', provider: 'local', delta: 'next thought' });
    expect(tui.snapshot().thinking).toBe('next thought');
    tui.setAbortController(undefined);
    expect(tui.snapshot().thinking).toBeUndefined();
    tui.stop();
  });

  it('supports scrolling during a run, cancellation, approval checkpoints, and cursor placement', async () => {
    class FakeInput extends EventEmitter { isTTY = true; setRawMode() {} resume() {} }
    class FakeOutput extends EventEmitter { isTTY = true; columns = 40; rows = 10; writes: string[] = []; write(value: string) { this.writes.push(value); return true; } }
    const input = new FakeInput(); const output = new FakeOutput();
    const tui = new NativeTui(input as unknown as ReadStream, output as unknown as WriteStream, '/work', 'auto');
    tui.start();
    for (let index = 0; index < 20; index++) tui.add('event', `event ${index} ${'x'.repeat(30)}`);
    const controller = new AbortController(); tui.setAbortController(controller);
    input.emit('keypress', '', { name: 'pageup' });
    const scrolled = tui.snapshot().scrollOffset;
    expect(scrolled).toBeGreaterThan(0);
    tui.onEvent({ type: 'text-delta', provider: 'local', delta: 'streaming continues' });
    tui.onEvent({ type: 'text-delta', provider: 'local', delta: ' without snapping' });
    expect(tui.snapshot().scrollOffset).toBe(scrolled);
    input.emit('keypress', '', { name: 'c', ctrl: true });
    expect(controller.signal.aborted).toBe(true);

    tui.setAbortController(undefined);
    const approval = tui.approve({ tool: 'write_file', permission: 'write', input: {}, reason: 'update source' });
    input.emit('keypress', 'y', { name: 'y' }); input.emit('keypress', '\r', { name: 'return' });
    await expect(approval).resolves.toBe(true);
    expect(tui.snapshot().timeline.at(-1)?.tag).toBe('approved');
    const denied = tui.approve({ tool: 'run_command', permission: 'shell', input: {}, reason: 'run checks' });
    input.emit('keypress', 'n', { name: 'n' }); input.emit('keypress', '\r', { name: 'return' });
    await expect(denied).resolves.toBe(false);
    expect(tui.snapshot().timeline.at(-1)?.tag).toBe('denied');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(output.writes.at(-1)?.endsWith('\x1b[9;4H')).toBe(true);

    const longInput = tui.readInput();
    for (const character of 'x'.repeat(80)) input.emit('keypress', character, { name: character });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(output.writes.at(-1)?.endsWith('\x1b[9;40H')).toBe(true);
    input.emit('keypress', '\r', { name: 'return' }); await longInput;

    const capped = tui.approve({ tool: 'an-extremely-long-approval-tool-name-that-must-cap', permission: 'write', input: {}, reason: 'test label cap' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(output.writes.at(-1)?.endsWith('\x1b[9;23H')).toBe(true);
    input.emit('keypress', 'n', { name: 'n' }); input.emit('keypress', '\r', { name: 'return' }); await capped;
    const writes = output.writes.length; output.columns = 24; output.rows = 5; output.emit('resize');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(output.writes.length).toBeGreaterThan(writes);
    expect(output.writes.at(-1)).toContain('\x1b[4;');
    tui.stop();
  });

  it('records automatic and cancelled approvals and honors NO_COLOR', async () => {
    class FakeInput extends EventEmitter { isTTY = true; setRawMode() {} resume() {} }
    class FakeOutput extends EventEmitter { isTTY = true; columns = 60; rows = 8; writes: string[] = []; write(value: string) { this.writes.push(value); return true; } }
    const previous = process.env['NO_COLOR']; process.env['NO_COLOR'] = '1';
    try {
      const input = new FakeInput(); const output = new FakeOutput();
      const auto = new NativeTui(input as unknown as ReadStream, output as unknown as WriteStream, '/work', 'auto', true);
      auto.start();
      await expect(auto.approve({ tool: 'write_file', permission: 'write', input: {}, reason: 'edit' })).resolves.toBe(true);
      expect(auto.snapshot().timeline.at(-1)?.tag).toBe('approved');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(output.writes.at(-1)).not.toContain('\x1b[36m');
      auto.stop();

      const cancelled = new NativeTui(input as unknown as ReadStream, output as unknown as WriteStream, '/work', 'auto');
      cancelled.start(); const controller = new AbortController(); cancelled.setAbortController(controller);
      const pending = cancelled.approve({ tool: 'cloud_handoff', permission: 'cloud', input: {}, reason: 'send context' });
      input.emit('keypress', '', { name: 'c', ctrl: true });
      await expect(pending).resolves.toBe(false);
      expect(cancelled.snapshot().timeline.at(-1)?.tag).toBe('cancelled');
      cancelled.stop();
    } finally {
      if (previous === undefined) delete process.env['NO_COLOR']; else process.env['NO_COLOR'] = previous;
    }
  });

  it('asks structured questions in the timeline and dismisses on empty input', async () => {
    class FakeInput extends EventEmitter { isTTY = true; setRawMode() {} resume() {} }
    class FakeOutput extends EventEmitter { isTTY = true; columns = 60; rows = 10; write() { return true; } }
    const input = new FakeInput();
    const tui = new NativeTui(input as unknown as ReadStream, new FakeOutput() as unknown as WriteStream, '/work', 'auto');
    tui.start();
    const questions: QuestionSpec[] = [{ header: 'Scope', prompt: 'Full or partial?', options: [{ label: 'Full scope' }, { label: 'Partial scope' }] }];

    const answered = tui.ask(questions);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(tui.snapshot().timeline.some((item) => item.tag === 'question' && item.text.includes('Full or partial?'))).toBe(true);
    input.emit('keypress', '2', { name: '2' }); input.emit('keypress', '\r', { name: 'return' });
    await expect(answered).resolves.toEqual([{ header: 'Scope', answer: 'Partial scope' }]);

    const dismissed = tui.ask(questions);
    await new Promise((resolve) => setTimeout(resolve, 25));
    input.emit('keypress', '\r', { name: 'return' });
    await expect(dismissed).resolves.toBeUndefined();
    expect(tui.snapshot().timeline.at(-1)?.tag).toBe('cancelled');
    tui.stop();
  });
});
