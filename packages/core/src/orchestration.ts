import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { LiminalConfig } from '@liminal/config';
import type { AgentEvent, ApprovalHandler, Message, MessageAttachment, ModelProvider, OrchestrationEvent, OrchestrationPlan, ParallelAgentState, Session, SharedWorkContract, SubagentReport, SubagentTask, ToolSpec, Usage } from '@liminal/shared';
import { createId, nowIso } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import type { AgentRegistry } from './agents.js';
import { SessionStore } from './session.js';
import { createDefaultTools, createPatchTool, createSkillTool, ToolRegistry } from './tools.js';
import { resolveWebsearchProvider } from './websearch.js';
import type { SkillCatalog } from './skills.js';
import type { McpManager } from './mcp.js';

export interface OrchestratorDependencies {
  config: LiminalConfig;
  local: ModelProvider;
  planner?: ModelProvider;
  cloud: ModelProvider;
  approvals: ApprovalHandler;
  parentSessions: SessionStore;
  detectedLocalSlots?: number;
  skills?: SkillCatalog;
  /** MCP manager shared with child agents (skills + tools). */
  mcpManager?: McpManager;
  /** MCP tools shared with child agents (same instances; calls are routed by the manager). */
  mcpTools?: ToolSpec[];
  /** Agent registry; when present, orchestrated workers may delegate via the subagent tool. */
  agents?: AgentRegistry;
  retryFailedTask?: (task: SubagentTask, report: SubagentReport) => Promise<boolean>;
  onEvent?: (event: OrchestrationEvent) => void;
}

type Snapshot = Map<string, string>;
type IsolatedWorkspace = { root: string; workspace: string; kind: 'worktree' | 'copy'; cleanup: () => Promise<void> };
const ignoredRoots = new Set(['.git', '.liminal', 'node_modules']);
const execFileAsync = promisify(execFile);
const slash = (value: string): string => value.split(path.sep).join('/');
const normalizeOwnedPath = (value: string): string => {
  const normalized = slash(path.normalize(value.trim())).replace(/^\.\//, '').replace(/\/$/, '');
  if (!normalized || normalized === '.' || path.isAbsolute(value) || normalized === '..' || normalized.startsWith('../')) throw new Error(`Unsafe owned path: ${value}`);
  if (normalized === 'tasks.md' || normalized.startsWith('.liminal/')) throw new Error(`Reserved orchestration path cannot be assigned: ${value}`);
  return normalized;
};
const ownershipRoot = (pattern: string): string => pattern.split(/[*?[]/, 1)[0]!.replace(/\/$/, '');
const pathMatches = (relative: string, pattern: string): boolean => {
  const marker = '\u0000';
  const escaped = pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*\*/g, marker).replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replaceAll(marker, '.*');
  return new RegExp(`^${escaped}(?:/.*)?$`).test(relative);
};
const owns = (task: SubagentTask, relative: string): boolean => task.ownedPaths.some((pattern) => pathMatches(relative, pattern));
const isSharedProjectManifest = (relative: string): boolean => /^(?:package\.json|(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?)|tsconfig(?:\.[^/]+)?\.json|(?:vite|vitest|jest|eslint|prettier)\.config\.[^/]+|pyproject\.toml|Cargo\.toml|Cargo\.lock|requirements(?:\.[^/]+)?\.txt|README(?:\.[^/]+)?\.md|\.gitignore)$/i.test(relative);
const hash = (value: Buffer): string => createHash('sha256').update(value).digest('hex');
const replaceFile = async (source: string, target: string): Promise<void> => {
  const temporary = `${target}.${process.pid}.${createId()}.tmp`;
  await cp(source, temporary);
  for (let attempt = 0; ; attempt++) {
    try { await rename(temporary, target); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !['EACCES', 'EBUSY', 'EEXIST', 'EPERM'].includes(code) || attempt >= 6) { await rm(temporary, { force: true }).catch(() => undefined); throw error; }
      await delay(25 * 2 ** attempt);
    }
  }
};

const walk = async (root: string, current = root, result: string[] = []): Promise<string[]> => {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const relative = slash(path.relative(root, path.join(current, entry.name)));
    if (relative.split('/').some((part) => ignoredRoots.has(part))) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await walk(root, path.join(current, entry.name), result);
    else if (entry.isFile()) result.push(relative);
  }
  return result;
};
const snapshot = async (root: string): Promise<Snapshot> => {
  const result = new Map<string, string>();
  for (const relative of await walk(root)) result.set(relative, hash(await readFile(path.join(root, relative))));
  return result;
};
const changedPaths = (before: Snapshot, after: Snapshot): string[] => [...new Set([...before.keys(), ...after.keys()])]
  .filter((relative) => before.get(relative) !== after.get(relative)).sort();

