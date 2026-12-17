import { expect, test } from 'bun:test';
import { modelRelationships } from '../src/ontology-imports';
import { mergeOntologyPatch } from '../src/ontology-merge';
import { buildOntologyPatch } from '../src/ontology-patch';
import { planApprovalModel } from '../src/plan-approval-model';
import { emitContract, type DomainModel } from '../src/tier0/v3';

const base = {
  ...planApprovalModel,
  version: 'project/1',
  provenance: { source: 'initial' },
  concepts: [
    ...planApprovalModel.concepts,
    { id: 'messaging', kind: 'context', term: 'Messaging' },
    { id: 'left', kind: 'entity', context: 'messaging', term: 'Left' },
    { id: 'right', kind: 'entity', context: 'messaging', term: 'Right' },
    { id: 'leftOps', kind: 'aggregate', context: 'messaging', root: 'left', term: 'Left operations' },
    { id: 'rightOps', kind: 'aggregate', context: 'messaging', root: 'right', term: 'Right operations' },
    { id: 'sharedLabel', kind: 'valueObject', context: 'messaging', term: 'Label' },
    {
      id: 'existingAction', kind: 'command', context: 'messaging', aggregate: 'leftOps', term: 'Existing action',
      input: { requestedRevision: 'number' }, output: { outcome: 'string' },
    },
  ],
  relationships: [{ id: 'leftCallsRight', from: 'left', to: 'right', verb: 'calls' }],
} as const satisfies DomainModel;

const config = {
  baseImportSha: 'a'.repeat(64), entityId: 'left', nextVersion: 'project/2-left',
  allowedExistingConceptIds: ['existingAction'],
};

function command(id: string, aggregate: string) {
  return {
    id, kind: 'command', term: id, context: 'messaging', aggregate, attributes: [],
    input: [{ name: 'label', type: 'ref', concept: 'sharedLabel' }], output: [{ name: 'outcome', type: 'string' }], writes: [],
  };
}

function edge(id: string, from: string, to: string) {
  return { id, from, to, verb: 'provides', evidenceClass: null };
}

const left = { concepts: [command('sendLeft', 'leftOps')], relationships: [edge('leftProvidesSend', 'left', 'sendLeft')] };
const right = { concepts: [command('sendRight', 'rightOps')], relationships: [edge('rightProvidesSend', 'right', 'sendRight')] };
const mergedVersion = 'project/3';

function concurrent(delta: unknown, entityId = 'right') {
  return buildOntologyPatch(base, { ...config, entityId, nextVersion: 'project/2-current' }, delta).model;
}

test('rebases different entity machines but rejects concurrent edits of the same machine', () => {
  const machine = (id: string, aggregate: string) => ({
    id, aggregate, status: 'active', states: ['ready', 'done'], fields: [],
    rules: [{ id: `${id}.run`, from: 'ready', command: 'existingAction', guard: { op: 'always' },
      to: 'done', outcome: 'recorded', sourceRefs: ['E1'] }],
  });
  const rightRule = machine('rightLife', 'rightOps').rules[0]!;
  const leftMachine = { concepts: [], relationships: [], machines: [machine('leftLife', 'leftOps')] };
  const rightMachine = { concepts: [command('runRight', 'rightOps')], relationships: [],
    machines: [{ ...machine('rightLife', 'rightOps'), rules: [{ ...rightRule, command: 'runRight' }] }] };
  const current = concurrent(rightMachine);
  const merged = mergeOntologyPatch(base, config, leftMachine, current, mergedVersion);
  expect(merged).toMatchObject({ ok: true, diff: { machines: { added: ['leftLife'] } } });
  if (!merged.ok) throw new Error(JSON.stringify(merged.conflicts));
  expect(merged.model.machines.map(item => item.id)).toContain('rightLife');
  const same = buildOntologyPatch(base, config, { ...leftMachine, machines: [{ ...leftMachine.machines[0]!,
    rules: [{ ...leftMachine.machines[0]!.rules[0]!, outcome: 'changed' }] }] }).model;
  expect(mergeOntologyPatch(base, config, leftMachine, same, mergedVersion)).toEqual({
    ok: false, conflicts: [{ kind: 'machine', id: 'leftLife', reason: 'id_collision' }],
  });
});

