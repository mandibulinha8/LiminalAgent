import { describe, expect, it } from 'vitest';
import { groupExecutionPhases, needsModelPlan, parseExecutionPlan } from './planning.js';

describe('desktop model planning', () => {
  it('skips trivial requests and plans substantive work', () => {
    expect(needsModelPlan('di hola')).toBe(false);
    expect(needsModelPlan('Create the feature, implement persistence, and verify it with tests.')).toBe(true);
    expect(needsModelPlan('short', 'complex-implementation')).toBe(true);
  });

  it('parses a bounded provider plan from JSON', () => {
    const value = parseExecutionPlan('{"reason":"Split by strength","phases":[{"id":"inspect","label":"Inspect repository","instruction":"Read relevant files","provider":"local"},{"id":"implement","label":"Implement change","instruction":"Modify and verify the code","provider":"cloud"}]}');
    expect(value.reason).toBe('Split by strength');
    expect(value.phases.map((phase) => phase.provider)).toEqual(['local', 'cloud']);
  });

  it('rejects unsafe or malformed plans', () => {
    expect(() => parseExecutionPlan('{}')).toThrow('invalid number');
    expect(() => parseExecutionPlan('{"phases":[{"label":"A","instruction":"A","provider":"other"},{"label":"B","instruction":"B","provider":"local"}]}')).toThrow('Invalid model');
    expect(() => parseExecutionPlan('{"phases":[{"label":"A","instruction":"A","provider":"local"},{"label":"B","instruction":"B","provider":"local"},{"label":"C","instruction":"C","provider":"local"},{"label":"D","instruction":"D","provider":"local"},{"label":"E","instruction":"E","provider":"local"}]}')).toThrow('invalid number');
  });

  it('groups only consecutive phases assigned to the same provider', () => {
    const phases = [
      { id: 'inspect', label: 'Inspect', instruction: 'Read files', provider: 'local' as const },
      { id: 'plan', label: 'Plan', instruction: 'Choose approach', provider: 'local' as const },
      { id: 'implement', label: 'Implement', instruction: 'Write code', provider: 'cloud' as const },
      { id: 'verify', label: 'Verify', instruction: 'Run tests', provider: 'cloud' as const },
      { id: 'review', label: 'Review', instruction: 'Review result', provider: 'local' as const },
    ];
    const blocks = groupExecutionPhases(phases);
    expect(blocks.map((block) => [block.provider, block.phases.length])).toEqual([['local', 2], ['cloud', 2], ['local', 1]]);
    expect(blocks[0]?.instruction).toContain('1. Inspect');
    expect(blocks[0]?.instruction).toContain('2. Plan');
  });
});