const gitOutput = async (cwd: string, args: string[]): Promise<string> => (await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true, maxBuffer: 10 * 1024 * 1024 })).stdout.trim();
const copyWorkspaceState = async (sourceRoot: string, targetRoot: string): Promise<void> => {
  await mkdir(targetRoot, { recursive: true });
  const sourceFiles = new Set(await walk(sourceRoot));
  for (const relative of await walk(targetRoot)) if (!sourceFiles.has(relative)) await unlink(path.join(targetRoot, relative));
  for (const relative of sourceFiles) {
    const source = path.join(sourceRoot, relative); const target = path.join(targetRoot, relative);
    await mkdir(path.dirname(target), { recursive: true }); await cp(source, target);
  }
};
const linkDependencyTrees = async (sourceRoot: string, targetRoot: string): Promise<void> => {
  const visit = async (source: string, relative = ''): Promise<void> => {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === '.git' || entry.name === '.liminal') continue;
      const nextRelative = path.join(relative, entry.name); const sourcePath = path.join(source, entry.name);
      if (entry.name === 'node_modules') {
        const target = path.join(targetRoot, nextRelative); await mkdir(path.dirname(target), { recursive: true });
        await symlink(sourcePath, target, process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined);
      } else await visit(sourcePath, nextRelative);
    }
  };
  await visit(sourceRoot);
};
const processIsAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
const cleanupStaleWorktrees = async (gitRoot: string, repositoryCache: string): Promise<void> => {
  const visit = async (directory: string): Promise<void> => {
    let entries; try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) { await visit(candidate); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.owner.json')) continue;
      try {
        const marker = JSON.parse(await readFile(candidate, 'utf8')) as { pid?: unknown; worktree?: unknown };
        if (typeof marker.pid !== 'number' || typeof marker.worktree !== 'string' || processIsAlive(marker.pid)) continue;
        const worktree = path.resolve(marker.worktree); const cache = path.resolve(repositoryCache);
        if (worktree !== cache && !worktree.startsWith(`${cache}${path.sep}`)) continue;
        await gitOutput(gitRoot, ['worktree', 'remove', '--force', worktree]).catch(() => undefined);
        await rm(worktree, { recursive: true, force: true }).catch(() => undefined);
        await rm(candidate, { force: true }).catch(() => undefined);
      } catch { /* malformed markers are left untouched rather than risking an unrelated path */ }
    }
  };
  await visit(repositoryCache); await gitOutput(gitRoot, ['worktree', 'prune']).catch(() => undefined);
};
const createIsolatedWorkspace = async (plan: OrchestrationPlan, task: SubagentTask, workspace: string): Promise<IsolatedWorkspace> => {
  try {
    const gitRoot = path.resolve(await gitOutput(workspace, ['rev-parse', '--show-toplevel']));
    await gitOutput(gitRoot, ['rev-parse', '--verify', 'HEAD']);
    const selectedRelative = path.relative(gitRoot, path.resolve(workspace));
    if (selectedRelative.startsWith('..') || path.isAbsolute(selectedRelative)) throw new Error('Selected workspace is outside the Git root');
    const cacheRoot = process.env['LIMINAL_WORKTREE_ROOT']
      ?? (process.platform === 'win32' && process.env['LOCALAPPDATA'] ? path.join(process.env['LOCALAPPDATA'], 'Liminal', 'worktrees') : path.join(tmpdir(), 'liminal-worktrees'));
    const repositoryKey = `${path.basename(gitRoot)}-${createHash('sha256').update(gitRoot.toLowerCase()).digest('hex').slice(0, 12)}`;
    const repositoryCache = path.join(cacheRoot, repositoryKey);
    await cleanupStaleWorktrees(gitRoot, repositoryCache);
    const runRoot = path.join(repositoryCache, plan.id);
    await mkdir(runRoot, { recursive: true });
    const worktreeRoot = path.join(runRoot, `${task.id}-${createId()}`);
    const ownerMarker = `${worktreeRoot}.owner.json`;
    await gitOutput(gitRoot, ['worktree', 'add', '--detach', worktreeRoot, 'HEAD']);
    await writeFile(ownerMarker, JSON.stringify({ pid: process.pid, worktree: worktreeRoot, planId: plan.id, taskId: task.id, createdAt: nowIso() }), 'utf8');
    const isolatedWorkspace = path.join(worktreeRoot, selectedRelative);
    try {
      await copyWorkspaceState(gitRoot, worktreeRoot);
      await linkDependencyTrees(gitRoot, worktreeRoot);
    } catch (error) {
      await gitOutput(gitRoot, ['worktree', 'remove', '--force', worktreeRoot]).catch(() => undefined);
      await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(ownerMarker, { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      root: worktreeRoot, workspace: isolatedWorkspace, kind: 'worktree', cleanup: async () => {
        await gitOutput(gitRoot, ['worktree', 'remove', '--force', worktreeRoot]).catch(() => undefined);
        await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
        await rm(ownerMarker, { force: true }).catch(() => undefined);
        await gitOutput(gitRoot, ['worktree', 'prune']).catch(() => undefined);
      },
    };
  } catch {
    const root = await mkdtemp(path.join(tmpdir(), `liminal-${plan.id.slice(0, 8)}-${task.id}-`));
    const isolatedWorkspace = path.join(root, 'workspace');
    await cp(workspace, isolatedWorkspace, { recursive: true, filter: (source) => {
      const relative = slash(path.relative(workspace, source));
      return !relative.split('/').some((part) => ignoredRoots.has(part));
    } });
    await linkDependencyTrees(workspace, isolatedWorkspace);
    return { root, workspace: isolatedWorkspace, kind: 'copy', cleanup: async () => { await rm(root, { recursive: true, force: true }).catch(() => undefined); } };
  }
};

const validatePlan = (plan: OrchestrationPlan, maximumTasks: number): OrchestrationPlan => {
  if (!plan.tasks.length || plan.tasks.length > maximumTasks) throw new Error(`The orchestration plan must contain 1-${maximumTasks} worker tasks`);
  const ids = new Set(plan.tasks.map((task) => task.id));
  if (ids.size !== plan.tasks.length) throw new Error('Subagent task identifiers must be unique');
  for (const task of plan.tasks) {
    task.ownedPaths = task.ownedPaths.map(normalizeOwnedPath);
    if (!task.ownedPaths.length) throw new Error(`Task ${task.id} has no owned paths`);
    if (!task.acceptance.length) throw new Error(`Task ${task.id} has no acceptance criteria`);
    for (const dependency of task.dependencies) if (!ids.has(dependency) || dependency === task.id) throw new Error(`Task ${task.id} has invalid dependency ${dependency}`);
    for (const dependency of task.dependencies) {
      const linked = plan.contracts.some((contract) => contract.ownerTaskId === dependency && contract.consumers.includes(task.id) && task.contractIds.includes(contract.id));
      if (!linked) throw new Error(`Task ${task.id} depends on ${dependency} without a shared contract`);
      const detail = task.dependencyDetails?.find((item) => item.taskId === dependency);
      if (!detail || detail.kind !== 'artifact' || !detail.requiredArtifact?.trim() || detail.reason.trim().length < 12) {
        throw new Error(`Task ${task.id} must justify dependency ${dependency} with a concrete runtime artifact`);
      }
    }
  }
  for (let left = 0; left < plan.tasks.length; left++) for (let right = left + 1; right < plan.tasks.length; right++) {
    for (const a of plan.tasks[left]!.ownedPaths) for (const b of plan.tasks[right]!.ownedPaths) {
      const ar = ownershipRoot(a); const br = ownershipRoot(b);
      if (ar === br || ar.startsWith(`${br}/`) || br.startsWith(`${ar}/`)) throw new Error(`Overlapping ownership between ${plan.tasks[left]!.id} and ${plan.tasks[right]!.id}: ${a} / ${b}`);
    }
  }
  const visiting = new Set<string>(); const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error('Subagent dependency graph contains a cycle');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of plan.tasks.find((task) => task.id === id)!.dependencies) visit(dependency);
    visiting.delete(id); visited.add(id);
  };
  for (const task of plan.tasks) visit(task.id);
  return plan;
};

