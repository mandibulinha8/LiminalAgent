import type { AgentEvent, ApprovalRequest, ExecutionPhase, ModelMode, OrchestrationEvent, OrchestrationPlan, PermissionKind, QueuedRun, QuestionSpec, Session } from '@liminal/shared';
import type { LiminalConfig } from '@liminal/config';
import type { LocalContextInspection } from '@liminal/providers';
import type { McpServerStatus, AgentDefinition, BackgroundFinishNotification } from '@liminal/core';

export type SessionSummary = Pick<Session, 'id' | 'title' | 'workspace' | 'updatedAt' | 'mode'>;
export type DesktopEvent =
  | { type: 'agent'; event: AgentEvent }
  | { type: 'orchestration'; event: OrchestrationEvent }
  | { type: 'approval'; id: string; request: ApprovalRequest }
  | { type: 'question'; id: string; questions: QuestionSpec[] }
  | { type: 'run-plan'; id: string; phases: ExecutionPhase[]; reason: string }
  | { type: 'orchestration-plan'; id: string; plan: OrchestrationPlan; reason: string }
  | { type: 'subagent-retry'; id: string; taskId: string; title: string; error: string }
  | { type: 'run-plan-cancelled' }
  | { type: 'phase-started'; phase: ExecutionPhase; index: number; total: number }
  | { type: 'run-state'; running: boolean }
  | { type: 'queue-updated'; queuedRuns: QueuedRun[] }
  | { type: 'queued-run-started'; run: QueuedRun }
  | { type: 'background'; notification: BackgroundFinishNotification }
  | { type: 'session'; session: Session };

export interface DesktopSnapshot {
  workspace: string;
  workspaceName: string;
  workspaceSelected: boolean;
  mode: ModelMode;
  sessions: SessionSummary[];
  allSessions: SessionSummary[];
  projects: Array<{ workspace: string; name: string }>;
  activeSession?: Session;
  grantedPermissions: PermissionKind[];
  localHealth: LocalContextInspection;
  mcpServers: McpServerStatus[];
  /** Visible agent profiles (built-ins, OpenCode-compatible files, config). */
  agents: AgentDefinition[];
  /** Id of the agent that will handle the next run. */
  activeAgent: string;
  config: LiminalConfig;
}

export interface WorkspaceInspection { files: string[]; diff: string; gitStatus: string; }
