import { expect, test } from 'bun:test';
import { z } from 'zod/v4';
import { modelRelationships } from '../src/ontology-imports';
import { buildOntologyPatch, ontologyDeltaSchema, ontologyPatchConfig, validateOntologyPatchScope } from '../src/ontology-patch';
import { planApprovalModel } from '../src/plan-approval-model';
import { verifyContract } from '../src/tier0/contract-ast';
import { decide } from '../src/tier0/machine';
import { emitContract, type DomainModel } from '../src/tier0/v3';

const bookCatalog = { id: 'bookCatalog', kind: 'entity', term: 'Book catalog', context: 'library', attributes: { sourceRefs: 'E1', owner: 'library' } } as const;
const baseline = {
  ...planApprovalModel,
  version: 'fixture/0.4.0',
  provenance: { notes: ['frozen'], active: true },
  concepts: [
    ...planApprovalModel.concepts,
    { id: 'library', kind: 'context', term: 'Library' },
    bookCatalog,
    { id: 'loanDesk', kind: 'entity', term: 'Loan desk', context: 'library' },
    { id: 'app', kind: 'entity', term: 'Library app', context: 'library' },
    { id: 'loanRecords', kind: 'aggregate', term: 'Loan desk state', context: 'library', root: 'loanDesk' },
    { id: 'dueDate', kind: 'valueObject', term: 'Due date', context: 'library' },
    { id: 'assignment', kind: 'entity', term: 'Assignment', context: 'library' },
    { id: 'assignmentLog', kind: 'aggregate', term: 'Registry', context: 'library', root: 'assignment' },
    { id: 'changeShelfAssignment', kind: 'command', term: 'Change assignment', context: 'library', aggregate: 'assignmentLog', input: { bookId: 'string' }, output: { outcome: 'string' } },
  ],
  relationships: [
    { id: 'appReadsCatalog', from: 'app', to: 'bookCatalog', verb: 'queries', establishedBy: 'r0' },
    { id: 'deskMaintainsRecords', from: 'loanDesk', to: 'loanRecords', verb: 'maintains' },
  ],
} as const satisfies DomainModel;

const config = { baseImportSha: 'a'.repeat(64), entityId: 'bookCatalog', nextVersion: 'fixture/0.4.1', allowedExistingConceptIds: ['changeShelfAssignment'] };
const operations = { id: 'bookCatalogOperations', kind: 'aggregate', term: 'Book catalog operations', context: 'library', root: 'bookCatalog', attributes: [] } as const;
const notification = { id: 'bookCatalogAssignmentChanged', kind: 'event', term: 'Book assignment changed', context: 'library', aggregate: operations.id, attributes: [{ key: 'sourceRefs', value: 'E2, E7' }], payload: [{ name: 'bookId', type: 'string' }] } as const;
const lookupResult = { id: 'bookCatalogResult', kind: 'valueObject', term: 'Lookup result', context: 'library', attributes: [] } as const;
const read = {
  id: 'readShelfAssignment', kind: 'command', term: 'Read assignment', context: 'library', aggregate: operations.id,
  attributes: [], input: [{ name: 'bookId', type: 'string' }], output: [{ name: 'result', type: 'ref', concept: lookupResult.id }], writes: [],
} as const;
const publish = { id: 'bookCatalogPublishes', from: 'bookCatalog', to: notification.id, verb: 'publishes', evidenceClass: 'repositoryImplementation' };
const subscribe = { id: 'appSubscribes', from: 'app', to: notification.id, verb: 'consumes', evidenceClass: 'repositoryImplementation' };
const yields = { id: 'readReturnsResult', from: read.id, to: lookupResult.id, verb: 'returns', evidenceClass: null };
const updatedBookCatalog = { ...bookCatalog, attributes: [{ key: 'sourceRefs', value: 'E1, E2' }] };