const parsePlan = (content: string, objective: string, maximumTasks: number): OrchestrationPlan => {
  const json = content.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error('Qwen did not return an orchestration plan in JSON format');
  const raw = JSON.parse(json) as any;
  const tasks: SubagentTask[] = (Array.isArray(raw.tasks) ? raw.tasks : []).map((item: any, index: number) => ({
    id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 40) : `task-${index + 1}`,
    title: String(item.title ?? `Task ${index + 1}`).trim().slice(0, 120),
    objective: String(item.objective ?? '').trim().slice(0, 2_000),
    provider: item.provider === 'cloud' ? 'cloud' : 'local',
    dependencies: Array.isArray(item.dependencies) ? item.dependencies.map(String) : [],
    dependencyDetails: Array.isArray(item.dependencyDetails) ? item.dependencyDetails.map((detail: any) => ({
      taskId: String(detail.taskId ?? ''), kind: detail.kind === 'artifact' ? 'artifact' as const : 'contract' as const,
      reason: String(detail.reason ?? '').trim().slice(0, 500),
      ...(typeof detail.requiredArtifact === 'string' && detail.requiredArtifact.trim() ? { requiredArtifact: detail.requiredArtifact.trim().slice(0, 500) } : {}),
    })) : [],
    ownedPaths: Array.isArray(item.ownedPaths) ? item.ownedPaths.map(String) : [],
    contractIds: Array.isArray(item.contractIds) ? item.contractIds.map(String) : [],
    steps: Array.isArray(item.steps) ? item.steps.map(String).map((step: string) => step.trim()).filter(Boolean).slice(0, 8) : [],
    acceptance: Array.isArray(item.acceptance) ? item.acceptance.map(String).filter(Boolean) : [],
    status: 'pending',
  }));
  const contracts: SharedWorkContract[] = (Array.isArray(raw.contracts) ? raw.contracts : []).map((item: any, index: number) => ({
    id: String(item.id ?? `contract-${index + 1}`).slice(0, 60), description: String(item.description ?? '').slice(0, 1_500),
    ownerTaskId: String(item.ownerTaskId ?? ''), consumers: Array.isArray(item.consumers) ? item.consumers.map(String) : [],
    acceptance: Array.isArray(item.acceptance) ? item.acceptance.map(String) : [],
  }));
  // A useful decomposition should not be discarded merely because the model
  // expressed a dependency but omitted its bookkeeping contract. Materialize
  // that boundary before validation so the user still reviews the actual
  // component split and both workers receive the same explicit hand-off.
  for (const task of tasks) for (const dependency of task.dependencies) {
    const existing = contracts.find((contract) => contract.ownerTaskId === dependency && contract.consumers.includes(task.id));
    if (existing) {
      if (!task.contractIds.includes(existing.id)) task.contractIds.push(existing.id);
      continue;
    }
    const base = `contract-${dependency}-to-${task.id}`.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60);
    let id = base; let suffix = 2;
    while (contracts.some((contract) => contract.id === id)) id = `${base.slice(0, 55)}-${suffix++}`;
    contracts.push({
      id,
      ownerTaskId: dependency,
      consumers: [task.id],
      description: `${dependency} must expose the completed files, interfaces, and assumptions required by ${task.id}.`,
      acceptance: [`${task.id} can consume the output of ${dependency} without redefining or duplicating it.`],
    });
    task.contractIds.push(id);
  }
  // A shared API, schema, or behavioral boundary is not an execution-order
  // dependency. Both workers receive the contract before starting, so keep
  // them parallel. Only a concrete artifact produced at runtime may block a
  // worker (for example generated code, a migration output, or measured data).
  for (const task of tasks) {
    const blocking = new Set((task.dependencyDetails ?? [])
      .filter((detail) => detail.kind === 'artifact' && detail.requiredArtifact?.trim() && detail.reason.trim().length >= 12)
      .map((detail) => detail.taskId));
    task.dependencies = task.dependencies.filter((dependency) => blocking.has(dependency));
    task.dependencyDetails = (task.dependencyDetails ?? []).filter((detail) => task.dependencies.includes(detail.taskId));
  }
  return validatePlan({ id: createId(), objective, tasks, contracts }, maximumTasks);
};

