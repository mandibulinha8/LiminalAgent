import type { ExecutionPhase } from '@liminal/shared';

export const needsModelPlan = (objective: string, task?: string): boolean => {
  const actions = objective.match(/\b(add|añade|create|crea|change|cambia|fix|corrige|implement|implementa|verify|verifica|refactor|migrate|migra|build|construye)\b/gi)?.length ?? 0;
  return task === 'complex-implementation' || objective.length >= 160 || actions >= 2 || objective.split(/\r?\n/).filter(Boolean).length >= 3;
};

export const parseExecutionPlan = (content: string): { phases: ExecutionPhase[]; reason: string } => {
  const candidate = content.match(/\{[\s\S]*\}/)?.[0];
  if (!candidate) throw new Error('Qwen did not return a routing plan in JSON format');
  const value = JSON.parse(candidate) as { phases?: unknown; reason?: unknown };
  if (!Array.isArray(value.phases) || value.phases.length < 2 || value.phases.length > 4) throw new Error('Qwen returned an invalid number of execution phases');
  const phases = value.phases.map((phase, index) => {
    const item = phase as { id?: unknown; label?: unknown; instruction?: unknown; provider?: unknown };
    if (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 100) throw new Error(`Invalid label in routing phase ${index + 1}`);
    if (typeof item.instruction !== 'string' || !item.instruction.trim() || item.instruction.length > 800) throw new Error(`Invalid instruction in routing phase ${index + 1}`);
    if (item.provider !== 'local' && item.provider !== 'cloud') throw new Error(`Invalid model in routing phase ${index + 1}`);
    return { id: typeof item.id === 'string' && item.id.trim() ? item.id.slice(0, 40) : `phase-${index + 1}`, label: item.label.trim(), instruction: item.instruction.trim(), provider: item.provider as ExecutionPhase['provider'] };
  });
  const reason = typeof value.reason === 'string' && value.reason.trim() ? value.reason.trim().slice(0, 300) : 'Qwen assigned each phase according to its expected workload.';
  return { phases, reason };
};

export interface ExecutionBlock {
  provider: ExecutionPhase['provider'];
  phases: ExecutionPhase[];
  label: string;
  instruction: string;
}

export const groupExecutionPhases = (phases: ExecutionPhase[]): ExecutionBlock[] => {
  const blocks: ExecutionBlock[] = [];
  for (const phase of phases) {
    const current = blocks.at(-1);
    if (current?.provider === phase.provider) current.phases.push(phase);
    else blocks.push({ provider: phase.provider, phases: [phase], label: '', instruction: '' });
  }
  for (const block of blocks) {
    block.label = block.phases.length === 1 ? block.phases[0]!.label : block.phases.map((phase) => phase.label).join(' → ');
    block.instruction = block.phases.map((phase, index) => `${index + 1}. ${phase.label}: ${phase.instruction}`).join('\n');
  }
  return blocks;
};
