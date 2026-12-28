#!/usr/bin/env node
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { Command } from 'commander';
import pino from 'pino';
import { loadConfig } from '@liminal/config';
import { AgentEngine, AgentRegistry, BackgroundProcessManager, CommandRegistry, createDefaultTools, createMcpResourceTool, createMcpTools, createPatchTool, createQuestionTool, createSkillTool, mapCommandModel, McpManager, parsePromptArguments, parseQuestionAnswer, PluginManager, RememberingApprovalHandler, renderCommand, resolveWebsearchProvider, SessionStore, SkillCatalog, ToolRegistry } from '@liminal/core';
import { CodexCliProvider, LocalOpenAIProvider } from '@liminal/providers';
import type { AgentEvent, ApprovalHandler, ApprovalRequest, ModelMode, ProviderKind, QuestionAnswer, QuestionHandler, QuestionSpec, Session } from '@liminal/shared';
import { createId, nowIso } from '@liminal/shared';
import { NativeTui, shouldUseTui } from './tui.js';

const program = new Command()
  .name('liminal')
  .description('Local-first terminal coding agent')
  .version('0.2.0')
  .argument('[instruction...]', 'instruction to execute; omit for interactive mode')
  .option('-m, --model <mode>', 'routing mode: auto, local, or cloud', 'auto')
  .option('-c, --config <path>', 'configuration file path')
  .option('-r, --resume <session-id>', 'resume a saved session')
  .option('--agent <id>', 'agent profile for this session (build, plan, general, explore, or a custom agent)')
  .option('--yes', 'approve requested file edits and shell commands (cloud still follows config)')
  .option('--tui', 'use the full-screen portable terminal interface')
  .option('--no-stream', 'print only the final response')
  .parse();

const options = program.opts<{ model: string; config?: string; resume?: string; agent?: string; yes?: boolean; tui?: boolean; stream: boolean }>();
if (!['auto', 'local', 'cloud'].includes(options.model)) program.error('--model must be auto, local, or cloud');
const workspace = process.cwd();
const instruction = program.args.join(' ').trim();
const useTui = shouldUseTui(Boolean(options.tui), stdin.isTTY, stdout.isTTY);
const config = await loadConfig(workspace, { ...(options.config ? { configPath: options.config } : {}), mode: options.model as ModelMode });
const logger = pino({ level: config.logging.level });
const terminal = useTui ? undefined : createInterface({ input: stdin, output: stdout, terminal: true });
// Attach input listeners synchronously: with piped stdin the line and EOF can
// arrive while the asynchronous startup is still running.
const terminalQueue = (() => {
  const pending: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  terminal?.on('line', (line) => { pending.push(line); wake?.(); });
  terminal?.once('close', () => { closed = true; wake?.(); });
  return {
    next: async (): Promise<string | undefined> => {
      while (!pending.length && !closed) await new Promise<void>((resolve) => { wake = resolve; });
      wake = undefined;
      return pending.shift();
    },
  };
})();
const tui = useTui ? new NativeTui(stdin, stdout, workspace, options.model as ModelMode, Boolean(options.yes)) : undefined;

class TerminalApprovals implements ApprovalHandler {
  constructor(private readonly autoApprove: boolean) {}
  async approve(request: ApprovalRequest): Promise<boolean> {
    if (this.autoApprove && request.permission !== 'cloud') return true;
    if (!stdin.isTTY) return false;
    stdout.write(`\nAllow ${request.permission} operations for this Liminal launch? ${request.tool}: ${request.reason} [y/N] `);
    const answer = await terminalQueue.next();
    return /^(y|yes)$/i.test((answer ?? '').trim());
  }
}

/** T1: numbered structured questions on the terminal; piped stdin answers, EOF dismisses. */
class TerminalQuestions implements QuestionHandler {
  async ask(questions: QuestionSpec[]): Promise<QuestionAnswer[] | undefined> {
    const answers: QuestionAnswer[] = [];
    for (const question of questions) {
      stdout.write(`\n? ${question.header} — ${question.prompt}\n`);
      if (question.options?.length) {
        for (const [index, option] of question.options.entries()) stdout.write(`  ${index + 1}) ${option.label}${option.description ? ` — ${option.description}` : ''}\n`);
        stdout.write(question.multiple ? '  Numbers (comma-separated) or free text: ' : '  Number or free text: ');
      } else stdout.write('  Answer: ');
      const answer = (await terminalQueue.next())?.trim() ?? '';
      if (!answer) return undefined;
      answers.push({ header: question.header, answer: parseQuestionAnswer(answer, question) });
    }
    return answers;
  }
}

