import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { applyHunk, applyUpdate, parsePatch, PatchParseError, planPatch } from './patch.js';
import { createPatchTool } from './tools.js';

const execFileAsync = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true })).stdout;

describe('parsePatch', () => {
  it('parses add, update, delete, and move sections', () => {
    const patch = [
      '*** Add File: new.txt',
      '+hello',
      '+world',
      '',
      '*** Update File: existing.txt',
      '@@',
      ' context',
      '-old line',
      '+new line',
      '',
      '*** Delete File: gone.txt',
      '',
      '*** Move File: a.txt -> b.txt',
    ].join('\n');
    const { operations } = parsePatch(patch);
    expect(operations).toEqual([
      { kind: 'add', path: 'new.txt', content: 'hello\nworld' },
      { kind: 'update', path: 'existing.txt', hunks: [{ lines: [
        { type: 'context', text: 'context' },
        { type: 'remove', text: 'old line' },
        { type: 'add', text: 'new line' },
      ] }] },
      { kind: 'delete', path: 'gone.txt' },
      { kind: 'move', from: 'a.txt', to: 'b.txt' },
    ]);
  });

  it('rejects malformed sections and empty patches', () => {
    expect(() => parsePatch('not a section')).toThrow(PatchParseError);
    expect(() => parsePatch('   ')).toThrow(PatchParseError);
    expect(() => parsePatch('*** Move File: missing-arrow.txt')).toThrow(/<from> -> <to>/);
    expect(() => parsePatch('*** Add File: x.txt\nno-plus-line')).toThrow(/must start with "\+"/);
  });

  it('parses multiple hunks and treats unprefixed lines as context', () => {
    const patch = [
      '*** Update File: f.txt',
      '@@',
      ' first',
      '-remove',
      '+add',
      '@@',
      ' second',
      '+another',
    ].join('\n');
    const { operations } = parsePatch(patch);
    const update = operations[0];
    expect(update?.kind).toBe('update');
    if (update?.kind === 'update') {
      expect(update.hunks).toHaveLength(2);
      expect(update.hunks[0]!.lines.map((line) => line.type)).toEqual(['context', 'remove', 'add']);
      expect(update.hunks[1]!.lines.map((line) => line.type)).toEqual(['context', 'add']);
    }
  });
});

describe('applyUpdate', () => {
  it('replaces the matched span preserving surrounding lines', () => {
    const content = 'line1\nline2\nline3\n';
    const { operations } = parsePatch(['*** Update File: f.txt', '@@', ' line1', '-line2', '+LINE2', ' line3'].join('\n'));
    const update = operations[0];
    if (update?.kind !== 'update') throw new Error('expected update');
    expect(applyUpdate(content, update.hunks)).toBe('line1\nLINE2\nline3\n');
  });

  it('throws when the hunk context cannot be located', () => {
    const { operations } = parsePatch(['*** Update File: f.txt', '@@', ' nonexistent', '+added'].join('\n'));
    const update = operations[0];
    if (update?.kind !== 'update') throw new Error('expected update');
    expect(() => applyUpdate('alpha\nbeta\n', update.hunks)).toThrow(/did not match/);
  });

  it('applyHunk inserts at the matching position', () => {
    const lines = ['a', 'b', 'c'];
    const hunk = { lines: [{ type: 'context' as const, text: 'b' }, { type: 'add' as const, text: 'B' }] };
    expect(applyHunk(lines, hunk)).toEqual(['a', 'b', 'B', 'c']);
  });
});

describe('planPatch', () => {
  const readOf = (files: Record<string, string>) => (p: string): string | undefined => files[p];
  const existsIn = (files: Record<string, string>) => (p: string): boolean => p in files;

  it('plans a valid multi-file patch', () => {
    const patch = ['*** Add File: n.txt', '+x', '', '*** Update File: e.txt', '@@', ' a', '+b', '', '*** Delete File: d.txt'].join('\n');
    const files: Record<string, string> = { 'e.txt': 'a\n', 'd.txt': 'remove me\n' };
    const planned = planPatch(patch, readOf(files), existsIn(files));
    expect(planned.map((change) => change.operation.kind)).toEqual(['add', 'update', 'delete']);
  });

  it('rejects duplicate targets, missing update sources, and existing add targets', () => {
    expect(() => planPatch('*** Add File: x.txt\n+x', () => undefined, () => false)).not.toThrow();
    expect(() => planPatch('*** Update File: missing.txt\n@@\n a', () => undefined, () => false)).toThrow(/does not exist/);
    expect(() => planPatch('*** Add File: exists.txt\n+x', () => undefined, () => true)).toThrow(/already exists/);
    expect(() => planPatch('*** Update File: f.txt\n@@\n a\n+b\n\n*** Delete File: f.txt', () => 'a\n', () => true)).toThrow(/same path/);
  });
});

