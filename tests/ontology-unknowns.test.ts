import { expect, test } from 'bun:test';
import { z } from 'zod/v4';
import { modelRelationships } from '../src/ontology-imports';
import { buildOntologyPatch, ontologyPatchConfig } from '../src/ontology-patch';
import { assertRequiredOntologyUnknownIds, ontologyUnknownsSchema, validateOntologyUnknowns, type OntologyUnknown } from '../src/ontology-unknowns';
import { planApprovalModel } from '../src/plan-approval-model';
import { emitContract, type DomainModel } from '../src/tier0/v3';

const base = {
  ...planApprovalModel,
  version: 'registry/1',
  concepts: [
    ...planApprovalModel.concepts,
    { id: 'registry', kind: 'context', term: 'Registry' },
    { id: 'bookRegistry', kind: 'entity', context: 'registry', term: 'Book registry' },
    { id: 'registryOperations', kind: 'aggregate', context: 'registry', root: 'bookRegistry', term: 'Operations' },
    { id: 'registryDependency', kind: 'valueObject', context: 'registry', term: 'Registry dependency' },
    { id: 'loanDesk', kind: 'entity', context: 'registry', term: 'Loan desk' },
    { id: 'loanDeskOperations', kind: 'aggregate', context: 'registry', root: 'loanDesk', term: 'Loan desk operations' },
    { id: 'loanDeskAction', kind: 'command', context: 'registry', aggregate: 'loanDeskOperations', term: 'Loan desk action', input: {}, output: {} },
  ],
  relationships: [
    { id: 'registryDescribesDependency', from: 'bookRegistry', to: 'registryDependency', verb: 'describes' },
    { id: 'loanDeskReadsRegistry', from: 'loanDesk', to: 'bookRegistry', verb: 'reads' },
    { id: 'loanDeskOffersAction', from: 'loanDesk', to: 'loanDeskAction', verb: 'offers' },
  ],
} as const satisfies DomainModel;

const patch = buildOntologyPatch(base, {
  baseImportSha: 'a'.repeat(64), entityId: 'bookRegistry', nextVersion: 'registry/2',
}, {
  concepts: [{
    id: 'listBooks', kind: 'command', context: 'registry', aggregate: 'registryOperations', term: 'List books',
    input: [{ name: 'category', type: 'string' }], output: [{ name: 'outcome', type: 'string' }], writes: [], attributes: [],
  }],
  relationships: [{ id: 'registryOffersList', from: 'bookRegistry', to: 'listBooks', verb: 'offers', evidenceClass: null }],
});

const scope = {
  entityId: 'bookRegistry', base, model: patch.model,
  affectedConceptIds: patch.diff.concepts.added, affectedRelationshipIds: patch.diff.relationships.added,
};

function item(id: string, kind: OntologyUnknown['kind'], objectId: string, field: string | null = null): OntologyUnknown {
  return {
    id, status: 'unknown', kind, objectId, field, scope: 'production',
    reason: 'Production evidence is unavailable.', neededEvidence: 'A release-scoped record.', sourceRefs: ['N1'],
  };
}

test('exports a closed provider schema with bounded records, IDs and lists', () => {
  const json = z.toJSONSchema(ontologyUnknownsSchema);
  expect(json).toMatchObject({ maxItems: 24, items: { additionalProperties: false } });
  const known = item('discovery', 'action', 'listBooks');
  const { field: _omitted, ...missingField } = known;
  for (const invalid of [
    missingField,
    { ...known, status: 'verified' },
    { ...known, kind: 'runtimeProbe' },
    { ...known, id: ' invalid ID ' },
    { ...known, objectId: '   ' },
    { ...known, field: 'f'.repeat(161) },
    { ...known, scope: '   ' },
    { ...known, reason: 'r'.repeat(513) },
    { ...known, neededEvidence: '' },
    { ...known, sourceRefs: Array(13).fill('E1') },
    { ...known, sourceRefs: ['x'.repeat(241)] },
    { ...known, confidence: 0.5 },
  ]) {
    expect(ontologyUnknownsSchema.safeParse([invalid]).success).toBe(false);
  }
  expect(ontologyUnknownsSchema.safeParse(Array(25).fill(known)).success).toBe(false);
  expect(ontologyUnknownsSchema.safeParse([{ ...known, sourceRefs: [] }]).success).toBe(true);
});

