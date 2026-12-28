import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionKind } from '@liminal/shared';
import { mapCommandModel } from './commands.js';
import { parseFrontmatter } from './frontmatter.js';

export type AgentMode = 'primary' | 'subagent' | 'all';

export interface AgentDefinition {
  id: string;
  name?: string | undefined;
  description?: string | undefined;
  mode: AgentMode;
  /** Raw OpenCode-style `provider/model#variant` string. */
  model?: string | undefined;
  /** System-prompt body (markdown content for file-based agents). */
  system?: string | undefined;
  /** Maximum model steps per user input (A6); undefined means the engine default. */
  steps?: number | undefined;
  hidden?: boolean | undefined;
  color?: string | undefined;
  disabled?: boolean | undefined;
  builtIn?: boolean | undefined;
  source: string;
}

export interface ConfiguredAgent {
  name?: string | undefined;
  description?: string | undefined;
  mode?: AgentMode | undefined;
  model?: string | undefined;
  system?: string | undefined;
  prompt?: string | undefined;
  steps?: number | undefined;
  hidden?: boolean | undefined;
  color?: string | undefined;
  disabled?: boolean | undefined;
}

export interface ResolvedAgentModel {
  provider?: 'local' | 'cloud';
  localModel?: string;
  reasoningEffort?: 'low' | 'balanced' | 'high';
  error?: string;
}

/**
 * Maps an OpenCode-style `provider/model#variant` string onto Liminal providers,
 * following command-model rules; the `#variant` suffix maps to a Liminal reasoning
 * effort level when present (`#low` → low, `#medium` → balanced, anything else → high).
 */
export const resolveAgentModel = (model: string | undefined): ResolvedAgentModel => {
  if (!model?.trim()) return {};
  const normalized = model.trim();
  const variant = /#([\w-]+)\s*$/.exec(normalized)?.[1]?.toLowerCase();
  const mapped = mapCommandModel(normalized.replace(/#[\w-]+\s*$/, ''));
  if (mapped.error) return { error: mapped.error };
  const effort = variant === undefined || variant === 'none' || variant === 'auto'
    ? undefined
    : variant === 'low' ? 'low' : variant === 'medium' ? 'balanced' : 'high';
  return { ...(mapped.override ?? {}), ...(effort ? { reasoningEffort: effort } : {}) };
};

/** Tool gating derived from the agent profile (A2). Custom agents get no restrictions (per-agent permissions are deferred). */
export interface AgentToolPolicy {
  /** When set, only these tool names are available (after alias resolution). */
  allowTools?: string[];
  /** Permission categories removed for this agent. */
  denyPermissions?: PermissionKind[];
}

const PLAN_SYSTEM = `You are the Liminal planning agent. Explore the project with read-only and shell tools, then produce a clear, actionable implementation plan: goals, affected files, ordered steps, risks, and verification. Do not edit or write files; the user will execute the plan separately.`;
const GENERAL_SYSTEM = `You are the Liminal general subagent. Complete the delegated task autonomously with the available tools and finish with a concise report: what you did, which files changed, verification results, and any blockers. Do not spawn further subagents.`;
const EXPLORE_SYSTEM = `You are the Liminal explore subagent. Inspect the codebase with read-only tools (read, list, glob, grep, git status/diff) and report findings concisely: relevant files, symbols, structure, and answers to the delegated question. Do not modify anything.`;

const builtInAgents = (): AgentDefinition[] => [
  { id: 'build', name: 'build', description: 'Default Liminal agent: full toolset for implementation work.', mode: 'all', source: 'built-in', builtIn: true },
  { id: 'plan', name: 'plan', description: 'Explores the project and produces a plan without editing files.', mode: 'all', system: PLAN_SYSTEM, source: 'built-in', builtIn: true },
  { id: 'general', name: 'general', description: 'General-purpose subagent for broad delegated work.', mode: 'subagent', system: GENERAL_SYSTEM, source: 'built-in', builtIn: true },
  { id: 'explore', name: 'explore', description: 'Read-only subagent for codebase inspection.', mode: 'subagent', system: EXPLORE_SYSTEM, source: 'built-in', builtIn: true },
];

/** Built-in tool policies keyed by agent id (an override with the same id keeps the role's policy). */
export const agentToolPolicy = (agent: AgentDefinition): AgentToolPolicy => {
  if (agent.id === 'explore') return { allowTools: ['read', 'list', 'glob', 'grep', 'git_status', 'git_diff', 'skill'] };
  if (agent.id === 'plan') return { denyPermissions: ['write'] };
  return {};
};

const scanAgentDirectory = async (directory: string, source: string): Promise<AgentDefinition[]> => {
  const results: AgentDefinition[] = [];
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full, `${prefix}${entry.name}/`, depth + 1); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const content = await readFile(full, 'utf8').catch(() => '');
      const { data, body } = parseFrontmatter(content);
      const id = `${prefix}${entry.name.slice(0, -3)}`;
      const rawMode = data['mode'];
      // Agents without an explicit mode default to 'all' (OpenCode convention).
      const mode = rawMode === 'primary' || rawMode === 'subagent' || rawMode === 'all' ? rawMode : 'all';
      const steps = data['steps'];
      const systemParts = [
        typeof data['system'] === 'string' ? data['system'].trim() : '',
        body.trim(),
      ].filter(Boolean);
      results.push({
        id,
        source,
        mode,
        ...(typeof data['name'] === 'string' && data['name'].trim() ? { name: data['name'].trim() } : {}),
        ...(typeof data['description'] === 'string' && data['description'].trim() ? { description: data['description'].trim() } : {}),
        ...(typeof data['model'] === 'string' && data['model'].trim() ? { model: data['model'].trim() } : {}),
        ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
        ...(typeof steps === 'number' && Number.isInteger(steps) && steps > 0 ? { steps } : {}),
        ...(data['hidden'] === true ? { hidden: true } : {}),
        ...(typeof data['color'] === 'string' && data['color'].trim() ? { color: data['color'].trim() } : {}),
        ...(data['disabled'] === true ? { disabled: true } : {}),
      });
    }
  };
  await walk(directory, '', 0);
  return results;
};

