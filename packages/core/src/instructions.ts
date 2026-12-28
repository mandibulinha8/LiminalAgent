import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type InstructionSourceKind = 'global' | 'project' | 'configured';

export interface InstructionSource {
  /** Absolute file path or URL the content came from. */
  path: string;
  kind: InstructionSourceKind;
  content: string;
}

export interface LoadedInstructions {
  sources: InstructionSource[];
  /** Rendered block for the system prompt; empty string when nothing was found. */
  combined: string;
}

export interface InstructionsLoaderOptions {
  /** Override the global instruction file candidates (tests). Defaults to ~/.config/liminal/AGENTS.md. */
  globalPaths?: string[];
  /** Injectable fetch for configured URL entries (tests). */
  fetch?: typeof globalThis.fetch;
}

const defaultGlobalPaths = (): string[] => [path.join(os.homedir(), '.config', 'liminal', 'AGENTS.md')];

const projectConfigDisabled = (): boolean => process.env['LIMINAL_DISABLE_PROJECT_CONFIG'] === '1';
const claudePromptDisabled = (): boolean => process.env['LIMINAL_DISABLE_CLAUDE_CODE_PROMPT'] === '1';

const readText = async (file: string): Promise<string | undefined> => {
  try {
    const content = await readFile(file, 'utf8');
    return content.trim() ? content : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};

/** Minimal glob matcher: `**` crosses path segments, `*` and `?` stay inside one segment. */
export const globToRegExp = (pattern: string): RegExp => {
  const normalized = pattern.replaceAll('\\', '/');
  let source = '';
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index];
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') { source += '(?:.*/)?'; index += 2; }
        else { source += '.*'; index += 1; }
      } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else source += char!.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
};

const isGlob = (value: string): boolean => /[*?]/.test(value);
const walkSkipDirectories = new Set(['node_modules', '.git', '.liminal', '.opencode', 'dist', 'release']);

const walkFiles = async (root: string, pattern: RegExp, maximum = 200): Promise<string[]> => {
  const results: string[] = [];
  const visit = async (directory: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 6 || results.length >= maximum) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (results.length >= maximum) return;
      if (entry.isDirectory()) {
        if (!walkSkipDirectories.has(entry.name) && !entry.name.startsWith('.')) await visit(path.join(directory, entry.name), `${prefix}${entry.name}/`, depth + 1);
      } else if (entry.isFile() && pattern.test(`${prefix}${entry.name}`)) results.push(path.join(directory, entry.name));
    }
  };
  await visit(root, '', 0);
  return results.sort();
};

const sourceLabel = (source: InstructionSource): string => source.kind === 'global'
  ? `Global instructions (${source.path})`
  : source.kind === 'project'
    ? `Project instructions (${source.path})`
    : `Configured instructions (${source.path})`;

/**
 * Loads ambient project instructions (OpenCode-compatible AGENTS.md / CLAUDE.md).
 * Order: global file, then the workspace root file (AGENTS.md wins over CLAUDE.md),
 * then configured entries (paths, globs, URLs) in config order.
 */
export class InstructionsLoader {
  private readonly urlCache = new Map<string, string>();
  private readonly globalPaths: string[];
  private readonly fetcher: typeof globalThis.fetch;

  constructor(private readonly options: InstructionsLoaderOptions = {}) {
    this.globalPaths = options.globalPaths ?? defaultGlobalPaths();
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  async load(workspace: string, configured: string[] = []): Promise<LoadedInstructions> {
    const sources: InstructionSource[] = [];
    const seen = new Set<string>();
    const push = (source: InstructionSource): void => {
      if (seen.has(source.path)) return;
      seen.add(source.path);
      sources.push(source);
    };
    for (const candidate of this.globalPaths) {
      const content = await readText(candidate);
      if (content) push({ path: candidate, kind: 'global', content });
    }
    if (!projectConfigDisabled()) {
      const root = path.resolve(workspace);
      const agents = await readText(path.join(root, 'AGENTS.md'));
      const claude = agents === undefined && !claudePromptDisabled() ? await readText(path.join(root, 'CLAUDE.md')) : undefined;
      if (agents !== undefined) push({ path: path.join(root, 'AGENTS.md'), kind: 'project', content: agents });
      else if (claude !== undefined) push({ path: path.join(root, 'CLAUDE.md'), kind: 'project', content: claude });
    }
    for (const entry of configured) {
      if (/^https?:\/\//i.test(entry)) {
        const content = await this.fetchUrl(entry);
        if (content) push({ path: entry, kind: 'configured', content });
        continue;
      }
      if (!isGlob(entry)) {
        const resolved = entry === '~' || entry.startsWith('~/')
          ? path.join(os.homedir(), entry.slice(1))
          : path.isAbsolute(entry) ? entry : path.resolve(workspace, entry);
        const content = await readText(resolved);
        if (content) push({ path: resolved, kind: 'configured', content });
        continue;
      }
      let base = workspace;
      let patternText = entry;
      if (entry.startsWith('~/') || entry === '~') { base = os.homedir(); patternText = entry === '~' ? '*' : entry.slice(2); }
      else if (path.isAbsolute(entry)) { base = path.dirname(entry); patternText = path.basename(entry); }
      const pattern = globToRegExp(patternText);
      for (const file of await walkFiles(base, pattern)) {
        const content = await readText(file);
        if (content) push({ path: file, kind: 'configured', content });
      }
    }
    return { sources, combined: sources.map((source) => `${sourceLabel(source)}:\n${source.content.trim()}`).join('\n\n') };
  }

  private async fetchUrl(url: string): Promise<string | undefined> {
    try {
      const response = await this.fetcher(url, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) { this.urlCache.delete(url); return undefined; }
      const text = await response.text();
      if (!text.trim()) return undefined;
      this.urlCache.set(url, text);
      return text;
    } catch {
      return this.urlCache.get(url);
    }
  }
}