const approvalPrompt = tui ?? new TerminalApprovals(Boolean(options.yes));
const approvals = new RememberingApprovalHandler(approvalPrompt);
const sessionDirectory = path.resolve(workspace, config.sessions.directory);
const sessions = new SessionStore(sessionDirectory);
const levels = {
  read: config.permissions.read,
  write: config.permissions.fileEdits,
  shell: config.permissions.shell,
  git: config.permissions.git,
  cloud: config.permissions.cloud,
  mcp: config.permissions.mcp,
  plugin: config.permissions.plugin,
  web: config.permissions.web,
};
const skills = await SkillCatalog.discover(workspace, config.skills);
const mcpManager = await McpManager.connect(config.mcp, {
  maxOutputCharacters: config.context.maxToolOutputCharacters,
  approvals,
  onEvent: (event) => {
    if (event.type === 'mcp-server-failed') logger.warn({ server: event.server }, `MCP server failed: ${event.message}`);
    else if (event.type === 'mcp-warning' && !tui) stdout.write(`\n[mcp] ${event.server}: ${event.message}\n`);
  },
});
const mcpTools = config.permissions.mcp === 'deny' ? [] : [...createMcpTools(mcpManager), createMcpResourceTool(mcpManager)];
// X4: plugins from .opencode/plugins/ and config `plugins`. A broken plugin is an issue, never fatal.
const plugins = await PluginManager.create(workspace, config.plugins, {
  maxOutput: config.context.maxToolOutputCharacters,
  onIssue: (issue) => { if (tui) tui.add('plugin', `${issue.source}: ${issue.message}`, 'warning'); else stdout.write(`\n[plugin] ${issue.source}: ${issue.message}\n`); },
  // X4.5 hot reload: swap plugin tools in the running registry without a restart.
  onReload: (manager) => {
    tools.replacePluginTools(manager.tools());
    const ids = manager.pluginIds();
    if (tui) tui.add('plugin', `plugins reloaded: ${ids.join(', ') || '(none)'}`, 'muted');
    else stdout.write(`\n[plugin] reloaded: ${ids.join(', ') || '(none)'}\n`);
  },
});
// Background shell processes (T3): report completion without blocking the loop.
const background = new BackgroundProcessManager({
  onFinish: (notification) => {
    const status = notification.ok ? 'exited successfully' : notification.error ? `failed: ${notification.error}` : `exited with code ${notification.exitCode ?? 'null'}`;
    const detail = notification.outputFile ? `${notification.output}\nFull output: ${notification.outputFile}` : notification.output.trim();
    const line = `\n[background ${notification.id}] ${notification.command} — ${status}${detail ? `\n${detail.slice(0, 500)}` : ''}\n`;
    if (tui) tui.add('background', line.trim(), notification.ok ? 'muted' : 'error');
    else stdout.write(line);
  },
});
// Avoid orphaned background processes when the CLI exits.
process.once('exit', () => background.cancelAll());
// T1: the question tool is interaction, not access — no permission category.
const questions: QuestionHandler = tui ?? new TerminalQuestions();
const tools = new ToolRegistry([...createDefaultTools(config.context.maxToolOutputCharacters, background, { websearch: resolveWebsearchProvider(config.websearch) }), createPatchTool(config.context.maxToolOutputCharacters), createQuestionTool(questions), ...(skills.size || mcpManager.skills().length ? [createSkillTool(skills, { manager: mcpManager })] : []), ...mcpTools, ...plugins.tools()], levels, approvals);
plugins.watch();
// Agent profiles (OpenCode-compatible): built-ins, ~/.config/opencode/agents,
// .opencode/agents, and config entries. The --agent flag must name a real agent.
const agents = await AgentRegistry.discover(workspace, config.agents);
const requestedAgent = options.agent?.trim() || undefined;
if (requestedAgent && !agents.get(requestedAgent)) {
  program.error(`Unknown or disabled agent: ${requestedAgent}. Available: ${agents.list().filter((item) => !item.hidden).map((item) => item.id).join(', ') || '(none)'}`);
}
if (config.model.mode !== 'cloud' && (config.model.local.autoDetectTemperature || config.model.local.autoDetectContextSize)) {
  const inspectionProvider = new LocalOpenAIProvider({ ...config.model.local, timeoutMs: 2_500 });
  const inspection = await inspectionProvider.inspectContext(AbortSignal.timeout(2_500));
  if (config.model.local.autoDetectTemperature && inspection.temperature !== undefined) config.model.local.temperature = inspection.temperature;
  if (config.model.local.autoDetectContextSize && inspection.contextSize) config.model.local.contextSize = inspection.contextSize;
}
let streamed = false;
const renderEvent = (event: AgentEvent): void => {
  if (tui) { tui.onEvent(event); return; }
  switch (event.type) {
    case 'provider-selected': stdout.write(`\n[${event.provider}] ${event.reason}\n`); break;
    case 'routing': stdout.write(`\n[route] ${event.event.reason}\n`); break;
    case 'text-delta': if (options.stream) { streamed = true; stdout.write(event.delta); } break;
    case 'tool-started': stdout.write(`\n[tool] ${event.name}\n`); break;
    case 'tool-finished': stdout.write(`[${event.result.ok ? 'ok' : 'error'}] ${event.result.output.slice(0, 300)}${event.result.output.length > 300 ? '…' : ''}\n`); break;
    case 'verification': stdout.write(`\n[verify] ${event.message}\n`); break;
    case 'instructions-updated': stdout.write(`\n[instructions] updated: ${event.sources.join(', ')}\n`); break;
    case 'subagent-started': stdout.write(`\n[subagent] ${event.agent} started in session ${event.sessionID.slice(0, 8)}${event.description ? ` — ${event.description}` : ''}\n`); break;
    case 'subagent-update': stdout.write(`\n[subagent:${event.status}] ${event.agent}: ${event.message}\n`); break;
    case 'formatted': stdout.write(`\n[format] ${event.path} — ${event.command} ${event.ok ? 'ok' : `failed: ${event.error ?? ''}`}\n`); break;
    case 'error': stdout.write(`\n[error] ${event.message}\n`); break;
    default: break;
  }
};
const local = new LocalOpenAIProvider({
  ...config.model.local,
  timeoutMs: config.model.local.requestTimeoutMs,
  ...(config.logging.providerDebug.enabled ? { debugTrace: { directory: path.resolve(workspace, config.logging.providerDebug.directory) } } : {}),
});
const cloudOptions = { executable: config.model.cloud.executable, timeoutMs: config.model.cloud.timeoutMs, ...(config.model.cloud.model ? { model: config.model.cloud.model } : {}) };
const cloud = new CodexCliProvider(cloudOptions);
const engine = new AgentEngine({ config, local, cloud, tools, sessions, approvals, onEvent: renderEvent, skills, mcp: mcpManager, agents, plugins });
// Re-discovered before every custom command execution so edits apply immediately.
let commands = await CommandRegistry.discover(workspace, config.commands);