/** Config entries merge over file definitions: scalars replace, so the merge is per-field. */
const mergeConfigured = (base: AgentDefinition, configured: ConfiguredAgent): AgentDefinition => ({
  ...base,
  // A config override is no longer a pure built-in definition.
  builtIn: false,
  ...(configured.name !== undefined ? { name: configured.name } : {}),
  ...(configured.description !== undefined ? { description: configured.description } : {}),
  ...(configured.mode !== undefined ? { mode: configured.mode } : {}),
  ...(configured.model !== undefined ? { model: configured.model } : {}),
  ...(configured.system !== undefined || configured.prompt !== undefined
    ? { system: [base.system, configured.system ?? configured.prompt].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join('\n\n') }
    : {}),
  ...(configured.steps !== undefined ? { steps: configured.steps } : {}),
  ...(configured.hidden !== undefined ? { hidden: configured.hidden } : {}),
  ...(configured.color !== undefined ? { color: configured.color } : {}),
  ...(configured.disabled !== undefined ? { disabled: configured.disabled } : {}),
});

/**
 * Agent profiles compatible with OpenCode: built-ins, `~/.config/opencode/agents/`
 * (global), `.opencode/agents/` (project, hierarchical ids like `team/reviewer`),
 * and config entries. Later sources replace earlier ones with the same id.
 */
export class AgentRegistry {
  private readonly agents = new Map<string, AgentDefinition>();

  get size(): number { return this.agents.size; }
  get(id: string): AgentDefinition | undefined {
    const agent = this.agents.get(id);
    return agent?.disabled ? undefined : agent;
  }
  /** Includes disabled agents (for diagnostics). */
  raw(id: string): AgentDefinition | undefined { return this.agents.get(id); }
  list(): AgentDefinition[] { return [...this.agents.values()].sort((a, b) => a.id.localeCompare(b.id)); }

  static async discover(workspace: string, configured: Record<string, ConfiguredAgent> = {}, options: { homeDir?: string } = {}): Promise<AgentRegistry> {
    const home = options.homeDir ?? os.homedir();
    const registry = new AgentRegistry();
    for (const agent of builtInAgents()) registry.agents.set(agent.id, agent);
    const roots = [
      { label: '~/.config/opencode/agents', dir: path.join(home, '.config', 'opencode', 'agents') },
      { label: '~/.config/liminal/agents', dir: path.join(home, '.config', 'liminal', 'agents') },
      { label: '.opencode/agents (project)', dir: path.join(workspace, '.opencode', 'agents') },
    ];
    for (const { label, dir } of roots) {
      for (const agent of await scanAgentDirectory(dir, label)) {
        const existing = registry.agents.get(agent.id);
        registry.agents.set(agent.id, existing ? { ...existing, ...agent, builtIn: false } : agent);
      }
    }
    for (const [id, configuredAgent] of Object.entries(configured ?? {})) {
      const existing = registry.agents.get(id);
      // Strip explicit undefined values (zod output shape) so the merged object
      // satisfies exact optional properties.
      const overrides = Object.fromEntries(Object.entries(configuredAgent).filter(([, value]) => value !== undefined)) as Partial<ConfiguredAgent>;
      registry.agents.set(id, existing
        ? mergeConfigured(existing, configuredAgent)
        : { ...overrides, id, mode: overrides.mode ?? 'all', source: 'config' });
    }
    return registry;
  }
}