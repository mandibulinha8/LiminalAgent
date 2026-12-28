import { emitKeypressEvents } from 'node:readline';
import type { Key } from 'node:readline';
import type { ReadStream, WriteStream } from 'node:tty';
import { parseQuestionAnswer } from '@liminal/core';
import type { AgentEvent, ApprovalHandler, ApprovalRequest, ModelMode, QuestionAnswer, QuestionHandler, QuestionSpec, UsageLedger } from '@liminal/shared';

type Tone = 'plain' | 'local' | 'cloud' | 'success' | 'warning' | 'error' | 'muted' | 'input' | 'diff-add' | 'diff-remove' | 'diff-header';
interface TimelineItem { tag: string; text: string; tone: Tone; }

const codes: Record<Tone, string> = {
  plain: '0', local: '36', cloud: '35', success: '32', warning: '33', error: '31', muted: '2',
  input: '97',
  'diff-add': '32', 'diff-remove': '31', 'diff-header': '36',
};
const visibleLength = (value: string): number => {
  let plain = value.replaceAll('\x1b[0m', '');
  for (const code of Object.values(codes)) plain = plain.replaceAll(`\x1b[${code}m`, '');
  return plain.length;
};

function wrap(value: string, width: number): string[] {
  const result: string[] = [];
  for (const sourceLine of value.replaceAll('\t', '  ').split(/\r?\n/)) {
    if (!sourceLine) { result.push(''); continue; }
    let line = sourceLine;
    while (line.length > width) { result.push(line.slice(0, width)); line = line.slice(width); }
    result.push(line);
  }
  return result;
}

function color(value: string, tone: Tone, enabled: boolean): string { return enabled && tone !== 'plain' ? `\x1b[${codes[tone]}m${value}\x1b[0m` : value; }
function formatNumber(value: number | undefined): string { return value === undefined ? 'not reported' : new Intl.NumberFormat('en-US').format(value); }
function fitFields(fields: string[], width: number): string {
  const selected: string[] = [];
  for (const field of fields) {
    const candidate = [...selected, field].join(' · ');
    if (candidate.length + 2 > width) break;
    selected.push(field);
  }
  const omitted = fields.length > selected.length;
  if (omitted) while (selected.length && ` ${selected.join(' · ')} · … `.length > width) selected.pop();
  const result = selected.join(' · ');
  if (!result) return width >= 2 ? ` ${'…'.slice(0, width - 1)}` : ''.padEnd(width);
  return ` ${result}${omitted ? ' · …' : ''} `.slice(0, width);
}

export function shouldUseTui(requested: boolean, inputTty: boolean | undefined, outputTty: boolean | undefined): boolean { return Boolean(requested && inputTty && outputTty); }
export function boundOperational(value: string, maximum = 2_000): string {
  const marker = '\n...[truncated]';
  return value.length <= maximum ? value : `${value.slice(0, Math.max(0, maximum - marker.length))}${marker}`;
}

export interface FrameState {
  mode: ModelMode;
  provider: 'local' | 'cloud' | undefined;
  workspace: string;
  session: string | undefined;
  agent?: string;
  timeline: TimelineItem[];
  input: string;
  inputLabel: string;
  scrollOffset: number;
  running: boolean;
  context?: { characters: number; maximum: number; messages: number };
  usage?: UsageLedger;
  thinking: string | undefined;
}

export function timelineLineCount(state: FrameState, columns: number): number {
  const width = Math.max(1, columns);
  const durable = state.timeline.reduce((total, item) => total + wrap(item.text, Math.max(1, width - item.tag.length - 4)).length, 0);
  return durable + (state.thinking ? wrap(state.thinking, Math.max(1, width - 11)).length : 0);
}

function inputView(input: string, available: number): string { return available <= 0 ? '' : input.slice(Math.max(0, input.length - available)); }

