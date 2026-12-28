import type { LiminalConfig } from '@liminal/config';
import type { AgentEvent, ApprovalHandler, ModelProvider, Session, ToolResult, ToolSpec } from '@liminal/shared';
import type { AgentRegistry } from './agents.js';
import { AgentEngine } from './agent.js';
import { createMcpTools } from './mcp.js';
import type { McpManager } from './mcp.js';
import { SessionStore } from './session.js';
import type { SkillCatalog } from './skills.js';
import type { PluginManager } from './plugins.js';
import { createDefaultTools, createMcpResourceTool, createPatchTool, createSkillTool, ToolRegistry } from './tools.js';
import { resolveWebsearchProvider } from './websearch.js';

const REPORT_CHARACTERS = 4_000;

export interface SubagentRunnerDeps {
  config: LiminalConfig;
  local: ModelProvider;
  cloud: ModelProvider;
  agents: AgentRegistry;
  approvals: ApprovalHandler;
  /** Session store for child sessions (shared with the parent run). */
  sessions: SessionStore;
  workspace: string;
  /** Current nesting depth: 0 for a top-level run. */
  depth: number;
  /** Forwarded to the parent run as subagent notifications. */
  onEvent?: (event: AgentEvent) => void;
  /** Terminal child updates also reach the parent conversation (engine injects a system message). */
  onChildReport?: (update: { sessionID: string; agent: string; status: 'running' | 'completed' | 'failed'; message: string }) => void;
  /** Maximum total spawns for this run tree (orchestrated workers inherit the cap). */
  cap?: number;
  skills?: SkillCatalog;
  mcpManager?: McpManager;
  /** Plugin manager shared with the parent run (X4): child runs get plugin tools and hooks. */
  plugins?: PluginManager;
}

interface ChildRun {
  sessionID: string;
  agent: string;
  finished: boolean;
}

/**
 * Model-facing delegation (A4): spawns child agent sessions that run in the
 * background. The tool returns immediately with the child session id; progress
 * and the final report reach the parent through `onEvent` notifications.
 * Continuation passes the child `sessionID` back to the tool.
 */
export class SubagentRunner {
  private readonly children = new Map<string, ChildRun>();
  private spawned = 0;

  constructor(private readonly deps: SubagentRunnerDeps) {}

  get spawnCount(): number { return this.spawned; }

  /** Agents the model may delegate to (subagent-capable, visible, enabled). */
  private delegateTargets(): string[] {
    return this.deps.agents.list().filter((agent) => !agent.hidden && agent.mode !== 'primary').map((agent) => agent.id);
  }

  private childToolRegistry(): ToolRegistry {
    const { config } = this.deps;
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
    // The subagent tool itself is injected by AgentEngine (which owns depth and
    // cap accounting), so the child registry carries only the standard tools.
    const tools = [
      ...createDefaultTools(config.context.maxToolOutputCharacters, undefined, { websearch: resolveWebsearchProvider(config.websearch) }),
      createPatchTool(config.context.maxToolOutputCharacters),
      ...(this.deps.skills && (this.deps.skills.size || this.deps.mcpManager) ? [createSkillTool(this.deps.skills, this.deps.mcpManager ? { manager: this.deps.mcpManager } : undefined)] : []),
      ...(this.deps.mcpManager ? [...createMcpTools(this.deps.mcpManager), createMcpResourceTool(this.deps.mcpManager)] : []),
      ...(this.deps.plugins ? this.deps.plugins.tools() : []),
    ];
    return new ToolRegistry(tools, levels, this.deps.approvals);
  }

