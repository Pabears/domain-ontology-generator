import { describe, expect, test } from 'bun:test';
import { decide } from '../src/tier0/machine';
import { contextLevels, validateModel } from '../src/tier0/v3';
import { decideReview } from '../src/plan-approval-model';
import { decidedCommands, dogOntology, judgedInvariants } from '../src/tier1/index';

const approval = dogOntology.machines[0];

describe('DOG tier1 ontology', () => {
  test('is one v3 model wired with references, write sets, and functions', () => {
    const checked = validateModel(dogOntology);
    expect(checked.version).toBe(dogOntology.version);
    expect(checked.concepts).toHaveLength(dogOntology.concepts.length);
    expect(checked.version).toBe('dog/4');
    expect(Object.fromEntries(contextLevels(checked.concepts))).toEqual({
      dog: 0, projectRegistration: 1, workOrderLifecycle: 1, draftLifecycle: 1,
      planApproval: 2, revisionSubscriptions: 2,
    });
    expect(approval.aggregate).toBe('planReview');
    expect(decidedCommands).toEqual(['submitReview']);
    expect(judgedInvariants).toEqual([
      'canonicalProjectRoot', 'stageEvidencePresent', 'deliveryHasDestination', 'reviewKeyPresent', 'voidIsTerminal',
    ]);
    const cancel = dogOntology.concepts.find(concept => concept.id === 'cancelSubscription');
    expect(cancel).toMatchObject({ kind: 'command', context: 'revisionSubscriptions', writes: ['subscription'],
      input: { workOrder: { type: 'ref', concept: 'workOrder' } } });
  });

  test('decides plan review the same way as the running plan model', () => {
    const cases = [
      ['awaiting_review', 2, 1],
      ['awaiting_review', 2, 2],
      ['needs_decision', 4, 4],
      ['reviewed', 3, 3],
      ['reviewed', 3, 2],
    ] as const;
    for (const [state, revision, requested] of cases) {
      expect(decide(approval, { state, fields: { revision } }, 'submitReview', { requestedRevision: requested }))
        .toEqual(decideReview(state, revision, requested));
    }
  });

  test('keeps the revision machine and stores the remaining checks as functions', () => {
    expect(dogOntology.machines.map(item => item.id)).toContain('approval');
    expect(dogOntology.machines.map(item => item.id)).toContain('availability');
    expect(dogOntology.machines.map(item => item.id)).toContain('voidLife');
  });
});