export function renderFrame(state: FrameState, columns: number, rows: number, colorsEnabled: boolean): string {
  const width = Math.max(1, columns);
  const height = Math.max(1, rows);
  const provider = state.provider ?? (state.mode === 'cloud' ? 'cloud' : 'local');
  const workspace = state.workspace.split(/[\\/]/).at(-1) ?? state.workspace;
  const title = width < 20 ? ` ${provider[0]?.toUpperCase() ?? 'L'} ` : ` LIMINAL  ${state.mode.toUpperCase()}  ${provider.toUpperCase()} `;
  const titleText = title.slice(0, width);
  const rightMaximum = width >= 72 ? Math.min(24, Math.floor(width / 3), Math.max(0, width - titleText.length)) : 0;
  const right = rightMaximum >= 4 ? ` ${workspace.slice(-(rightMaximum - 2))} ` : '';
  const ruleLength = Math.max(0, width - visibleLength(titleText) - visibleLength(right));
  const header = color(titleText, provider, colorsEnabled) + color('─'.repeat(ruleLength), 'muted', colorsEnabled) + color(right, 'muted', colorsEnabled);

  const localTokens = state.usage?.localTokens.totalTokens;
  const cloudTokens = state.usage?.cloudTokens.totalTokens;
  const context = state.context ? `${Math.min(100, Math.round(state.context.characters / state.context.maximum * 100))}% ctx` : 'ctx —';
  const requests = state.usage ? `L${state.usage.localRequests}/C${state.usage.cloudRequests}` : 'L0/C0';
  const tokens = `tokens L:${formatNumber(localTokens)} C:${formatNumber(cloudTokens)}`;
  const session = width >= 100 && state.session ? ` · session ${state.session.slice(0, 8)}` : '';
  const statusText = fitFields([state.running ? 'RUNNING' : 'READY', requests, context, tokens, 'cost not reported', ...(state.agent ? [`agent ${state.agent}`] : []), ...(session ? [session.slice(3)] : [])], width);
  const status = color(statusText, state.running ? 'warning' : 'muted', colorsEnabled);
  const helpText = width < 12 ? '/help'.slice(0, width) : width < 16 ? '^C /help'.slice(0, width) : width < 24 ? '^C cancel /help'.slice(0, width) : fitFields(['Ctrl+C cancel', '/help', 'PgUp/PgDn scroll', '↑/↓ history'], width);
  const help = color(helpText, 'muted', colorsEnabled);
  const maxLabel = Math.max(1, Math.min(state.inputLabel.length, Math.floor(width / 2)));
  const inputLabel = ` ${state.inputLabel.slice(0, maxLabel)} `;
  const input = `${color(inputLabel.slice(0, width), 'input', colorsEnabled)}${inputView(state.input, Math.max(0, width - inputLabel.length))}`;

  const bodyHeight = Math.max(0, height - 4);
  const bodyLines: Array<{ text: string; tone: Tone }> = [];
  for (const item of state.timeline) {
    const prefix = `[${item.tag}] `;
    const lines = wrap(item.text, Math.max(10, width - prefix.length - 1));
    for (let index = 0; index < lines.length; index++) bodyLines.push({ text: `${index === 0 ? prefix : ' '.repeat(prefix.length)}${lines[index]}`, tone: item.tone });
  }
  if (state.thinking) {
    const prefix = '[thinking] ';
    const lines = wrap(state.thinking, Math.max(1, width - prefix.length));
    for (let index = 0; index < lines.length; index++) bodyLines.push({ text: `${index === 0 ? prefix : ' '.repeat(prefix.length)}${lines[index]}`, tone: 'muted' });
  }
  const end = Math.max(0, bodyLines.length - state.scrollOffset);
  const start = Math.max(0, end - bodyHeight);
  const visible = bodyLines.slice(start, end).map((line) => color(line.text.slice(0, width), line.tone, colorsEnabled));
  while (visible.length < bodyHeight) visible.unshift('');
  if (height === 1) return input;
  if (height === 2) return [header, input].join('\n');
  if (height === 3) return [header, status, input].join('\n');
  return [header, ...visible, status, input, help].join('\n');
}

export class NativeTui implements ApprovalHandler, QuestionHandler {
  private readonly state: FrameState;
  private renderPending = false;
  private activeAbort: AbortController | undefined;
  private inputHistory: string[] = [];
  private historyIndex = 0;
  private colorsEnabled: boolean;
  private acceptingReasoning = true;

  private readonly globalKey = (_text: string, key: Key) => {
    if (key.ctrl && key.name === 'c' && this.activeAbort) { this.activeAbort.abort(); this.add('cancel', 'Cancellation requested.', 'warning'); return; }
    if (key.name === 'pageup' || (key.ctrl && key.name === 'u')) { this.scrollBy(5); return; }
    if (key.name === 'pagedown' || (key.ctrl && key.name === 'd')) this.scrollBy(-5);
  };
  private readonly resize = () => this.scheduleRender();

  constructor(private readonly inputStream: ReadStream, private readonly outputStream: WriteStream, workspace: string, mode: ModelMode, private readonly autoApprove = false) {
    this.colorsEnabled = !process.env['NO_COLOR'] && outputStream.isTTY;
    this.state = { mode, provider: undefined, workspace, session: undefined, timeline: [], input: '', inputLabel: '›', scrollOffset: 0, running: false, thinking: undefined };
  }

