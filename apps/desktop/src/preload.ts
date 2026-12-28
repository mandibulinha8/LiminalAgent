import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopEvent, DesktopSnapshot, WorkspaceInspection } from './contracts.js';
import type { LiminalConfig } from '@liminal/config';
import type { LocalContextInspection } from '@liminal/providers';
import type { ExecutionPhase, MessageAttachment, ModelMode, QuestionAnswer } from '@liminal/shared';

const api = {
  snapshot: (): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:snapshot'),
  openWorkspace: (): Promise<DesktopSnapshot | undefined> => ipcRenderer.invoke('liminal:workspace-open'),
  selectWorkspace: (workspace: string): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:workspace-select', workspace),
  newSession: (): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:session-new'),
  loadSession: (id: string, workspace: string): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:session-load', { id, workspace }),
  startRun: (objective: string, task?: string, attachments?: MessageAttachment[]): Promise<{ runId: string; queued: boolean }> => ipcRenderer.invoke('liminal:run-start', { objective, task, attachments }),
  removeQueuedRun: (id: string): Promise<void> => ipcRenderer.invoke('liminal:queue-remove', id),
  cancelRun: (): Promise<void> => ipcRenderer.invoke('liminal:run-cancel'),
  setMode: (mode: ModelMode): Promise<ModelMode> => ipcRenderer.invoke('liminal:mode-set', mode),
  selectAgent: (agent: string | undefined): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:agent-select', agent),
  resolveApproval: (id: string, approved: boolean): Promise<void> => ipcRenderer.invoke('liminal:approval-resolve', { id, approved }),
  resolveQuestion: (id: string, answers: QuestionAnswer[] | undefined): Promise<void> => ipcRenderer.invoke('liminal:question-resolve', { id, answers }),
  resolveRunPlan: (id: string, phases?: ExecutionPhase[]): Promise<void> => ipcRenderer.invoke('liminal:run-plan-resolve', { id, phases }),
  resolveOrchestrationPlan: (id: string, providers?: Array<{ id: string; provider: 'local' | 'cloud' }>): Promise<void> => ipcRenderer.invoke('liminal:orchestration-plan-resolve', { id, providers }),
  resolveSubagentRetry: (id: string, retry: boolean): Promise<void> => ipcRenderer.invoke('liminal:subagent-retry-resolve', { id, retry }),
  clearPermissions: (): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:permissions-clear'),
  inspectWorkspace: (): Promise<WorkspaceInspection> => ipcRenderer.invoke('liminal:workspace-inspect'),
  readWorkspaceFile: (path: string): Promise<string> => ipcRenderer.invoke('liminal:file-read', path),
  saveConfig: (config: LiminalConfig): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:config-save', config),
  testLocal: (settings: { baseUrl: string; model: string }): Promise<LocalContextInspection> => ipcRenderer.invoke('liminal:local-test', settings),
  listLocalModels: (baseUrl: string): Promise<Array<{ id: string; contextLength?: number; loaded?: boolean; asleep?: boolean }>> => ipcRenderer.invoke('liminal:local-models', { baseUrl }),
  deleteSession: (id: string, workspace: string): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:session-delete', { id, workspace }),
  deleteMessage: (id: string): Promise<DesktopSnapshot> => ipcRenderer.invoke('liminal:message-delete', id),
  onEvent: (listener: (event: DesktopEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: DesktopEvent) => listener(value);
    ipcRenderer.on('liminal:event', handler);
    return () => ipcRenderer.removeListener('liminal:event', handler);
  },
};

contextBridge.exposeInMainWorld('liminal', api);

declare global { interface Window { liminal: typeof api } }