let activeSession: Session | undefined = options.resume ? await sessions.load(options.resume) : undefined;
if (activeSession && path.resolve(activeSession.workspace) !== path.resolve(workspace)) {
  throw new Error(`Session workspace is ${activeSession.workspace}, but the current workspace is ${workspace}`);
}
// Agent selected via --agent or /agent; wins over the persisted session agent
// until changed. Selecting an agent never changes the session model mode.
let agentOverride = requestedAgent;
const currentAgentId = (): string => agentOverride ?? activeSession?.agent ?? config.default_agent ?? 'build';
if (tui) tui.setAgent(currentAgentId());

const execute = async (instruction: string, overrides?: { provider?: ProviderKind; localModel?: string; reason?: string; agent?: string; isolated?: boolean }): Promise<void> => {
  const controller = new AbortController();
  const cancel = () => { controller.abort(); stdout.write('\n[cancelling]\n'); };
  if (tui) { tui.add('user', instruction, 'plain'); tui.setAbortController(controller); }
  else process.once('SIGINT', cancel);
  streamed = false;
  const { isolated, ...runOverrides } = overrides ?? {};
  // Isolated runs (custom commands with subagent: true) get their own session
  // and never replace the active conversation.
  const targetSession = isolated ? await sessions.create(workspace, engine.getMode(), instruction.slice(0, 80)) : activeSession;
  try {
    const completed = await engine.run(instruction, {
      ...(targetSession ? { session: targetSession } : {}),
      signal: controller.signal,
      ...runOverrides,
      ...(runOverrides.agent === undefined && agentOverride ? { agent: agentOverride } : {}),
    });
    if (!isolated) activeSession = completed.session;
    else if (activeSession) {
      // X2.7: the parent session stays available and receives the child's result.
      activeSession.messages.push({ id: createId(), role: 'system', createdAt: nowIso(), content: `[isolated session ${completed.session.id} — custom command result]\n${completed.result}`, metadata: { kind: 'isolated-command-report' } });
      await sessions.save(activeSession);
    }
    if (tui) { if (!isolated) tui.setSession(completed.session.id); tui.ensureAssistant(completed.result); }
    else if (!options.stream || !streamed) stdout.write(`\n${completed.result}\n`); else stdout.write('\n');
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error); logger.debug(error);
    if (isolated && activeSession) {
      activeSession.messages.push({ id: createId(), role: 'system', createdAt: nowIso(), content: `[isolated session failed — custom command result]\n${text}`, metadata: { kind: 'isolated-command-report' } });
      await sessions.save(activeSession).catch(() => undefined);
    }
    if (tui) tui.add('error', text, 'error'); else stdout.write(`\nLiminal failed: ${text}\n`);
  } finally { if (tui) tui.setAbortController(undefined); else process.removeListener('SIGINT', cancel); }
};

