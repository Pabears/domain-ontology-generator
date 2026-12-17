import { describe, expect, test } from 'bun:test';
import { PlanProposalSchema, validateProposal } from '../src/prd-plan-contract';

const source = 'A is required. B is required. Global rule.';
const architecture = {
  method: 'dog.architecture/v1',
  modules: [{ name: 'rules', phase: '111', driver: 'code', reason: 'known', judge: 'assert', writeBoundary: 'host' }],
};

function proposal() {
  return {
    title: 'Plan',
    obligations: [
      { id: 'O1', quote: 'A is required.', promise: 'Deliver A', global: false },
      { id: 'O2', quote: 'B is required.', promise: 'Deliver B', global: false },
      { id: 'G', quote: 'Global rule.', promise: 'Follow the global rule', global: true },
    ],
    items: [
      { id: 'A', title: 'A', goal: 'Deliver A', prd: 'Implement A', requirementIds: ['O1'], dependencies: [], deliverable: 'code', acceptance: ['A works'], exclusions: [], writeScope: ['src/a.ts'], budget: { maxCalls: 8, maxWallMs: 600000 }, architecture },
      { id: 'B', title: 'B', goal: 'Deliver B', prd: 'Implement B', requirementIds: ['O2'], dependencies: ['A'], deliverable: 'verification', acceptance: ['B works'], exclusions: [], writeScope: ['src/b.ts'], budget: { maxCalls: 8, maxWallMs: 600000 }, architecture },
    ],
    businessQuestions: [],
  };
}

describe('PRD plan proposal public contract', () => {
  test('accepts a covered DAG with a global obligation', () => {
    const candidate = proposal();
    expect<unknown>(validateProposal(candidate, source)).toEqual(candidate);
    expect(PlanProposalSchema.safeParse(candidate).success).toBe(true);
  });

  test('quotes can cite a human decision value', () => {
    const candidate = proposal();
    candidate.obligations[0]!.quote = 'Human choice';
    expect(validateProposal(candidate, source, { choice: 'Human choice' }).obligations[0]!.quote).toBe('Human choice');
  });

  test('rejects unsupported citations and references', () => {
    const missingQuote = proposal();
    missingQuote.obligations[0]!.quote = 'Not in the source';
    expect(() => validateProposal(missingQuote, source)).toThrow();
    const missingRef = proposal();
    missingRef.items[0]!.requirementIds = ['missing'];
    expect(() => validateProposal(missingRef, source)).toThrow();
    const uncovered = proposal();
    uncovered.items[1]!.requirementIds = ['O1'];
    expect(() => validateProposal(uncovered, source)).toThrow();
  });

  test('rejects duplicate identifiers, duplicate references, and invalid dependency graphs', () => {
    const duplicateId = proposal();
    duplicateId.items[1]!.id = 'A';
    expect(() => validateProposal(duplicateId, source)).toThrow();
    const duplicateRequirement = proposal();
    duplicateRequirement.items[0]!.requirementIds = ['O1', 'O1'];
    expect(() => validateProposal(duplicateRequirement, source)).toThrow();
    const duplicateDependency = proposal();
    duplicateDependency.items[1]!.dependencies = ['A', 'A'];
    expect(() => validateProposal(duplicateDependency, source)).toThrow();
    const absentDependency = proposal();
    absentDependency.items[1]!.dependencies = ['missing'];
    expect(() => validateProposal(absentDependency, source)).toThrow();
    const selfDependency = proposal();
    selfDependency.items[0]!.dependencies = ['A'];
    expect(() => validateProposal(selfDependency, source)).toThrow();
    const cycle = proposal();
    cycle.items[0]!.dependencies = ['B'];
    expect(() => validateProposal(cycle, source)).toThrow();
  });

  test('rejects invalid architecture, budgets, unknown fields, and empty required collections', () => {
    const invalidArchitecture = proposal();
    invalidArchitecture.items[0]!.architecture = { method: 'invalid', modules: [] };
    expect(() => validateProposal(invalidArchitecture, source)).toThrow();
    const invalidBudget = proposal();
    invalidBudget.items[0]!.budget.maxCalls = 0;
    expect(() => validateProposal(invalidBudget, source)).toThrow();
    const extra = { ...proposal(), format: 'dog.prd-plan/v1' };
    expect(() => validateProposal(extra, source)).toThrow();
    const noItems = proposal();
    noItems.items = [];
    expect(() => validateProposal(noItems, source)).toThrow();
  });
});