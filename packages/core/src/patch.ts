/**
 * OpenCode-format multi-file patch parser and applier (T2).
 *
 * Format (section per operation, blank lines between sections are ignored):
 *
 *   *** Add File: <relative/path>
 *   +<content line>
 *   +<content line>
 *
 *   *** Update File: <relative/path>
 *   @@
 *    <context line>
 *   -<removed line>
 *   +<added line>
 *
 *   *** Delete File: <relative/path>
 *
 *   *** Move File: <from/path> -> <to/path>
 *
 * Update hunks may repeat the `@@` marker; lines are classified by their first
 * character: a leading space (or no prefix) is context, `-` removes, `+` adds.
 * This module is pure (no filesystem access): the caller supplies file contents
 * and applies the returned plan atomically.
 */

export type HunkLine = { type: 'context' | 'remove' | 'add'; text: string };

export interface PatchHunk {
  lines: HunkLine[];
}

export type PatchOperation =
  | { kind: 'add'; path: string; content: string }
  | { kind: 'update'; path: string; hunks: PatchHunk[] }
  | { kind: 'delete'; path: string }
  | { kind: 'move'; from: string; to: string };

export interface ParsedPatch {
  operations: PatchOperation[];
}

const SECTION = /^\*\*\*\s+(Add File|Update File|Delete File|Move File):\s*(.+?)\s*$/;

export class PatchParseError extends Error {}

/** Splits the patch text into operations. Throws PatchParseError on malformed input. */
export const parsePatch = (text: string): ParsedPatch => {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const operations: PatchOperation[] = [];
  let index = 0;
  while (index < rawLines.length) {
    const line = rawLines[index]!;
    if (!line.trim()) { index++; continue; }
    const match = SECTION.exec(line);
    if (!match) throw new PatchParseError(`Expected a "*** Add File|Update File|Delete File|Move File:" section header, found: ${line.slice(0, 60)}`);
    const action = match[1]!;
    const target = match[2]!.trim();
    index++;
    if (action === 'Add File') {
      const content: string[] = [];
      while (index < rawLines.length && !rawLines[index]!.trim()) index++;
      while (index < rawLines.length && !SECTION.test(rawLines[index]!)) {
        const item = rawLines[index]!;
        if (item.startsWith('+')) content.push(item.slice(1));
        else if (item.startsWith('-')) throw new PatchParseError(`Add File section cannot contain removed lines: ${item.slice(0, 60)}`);
        else if (item.trim()) throw new PatchParseError(`Add File lines must start with "+": ${item.slice(0, 60)}`);
        index++;
      }
      operations.push({ kind: 'add', path: target, content: content.join('\n') });
      continue;
    }
    if (action === 'Update File') {
      const hunks: PatchHunk[] = [];
      let current: HunkLine[] = [];
      const flush = (): void => { if (current.length) { hunks.push({ lines: current }); current = []; } };
      while (index < rawLines.length && !rawLines[index]!.trim()) index++;
      while (index < rawLines.length && !SECTION.test(rawLines[index]!)) {
        const item = rawLines[index]!;
        if (item.startsWith('@@')) { flush(); index++; continue; }
        // Blank lines separate hunks/sections; they are not file content.
        if (!item.trim()) { index++; continue; }
        if (item.startsWith('+')) current.push({ type: 'add', text: item.slice(1) });
        else if (item.startsWith('-')) current.push({ type: 'remove', text: item.slice(1) });
        else current.push({ type: 'context', text: item.startsWith(' ') ? item.slice(1) : item });
        index++;
      }
      flush();
      if (!hunks.length) throw new PatchParseError(`Update File "${target}" has no hunks`);
      operations.push({ kind: 'update', path: target, hunks });
      continue;
    }
    if (action === 'Delete File') {
      operations.push({ kind: 'delete', path: target });
      continue;
    }
    // Move File: "<from> -> <to>"
    const move = /^(.+?)\s*->\s*(.+)$/.exec(target);
    if (!move) throw new PatchParseError(`Move File expects "<from> -> <to>", found: ${target}`);
    operations.push({ kind: 'move', from: move[1]!.trim(), to: move[2]!.trim() });
  }
  if (!operations.length) throw new PatchParseError('The patch is empty');
  return { operations };
};