const validatePlanDetail = (plan: OrchestrationPlan): OrchestrationPlan => {
  for (const task of plan.tasks) {
    if ((task.steps?.length ?? 0) < 3) throw new Error(`Task ${task.id} must contain at least 3 concrete ordered steps`);
    if (/^(?:implement|complete|execute).*(?:requested|complete|full|entire).*(?:work|task|implementation|project)$/i.test(task.title.trim())) {
      throw new Error(`Task ${task.id} is a generic restatement instead of a bounded component`);
    }
  }
  return plan;
};

const recoveredSteps = (objective: string): string[] => {
  const extracted = objective.split(/(?:\r?\n|\.\s+|;\s*)/).map((item) => item.replace(/^[-*]\s*/, '').trim()).filter((item) => item.length > 12).slice(0, 7);
  const defaults = ['Inspect the current project structure and identify the exact affected files', 'Implement the requested behavior in coherent increments', 'Run focused tests and then verify the integrated result'];
  for (const step of defaults) if (extracted.length < 3) extracted.push(step);
  return extracted.slice(0, 7);
};

const renderPlan = (plan: OrchestrationPlan, reports: SubagentReport[] = []): string => {
  const lines = [`# Liminal orchestration plan`, '', `Run: \`${plan.id}\``, '', `## Objective`, '', plan.objective, '', `## Shared contracts`, ''];
  if (!plan.contracts.length) lines.push('- No cross-component contracts required.');
  for (const contract of plan.contracts) lines.push(`### ${contract.id}`, '', contract.description, '', `- Owner: \`${contract.ownerTaskId}\``, `- Consumers: ${contract.consumers.map((id) => `\`${id}\``).join(', ') || 'none'}`, `- Acceptance: ${contract.acceptance.join('; ') || 'not specified'}`, '');
  lines.push('## Tasks', '');
  for (const task of plan.tasks) {
    lines.push(`### ${task.id} — ${task.title}`, '', `- Status: **${task.status}**`, `- Provider: **${task.provider === 'local' ? 'Local · Qwen' : 'Cloud · Codex'}**`, `- Responsibility: ${task.objective}`, `- Dependencies: ${task.dependencies.map((id) => `\`${id}\``).join(', ') || 'none (runs in parallel)'}`, ...((task.dependencyDetails ?? []).map((detail) => `  - Waits for \`${detail.taskId}\`: ${detail.reason} Required artifact: ${detail.requiredArtifact ?? 'not specified'}`)), `- Owned paths: ${task.ownedPaths.map((item) => `\`${item}\``).join(', ')}`, `- Contracts: ${task.contractIds.map((id) => `\`${id}\``).join(', ') || 'none'}`, '- Acceptance:', ...task.acceptance.map((item) => `  - ${item}`), '');
    if (task.steps?.length) lines.push('- Ordered steps:', ...task.steps.map((item, index) => `  ${index + 1}. ${item}`), '');
    const report = reports.find((item) => item.taskId === task.id);
    if (report) {
      lines.push(`**Report:** ${report.summary}`, '', `Changed: ${report.changedFiles.map((item) => `\`${item}\``).join(', ') || 'none'}`, '');
      if (report.requests.length) lines.push('Change requests:', ...report.requests.map((request) => `- ${request.targetTaskId ? `To \`${request.targetTaskId}\`: ` : ''}${request.reason}${request.proposedChange ? ` — ${request.proposedChange}` : ''}`), '');
    }
  }
  return `${lines.join('\n')}\n`;
};

export class MultiAgentOrchestrator {
  private readonly childSessionIds = new Map<string, string>();
  private readonly ownershipChangePayloads = new Map<string, string[]>();
  constructor(private readonly deps: OrchestratorDependencies) {}

  private emit(event: OrchestrationEvent): void { this.deps.onEvent?.(event); }
  private effectiveConcurrency(): number {
    const configured = Math.min(2, this.deps.config.orchestration.maxLocalAgents);
    const detected = this.deps.config.orchestration.autoDetectLocalSlots && this.deps.detectedLocalSlots ? this.deps.detectedLocalSlots : configured;
    return Math.max(1, Math.min(this.deps.config.orchestration.maxSubagents, configured, detected, 2));
  }

  async prepare(objective: string, workspace: string, signal?: AbortSignal, attachments?: MessageAttachment[]): Promise<OrchestrationPlan> {
    const plannerStarted = Date.now();
    const plannerUsage: Usage = {};
    let plannerRequests = 0;
    this.emit({ type: 'planner-started' });
    const inventory = (await walk(workspace)).slice(0, 500);
    const evidence: string[] = [];
    for (const candidate of ['README.md', 'package.json', 'pyproject.toml', 'Cargo.toml']) {
      try { evidence.push(`--- ${candidate} ---\n${(await readFile(path.join(workspace, candidate), 'utf8')).slice(0, 6_000)}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const prompt = `Reason carefully about the requested product before producing the definitive flat coding-agent work plan for at most ${this.deps.config.orchestration.maxSubagents} workers. First identify deliverables, architectural components, shared interfaces, dependency direction, verification work, and exact file ownership. Then emit only the final JSON. Split by cohesive components whenever work can be performed independently; do not create a catch-all task named "complete implementation", "implement requested work", or equivalent for a multi-part request. A responsibility is a bounded component, not a restatement of the user's prompt. Every task must contain 3-7 concrete ordered steps describing how that component will be produced and verified. ownedPaths must be explicit relative paths or narrow directory globs and must never overlap. Assign root manifests and configuration files to the worker that needs to change them. Define contracts for every shared boundary before workers start. Tasks run in parallel by default: an API, schema, type, event, file format, or behavioral interface must be expressed as a contract and MUST NOT create a dependency. Add an execution dependency only if the consumer requires a concrete artifact that must be generated or measured during this run and cannot be fully specified in the shared contract. Every dependency must have a matching dependencyDetails entry with kind "artifact", a precise reason, and requiredArtifact. Never use dependencies merely because one component calls or imports another. Use Cloud only for work that genuinely needs Codex. Return JSON only with this shape: {"contracts":[{"id":"...","description":"...","ownerTaskId":"...","consumers":["..."],"acceptance":["..."]}],"tasks":[{"id":"...","title":"component responsibility","objective":"bounded component outcome","provider":"local|cloud","dependencies":[],"dependencyDetails":[{"taskId":"producer-id","kind":"artifact","reason":"why the contract is insufficient","requiredArtifact":"specific runtime artifact"}],"ownedPaths":["path/or/narrow/**"],"contractIds":["..."],"steps":["inspect relevant files","implement against contracts","run focused verification"],"acceptance":["..."]}]}. Do not include planning-only or final integration tasks; the orchestrator owns those.\n\nProject files:\n${inventory.join('\n') || '(empty project)'}\n\nProject evidence:\n${evidence.join('\n\n') || '(no standard manifest found)'}\n\nObjective:\n${objective}`;
    const messages: Message[] = [
      { id: 'orchestration-system', role: 'system', createdAt: nowIso(), content: 'You design safe parallel work plans. Output valid JSON only and never write implementation code.' },
      { id: 'orchestration-user', role: 'user', createdAt: nowIso(), content: prompt, ...(attachments?.length ? { attachments } : {}) },
    ];
    let plan: OrchestrationPlan | undefined;
    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      let result;
      try {
        result = await (this.deps.planner ?? this.deps.local).generate({ workspace, ...(signal ? { signal } : {}), messages }, (event) => {
          if (event.type === 'reasoning-delta') this.emit({ type: 'planner-reasoning-delta', delta: event.delta });
        });
        plannerRequests++;
        if (result.usage?.inputTokens !== undefined) plannerUsage.inputTokens = (plannerUsage.inputTokens ?? 0) + result.usage.inputTokens;
        if (result.usage?.outputTokens !== undefined) plannerUsage.outputTokens = (plannerUsage.outputTokens ?? 0) + result.usage.outputTokens;
        if (result.usage?.totalTokens !== undefined) plannerUsage.totalTokens = (plannerUsage.totalTokens ?? 0) + result.usage.totalTokens;
        if (result.usage?.reasoningTokens !== undefined) plannerUsage.reasoningTokens = (plannerUsage.reasoningTokens ?? 0) + result.usage.reasoningTokens;
        if (result.usage?.cachedInputTokens !== undefined) plannerUsage.cachedInputTokens = (plannerUsage.cachedInputTokens ?? 0) + result.usage.cachedInputTokens;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.emit({ type: 'planner-failed', reason }); throw error;
      }
      try { plan = validatePlanDetail(parsePlan(result.content, objective, this.deps.config.orchestration.maxSubagents)); break; }
      catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        this.emit({ type: 'planner-retrying', reason: lastError, attempt: attempt + 2 });
        messages.push({ id: createId(), role: 'assistant', content: result.content, createdAt: nowIso() });
        messages.push({ id: createId(), role: 'user', content: `The plan was rejected: ${lastError}. Reconsider the architecture and return a corrected full JSON plan with between 1 and ${this.deps.config.orchestration.maxSubagents} worker tasks. Maximize useful parallel execution. Convert interface ordering into shared contracts; retain only dependencies requiring a named runtime artifact that a contract cannot specify, with dependencyDetails justification. Each worker must own a bounded component and include 3-7 concrete ordered steps. Do not restate the full request as one generic implementation task. Preserve non-overlapping ownership and valid contracts.`, createdAt: nowIso() });
      }
    }
    plan ??= validatePlan({ id: createId(), objective, contracts: [], tasks: [{ id: 'implementation', title: 'Recovered implementation sequence', objective: `Deliver the requested product after the model plan could not be validated. Planning error: ${lastError}`, provider: 'local', dependencies: [], ownedPaths: ['**'], contractIds: [], steps: recoveredSteps(objective), acceptance: ['Complete every requirement in the original objective', 'Run relevant verification and report remaining issues'], status: 'pending' }] }, this.deps.config.orchestration.maxSubagents);
    if (this.deps.config.model.mode === 'local' || !this.deps.config.model.cloud.enabled || this.deps.config.permissions.cloud === 'deny') {
      for (const task of plan.tasks) task.provider = 'local';
    }
    if (attachments?.length) plan.attachments = attachments;
    this.emit({ type: 'planner-finished', tasks: plan.tasks.length, usage: plannerUsage, durationMs: Date.now() - plannerStarted, requests: plannerRequests });
    return plan;
  }

  private agentState(task: SubagentTask, status: ParallelAgentState['status'], usage: Usage = {}, progress?: string): ParallelAgentState {
    return { id: `agent-${task.id}`, kind: 'subagent', provider: task.provider, model: task.provider === 'local' ? this.deps.config.model.local.model : this.deps.config.model.cloud.model ?? 'Codex default', taskId: task.id, taskLabel: task.title, status, ...(progress ? { progress } : {}), usage };
  }

  private async runTask(plan: OrchestrationPlan, task: SubagentTask, workspace: string, planText: string, signal?: AbortSignal, repairContext?: string): Promise<SubagentReport> {
    const isolated = await createIsolatedWorkspace(plan, task, workspace);
    const stageWorkspace = isolated.workspace;
    try {
      await mkdir(path.join(stageWorkspace, '.liminal-plan'), { recursive: true });
      await writeFile(path.join(stageWorkspace, '.liminal-plan', 'tasks.md'), planText, 'utf8');
      const before = await snapshot(stageWorkspace);
      const childSessions = new SessionStore(path.join(workspace, '.liminal', 'runs', plan.id, 'sessions', task.id));
      const childTools = new ToolRegistry([...createDefaultTools(this.deps.config.context.maxToolOutputCharacters, undefined, { websearch: resolveWebsearchProvider(this.deps.config.websearch) }), createPatchTool(this.deps.config.context.maxToolOutputCharacters), ...(this.deps.skills && (this.deps.skills.size || this.deps.mcpManager) ? [createSkillTool(this.deps.skills, this.deps.mcpManager ? { manager: this.deps.mcpManager } : undefined)] : []), ...(this.deps.mcpTools ?? [])], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: this.deps.config.permissions.cloud, mcp: this.deps.config.permissions.mcp, plugin: this.deps.config.permissions.plugin, web: this.deps.config.permissions.web }, this.deps.approvals);
      const engine = new AgentEngine({ config: this.deps.config, local: this.deps.local, cloud: this.deps.cloud, tools: childTools, sessions: childSessions, approvals: this.deps.approvals, ...(this.deps.agents ? { agents: this.deps.agents } : {}), ...(this.deps.skills ? { skills: this.deps.skills } : {}), ...(this.deps.mcpManager ? { mcp: this.deps.mcpManager } : {}), onEvent: (event: AgentEvent) => {
        this.emit({ type: 'parallel-agent-event', runId: plan.id, agentId: `agent-${task.id}`, taskId: task.id, event });
        if (event.type === 'usage-updated') this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: this.agentState(task, 'running', task.provider === 'local' ? event.usage.localTokens : event.usage.cloudTokens) });
      } });
      task.status = 'running'; this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: this.agentState(task, 'running', {}, isolated.kind === 'worktree' ? 'Working in an isolated Git worktree' : 'Working in an isolated project copy (Git worktree unavailable)') });
      const contracts = plan.contracts.filter((contract) => task.contractIds.includes(contract.id));
      const upstream = task.dependencies.map((id) => plan.tasks.find((item) => item.id === id)).filter(Boolean).map((item) => `${item!.id}: completed`).join('\n');
      const previousId = this.childSessionIds.get(task.id);
      const previous = previousId ? await childSessions.load(previousId).catch(() => undefined) : undefined;
      if (previous) previous.workspace = stageWorkspace;
      const instruction = `You are subagent ${task.id} in a flat orchestration. Work only on this assigned task.\n\nResponsibility: ${task.objective}\nOrdered steps:\n${(task.steps?.length ? task.steps : ['Complete the assigned responsibility and verify it']).map((step, index) => `${index + 1}. ${step}`).join('\n')}\nOwned paths: ${task.ownedPaths.join(', ')}\nAcceptance: ${task.acceptance.join('; ')}\nContracts: ${JSON.stringify(contracts)}\nDependencies: ${upstream || 'none'}\nPlan: .liminal-plan/tasks.md${repairContext ? `\n\nThe orchestrator forwarded these targeted changes for files you own. Apply them only where compatible with your component contract, then verify the result:\n${repairContext}` : ''}\n\nAll read/write/edit/list/glob/grep tool paths must be relative to the active workspace. Never reconstruct or pass Liminal's absolute temporary paths. Do not create verification artifacts outside Owned paths: use an inline shell command when possible, or issue a structured change request to the agent that owns the required test path. Do not edit files outside Owned paths. You may read the rest of the isolated project. Follow the ordered steps, use tools for the real implementation and verification, and report progress through normal agent events. Return a concise completion report with changes, tests, blockers, and contract-change requests.`;
      const result = await engine.run(instruction, { ...(previous ? { session: previous } : {}), workspace: stageWorkspace, ...(signal ? { signal } : {}), provider: task.provider, task: 'orchestrated-subagent', ...(plan.attachments?.length ? { attachments: plan.attachments } : {}), ...(this.deps.agents ? { subagentCap: this.deps.config.orchestration.maxSubagents } : {}) });
      this.childSessionIds.set(task.id, result.session.id);
      const after = await snapshot(stageWorkspace);
      const changed = changedPaths(before, after).filter((relative) => !relative.startsWith('.liminal-plan/'));
      const unauthorized = changed.filter((relative) => !owns(task, relative));
      const foreignOwned = unauthorized.map((relative) => ({ relative, owner: plan.tasks.find((candidate) => candidate.id !== task.id && owns(candidate, relative)) })).filter((item): item is { relative: string; owner: SubagentTask } => item.owner !== undefined);
      const conflicting = new Set(foreignOwned.map((item) => item.relative));
      const unsafe = unauthorized.filter((relative) => !conflicting.has(relative) && !isSharedProjectManifest(relative));
      if (unsafe.length) throw new Error(`Task ${task.id} modified unowned paths: ${unsafe.join(', ')}`);
      // Shared root manifests are occasionally discovered only while a worker
      // implements its component. The orchestrator may extend ownership for
      // those files, but only when no other task owns them. This keeps the
      // isolation guarantee while avoiding the loss of otherwise valid work.
      const extensible = unauthorized.filter((relative) => !conflicting.has(relative));
      for (const relative of extensible) if (!task.ownedPaths.includes(relative)) task.ownedPaths.push(relative);
      for (const { relative, owner } of foreignOwned) {
        const source = path.join(stageWorkspace, relative);
        let proposal = `Requested deletion of ${relative}`;
        if (after.has(relative)) {
          const value = await readFile(source);
          proposal = value.includes(0) ? `Binary change requested for ${relative}; reproduce it from ${task.id}'s responsibility.` : `Requested content for ${relative}:\n\n${value.toString('utf8').slice(0, 16_000)}`;
        }
        const key = `${plan.id}:${owner.id}`; const payloads = this.ownershipChangePayloads.get(key) ?? [];
        payloads.push(`Request from ${task.id}. ${proposal}`); this.ownershipChangePayloads.set(key, payloads);
      }
      const mergeable = changed.filter((relative) => !conflicting.has(relative));
      for (const relative of mergeable) {
        const source = path.join(stageWorkspace, relative); const target = path.join(workspace, relative);
        const originalHash = before.get(relative); let currentHash: string | undefined;
        try { currentHash = hash(await readFile(target)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (currentHash !== originalHash) throw new Error(`Canonical file changed while ${task.id} was running: ${relative}`);
        if (after.has(relative)) {
          await mkdir(path.dirname(target), { recursive: true });
          await replaceFile(source, target);
        } else await unlink(target).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
      }
      task.status = 'completed';
      const usage = task.provider === 'local' ? result.session.usage.localTokens : result.session.usage.cloudTokens;
      const requests: SubagentReport['requests'] = [
        ...extensible.map((relative) => ({ reason: `The task required the previously unassigned shared manifest ${relative}`, proposedChange: `Ownership of ${relative} was assigned to ${task.id} after confirming that no other task owned it.` })),
        ...foreignOwned.map(({ relative, owner }) => ({ targetTaskId: owner.id, reason: `${task.id} requires a change to ${relative}, which is owned by ${owner.id}.`, proposedChange: `Apply the requested ${relative} change while preserving ${owner.id}'s component contract.` })),
      ];
      const report: SubagentReport = { taskId: task.id, status: 'completed', summary: result.result, changedFiles: mergeable, verification: result.session.taskState.verifiedOutcomes, blockers: [], requests };
      this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: this.agentState(task, 'completed', usage, foreignOwned.length ? `${mergeable.length} file(s) integrated; ${foreignOwned.length} owner change request(s) sent` : extensible.length ? `${mergeable.length} file(s) integrated; ownership extended for ${extensible.join(', ')}` : mergeable.length ? `${mergeable.length} owned file(s) integrated` : 'Completed without file changes') });
      return report;
    } catch (error) {
      this.childSessionIds.delete(task.id);
      task.status = 'failed'; const detail = error instanceof Error ? error.message : String(error);
      this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: this.agentState(task, 'failed', {}, detail) });
      return { taskId: task.id, status: 'failed', summary: detail, changedFiles: [], verification: [], blockers: [detail], requests: [] };
    } finally {
      await isolated.cleanup();
    }
  }

  async execute(plan: OrchestrationPlan, workspace: string, parent: Session, signal?: AbortSignal): Promise<{ session: Session; result: string; plan: OrchestrationPlan; reports: SubagentReport[] }> {
    validatePlan(plan, this.deps.config.orchestration.maxSubagents);
    const objective = plan.objective;
    const planDirectory = path.join(workspace, '.liminal', 'runs', plan.id);
    const planPath = path.join(planDirectory, 'tasks.md');
    await mkdir(planDirectory, { recursive: true });
    await writeFile(planPath, renderPlan(plan), 'utf8');
    const concurrency = this.effectiveConcurrency();
    this.emit({ type: 'orchestration-planned', runId: plan.id, planPath, tasks: plan.tasks, contracts: plan.contracts, concurrency });
    this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: { id: 'orchestrator', kind: 'orchestrator', provider: 'local', model: this.deps.config.model.local.model, taskLabel: 'Coordinate plan and integration', status: 'waiting', progress: 'Waiting for workers', usage: {} } });
    parent.messages.push({ id: createId(), role: 'user', content: objective, createdAt: nowIso(), ...(plan.attachments?.length ? { attachments: plan.attachments } : {}) });
    await this.deps.parentSessions.save(parent);
    const reports: SubagentReport[] = [];
    while (plan.tasks.some((task) => task.status === 'pending' || task.status === 'ready')) {
      const ready = plan.tasks.filter((task) => task.status === 'pending' && task.dependencies.every((id) => plan.tasks.find((candidate) => candidate.id === id)?.status === 'completed')).slice(0, concurrency);
      if (!ready.length) throw new Error('Subagent scheduler deadlocked: pending tasks have unresolved dependencies');
      ready.forEach((task) => { task.status = 'ready'; this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: this.agentState(task, 'ready', {}, 'Ready') }); });
      const planText = renderPlan(plan, reports); await writeFile(planPath, planText, 'utf8');
      const batch = await Promise.all(ready.map((task) => {
        const key = `${plan.id}:${task.id}`; const requests = this.ownershipChangePayloads.get(key);
        if (requests?.length) this.ownershipChangePayloads.delete(key);
        return this.runTask(plan, task, workspace, planText, signal, requests?.join('\n\n---\n\n'));
      }));
      reports.push(...batch); await writeFile(planPath, renderPlan(plan, reports), 'utf8');
      const failed = batch.filter((report) => report.status !== 'completed');
      for (const report of failed) {
        const task = plan.tasks.find((candidate) => candidate.id === report.taskId)!;
        const retry = await this.deps.retryFailedTask?.(task, report) ?? false;
        if (!retry) throw new Error(`Subagent ${report.taskId} failed: ${report.summary}`);
        const reportIndex = reports.indexOf(report); if (reportIndex >= 0) reports.splice(reportIndex, 1);
        task.status = 'pending';
        this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: this.agentState(task, 'ready', {}, 'Retry requested; restarting in a clean workspace') });
        await writeFile(planPath, renderPlan(plan, reports), 'utf8');
      }
      const requestedOwners = new Set(batch.flatMap((report) => report.requests.map((request) => request.targetTaskId).filter((id): id is string => Boolean(id))));
      for (const ownerId of requestedOwners) {
        const owner = plan.tasks.find((task) => task.id === ownerId);
        if (!owner) continue;
        if (owner.status === 'completed') {
          const previousReport = reports.findIndex((report) => report.taskId === ownerId);
          if (previousReport >= 0) reports.splice(previousReport, 1);
          owner.status = 'pending';
        }
        this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: this.agentState(owner, 'ready', {}, 'Another agent requested a change to an owned file') });
      }
      await writeFile(planPath, renderPlan(plan, reports), 'utf8');
    }
    this.emit({ type: 'integration-started', runId: plan.id });
    this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: { id: 'orchestrator', kind: 'orchestrator', provider: 'local', model: this.deps.config.model.local.model, taskLabel: 'Integrate and verify', status: 'running', progress: 'Reviewing contracts and running final verification', usage: {} } });
    const resumeTool: ToolSpec = {
      definition: { name: 'resume_subagent', description: 'Resume the responsible subagent session with a targeted integration defect. Use only when combined verification identifies a defect in that task\'s owned files or contract.', inputSchema: { type: 'object', additionalProperties: false, required: ['taskId', 'issue'], properties: { taskId: { type: 'string' }, issue: { type: 'string' } } } },
      permission: 'write', timeoutMs: 300_000,
      execute: async (input) => {
        const value = input as { taskId?: unknown; issue?: unknown };
        if (typeof value.taskId !== 'string' || typeof value.issue !== 'string' || !value.issue.trim()) return { ok: false, output: 'taskId and issue are required', truncated: false, errorKind: 'validation' };
        const task = plan.tasks.find((item) => item.id === value.taskId);
        if (!task) return { ok: false, output: `Unknown subagent task: ${value.taskId}`, truncated: false, errorKind: 'validation' };
        const report = await this.runTask(plan, task, workspace, renderPlan(plan, reports), signal, value.issue.trim());
        const index = reports.findIndex((item) => item.taskId === task.id);
        if (index >= 0) reports[index] = report; else reports.push(report);
        await writeFile(planPath, renderPlan(plan, reports), 'utf8');
        return report.status === 'completed'
          ? { ok: true, output: `Resumed ${task.id}. ${report.summary}`, truncated: false, metadata: { changedFiles: report.changedFiles } }
          : { ok: false, output: report.summary, truncated: false, errorKind: 'execution' };
      },
    };
    const integrationTools = new ToolRegistry([...createDefaultTools(this.deps.config.context.maxToolOutputCharacters, undefined, { websearch: resolveWebsearchProvider(this.deps.config.websearch) }), createPatchTool(this.deps.config.context.maxToolOutputCharacters), ...(this.deps.skills && (this.deps.skills.size || this.deps.mcpManager) ? [createSkillTool(this.deps.skills, this.deps.mcpManager ? { manager: this.deps.mcpManager } : undefined)] : []), ...(this.deps.mcpTools ?? []), resumeTool], { read: this.deps.config.permissions.read, write: 'allow', shell: 'allow', git: this.deps.config.permissions.git, cloud: this.deps.config.permissions.cloud, mcp: this.deps.config.permissions.mcp, plugin: this.deps.config.permissions.plugin, web: this.deps.config.permissions.web }, this.deps.approvals);
    const integration = new AgentEngine({ config: this.deps.config, local: this.deps.local, cloud: this.deps.cloud, tools: integrationTools, sessions: this.deps.parentSessions, approvals: this.deps.approvals, ...(this.deps.agents ? { agents: this.deps.agents } : {}), ...(this.deps.skills ? { skills: this.deps.skills } : {}), ...(this.deps.mcpManager ? { mcp: this.deps.mcpManager } : {}), onEvent: (event) => this.emit({ type: 'parallel-agent-event', runId: plan.id, agentId: 'orchestrator', taskId: 'integration', event }) });
    const summary = reports.map((report) => `${report.taskId}: ${report.summary}\nChanged: ${report.changedFiles.join(', ') || 'none'}`).join('\n\n');
    const result = await integration.run(`Perform final integration for the user's objective. Inspect the merged work, validate all contracts and acceptance criteria from ${slash(path.relative(workspace, planPath))}, run the relevant tests/build, and correct integration defects. Do not redo completed work unless verification exposes a real defect. When a defect belongs to a worker's owned paths or contract, use resume_subagent with that task ID and precise evidence; do not silently rewrite its component yourself.\n\nWorker reports:\n${summary}`, { session: parent, workspace, ...(signal ? { signal } : {}), provider: 'local', recordObjective: false, phase: { label: 'Final integration', instruction: 'Validate contracts, test the combined result, and correct integration defects.' }, ...(this.deps.agents ? { subagentCap: this.deps.config.orchestration.maxSubagents } : {}) });
    this.emit({ type: 'parallel-agent-updated', runId: plan.id, agent: { id: 'orchestrator', kind: 'orchestrator', provider: 'local', model: this.deps.config.model.local.model, taskLabel: 'Integration complete', status: 'completed', progress: 'Final verification completed', usage: result.session.usage.localTokens } });
    this.emit({ type: 'orchestration-finished', runId: plan.id, reports, result: result.result });
    return { session: result.session, result: result.result, plan, reports };
  }

  async run(objective: string, workspace: string, parent: Session, signal?: AbortSignal, attachments?: MessageAttachment[]): Promise<{ session: Session; result: string; plan: OrchestrationPlan; reports: SubagentReport[] }> {
    return this.execute(await this.prepare(objective, workspace, signal, attachments), workspace, parent, signal);
  }
}