test('merges different-entity additions from the same base and preserves the current model', () => {
  const prior = concurrent(right);
  const current = {
    ...prior,
    provenance: { source: 'concurrent' },
    machines: prior.machines.map(machine => ({
      ...machine, rules: machine.rules.map(rule => ({ ...rule, outcome: 'concurrent_outcome' })),
    })),
  };
  const priorBytes = emitContract(current);
  const result = mergeOntologyPatch(base, config, left, current, mergedVersion);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
  expect(result.model.version).toBe(mergedVersion);
  expect(result.model.provenance).toEqual(current.provenance);
  expect(result.model.machines).toEqual(current.machines);
  expect(result.model.concepts.map(item => item.id)).toContain('sendRight');
  expect(modelRelationships(result.model).map(item => item.id)).toContain('rightProvidesSend');
  expect(result.source).toBe(emitContract(result.model));
  expect(result.diff).toEqual({
    concepts: { added: ['sendLeft'], changed: [], removed: [] },
    relationships: { added: ['leftProvidesSend'], changed: [], removed: [] },
    machines: { added: [], changed: [], removed: [] },
  });
  expect(emitContract(current)).toBe(priorBytes);
});

test('reports concurrent upserts of an existing concept and relationship even when edits match', () => {
  const delta = {
    concepts: [{ id: 'left', kind: 'entity', context: 'messaging', term: 'Updated Left', attributes: [] }],
    relationships: [edge('leftCallsRight', 'left', 'right')],
  };
  const current = concurrent(delta, 'left');
  expect(mergeOntologyPatch(base, config, delta, current, mergedVersion)).toEqual({
    ok: false,
    conflicts: [
      { kind: 'concept', id: 'left', reason: 'concurrent_change' },
      { kind: 'relationship', id: 'leftCallsRight', reason: 'concurrent_change' },
    ],
  });
});

test('checks stated upsert IDs even when an approved entry did not change its original value', () => {
  const delta = {
    concepts: [...left.concepts, { id: 'left', kind: 'entity', context: 'messaging', term: 'Left', attributes: [] }],
    relationships: left.relationships,
  };
  const current = concurrent({ concepts: [{ id: 'left', kind: 'entity', context: 'messaging', term: 'Other term', attributes: [] }], relationships: [] }, 'left');
  expect(mergeOntologyPatch(base, config, delta, current, mergedVersion)).toEqual({
    ok: false, conflicts: [{ kind: 'concept', id: 'left', reason: 'concurrent_change' }],
  });
});

test('reports additions colliding with current IDs in the same or another model collection', () => {
  const current = concurrent({
    concepts: [command('sendLeft', 'rightOps'), command('leftProvidesSend', 'rightOps')], relationships: [],
  });
  expect(mergeOntologyPatch(base, config, left, current, mergedVersion)).toEqual({
    ok: false,
    conflicts: [
      { kind: 'relationship', id: 'leftProvidesSend', reason: 'id_collision' },
      { kind: 'concept', id: 'sendLeft', reason: 'id_collision' },
    ],
  });
});

test('merges disjoint entity creations and rejects collisions or drift in the creation context', () => {
  const create = (entityId: string) => ({
    config: { ...config, entityId, createEntity: { context: 'messaging', term: entityId } },
    delta: { concepts: [{ id: entityId, kind: 'entity', context: 'messaging', term: entityId, attributes: [] }], relationships: [] },
  });
  const pending = create('newLeft');
  const other = create('newRight');
  const current = buildOntologyPatch(base, { ...other.config, nextVersion: 'project/2-current' }, other.delta).model;
  const result = mergeOntologyPatch(base, pending.config, pending.delta, current, mergedVersion);
  expect(result).toMatchObject({ ok: true, diff: { concepts: { added: ['newLeft'] } } });
  if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
  expect(result.model.concepts.map(item => item.id)).toContain('newRight');

  const duplicate = buildOntologyPatch(base, pending.config, pending.delta).model;
  expect(mergeOntologyPatch(base, pending.config, pending.delta, duplicate, mergedVersion)).toEqual({
    ok: false, conflicts: [{ kind: 'concept', id: 'newLeft', reason: 'id_collision' }],
  });
  const changedContext: DomainModel = {
    ...current, concepts: current.concepts.map(item => item.id === 'messaging' ? { ...item, term: 'Messaging changed' } : item),
  };
  expect(mergeOntologyPatch(base, pending.config, pending.delta, changedContext, mergedVersion)).toEqual({
    ok: false, conflicts: [{ kind: 'concept', id: 'messaging', reason: 'dependency_changed' }],
  });
});