test('builds a canonical successor, preserving unmodified baseline metadata and all state machines', () => {
  const delta = {
    concepts: [notification, operations, read, lookupResult, updatedBookCatalog],
    relationships: [subscribe, publish, yields],
  };
  const before = emitContract(baseline);
  const patch = buildOntologyPatch(baseline, config, delta);
  expect(patch.source).toBe(emitContract(patch.model));
  expect(() => verifyContract(patch.source, patch.model)).not.toThrow();
  expect(patch.model.version).toBe(config.nextVersion);
  expect(patch.model.provenance).toEqual(baseline.provenance);
  expect(patch.model.machines).toEqual(baseline.machines);
  expect(patch.model.machines.map(machine => decide(machine, { state: 'awaiting_review', fields: { revision: 2 } }, 'submitReview', { requestedRevision: 2 })))
    .toEqual([{ ruleId: 'awaiting_review.current', state: 'reviewed', outcome: 'record_review' }]);
  expect(patch.model.concepts.slice(0, baseline.concepts.length)).toEqual(baseline.concepts.map(item => item.id === 'bookCatalog' ? { ...bookCatalog, attributes: { owner: 'library', sourceRefs: 'E1, E2' } } : item));
  expect(modelRelationships(patch.model).slice(0, baseline.relationships.length)).toEqual([...baseline.relationships]);
  expect(modelRelationships(patch.model)).toContainEqual(subscribe);
  expect(patch.model.concepts.find(item => item.id === read.id)).toMatchObject({ output: { result: { type: 'ref', concept: lookupResult.id } } });
  expect(patch.diff).toEqual({
    concepts: { added: [notification.id, operations.id, lookupResult.id, read.id], changed: ['bookCatalog'], removed: [] },
    relationships: { added: [subscribe.id, publish.id, yields.id], changed: [], removed: [] },
    machines: { added: [], changed: [], removed: [] },
  });
  const reordered = buildOntologyPatch(baseline, config, { concepts: [...delta.concepts].reverse(), relationships: [...delta.relationships].reverse() });
  expect(reordered.source).toBe(patch.source);
  expect(emitContract(baseline)).toBe(before);
});

test('uses a closed structured output schema and rejects r1 malformed attributes and events', () => {
  function checkObjects(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const node = value as Record<string, unknown>;
    if (node.type === 'object') {
      expect(node.additionalProperties).toBe(false);
      expect(node.required).toEqual(Object.keys(node.properties as object));
    }
    Object.values(node).forEach(checkObjects);
  }
  checkObjects(z.toJSONSchema(ontologyDeltaSchema));
  const badRefs = { ...notification, attributes: [{ key: 'sourceRefs', value: ['E2', 'E7'] }] };
  const { aggregate: _aggregate, payload: _payload, ...badEvent } = notification;
  for (const invalid of [badRefs, badEvent]) {
    const delta = { concepts: [operations, invalid], relationships: [] };
    expect(ontologyDeltaSchema.safeParse(delta).success).toBe(false);
    expect(() => buildOntologyPatch(baseline, config, delta)).toThrow();
  }
  expect(ontologyDeltaSchema.safeParse({ concepts: [], relationships: [], machines: [] }).success).toBe(false);
});

test('rejects a foreign loan desk edge and reuse of a foreign relationship ID', () => {
  const foreign = { id: 'deskOwnsDueDate', from: 'loanDesk', to: 'dueDate', verb: 'owns', evidenceClass: 'review' };
  for (const link of [foreign, { ...publish, id: 'deskMaintainsRecords' }]) {
    expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, notification], relationships: [link] }))
      .toThrow('Relationship outside ontology patch scope');
  }
  expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, notification], relationships: [{ ...publish, id: 'appReadsCatalog' }] }))
    .toThrow('Cannot change relationship endpoints');
  const amended = buildOntologyPatch(baseline, config, { concepts: [], relationships: [{
    id: 'appReadsCatalog', from: 'app', to: 'bookCatalog', verb: 'reads', evidenceClass: null,
    metadata: [{ key: 'establishedBy', value: 'r0' }],
  }] });
  expect(modelRelationships(amended.model)[0]).toEqual({ ...baseline.relationships[0], verb: 'reads' });
});