test('freezes a bounded unique set of retained unknown IDs and reports every missing ID', () => {
  const config = { baseImportSha: 'a'.repeat(64), entityId: scope.entityId, nextVersion: 'registry/2' };
  const requiredUnknownIds = Array.from({ length: 19 }, (_, i) => `registry-unknown-${i + 1}`);
  expect(ontologyPatchConfig.parse({ ...config, requiredUnknownIds })).toEqual({ ...config, requiredUnknownIds });
  expect(ontologyPatchConfig.parse(config)).toEqual(config);
  for (const ids of [['x', 'x'], ['invalid id'], ['x'.repeat(97)], Array.from({ length: 25 }, (_, i) => `i${i}`)]) {
    expect(ontologyPatchConfig.safeParse({ ...config, requiredUnknownIds: ids }).success).toBe(false);
  }

  const records = [item('b', 'action', 'listBooks')];
  expect(() => assertRequiredOntologyUnknownIds(records, ['c', 'a', 'b']))
    .toThrow('Missing required ontology unknown IDs: a, c');
  expect(() => assertRequiredOntologyUnknownIds(undefined, ['b']))
    .toThrow('Missing required ontology unknown IDs: b');
  expect(() => assertRequiredOntologyUnknownIds(records, ['b'])).not.toThrow();
  expect(() => assertRequiredOntologyUnknownIds(undefined)).not.toThrow();
});

test('normalizes owned items and an absent relationship without changing either snapshot', () => {
  const original = emitContract(base);
  const candidate = emitContract(patch.model);
  const pendingLink = item('monitorPending', 'relationship', 'monitorReadsBookRegistry');
  const target = { ...item('discoveryAuth', 'action', 'listBooks', 'input.authorization'),
    scope: ' production ', sourceRefs: [' N2 ', 'N1', 'N2'] };
  const values = [
    item('registryDeployment', 'concept', 'bookRegistry'),
    item('dependencyScope', 'concept', 'registryDependency', 'target'),
    target,
    item('callerVersion', 'relationship', 'loanDeskReadsRegistry'),
    pendingLink,
    item('discoveryApi', 'relationship', 'registryOffersList'),
  ];
  const validated = validateOntologyUnknowns(values, scope);
  expect(validated.map(value => value.id)).toEqual([
    'callerVersion', 'dependencyScope', 'discoveryApi', 'discoveryAuth', 'monitorPending', 'registryDeployment',
  ]);
  expect(validated.find(value => value.id === 'discoveryAuth')).toEqual({ ...target, scope: 'production', sourceRefs: ['N1', 'N2'] });
  expect(target.scope).toBe(' production ');
  expect(emitContract(base)).toBe(original);
  expect(emitContract(patch.model)).toBe(candidate);
  expect(modelRelationships(patch.model).some(link => link.id === pendingLink.objectId)).toBe(false);
});

test('rejects duplicate IDs and normalized subject, field and scope triples', () => {
  const first = item('discoveryAuth', 'action', 'listBooks', 'input.authorization');
  expect(() => validateOntologyUnknowns([first, { ...first, field: 'output.outcome' }], scope))
    .toThrow('Duplicate ontology unknown ID');
  expect(() => validateOntologyUnknowns([first, { ...first, id: 'different', field: ' input.authorization ', scope: ' production ' }], scope))
    .toThrow('Duplicate ontology unknown subject');
  expect(validateOntologyUnknowns([first, { ...first, id: 'different', scope: 'testone' }], scope)).toHaveLength(2);
});

test('rejects foreign, mistyped and unbound targets', () => {
  const untrustedScope = {
    ...scope, affectedConceptIds: [...scope.affectedConceptIds, 'loanDesk', 'loanDeskAction'],
    affectedRelationshipIds: [...scope.affectedRelationshipIds, 'loanDeskOffersAction'],
  };
  for (const unknown of [
    item('otherEntity', 'concept', 'loanDesk'),
    item('otherAction', 'action', 'loanDeskAction'),
    item('otherLink', 'relationship', 'loanDeskOffersAction'),
    item('missingAction', 'action', 'missingAction'),
    item('collision', 'relationship', 'loanDesk'),
    item('invalidPending', 'relationship', 'invalid/object'),
    item('ruleCollision', 'relationship', 'awaiting_review.current'),
  ]) {
    expect(() => validateOntologyUnknowns([unknown], untrustedScope)).toThrow('outside bookRegistry');
  }
  expect(() => validateOntologyUnknowns([item('wrongKind', 'action', 'registryOperations')], scope)).toThrow('kind does not match');
  expect(() => validateOntologyUnknowns([item('wrongKind', 'concept', 'listBooks')], scope)).toThrow('kind does not match');
  expect(() => validateOntologyUnknowns([item('noProof', 'action', 'listBooks')], { ...scope, affectedConceptIds: [] })).toThrow('outside bookRegistry');
  expect(() => validateOntologyUnknowns([item('noProof', 'relationship', 'registryOffersList')], { ...scope, affectedRelationshipIds: [] })).toThrow('outside bookRegistry');
});