test('reports a changed relationship endpoint, field reference and owning aggregate by ID', () => {
  const delta = { ...left, relationships: [...left.relationships, edge('rightReceivesFromLeft', 'right', 'sendLeft')] };
  const current: DomainModel = {
    ...base, version: 'project/2-current',
    concepts: base.concepts.map(item => {
      if (item.id === 'right') return { ...item, term: 'Right updated' };
      if (item.id === 'sharedLabel') return { ...item, attributes: { definition: 'Label changed' } };
      if (item.id === 'leftOps') return { ...item, root: 'right' };
      return item;
    }),
  };
  expect(mergeOntologyPatch(base, config, delta, current, mergedVersion)).toEqual({
    ok: false,
    conflicts: ['leftOps', 'right', 'sharedLabel'].map(id => ({ kind: 'concept', id, reason: 'dependency_changed' })),
  });
});

test('preserves new active state machines by rejecting an incompatible command upsert', () => {
  const activeMachine = {
    ...planApprovalModel.machines[0], id: 'existingActionLifecycle', aggregate: 'leftOps',
    rules: planApprovalModel.machines[0].rules.map(rule => ({ ...rule, id: 'existingAction.' + rule.id, command: 'existingAction' })),
  };
  const current = { ...base, version: 'project/2-current', machines: [...base.machines, activeMachine] };
  const changed = {
    concepts: [{
      ...command('existingAction', 'leftOps'),
      input: [{ name: 'requestedRevision', type: 'number' }, { name: 'extra', type: 'string' }],
    }],
    relationships: [],
  };
  expect(mergeOntologyPatch(base, config, changed, current, mergedVersion)).toEqual({
    ok: false,
    conflicts: [{ kind: 'machine', id: activeMachine.id, reason: 'not_applicable', detail: 'Preserve the command contract for existingAction' }],
  });
});

test('requires a new version and validates the proposal against its own approved base', () => {
  const current = concurrent(right);
  expect(() => mergeOntologyPatch(base, config, left, current, current.version)).toThrow('fresh model version');
  expect(() => mergeOntologyPatch(base, config, right, current, mergedVersion)).toThrow('Concept outside ontology patch scope');
});

const requirement = { ...config, requiredDirectActionIds: ['existingAction'] };
const reviewedLink = edge('leftProvidesExisting', 'left', 'existingAction');
const linkedBase = { ...base, relationships: [...base.relationships, reviewedLink] };

test('an unrelated concurrent change can rebase without rewriting the required action or link', () => {
  const current = buildOntologyPatch(linkedBase, { ...config, entityId: 'right' }, right).model;
  expect(mergeOntologyPatch(linkedBase, requirement, left, current, mergedVersion)).toMatchObject({ ok: true });
  expect(() => mergeOntologyPatch(base, requirement, left, current, mergedVersion))
    .toThrow('existingAction: missing direct relationship to left');
});

test('binds already reviewed required commands and their owning aggregate across a rebase', () => {
  const current: DomainModel = { ...linkedBase, version: 'project/current', concepts: linkedBase.concepts.map(item => {
    if (item.id === 'existingAction') return { ...item, output: { reason: 'string' } as const };
    if (item.id === 'leftOps') return { ...item, root: 'right' };
    return item;
  }) };
  expect(mergeOntologyPatch(linkedBase, requirement, left, current, mergedVersion)).toEqual({
    ok: false, conflicts: ['existingAction', 'leftOps'].map(id => ({ kind: 'concept', id, reason: 'dependency_changed' })),
  });
});

test('rejects substituting all reviewed relation evidence and allows one intact witness or an approved link write', () => {
  const head = { ...linkedBase, version: 'project/current' };
  const drifted = { ...head, relationships: [...base.relationships, { ...reviewedLink, verb: 'changed' },
    edge('concurrentReplacement', 'existingAction', 'left')] };
  expect(mergeOntologyPatch(linkedBase, requirement, left, drifted, mergedVersion)).toEqual({
    ok: false, conflicts: [{ kind: 'relationship', id: reviewedLink.id, reason: 'dependency_changed' }],
  });
  const alternate = edge('leftAlreadyProvided', 'existingAction', 'left');
  const withAlternate = { ...linkedBase, relationships: [...linkedBase.relationships, alternate] };
  expect(mergeOntologyPatch(withAlternate, requirement, left,
    { ...drifted, relationships: [...drifted.relationships, alternate] }, mergedVersion)).toMatchObject({ ok: true });
  const approvedWrite = { ...left, relationships: [...left.relationships, alternate] };
  expect(mergeOntologyPatch(linkedBase, requirement, approvedWrite, drifted, mergedVersion)).toMatchObject({ ok: true });
});