describe('createPatchTool (atomic application)', () => {
  const setupWorkspace = async (): Promise<string> => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-patch-'));
    await git(workspace, ['init', '-q']);
    await git(workspace, ['config', 'user.name', 'Liminal Test']);
    await git(workspace, ['config', 'user.email', 'liminal@test.invalid']);
    await writeFile(path.join(workspace, 'existing.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
    await writeFile(path.join(workspace, 'gone.txt'), 'remove me\n', 'utf8');
    await writeFile(path.join(workspace, 'second.txt'), 'second file\n', 'utf8');
    await git(workspace, ['add', '-A']);
    await git(workspace, ['commit', '-qm', 'initial']);
    return workspace;
  };

  it('applies a 3-file add/update/delete patch and the result is verifiable with git (T2)', async () => {
    const workspace = await setupWorkspace();
    const tool = createPatchTool();
    const patch = [
      '*** Add File: added.txt',
      '+fresh content',
      '',
      '*** Update File: existing.txt',
      '@@',
      ' alpha',
      '-beta',
      '+BETA',
      ' gamma',
      '',
      '*** Delete File: gone.txt',
    ].join('\n');
    const result = await tool.execute!({ patchText: patch }, { workspace, timeoutMs: 60_000 });
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Added added.txt');
    expect(result.output).toContain('Updated existing.txt');
    expect(result.output).toContain('Deleted gone.txt');
    expect(await readFile(path.join(workspace, 'added.txt'), 'utf8')).toBe('fresh content');
    expect(await readFile(path.join(workspace, 'existing.txt'), 'utf8')).toBe('alpha\nBETA\ngamma\n');
    await expect(readFile(path.join(workspace, 'gone.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    // Verifiable with git: the working tree reflects the three changes.
    const status = await git(workspace, ['status', '--short']);
    expect(status).toContain('added.txt');
    expect(status).toContain('existing.txt');
    expect(status).toContain('gone.txt');
  });

  it('leaves the workspace intact when a hunk fails (validate-before-apply)', async () => {
    const workspace = await setupWorkspace();
    const tool = createPatchTool();
    // The first update matches; the second (on a different file) does not. Because the
    // whole plan is validated in memory before any write, nothing touches disk.
    const patch = [
      '*** Add File: should-not-exist.txt',
      '+oops',
      '',
      '*** Update File: existing.txt',
      '@@',
      ' alpha',
      '-beta',
      '+BETA',
      '',
      '*** Update File: second.txt',
      '@@',
      ' this-context-is-not-in-the-file',
      '+nope',
    ].join('\n');
    const result = await tool.execute!({ patchText: patch }, { workspace, timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('execution');
    // Nothing changed on disk.
    await expect(readFile(path.join(workspace, 'should-not-exist.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(workspace, 'existing.txt'), 'utf8')).toBe('alpha\nbeta\ngamma\n');
    expect(await readFile(path.join(workspace, 'second.txt'), 'utf8')).toBe('second file\n');
    const status = await git(workspace, ['status', '--short']);
    expect(status.trim()).toBe('');
  });

  it('moves a file and rejects escapes from the workspace', async () => {
    const workspace = await setupWorkspace();
    const tool = createPatchTool();
    const moved = await tool.execute!({ patchText: '*** Move File: gone.txt -> renamed.txt' }, { workspace, timeoutMs: 60_000 });
    expect(moved.ok).toBe(true);
    expect(await readFile(path.join(workspace, 'renamed.txt'), 'utf8')).toBe('remove me\n');
    const escape = await tool.execute!({ patchText: '*** Add File: ../escape.txt\n+x' }, { workspace, timeoutMs: 60_000 });
    expect(escape.ok).toBe(false);
    expect(escape.output).toMatch(/escapes workspace|outside workspace/i);
  });

  it('creates parent directories for added and moved files', async () => {
    const workspace = await setupWorkspace();
    const tool = createPatchTool();
    const result = await tool.execute!({ patchText: '*** Add File: nested/deep/file.txt\n+content' }, { workspace, timeoutMs: 60_000 });
    expect(result.ok).toBe(true);
    expect(await readFile(path.join(workspace, 'nested', 'deep', 'file.txt'), 'utf8')).toBe('content');
  });
});