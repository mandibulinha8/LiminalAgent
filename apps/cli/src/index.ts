#!/usr/bin/env node
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { Command } from 'commander';
import pino from 'pino';
import { loadConfig } from '@liminal/config';
import { AgentEngine, createDefaultTools, RememberingApprovalHandler, SessionStore, ToolRegistry } from '@liminal/core';
import { CodexCliProvider, LocalOpenAIProvider } from '@liminal/providers';
import type { AgentEvent, ApprovalHandler, ApprovalRequest, ModelMode, Session } from '@liminal/shared';
import { NativeTui, shouldUseTui } from './tui.js';

const program = new Command()
  .name('liminal')
  .description('Local-first terminal coding agent')
  .version('0.1.0')
  .argument('[instruction...]', 'instruction to execute; omit for interactive mode')
  .option('-m, --model <mode>', 'routing mode: auto, local, or cloud', 'auto')
  .option('-c, --config <path>', 'configuration file path')
  .option('-r, --resume <session-id>', 'resume a saved session')
  .option('--yes', 'approve requested file edits and shell commands (cloud still follows config)')
  .option('--tui', 'use the full-screen portable terminal interface')
  .option('--no-stream', 'print only the final response')
  .parse();

const options = program.opts<{ model: string; config?: string; resume?: string; yes?: boolean; tui?: boolean; stream: boolean }>();
if (!['auto', 'local', 'cloud'].includes(options.model)) program.error('--model must be auto, local, or cloud');
const workspace = process.cwd();
const instruction = program.args.join(' ').trim();
const useTui = shouldUseTui(Boolean(options.tui), stdin.isTTY, stdout.isTTY);
const config = await loadConfig(workspace, { ...(options.config ? { configPath: options.config } : {}), mode: options.model as ModelMode });
const logger = pino({ level: config.logging.level });
const terminal = useTui ? undefined : createInterface({ input: stdin, output: stdout, terminal: true });
const tui = useTui ? new NativeTui(stdin, stdout, workspace, options.model as ModelMode, Boolean(options.yes)) : undefined;

class TerminalApprovals implements ApprovalHandler {
  constructor(private readonly autoApprove: boolean) {}
  async approve(request: ApprovalRequest): Promise<boolean> {
    if (this.autoApprove && request.permission !== 'cloud') return true;
    if (!stdin.isTTY) return false;
    const answer = await terminal!.question(`\nAllow ${request.permission} operations for this Liminal launch? ${request.tool}: ${request.reason} [y/N] `);
    return /^(y|yes)$/i.test(answer.trim());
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
};
const tools = new ToolRegistry(createDefaultTools(config.context.maxToolOutputCharacters), levels, approvals);
if (config.model.mode !== 'cloud' && config.model.local.autoDetectTemperature) {
  const inspectionProvider = new LocalOpenAIProvider({ ...config.model.local, timeoutMs: 2_500 });
  const inspection = await inspectionProvider.inspectContext(AbortSignal.timeout(2_500));
  if (inspection.temperature !== undefined) config.model.local.temperature = inspection.temperature;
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
const engine = new AgentEngine({ config, local, cloud, tools, sessions, approvals, onEvent: renderEvent });

let activeSession: Session | undefined = options.resume ? await sessions.load(options.resume) : undefined;
if (activeSession && path.resolve(activeSession.workspace) !== path.resolve(workspace)) {
  throw new Error(`Session workspace is ${activeSession.workspace}, but the current workspace is ${workspace}`);
}

const execute = async (instruction: string): Promise<void> => {
  const controller = new AbortController();
  const cancel = () => { controller.abort(); stdout.write('\n[cancelling]\n'); };
  if (tui) { tui.add('user', instruction, 'plain'); tui.setAbortController(controller); }
  else process.once('SIGINT', cancel);
  streamed = false;
  try {
    const completed = await engine.run(instruction, { ...(activeSession ? { session: activeSession } : {}), signal: controller.signal });
    activeSession = completed.session;
    if (tui) { tui.setSession(activeSession.id); tui.ensureAssistant(completed.result); }
    else if (!options.stream || !streamed) stdout.write(`\n${completed.result}\n`); else stdout.write('\n');
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error); logger.debug(error);
    if (tui) tui.add('error', text, 'error'); else stdout.write(`\nLiminal failed: ${text}\n`);
  } finally { if (tui) tui.setAbortController(undefined); else process.removeListener('SIGINT', cancel); }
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
      const [command, argument] = input.split(/\s+/, 2);
      switch (command) {
        case '/help': tui.add('help', '/model [auto|local|cloud] · /status · /clear · /sessions · /diff · /usage · /exit', 'muted'); break;
        case '/model':
          if (argument && ['auto', 'local', 'cloud'].includes(argument)) { engine.setMode(argument as ModelMode); tui.setMode(argument as ModelMode); tui.add('mode', argument, argument === 'cloud' ? 'cloud' : 'local'); }
          else tui.add('mode', engine.getMode(), engine.getMode() === 'cloud' ? 'cloud' : 'local');
          break;
        case '/status': tui.add('status', `mode ${engine.getMode()} · session ${activeSession?.id ?? 'new'} · permissions ${approvals.granted().join(', ') || 'defaults only'} · ${workspace}`, 'muted'); break;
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
  } finally { tui.stop(); }
} else if (instruction) {
  await execute(instruction); terminal!.close();
} else {
  stdout.write(`Liminal 0.1.0 — ${engine.getMode()} mode — ${workspace}\nType /help for commands. Ctrl+C cancels a run.\n`);
  let exiting = false;
  while (!exiting) {
    const input = (await terminal!.question('\nliminal> ')).trim();
    if (!input) continue;
    if (!input.startsWith('/')) { await execute(input); continue; }
    const [command, argument] = input.split(/\s+/, 2);
    switch (command) {
      case '/help': stdout.write('/model [auto|local|cloud]  /status  /clear  /sessions  /diff  /usage  /exit\n'); break;
      case '/model':
        if (argument && ['auto', 'local', 'cloud'].includes(argument)) { engine.setMode(argument as ModelMode); stdout.write(`Mode: ${argument}\n`); }
        else stdout.write(`Mode: ${engine.getMode()}\n`);
        break;
      case '/status': stdout.write(`Mode: ${engine.getMode()}\nSession: ${activeSession?.id ?? '(new)'}\nGranted for this launch: ${approvals.granted().join(', ') || '(defaults only)'}\nWorkspace: ${workspace}\n`); break;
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
  terminal!.close();
}