  start(): void {
    emitKeypressEvents(this.inputStream);
    this.inputStream.on('keypress', this.globalKey);
    this.outputStream.on('resize', this.resize);
    this.inputStream.setRawMode?.(true); this.inputStream.resume();
    this.outputStream.write('\x1b[?1049h\x1b[?25h');
    this.add('system', 'Flight recorder ready. Type /help for commands.', 'muted');
    this.renderNow();
  }
  stop(): void { this.inputStream.removeListener('keypress', this.globalKey); this.outputStream.removeListener('resize', this.resize); this.inputStream.setRawMode?.(false); this.outputStream.write('\x1b[?25h\x1b[?1049l'); }
  setMode(mode: ModelMode): void { this.state.mode = mode; this.scheduleRender(); }
  snapshot(): FrameState { return structuredClone(this.state); }
  setSession(id: string | undefined): void { this.state.session = id; this.scheduleRender(); }
  setAgent(agent: string | undefined): void { if (agent) this.state.agent = agent; else delete this.state.agent; this.scheduleRender(); }
  setAbortController(controller: AbortController | undefined): void {
    this.activeAbort = controller; this.state.running = Boolean(controller);
    if (!controller) { this.acceptingReasoning = false; this.clearThinking(); }
    this.scheduleRender();
  }
  add(tag: string, text: string, tone: Tone = 'plain'): void { this.state.timeline.push({ tag, text, tone }); this.state.scrollOffset = 0; this.scheduleRender(); }
  ensureAssistant(text: string): void { if (this.state.timeline.at(-1)?.tag !== 'assistant') this.add('assistant', text, this.state.provider ?? 'local'); }
  addDiff(diff: string): void {
    for (const line of diff.split(/\r?\n/)) {
      const tone: Tone = line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') || line.startsWith('diff ') ? 'diff-header' : line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : 'plain';
      this.add('diff', line || ' ', tone);
    }
  }

  onEvent(event: AgentEvent): void {
    switch (event.type) {
      case 'run-started': this.state.session = event.sessionId; this.state.mode = event.mode; this.acceptingReasoning = true; this.clearThinking(); break;
      case 'provider-selected': this.state.provider = event.provider; this.add('provider', `${event.provider}: ${event.reason}`, event.provider); break;
      case 'text-delta': {
        this.acceptingReasoning = false; this.clearThinking();
        const last = this.state.timeline.at(-1);
        if (last?.tag === 'assistant') last.text += event.delta;
        else this.state.timeline.push({ tag: 'assistant', text: event.delta, tone: event.provider });
        break;
      }
      case 'reasoning-delta': if (this.acceptingReasoning) this.state.thinking = `${this.state.thinking ?? ''}${event.delta}`; break;
      case 'tool-started': this.acceptingReasoning = false; this.clearThinking(); this.add('tool', boundOperational(`${event.name} ${JSON.stringify(event.input)}`), 'warning'); break;
      case 'tool-finished': this.add(event.result.ok ? 'ok' : 'error', boundOperational(`${event.name}: ${event.result.output}`), event.result.ok ? 'success' : 'error'); break;
      case 'approval-required': this.add('approval', `${event.request.tool}: ${event.request.reason}`, 'warning'); break;
      case 'routing': this.state.provider = event.event.to; this.add('route', event.event.reason, 'cloud'); break;
      case 'context-status': this.state.context = event; this.acceptingReasoning = true; this.clearThinking(); break;
      case 'usage-updated': this.state.usage = event.usage; break;
      case 'verification': this.add(event.ok ? 'verified' : 'verify', event.message, event.ok ? 'success' : 'error'); break;
      case 'subagent-started': this.add('subagent', `${event.agent} started in session ${event.sessionID.slice(0, 8)}${event.description ? ` — ${event.description}` : ''}`, 'warning'); break;
      case 'subagent-update': this.add(event.status === 'failed' ? 'error' : 'subagent', `${event.agent}: ${event.message}`, event.status === 'failed' ? 'error' : event.status === 'completed' ? 'success' : 'muted'); break;
      case 'formatted': this.add('format', `${event.path} — ${event.command} ${event.ok ? 'formatted' : `failed: ${event.error ?? ''}`}`, event.ok ? 'muted' : 'error'); break;
      case 'error': this.acceptingReasoning = false; this.clearThinking(); this.add('error', event.message, 'error'); break;
      case 'run-finished': this.state.session = event.sessionId; this.state.provider = event.provider; this.acceptingReasoning = false; this.clearThinking(); break;
    }
    this.scheduleRender();
  }

  async approve(request: ApprovalRequest): Promise<boolean> {
    const detail = `${request.permission} · ${request.tool} · ${request.reason}`;
    if (this.autoApprove && request.permission !== 'cloud') { this.add('approved', detail, 'success'); return true; }
    const answer = await this.readInput(`ALLOW ${request.permission} FOR THIS LAUNCH? y/N`);
    const approved = /^(y|yes)$/i.test(answer.trim());
    this.add(approved ? 'approved' : this.activeAbort?.signal.aborted ? 'cancelled' : 'denied', detail, approved ? 'success' : 'error');
    return approved;
  }