const reportCustomCommand = (line: string): void => { if (tui) tui.add('system', line, 'muted'); else stdout.write(`${line}\n`); };

/** Runs a user-defined slash command; returns false when the name is not custom (built-ins apply). */
const runCustomCommand = async (input: string): Promise<boolean> => {
  const match = /^\/([^\s]+)\s*([\s\S]*)$/.exec(input);
  if (!match) return false;
  const name = match[1]!;
  if (!commands.get(name)) {
    // X3.7: MCP prompts are exposed as generated slash commands /server:prompt.
    const prompt = mcpManager.prompts().find((item) => `${item.server}:${item.name}` === name);
    if (!prompt) return false;
    const parsed = parsePromptArguments((match[2] ?? '').trim(), prompt.arguments);
    if (parsed.error) { reportCustomCommand(`/${name}: ${parsed.error}`); return true; }
    try {
      const rendered = await mcpManager.renderPrompt(name, parsed.values);
      if (!rendered.ok) { reportCustomCommand(`/${name}: ${rendered.error}`); return true; }
      await execute(rendered.output, { reason: `mcp prompt /${name}` });
    } catch (error) { reportCustomCommand(`/${name} failed: ${error instanceof Error ? error.message : String(error)}`); }
    return true;
  }
  // Hot reload: edits to command files apply to the next invocation.
  commands = await CommandRegistry.discover(workspace, config.commands);
  const definition = commands.get(name);
  if (!definition) { reportCustomCommand(`Command /${name} disappeared during reload.`); return true; }
  const mapping = mapCommandModel(definition.model);
  if (mapping.error) { reportCustomCommand(`/${name}: ${mapping.error}`); return true; }
  let commandAgent: string | undefined;
  if (definition.agent) {
    const target = agents.get(definition.agent);
    if (!target) { reportCustomCommand(`/${name}: unknown or disabled agent "${definition.agent}". Available: ${agents.list().filter((item) => !item.hidden).map((item) => item.id).join(', ') || '(none)'}`); return true; }
    commandAgent = target.id;
  }
  // subagent: true runs the command in its own session instead of the conversation.
  const isolated = definition.subagent === true;
  if (isolated) reportCustomCommand(`/${name}: running in an isolated subagent session.`);
  try {
    const prompt = await renderCommand(definition.template, (match[2] ?? '').trim(), async (command) => {
      const result = await tools.execute('shell', { command }, { workspace });
      return result.ok ? result.output : `(command failed: ${result.output})`;
    });
    await execute(prompt, {
      ...(mapping.override?.provider ? { provider: mapping.override.provider } : {}),
      ...(mapping.override?.localModel ? { localModel: mapping.override.localModel } : {}),
      ...(commandAgent ? { agent: commandAgent } : {}),
      ...(isolated ? { isolated: true } : {}),
      reason: `custom command /${name}`,
    });
  } catch (error) { reportCustomCommand(`/${name} failed: ${error instanceof Error ? error.message : String(error)}`); }
  return true;
};

