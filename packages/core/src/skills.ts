import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter } from './frontmatter.js';

export const parseSkillFrontmatter = parseFrontmatter;

export interface SkillDefinition {
  id: string;
  name: string;
  description?: string;
  autoInvoke: boolean;
  baseDir: string;
  filePath: string;
  body: string;
  /** Supporting file paths relative to baseDir (directory skills only). */
  supportingFiles: string[];
  source: string;
}

export interface SkillCatalogOptions {
  fetch?: typeof globalThis.fetch;
  homeDir?: string;
}

const autoInvokeOf = (data: Record<string, unknown>): boolean => {
  const metadata = data['metadata'];
  const explicit = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>)['opencode/autoinvoke'] : undefined;
  if (typeof explicit === 'boolean') return explicit;
  if (data['disable-model-invocation'] === true) return false;
  return true;
};

const exists = async (file: string): Promise<boolean> => {
  try { await stat(file); return true; } catch { return false; }
};

const collectSupportingFiles = async (baseDir: string, maximum = 50): Promise<string[]> => {
  const results: string[] = [];
  const visit = async (directory: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 6 || results.length >= maximum) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (results.length >= maximum) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(full, `${prefix}${entry.name}/`, depth + 1);
      else if (entry.isFile()) results.push(`${prefix}${entry.name}`);
    }
  };
  await visit(baseDir, '', 0);
  return results.sort();
};

const readSkillFile = async (file: string, id: string, baseDir: string, source: string, supportingFiles: string[]): Promise<SkillDefinition | undefined> => {
  let content: string;
  try { content = await readFile(file, 'utf8'); } catch { return undefined; }
  const { data, body } = parseSkillFrontmatter(content);
  const name = typeof data['name'] === 'string' && data['name'].trim() ? data['name'].trim() : id;
  const description = typeof data['description'] === 'string' && data['description'].trim() ? data['description'].trim() : undefined;
  return { id, name, ...(description ? { description } : {}), autoInvoke: autoInvokeOf(data), baseDir, filePath: file, body: body.trim(), supportingFiles, source };
};

/** Scan one skill source root: nested `<group>/<name>/SKILL.md` directories plus root-level `*.md` flat skills. */
const scanSourceRoot = async (root: string, source: string, forcedId?: string, rootSiblingsAreSupport = false): Promise<SkillDefinition[]> => {
  const results: SkillDefinition[] = [];
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return results; }
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    let current;
    try { current = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of current) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(directory, entry.name);
      if (!entry.isDirectory()) continue;
      if (await exists(path.join(full, 'SKILL.md'))) {
        const supporting = (await collectSupportingFiles(full)).filter((file) => file !== 'SKILL.md');
        const skill = await readSkillFile(path.join(full, 'SKILL.md'), entry.name, full, source, supporting);
        if (skill) results.push(skill);
      } else await walk(full, depth + 1);
    }
  };
  await walk(root, 0);
  const siblings = rootSiblingsAreSupport ? await collectSupportingFiles(root) : [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const stem = entry.name.slice(0, -3);
    const id = forcedId ?? stem;
    const supporting = siblings.filter((file) => file !== entry.name);
    const skill = await readSkillFile(path.join(root, entry.name), id, root, source, supporting);
    if (skill) results.push(skill);
  }
  return results;
};

const sanitizeCatalogSegment = (value: string): string => value.replace(/[^a-z0-9.-]/gi, '_');

/**
 * Discovers skills from OpenCode/Claude-compatible source roots with later sources
 * overriding earlier ones, plus configured local directories and HTTP catalogs.
 */
export class SkillCatalog {
  private readonly skills = new Map<string, SkillDefinition>();
  private readonly fetcher: typeof globalThis.fetch;
  private readonly homeDir: string;

  private constructor(options: SkillCatalogOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.homeDir = options.homeDir ?? os.homedir();
  }

  get size(): number { return this.skills.size; }
  get(id: string): SkillDefinition | undefined { return this.skills.get(id); }
  /** Advertised skills: those with a description and model invocation enabled. */
  list(): SkillDefinition[] {
    return [...this.skills.values()].filter((skill) => skill.description && skill.autoInvoke).sort((a, b) => a.id.localeCompare(b.id));
  }