  /** T1: structured questions in the timeline; numbers select options, free text passes through, empty input dismisses. */
  async ask(questions: QuestionSpec[]): Promise<QuestionAnswer[] | undefined> {
    const answers: QuestionAnswer[] = [];
    for (const question of questions) {
      this.add('question', `${question.header} — ${question.prompt}`, 'warning');
      for (const [index, option] of (question.options ?? []).entries()) this.add('question', `  ${index + 1}) ${option.label}${option.description ? ` — ${option.description}` : ''}`, 'muted');
      const answer = (await this.readInput(question.options?.length ? (question.multiple ? 'NUMBERS or text ›' : 'NUMBER or text ›') : '›')).trim();
      if (!answer) { this.add('cancelled', `${question.header}: dismissed`, 'muted'); return undefined; }
      answers.push({ header: question.header, answer: parseQuestionAnswer(answer, question) });
    }
    return answers;
  }

  readInput(label = '›'): Promise<string> {
    this.state.inputLabel = label; this.state.input = ''; this.scheduleRender();
    return new Promise((resolve) => {
      const onKey = (text: string, key: Key) => {
        if (key.ctrl && key.name === 'c') {
          if (this.activeAbort) { this.activeAbort.abort(); this.inputStream.removeListener('keypress', onKey); this.state.input = ''; this.scheduleRender(); resolve(''); return; }
          this.state.input = ''; this.scheduleRender(); return;
        }
        if (key.name === 'pageup' || key.name === 'pagedown' || (key.ctrl && (key.name === 'u' || key.name === 'd'))) return;
        if (key.name === 'up') { if (this.inputHistory.length) { this.historyIndex = Math.max(0, this.historyIndex - 1); this.state.input = this.inputHistory[this.historyIndex] ?? ''; this.scheduleRender(); } return; }
        if (key.name === 'down') { if (this.inputHistory.length) { this.historyIndex = Math.min(this.inputHistory.length, this.historyIndex + 1); this.state.input = this.inputHistory[this.historyIndex] ?? ''; this.scheduleRender(); } return; }
        if (key.name === 'backspace') { this.state.input = this.state.input.slice(0, -1); this.scheduleRender(); return; }
        if (key.name === 'return' || key.name === 'enter') {
          const value = this.state.input.trim();
          this.inputStream.removeListener('keypress', onKey);
          if (value && label === '›') { this.inputHistory.push(value); this.historyIndex = this.inputHistory.length; }
          this.state.input = ''; this.state.inputLabel = '›'; this.scheduleRender(); resolve(value); return;
        }
        if (!key.ctrl && !key.meta && text && text >= ' ') { this.state.input += text; this.scheduleRender(); }
      };
      this.inputStream.on('keypress', onKey);
    });
  }

  private scheduleRender(): void {
    if (this.renderPending) return;
    this.renderPending = true;
    setTimeout(() => { this.renderPending = false; this.renderNow(); }, 16).unref();
  }
  private renderNow(): void {
    const columns = this.outputStream.columns ?? 100; const rows = this.outputStream.rows ?? 30;
    const frame = renderFrame(this.state, columns, rows, this.colorsEnabled);
    const inputRow = rows <= 2 ? rows : rows === 3 ? 3 : rows - 1;
    const maxLabel = Math.max(1, Math.min(this.state.inputLabel.length, Math.floor(Math.max(1, columns) / 2)));
    const labelLength = Math.min(columns, maxLabel + 2);
    const shownInput = inputView(this.state.input, Math.max(0, columns - labelLength));
    const cursorColumn = Math.max(1, Math.min(columns, labelLength + shownInput.length + 1));
    this.outputStream.write(`\x1b[H\x1b[2J${frame}\x1b[${Math.max(1, inputRow)};${cursorColumn}H`);
  }
  private scrollBy(delta: number): void {
    const bodyHeight = Math.max(0, (this.outputStream.rows ?? 30) - 4);
    const maximum = Math.max(0, timelineLineCount(this.state, this.outputStream.columns ?? 100) - bodyHeight);
    this.state.scrollOffset = Math.max(0, Math.min(maximum, this.state.scrollOffset + delta)); this.scheduleRender();
  }
  private clearThinking(): void {
    this.state.thinking = undefined;
    const bodyHeight = Math.max(0, (this.outputStream.rows ?? 30) - 4);
    const maximum = Math.max(0, timelineLineCount(this.state, this.outputStream.columns ?? 100) - bodyHeight);
    this.state.scrollOffset = Math.min(this.state.scrollOffset, maximum);
  }
}