const customCommandLine = async (): Promise<string> => {
  commands = await CommandRegistry.discover(workspace, config.commands);
  const lines = [
    ...commands.list().map((command) => `/${command.name}${command.description ? ` — ${command.description}` : ''}`),
    // X3.7: MCP prompts double as generated slash commands.
    ...mcpManager.prompts().map((prompt) => `/${prompt.server}:${prompt.name}${prompt.description ? ` — ${prompt.description}` : ''}`),
  ];
  return lines.length ? `\nCustom commands: ${lines.join(', ')}` : '';
};

const mcpStatusLines = (): string[] => {
  const statuses = mcpManager.statuses();
  if (!statuses.length) return ['No MCP servers configured (add them under "mcp.servers" in liminal.config.json).'];
  return statuses.map((status) => {
    const info = status.serverInfo ? ` — ${status.serverInfo.name} ${status.serverInfo.version}` : '';
    const toolsLabel = status.tools.length ? ` — tools: ${status.tools.join(', ')}` : '';
    const error = status.error ? `\n  error: ${status.error}` : '';
    const warnings = status.warnings.length ? `\n  warnings: ${status.warnings.join('; ')}` : '';
    return `${status.name} [${status.type}] ${status.state}${info}${toolsLabel}${error}${warnings}`;
  });
};

const agentListLines = (): string[] =>
  agents.list().filter((item) => !item.hidden).map((item) =>
    `${item.id}${item.id === currentAgentId() ? ' (active)' : ''} [${item.mode}]${item.description ? ` — ${item.description}` : ''}${item.source !== 'built-in' ? ` (${item.source})` : ''}`);
const selectAgent = (argument: string | undefined, report: (text: string) => void): void => {
  if (!argument) { report(`Active agent: ${currentAgentId()}\nAvailable agents:\n${agentListLines().join('\n') || '(none)'}`); return; }
  const target = agents.get(argument);
  if (!target) { report(`Unknown or disabled agent: ${argument}. Available: ${agents.list().filter((item) => !item.hidden).map((item) => item.id).join(', ') || '(none)'}`); return; }
  agentOverride = target.id;
  if (activeSession) { activeSession.agent = target.id; void sessions.save(activeSession); }
  if (tui) tui.setAgent(target.id);
  report(`Active agent: ${target.id} (model mode unchanged: ${engine.getMode()})`);
};

