import { expect, test } from 'bun:test';
import { modelRelationships } from '../src/ontology-imports';
import { buildOntologyPatch } from '../src/ontology-patch';
import type { DomainModel } from '../src/tier0/v3';

const original = {
  id: 'checkoutWritesCatalog', from: 'checkout', to: 'catalog', verb: 'plans to update book availability',
  evidenceClass: 'phaseOneDesign', snapshotPhase: 'phaseOneDesign',
  implementationStatus: 'planned', implementationSourceRefs: 'designDoc',
};
const baseline = {
  sdk: 'dog.tier0/v3', version: 'fixture/0', machines: [],
  concepts: [
    { id: 'library', kind: 'context', term: 'Library' },
    { id: 'checkout', kind: 'entity', term: 'Checkout', context: 'library' },
    { id: 'catalog', kind: 'entity', term: 'Catalog', context: 'library' },
  ],
  relationships: [original],
} as const satisfies DomainModel;
const config = { baseImportSha: 'a'.repeat(64), entityId: 'checkout', nextVersion: 'fixture/1' };
const implemented = {
  id: original.id, from: original.from, to: original.to,
  verb: 'marks a borrowed book as unavailable', evidenceClass: 'repositoryImplementation',
};

test('rejects changing a legacy relationship without deciding its existing metadata', () => {
  expect(() => buildOntologyPatch(baseline, config, { concepts: [], relationships: [implemented] }))
    .toThrow('Relationship metadata replacement required: checkoutWritesCatalog');
});

test('explicit metadata replacement removes stale phase, status, and source fields', () => {
  const patch = buildOntologyPatch(baseline, config, {
    concepts: [], relationships: [{ ...implemented, metadata: [
      { key: 'snapshotPhase', value: 'phaseOneImplementation' },
      { key: 'implementationStatus', value: 'implementedInFixedRepository' },
      { key: 'implementationSourceRefs', value: 'fixedCheckoutCode' },
    ] }],
  });
  expect(modelRelationships(patch.model)[0]).toMatchObject({
    ...implemented,
    snapshotPhase: 'phaseOneImplementation',
    implementationStatus: 'implementedInFixedRepository',
    implementationSourceRefs: 'fixedCheckoutCode',
  });
  const cleared = buildOntologyPatch(baseline, config, {
    concepts: [], relationships: [{ ...implemented, metadata: [] }],
  });
  expect(modelRelationships(cleared.model)[0]).toEqual(implemented);
  const clearedClass = buildOntologyPatch(baseline, config, {
    concepts: [], relationships: [{ ...implemented, evidenceClass: null, metadata: [] }],
  });
  expect(modelRelationships(clearedClass.model)[0]).toEqual({
    id: implemented.id, from: implemented.from, to: implemented.to, verb: implemented.verb,
  });
});

test('keeps untouched legacy edges and accepts old-form updates to simple edges', () => {
  const conceptOnly = buildOntologyPatch(baseline, config, { concepts: [
    { id: 'checkout', kind: 'entity', term: 'Checkout', context: 'library',
      attributes: [{ key: 'sourceRefs', value: 'fixedCheckoutCode' }] },
  ], relationships: [] });
  expect(modelRelationships(conceptOnly.model)).toEqual([original]);
  const simple = { ...baseline, relationships: [{ id: 'checkoutReadsCatalog', from: 'checkout', to: 'catalog', verb: 'queries', evidenceClass: 'legacy' }] };
  const changed = buildOntologyPatch(simple, config, { concepts: [], relationships: [
    { id: 'checkoutReadsCatalog', from: 'checkout', to: 'catalog', verb: 'reads', evidenceClass: null },
  ] });
  expect(modelRelationships(changed.model)[0]).toMatchObject({
    id: 'checkoutReadsCatalog', from: 'checkout', to: 'catalog', verb: 'reads', evidenceClass: 'legacy',
  });
});

test('rejects duplicate, reserved, and non-string replacement metadata', () => {
  for (const metadata of [
    [{ key: 'snapshotPhase', value: 'current' }, { key: 'snapshotPhase', value: 'old' }],
    [{ key: 'from', value: 'other' }],
    [{ key: 'implementationStatus', value: 3 }],
  ]) {
    expect(() => buildOntologyPatch(baseline, config, {
      concepts: [], relationships: [{ ...implemented, metadata }],
    })).toThrow();
  }
});