/** The "old" side of a hunk (context + removed lines) and the "new" side (context + added lines). */
const hunkSides = (hunk: PatchHunk): { oldLines: string[]; newLines: string[] } => ({
  oldLines: hunk.lines.filter((line) => line.type !== 'add').map((line) => line.text),
  newLines: hunk.lines.filter((line) => line.type !== 'remove').map((line) => line.text),
});

const matchesAt = (fileLines: string[], oldLines: string[], start: number): boolean => {
  if (start + oldLines.length > fileLines.length) return false;
  return oldLines.every((line, offset) => fileLines[start + offset] === line);
};

/** Applies one hunk to a copy of the file lines. Throws when the context cannot be located. */
export const applyHunk = (fileLines: string[], hunk: PatchHunk): string[] => {
  const { oldLines, newLines } = hunkSides(hunk);
  for (let start = 0; start + oldLines.length <= fileLines.length; start++) {
    if (matchesAt(fileLines, oldLines, start)) {
      return [...fileLines.slice(0, start), ...newLines, ...fileLines.slice(start + oldLines.length)];
    }
  }
  throw new Error(`hunk did not match (expected context near: ${oldLines.slice(0, 2).map((line) => JSON.stringify(line)).join(', ') || '(empty)'})`);
};

/** Applies all hunks of an update to the file content, in order. */
export const applyUpdate = (content: string, hunks: PatchHunk[]): string => {
  let lines = content.length ? content.replace(/\r\n/g, '\n').split('\n') : [];
  // A trailing newline produces a final empty line; keep it out of hunk matching.
  const trailingNewline = content.endsWith('\n');
  for (const hunk of hunks) lines = applyHunk(lines, hunk);
  const joined = lines.join('\n');
  return trailingNewline && !joined.endsWith('\n') ? `${joined}\n` : joined;
};

/** Result of planning a patch against current file contents (without touching disk). */
export interface PlannedChange {
  operation: PatchOperation;
  /** New content for add/update, undefined for delete/move. */
  content?: string;
  /** Target path for move destinations. */
  movedFrom?: string;
}

/**
 * Validates every operation against the supplied file contents and produces the
 * planned changes. Throws on the first failure (parse error, missing file for
 * update/delete, existing file for add, etc.) so the caller can roll back.
 */
export const planPatch = (text: string, read: (path: string) => string | undefined, exists: (path: string) => boolean): PlannedChange[] => {
  const { operations } = parsePatch(text);
  const touched = new Set<string>();
  const planned: PlannedChange[] = [];
  for (const operation of operations) {
    const guard = (path: string): void => {
      if (touched.has(path)) throw new Error(`Multiple operations target the same path: ${path}`);
      touched.add(path);
    };
    if (operation.kind === 'add') {
      guard(operation.path);
      if (exists(operation.path)) throw new Error(`Add File target already exists: ${operation.path}`);
      planned.push({ operation, content: operation.content });
      continue;
    }
    if (operation.kind === 'update') {
      guard(operation.path);
      const current = read(operation.path);
      if (current === undefined) throw new Error(`Update File target does not exist: ${operation.path}`);
      planned.push({ operation, content: applyUpdate(current, operation.hunks) });
      continue;
    }
    if (operation.kind === 'delete') {
      guard(operation.path);
      if (!exists(operation.path)) throw new Error(`Delete File target does not exist: ${operation.path}`);
      planned.push({ operation });
      continue;
    }
    guard(operation.from);
    guard(operation.to);
    if (!exists(operation.from)) throw new Error(`Move File source does not exist: ${operation.from}`);
    if (exists(operation.to)) throw new Error(`Move File target already exists: ${operation.to}`);
    planned.push({ operation, movedFrom: operation.from });
  }
  return planned;
};