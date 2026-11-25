import type { AgentEvent, ApprovalRequest, ExecutionPhase, ModelMode, PermissionKind, QueuedRun, Session } from '@liminal/shared';
import type { LiminalConfig } from '@liminal/config';

export type SessionSummary = Pick<Session, 'id' | 'title' | 'workspace' | 'updatedAt' | 'mode'>;
export type DesktopEvent =
  | { type: 'agent'; event: AgentEvent }
  | { type: 'approval'; id: string; request: ApprovalRequest }
  | { type: 'run-plan'; id: string; phases: ExecutionPhase[]; reason: string }
  | { type: 'run-plan-cancelled' }
  | { type: 'phase-started'; phase: ExecutionPhase; index: number; total: number }
  | { type: 'run-state'; running: boolean }
  | { type: 'queue-updated'; queuedRuns: QueuedRun[] }
  | { type: 'queued-run-started'; run: QueuedRun }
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
  localHealth: { ok: boolean; detail?: string; contextSize?: number; temperature?: number; source?: 'props' | 'models' };
  config: LiminalConfig;
}

export interface WorkspaceInspection { files: string[]; diff: string; gitStatus: string; }