test('keeps established non-ASCII ontology IDs addressable', () => {
  const model = {
    sdk: 'dog.tier0/v3', version: 'fixture/1', machines: [],
    concepts: [
      { id: 'context', term: 'Context', kind: 'context' },
      { id: '图书/借阅', term: '图书借阅', kind: 'entity', context: 'context' },
    ],
  } as const satisfies DomainModel;
  const existing = { entityId: '图书/借阅', base: model, model, affectedConceptIds: [], affectedRelationshipIds: [] };
  const unknown = item('loanAvailability', 'concept', existing.entityId);
  expect(validateOntologyUnknowns([unknown], existing)).toEqual([unknown]);
  expect(validateOntologyUnknowns([], existing)).toEqual([]);
});

test('anchors pending relationships to a valid newly created entity scope', () => {
  const entityId = 'inventoryMonitor';
  const created = buildOntologyPatch(base, {
    baseImportSha: 'a'.repeat(64), entityId, nextVersion: 'monitor/1', createEntity: { context: 'registry', term: 'Inventory monitor' },
  }, {
    concepts: [{ id: entityId, kind: 'entity', context: 'registry', term: 'Inventory monitor', attributes: [] }], relationships: [],
  });
  const scope = { entityId, base, model: created.model, affectedConceptIds: [entityId], affectedRelationshipIds: [] };
  const unknown = item('providerEdge', 'relationship', 'monitorReadsRegistry');
  expect(validateOntologyUnknowns([unknown], scope)).toEqual([unknown]);
  expect(() => validateOntologyUnknowns([unknown], { ...scope, affectedConceptIds: [] })).toThrow('Unknown ontology scope entity');
  expect(() => validateOntologyUnknowns([unknown], { ...scope, entityId: 'registry' })).toThrow('Unknown ontology scope entity');
});

test('binds machine and pending transition unknowns to an owned machine', () => {
  const machine = {
    id: 'registryLifecycle', aggregate: 'registryOperations', status: 'experimental', states: ['ready', 'done'], fields: [],
    rules: [{ id: 'registryLifecycle.read', from: 'ready', command: 'listBooks',
      guard: { op: 'always' }, to: 'done', outcome: 'listed', sourceRefs: ['E1'] }],
  };
  const rule = machine.rules[0]!;
  const built = buildOntologyPatch(patch.model, {
    baseImportSha: 'a'.repeat(64), entityId: 'bookRegistry', nextVersion: 'registry/3',
  }, { concepts: [], relationships: [], machines: [machine] });
  const machineScope = { entityId: 'bookRegistry', base: patch.model, model: built.model,
    affectedConceptIds: [], affectedRelationshipIds: [], affectedMachineIds: built.diff.machines.added };
  expect(validateOntologyUnknowns([
    item('machineGuard', 'machine', machine.id),
    { ...item('readEvidence', 'transition', rule.id), machineId: machine.id },
    { ...item('pendingRetry', 'transition', 'registryLifecycle.retry'), machineId: machine.id },
    { ...item('pendingMachine', 'machine', 'futureProbe'), aggregateId: 'registryOperations' },
    { ...item('pendingProbeRule', 'transition', 'futureProbe.sample'), machineId: 'futureProbe', aggregateId: 'registryOperations' },
  ], machineScope)).toHaveLength(5);
  for (const unknown of [
    item('foreign', 'machine', 'approval'),
    { ...item('foreignRule', 'transition', 'awaiting_review.current'), machineId: machine.id },
    { ...item('wrongMachine', 'transition', rule.id), machineId: 'approval' },
    { ...item('unbound', 'transition', rule.id) },
    { ...item('linkCollision', 'transition', 'registryOffersList'), machineId: machine.id },
    { ...item('foreignPendingMachine', 'machine', 'otherProbe'), aggregateId: 'loanDeskOperations' },
  ]) expect(() => validateOntologyUnknowns([unknown], machineScope)).toThrow();
  expect(() => validateOntologyUnknowns([item('newMachine', 'machine', machine.id)],
    { ...machineScope, affectedMachineIds: [] })).toThrow('outside bookRegistry');
});