test('allows only explicitly named existing commands and preserves their ownership', () => {
  const legacy = {
    id: 'changeShelfAssignment', kind: 'command', term: 'Change shelf assignment', context: 'library', aggregate: 'assignmentLog',
    attributes: [], input: [{ name: 'bookId', type: 'string' }], output: [{ name: 'outcome', type: 'string' }], writes: [],
  };
  const delta = { concepts: [legacy], relationships: [] };
  const patch = buildOntologyPatch(baseline, config, delta);
  expect(patch.diff.concepts.changed).toEqual([legacy.id]);
  expect(() => buildOntologyPatch(baseline, { ...config, allowedExistingConceptIds: [] }, delta)).toThrow('Concept outside ontology patch scope');
  expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, { ...legacy, aggregate: operations.id }], relationships: [] })).toThrow('Cannot change concept identity or ownership');
  expect(() => validateOntologyPatchScope(baseline, { ...config, allowedExistingConceptIds: ['loanDesk'] })).toThrow('Allowlist requires an existing command');
  expect(() => validateOntologyPatchScope(baseline, { ...config, entityId: 'library' })).toThrow('Unknown ontology entity');
  expect(() => validateOntologyPatchScope(baseline, { ...config, nextVersion: baseline.version })).toThrow('requires a new model version');
  expect(() => validateOntologyPatchScope(baseline, config)).not.toThrow();
});

test('blocks changes to the input contract of an existing state machine command', () => {
  const planConfig = { ...config, entityId: 'plan', allowedExistingConceptIds: ['submitReview'] };
  const changedCommand = {
    id: 'submitReview', kind: 'command', term: '提交计划审批', context: 'planning', aggregate: 'planReview', attributes: [],
    input: [{ name: 'requestedRevision', type: 'number' }, { name: 'reviewer', type: 'string' }],
    output: [{ name: 'outcome', type: 'string' }], writes: [],
  };
  expect(() => buildOntologyPatch(baseline, planConfig, { concepts: [changedCommand], relationships: [] }))
    .toThrow('Cannot change a state machine command contract');
});

test('publishes a machine-only entity change and rejects foreign machines and rule ID reuse', () => {
  const own = {
    id: 'reviewAudit', aggregate: 'planReview', status: 'active', states: ['ready', 'recorded'], fields: [],
    rules: [{ id: 'reviewAudit.record', from: 'ready', command: 'submitReview', guard: { op: 'always' },
      to: 'recorded', outcome: 'record', sourceRefs: ['E1'] }],
  };
  const plan = { ...config, entityId: 'plan' };
  const delta = { concepts: [], relationships: [], machines: [own] };
  const result = buildOntologyPatch(baseline, plan, delta);
  expect(result.diff.machines).toEqual({ added: ['reviewAudit'], changed: [], removed: [] });
  expect(result.model.machines).toHaveLength(baseline.machines.length + 1);
  expect(result.model.machines[0]).toEqual(baseline.machines[0]);
  expect(() => verifyContract(result.source, result.model)).not.toThrow();
  expect(() => buildOntologyPatch(baseline, plan, { ...delta, machines: [{ ...own, aggregate: 'assignmentLog' }] }))
    .toThrow('Machine outside ontology patch scope');
  expect(() => buildOntologyPatch(baseline, plan, { ...delta, machines: [{ ...own,
    rules: [{ ...own.rules[0], command: 'changeShelfAssignment' }] }] })).toThrow('Invalid machine command');
  expect(() => buildOntologyPatch(baseline, plan, { ...delta, machines: [{ ...own,
    rules: [{ ...own.rules[0], id: 'awaiting_review.current' }] }] })).toThrow('Ontology rule ID collision');
  expect(() => buildOntologyPatch(baseline, plan, { ...delta, machines: [{ ...own,
    rules: [{ ...own.rules[0], sourceRefs: [] }] }] })).toThrow();
});