if (tui) {
  tui.start();
  try {
    if (instruction) await execute(instruction);
    let exiting = Boolean(instruction);
    while (!exiting) {
      const input = await tui.readInput();
      if (!input) continue;
      if (!input.startsWith('/')) { await execute(input); continue; }
      if (await runCustomCommand(input)) continue;
      const [command, argument] = input.split(/\s+/, 2);
      switch (command) {
        case '/help': tui.add('help', `/model [auto|local|cloud] · /agent [name] · /status · /mcps · /clear · /sessions · /diff · /usage · /exit${await customCommandLine()}`, 'muted'); break;
        case '/agent': case '/agents': selectAgent(argument, (text) => tui.add('agent', text, 'muted')); break;
        case '/model':
          if (argument && ['auto', 'local', 'cloud'].includes(argument)) { engine.setMode(argument as ModelMode); tui.setMode(argument as ModelMode); tui.add('mode', argument, argument === 'cloud' ? 'cloud' : 'local'); }
          else tui.add('mode', engine.getMode(), engine.getMode() === 'cloud' ? 'cloud' : 'local');
          break;
        case '/status': tui.add('status', `mode ${engine.getMode()} · agent ${currentAgentId()} · session ${activeSession?.id ?? 'new'} · permissions ${approvals.granted().join(', ') || 'defaults only'} · ${workspace}`, 'muted'); break;
        case '/mcps': tui.add('mcps', mcpStatusLines().join('\n'), 'muted'); break;
        case '/clear': activeSession = undefined; tui.setSession(undefined); tui.add('system', 'Conversation cleared; saved sessions were retained.', 'muted'); break;
        case '/sessions': {
          const rows = await sessions.list(); tui.add('sessions', rows.length ? rows.map((row) => `${row.id.slice(0, 8)} ${row.mode} ${row.title}`).join('\n') : 'No saved sessions.', 'muted'); break;
        }
        case '/diff': { const result = await tools.execute('git_diff', {}, { workspace }); tui.addDiff(result.output); break; }
        case '/usage': tui.add('usage', activeSession ? JSON.stringify(activeSession.usage, null, 2) : 'No active session.', 'muted'); break;
        case '/exit': exiting = true; break;
        default: tui.add('error', `Unknown command: ${command}. Type /help.`, 'error');
      }
    }
  } finally { tui.stop(); await mcpManager.disconnect(); }
} else if (instruction) {
  await execute(instruction); await mcpManager.disconnect(); terminal!.close();
} else {
  stdout.write(`Liminal 0.2.0 — ${engine.getMode()} mode — agent ${currentAgentId()} — ${workspace}\nType /help for commands. Ctrl+C cancels a run.\n`);
  let exiting = false;
  while (!exiting) {
    stdout.write(`\nliminal (${currentAgentId()})> `);
    const raw = await terminalQueue.next();
    if (raw === undefined) break;
    const input = raw.trim();
    if (!input) continue;
    if (!input.startsWith('/')) { await execute(input); continue; }
    if (await runCustomCommand(input)) continue;
    const [command, argument] = input.split(/\s+/, 2);
    switch (command) {
      case '/help': stdout.write(`/model [auto|local|cloud]  /agent [name]  /status  /mcps  /clear  /sessions  /diff  /usage  /exit${await customCommandLine()}\n`); break;
      case '/agent': case '/agents': selectAgent(argument, (text) => stdout.write(`${text}\n`)); break;
      case '/model':
        if (argument && ['auto', 'local', 'cloud'].includes(argument)) { engine.setMode(argument as ModelMode); stdout.write(`Mode: ${argument}\n`); }
        else stdout.write(`Mode: ${engine.getMode()}\n`);
        break;
      case '/status': stdout.write(`Mode: ${engine.getMode()}\nAgent: ${currentAgentId()}\nSession: ${activeSession?.id ?? '(new)'}\nGranted for this launch: ${approvals.granted().join(', ') || '(defaults only)'}\nWorkspace: ${workspace}\n`); break;
      case '/mcps': stdout.write(`${mcpStatusLines().join('\n')}\n`); break;
      case '/clear': activeSession = undefined; stdout.write('Conversation cleared; the previous session remains saved.\n'); break;
      case '/sessions': {
        const rows = await sessions.list(); stdout.write(rows.length ? `${rows.map((row) => `${row.id}  ${row.mode.padEnd(5)}  ${row.updatedAt}  ${row.title}`).join('\n')}\n` : 'No saved sessions.\n'); break;
      }
      case '/diff': {
        const result = await tools.execute('git_diff', {}, { workspace }); stdout.write(`${result.output}\n`); break;
      }
      case '/usage': stdout.write(activeSession ? `${JSON.stringify(activeSession.usage, null, 2)}\n` : 'No active session.\n'); break;
      case '/exit': exiting = true; break;
      default: stdout.write(`Unknown command: ${command}. Type /help.\n`);
    }
  }
  await mcpManager.disconnect();
  terminal!.close();
}