  private createTool(depth: number): ToolSpec {
    return {
      definition: {
        name: 'subagent',
        description: 'Delegate a task to a child agent session that runs in the background. Returns immediately with the child session id; you receive notifications as the child progresses and its final report when it finishes. Pass the sessionID to continue the same child conversation. Available agents: general (broad work), explore (read-only inspection), or any other subagent-mode agent.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'The complete task for the child agent, with all context it needs.' },
            agent: { type: 'string', description: 'Agent id to delegate to (default: general).' },
            description: { type: 'string', description: 'Short label for the delegated task (shown in notifications).' },
            sessionID: { type: 'string', description: 'Existing child session id to continue instead of starting a new one.' },
          },
          required: ['prompt'],
        },
      },
      permission: 'read',
      timeoutMs: 30_000,
      execute: async (input, context): Promise<ToolResult> => this.spawnTool(input, context.workspace, depth),
    };
  }

  /** Tool entry point for top-level runs (depth 0). */
  tool(): ToolSpec { return this.createTool(this.deps.depth); }

  private async spawnTool(input: unknown, workspace: string, depth: number): Promise<ToolResult> {
    const args = input as { prompt?: unknown; agent?: unknown; description?: unknown; sessionID?: unknown };
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return { ok: false, output: 'The subagent prompt is required', truncated: false, errorKind: 'validation' };
    const requested = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : 'general';
    const agent = this.deps.agents.get(requested);
    if (!agent) {
      return { ok: false, output: `Unknown or disabled agent: ${requested}. Available delegation targets: ${this.delegateTargets().join(', ') || '(none)'}`, truncated: false, errorKind: 'validation' };
    }
    if (agent.mode === 'primary') {
      return { ok: false, output: `Agent ${agent.id} is a primary agent and cannot receive delegations`, truncated: false, errorKind: 'validation' };
    }
    if (depth >= this.deps.config.subagents.maxDepth) {
      return { ok: false, output: `Subagent nesting limit reached (maxDepth ${this.deps.config.subagents.maxDepth}); this child cannot spawn further subagents`, truncated: false, errorKind: 'permission' };
    }
    if (this.deps.cap !== undefined && this.spawned >= this.deps.cap) {
      return { ok: false, output: `Subagent limit for this run reached (${this.deps.cap} spawned)`, truncated: false, errorKind: 'permission' };
    }
    let session: Session;
    if (typeof args.sessionID === 'string' && args.sessionID.trim()) {
      const existing = await this.deps.sessions.load(args.sessionID.trim()).catch(() => undefined);
      if (!existing) return { ok: false, output: `Unknown child session: ${args.sessionID}`, truncated: false, errorKind: 'validation' };
      session = existing;
    } else {
      const label = (typeof args.description === 'string' && args.description.trim() ? args.description.trim() : prompt).slice(0, 80);
      session = await this.deps.sessions.create(workspace, 'local', label);
    }
    this.spawned++;
    this.children.set(session.id, { sessionID: session.id, agent: agent.id, finished: false });
    this.emit({ type: 'subagent-started', sessionID: session.id, agent: agent.id, ...(typeof args.description === 'string' && args.description.trim() ? { description: args.description.trim() } : {}) });
    // Fire-and-forget: the tool returns immediately; notifications flow through onEvent.
    void this.runChild(session, agent.id, prompt, depth, workspace);
    const continuation = typeof args.sessionID === 'string' && args.sessionID.trim() ? ` (continuing ${session.id})` : '';
    return { ok: true, output: `Subagent ${agent.id} started in background session ${session.id}${continuation}. You will receive notifications as it progresses and its final report when it finishes.`, truncated: false, metadata: { sessionID: session.id, agent: agent.id } };
  }

  private emit(event: AgentEvent): void { this.deps.onEvent?.(event); }

  private async runChild(session: Session, agentId: string, prompt: string, depth: number, workspace: string): Promise<void> {
    const record = this.children.get(session.id);
    const childEngine = new AgentEngine({
      config: this.deps.config,
      local: this.deps.local,
      cloud: this.deps.cloud,
      tools: this.childToolRegistry(),
      sessions: this.deps.sessions,
      approvals: this.deps.approvals,
      agents: this.deps.agents,
      ...(this.deps.skills ? { skills: this.deps.skills } : {}),
      ...(this.deps.mcpManager ? { mcp: this.deps.mcpManager } : {}),
      ...(this.deps.plugins ? { plugins: this.deps.plugins } : {}),
      onEvent: (event: AgentEvent) => {
        // Forward meaningful progress; keep the parent feed concise.
        if (event.type === 'iteration-completed') this.emit({ type: 'subagent-update', sessionID: session.id, agent: agentId, status: 'running', message: event.message || 'working…' });
        if (event.type === 'error') this.emit({ type: 'subagent-update', sessionID: session.id, agent: agentId, status: 'failed', message: event.message });
        // Grandchild activity (when nesting is allowed) bubbles up unchanged.
        if (event.type === 'subagent-started' || event.type === 'subagent-update') this.emit(event);
      },
    });
    try {
      const completed = await childEngine.run(prompt, { session, agent: agentId, workspace, depth: depth + 1 });
      if (record) record.finished = true;
      const report = completed.result.trim().slice(0, REPORT_CHARACTERS);
      const text = report || '(the child finished without a textual report)';
      this.emit({ type: 'subagent-update', sessionID: session.id, agent: agentId, status: 'completed', message: text });
      this.deps.onChildReport?.({ sessionID: session.id, agent: agentId, status: 'completed', message: text });
    } catch (error) {
      if (record) record.finished = true;
      const detail = error instanceof Error ? error.message : String(error);
      this.emit({ type: 'subagent-update', sessionID: session.id, agent: agentId, status: 'failed', message: detail });
      this.deps.onChildReport?.({ sessionID: session.id, agent: agentId, status: 'failed', message: detail });
    }
  }
}