test('rejects unbound value objects, foreign writes, unresolved endpoints and duplicate IDs', () => {
  expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, lookupResult, read], relationships: [] })).toThrow('Value object must link to the entity scope');
  expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, lookupResult, { ...read, writes: ['loanRecords'] }], relationships: [yields] })).toThrow('Command writes outside ontology patch scope');
  expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, { ...notification, aggregate: 'loanRecords' }], relationships: [] })).toThrow('Concept outside ontology patch scope');
  expect(() => buildOntologyPatch(baseline, config, { concepts: [], relationships: [{ ...publish, to: 'missingConcept' }] })).toThrow('Invalid ontology relationship');
  expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, operations], relationships: [] })).toThrow('Duplicate ontology concept upsert');
  expect(() => buildOntologyPatch(baseline, config, { concepts: [operations, notification], relationships: [publish, publish] })).toThrow('Duplicate ontology relationship upsert');
  expect(() => buildOntologyPatch(baseline, config, { concepts: [], relationships: [] })).toThrow('contains no concept, relationship or machine changes');
});

test('validates frozen action IDs without making the optional field a default', () => {
  for (const ids of [['has whitespace'], ['/leadingSlash'], ['bad@symbol'], ['', read.id], [read.id, read.id]]) {
    expect(ontologyPatchConfig.safeParse({ ...config, requiredDirectActionIds: ids }).success).toBe(false);
  }
  const required = { ...config, requiredDirectActionIds: [read.id, 'scope:read.v2-1', '图书/查询'] };
  expect(ontologyPatchConfig.parse(required)).toEqual(required);
  expect(ontologyPatchConfig.parse(config)).toEqual(config);
  expect(() => validateOntologyPatchScope(baseline, required)).not.toThrow();
});

test('checks commands, ownership and direct relationships after applying the structurally valid delta', () => {
  const required = (ids: string[]) => ({ ...config, requiredDirectActionIds: ids });
  const concepts = [operations, lookupResult, read];
  const publishesRead = { ...publish, from: read.id, to: 'bookCatalog' };
  const delta = { concepts, relationships: [yields, publishesRead] };
  expect(buildOntologyPatch(baseline, required([read.id]), delta).source).toBe(buildOntologyPatch(baseline, config, delta).source);
  expect(() => buildOntologyPatch(baseline, required([read.id, 'secondRequired']), { concepts: [updatedBookCatalog], relationships: [] }))
    .toThrow('readShelfAssignment: missing command; secondRequired: missing command');
  expect(() => buildOntologyPatch(baseline, required([notification.id]), { concepts: [operations, notification], relationships: [publish] }))
    .toThrow('bookCatalogAssignmentChanged: expected command, found event');
  expect(() => buildOntologyPatch(baseline, required(['changeShelfAssignment']), {
    concepts: [], relationships: [{ ...publishesRead, from: 'changeShelfAssignment' }],
  })).toThrow('changeShelfAssignment: command is outside bookCatalog ownership');
  expect(() => buildOntologyPatch(baseline, required([read.id]), {
    concepts, relationships: [yields, { ...publishesRead, to: operations.id }],
  })).toThrow('readShelfAssignment: missing direct relationship to bookCatalog');
  const imported = buildOntologyPatch(baseline, config, delta).model;
  expect(buildOntologyPatch(imported, { ...required([read.id]), nextVersion: 'fixture/0.4.2' }, {
    concepts: [{ ...updatedBookCatalog, term: 'Updated book catalog' }], relationships: [],
  }).diff.concepts.changed).toEqual([bookCatalog.id]);
});