  static async discover(workspace: string, configured: string[] = [], options: SkillCatalogOptions = {}): Promise<SkillCatalog> {
    const catalog = new SkillCatalog(options);
    const home = catalog.homeDir;
    const roots: Array<{ label: string; dir: string }> = [
      { label: '~/.claude/skills', dir: path.join(home, '.claude', 'skills') },
      { label: '.claude/skills (project)', dir: path.join(workspace, '.claude', 'skills') },
      { label: '~/.agents/skills', dir: path.join(home, '.agents', 'skills') },
      { label: '.agents/skills (project)', dir: path.join(workspace, '.agents', 'skills') },
      { label: '~/.config/opencode/skills', dir: path.join(home, '.config', 'opencode', 'skills') },
      { label: '.opencode/skills (project)', dir: path.join(workspace, '.opencode', 'skills') },
    ];
    for (const entry of configured) {
      if (/^https?:\/\//i.test(entry)) { await catalog.loadHttpCatalog(entry, workspace); continue; }
      const resolved = entry === '~' || entry.startsWith('~/')
        ? path.join(home, entry.slice(1))
        : path.isAbsolute(entry) ? entry : path.resolve(workspace, entry);
      roots.push({ label: `configured (${entry})`, dir: resolved });
    }
    for (const { label, dir } of roots) {
      for (const skill of await scanSourceRoot(dir, label)) catalog.skills.set(skill.id, skill);
    }
    return catalog;
  }

  private async loadHttpCatalog(baseUrl: string, workspace: string): Promise<void> {
    try {
      const base = new URL(baseUrl);
      if (base.protocol !== 'http:' && base.protocol !== 'https:') return;
      const indexResponse = await this.fetcher(new URL('index.json', base).toString(), { signal: AbortSignal.timeout(5_000) });
      if (!indexResponse.ok) return;
      const index = await indexResponse.json() as { skills?: Array<{ name?: unknown; version?: unknown; files?: unknown }> };
      const entries = Array.isArray(index.skills) ? index.skills : [];
      const cacheRoot = path.join(workspace, '.liminal', 'skills-cache', sanitizeCatalogSegment(`${base.host}${base.pathname.replace(/\/$/, '')}`));
      for (const entry of entries) {
        const name = typeof entry.name === 'string' ? entry.name.trim() : '';
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/i.test(name)) continue;
        const version = String(entry.version ?? '0');
        const files = Array.isArray(entry.files) ? entry.files.filter((file): file is string => typeof file === 'string' && file.length > 0 && !file.startsWith('/') && !/^[a-z]+:\/\//i.test(file) && !file.split('/').includes('..')) : [];
        if (!files.length) continue;
        const entryDir = path.join(cacheRoot, name);
        const manifestPath = path.join(entryDir, '.manifest.json');
        let cachedVersion: string | undefined;
        try { cachedVersion = String((JSON.parse(await readFile(manifestPath, 'utf8')) as { version?: string }).version ?? ''); } catch { /* not cached yet */ }
        if (cachedVersion !== version) {
          let complete = true;
          await mkdir(entryDir, { recursive: true });
          for (const file of files) {
            const fileUrl = new URL(`${name}/${file}`, base);
            if (fileUrl.origin !== base.origin) { complete = false; continue; }
            const response = await this.fetcher(fileUrl.toString(), { signal: AbortSignal.timeout(5_000) });
            if (!response.ok) { complete = false; continue; }
            const target = path.join(entryDir, file);
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, await response.text(), 'utf8');
          }
          if (complete) await writeFile(manifestPath, JSON.stringify({ version }), 'utf8');
        }
        for (const skill of await scanSourceRoot(entryDir, `catalog ${name}`, name, true)) this.skills.set(skill.id, skill);
      }
    } catch { /* catalog failures never break discovery */ }
  }

  /** Rendered content injected when a skill is loaded (tool call or @mention). */
  async renderLoad(id: string, workspace?: string): Promise<string | undefined> {
    const skill = this.skills.get(id);
    if (!skill) return undefined;
    const display = (value: string): string => workspace && value.startsWith(workspace) ? (path.relative(workspace, value) || '.') : value;
    const lines = [`Skill loaded: ${skill.name} (${skill.id})`, `Base directory: ${display(skill.baseDir)}`, '', skill.body];
    if (skill.supportingFiles.length) {
      lines.push('', 'Supporting files (up to 10 shown; read them with tools when the skill directs you to):');
      for (const file of skill.supportingFiles.slice(0, 10)) lines.push(`- ${file}`);
    }
    return lines.join('\n');
  }
}

/** System-prompt block advertising the skills the model may load. */
export const renderSkillCatalog = (catalog: SkillCatalog): string => {
  const advertised = catalog.list();
  if (!advertised.length) return '';
  return [
    'Available skills: reusable task instructions. When one is relevant, load it with the skill tool using its exact id. The user can force-load a skill by mentioning @<id> in a prompt.',
    ...advertised.map((skill) => `- ${skill.id}: ${skill.description}`),
  ].join('\n');
};