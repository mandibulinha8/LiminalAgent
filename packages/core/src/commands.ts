import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProviderKind } from '@liminal/shared';
import { parseFrontmatter } from './frontmatter.js';

export interface CommandDefinition {
  /** Slash-command name without the leading slash; nested paths use `/` separators. */
  name: string;
  template: string;
  description?: string;
  agent?: string;
  model?: string;
  subagent?: boolean;
  source: string;
}

export type ConfiguredCommand = {
  template: string;
  description?: string | undefined;
  agent?: string | undefined;
  model?: string | undefined;
  subagent?: boolean | undefined;
};

export interface CommandModelOverride {
  provider?: ProviderKind;
  localModel?: string;
}

export interface CommandModelMapping {
  override?: CommandModelOverride;
  error?: string;
}

export type ShellExecutor = (command: string) => Promise<string>;

const cloudModelProviders = new Set(['codex', 'cloud']);
const localModelProviders = new Set(['local', 'llamacpp', 'llama.cpp', 'llama', 'basalt', 'qwen', 'openai-compatible']);

/**
 * Maps an OpenCode-style `provider/model#variant` string onto Liminal providers.
 * Local-model providers keep the model name; cloud maps to the cloud backend.
 * Unknown providers produce a clear error instead of a silent fallback.
 */
export const mapCommandModel = (model: string | undefined): CommandModelMapping => {
  if (!model?.trim()) return {};
  const normalized = model.trim();
  const separator = normalized.indexOf('/');
  if (separator === -1) return { override: { localModel: normalized.replace(/#.*$/, '') } };
  const provider = normalized.slice(0, separator).toLowerCase();
  const rest = normalized.slice(separator + 1).replace(/#.*$/, '').trim();
  if (!rest) return { error: `Command model "${normalized}" has no model name` };
  if (cloudModelProviders.has(provider)) return { override: { provider: 'cloud' } };
  if (localModelProviders.has(provider)) return { override: { localModel: rest } };
  return { error: `Command model provider "${provider}" is not available in Liminal; available providers are the local model backend and cloud/codex` };
};

/** Tokenizes an argument string, honoring single and double quotes (quotes are removed). */
export const tokenizeCommandArguments = (input: string): string[] => {
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | undefined;
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      started = true;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; started = true; continue; }
    if (/\s/.test(char)) {
      if (started) { tokens.push(current); current = ''; started = false; }
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
};

/**
 * Expands `$ARGUMENTS`, positional `$1..$N` (the highest position consumes its
 * argument and everything after it), and the no-placeholder fallback that
 * appends non-empty arguments after a blank line. Mirrors OpenCode semantics.
 */
export const expandCommandTemplate = (template: string, rawArgs: string, fallback = true): string => {
  const hasArguments = template.includes('$ARGUMENTS');
  const positions = [...template.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  const maxPosition = positions.length ? Math.max(...positions) : 0;
  if (!hasArguments && maxPosition === 0) {
    if (!fallback) return template;
    const trimmed = rawArgs.trim();
    return trimmed ? `${template.trimEnd()}\n\n${trimmed}` : template;
  }
  const parts = tokenizeCommandArguments(rawArgs);
  return template.replace(/\$ARGUMENTS|\$(\d+)/g, (match, position: string | undefined) => {
    if (position === undefined) return rawArgs;
    const index = Number(position) - 1;
    if (Number(position) === maxPosition) return parts.slice(index).join(' ');
    return parts[index] ?? '';
  });
};

const shellBlockPattern = /!`([^`]*)`/g;
const shellToken = (index: number): string => `\u0000SHELL${index}\u0000`;

/**
 * Renders a command template: shell blocks `!`cmd`` run first (with their own
 * placeholders expanded) and their output is inserted; body placeholders expand.
 * The executor is caller-provided so Liminal can route shell blocks through the
 * existing shell tool and its approval/destructive-command policy.
 */
export const renderCommand = async (template: string, rawArgs: string, executor: ShellExecutor): Promise<string> => {
  const commands: string[] = [];
  let placeholder = expandCommandTemplate(template.replace(shellBlockPattern, (_match, command: string) => {
    // Shell commands expand placeholders but never receive the no-placeholder argument fallback.
    commands.push(expandCommandTemplate(command, rawArgs, false));
    return shellToken(commands.length - 1);
  }), rawArgs);
  for (let index = 0; index < commands.length; index++) {
    const output = await executor(commands[index]!);
    placeholder = placeholder.replace(shellToken(index), output.trim() || '(no output)');
  }
  return placeholder;
};

const subagentOf = (data: Record<string, unknown>): boolean | undefined => {
  if (typeof data['subagent'] === 'boolean') return data['subagent'];
  if (typeof data['subtask'] === 'boolean') return data['subtask'];
  return undefined;
};

const scanCommandDirectory = async (directory: string, source: string): Promise<CommandDefinition[]> => {
  const results: CommandDefinition[] = [];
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
      const template = body.trim();
      if (!template) continue;
      const subagent = subagentOf(data);
      results.push({
        name: `${prefix}${entry.name.slice(0, -3)}`,
        template,
        source,
        ...(typeof data['description'] === 'string' && data['description'].trim() ? { description: data['description'].trim() } : {}),
        ...(typeof data['agent'] === 'string' && data['agent'].trim() ? { agent: data['agent'].trim() } : {}),
        ...(typeof data['model'] === 'string' && data['model'].trim() ? { model: data['model'].trim() } : {}),
        ...(subagent === undefined ? {} : { subagent }),
      });
    }
  };
  await walk(directory, '', 0);
  return results;
};

/**
 * Discovers slash commands from OpenCode-compatible directories plus JSON
 * config entries. Later sources replace earlier ones with the same name;
 * configured entries win over files, files win over global directories.
 */
export class CommandRegistry {
  private readonly commands = new Map<string, CommandDefinition>();

  get size(): number { return this.commands.size; }
  get(name: string): CommandDefinition | undefined { return this.commands.get(name); }
  list(): CommandDefinition[] { return [...this.commands.values()].sort((a, b) => a.name.localeCompare(b.name)); }

  static async discover(workspace: string, configured: Record<string, ConfiguredCommand> = {}, options: { homeDir?: string } = {}): Promise<CommandRegistry> {
    const home = options.homeDir ?? os.homedir();
    const registry = new CommandRegistry();
    const roots = [
      { label: '~/.config/opencode/commands', dir: path.join(home, '.config', 'opencode', 'commands') },
      { label: '~/.config/liminal/commands', dir: path.join(home, '.config', 'liminal', 'commands') },
      { label: '.opencode/commands (project)', dir: path.join(workspace, '.opencode', 'commands') },
      { label: '.opencode/command (legacy project)', dir: path.join(workspace, '.opencode', 'command') },
    ];
    for (const { label, dir } of roots) {
      for (const command of await scanCommandDirectory(dir, label)) registry.commands.set(command.name, command);
    }
    for (const [name, entry] of Object.entries(configured ?? {})) {
      if (!entry || typeof entry.template !== 'string' || !entry.template.trim()) continue;
      registry.commands.set(name, {
        name,
        template: entry.template,
        source: 'config',
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.agent ? { agent: entry.agent } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(typeof entry.subagent === 'boolean' ? { subagent: entry.subagent } : {}),
      });
    }
    return registry;
  }
}