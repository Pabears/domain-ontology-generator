import { expect, test } from 'bun:test';
import { mergeOntologyPatch } from '../src/ontology-merge';
import { buildOntologyPatch, validateOntologyPatchScope } from '../src/ontology-patch';
import { verifyContract } from '../src/tier0/contract-ast';
import { emitContract, type DomainModel } from '../src/tier0/v3';

const baseline = {
  sdk: 'dog.tier0/v3', version: 'scope/0', machines: [],
  concepts: [
    { id: 'library', kind: 'context', term: 'Library' },
    { id: 'owner', kind: 'entity', context: 'library', term: 'Owner' },
    { id: 'peer', kind: 'entity', context: 'library', term: 'Peer' },
    { id: 'index', kind: 'valueObject', context: 'library', term: 'Old index' },
    { id: 'reverseValue', kind: 'valueObject', context: 'library', term: 'Reverse value' },
    { id: 'indirectValue', kind: 'valueObject', context: 'library', term: 'Indirect value' },
  ],
  relationships: [
    { id: 'ownerHasIndex', from: 'owner', to: 'index', verb: 'owns' },
    { id: 'reverseValueBelongsToOwner', from: 'reverseValue', to: 'owner', verb: 'belongs to' },
    { id: 'indexFeedsPeer', from: 'index', to: 'peer', verb: 'feeds' },
    { id: 'peerHasIndirectValue', from: 'peer', to: 'indirectValue', verb: 'owns' },
  ],
} as const satisfies DomainModel;

const config = {
  baseImportSha: 'a'.repeat(64), entityId: 'owner', nextVersion: 'scope/1',
  allowedExistingConceptIds: ['index'],
};
const revised = {
  id: 'index', kind: 'valueObject', context: 'library', term: 'Retired index hypothesis',
  attributes: [{ key: 'evidenceClass', value: 'historicalDesignCandidate' }],
} as const;

test('updates only a named existing value object directly linked in the frozen base', () => {
  expect(() => validateOntologyPatchScope(baseline, config)).not.toThrow();
  const patch = buildOntologyPatch(baseline, config, { concepts: [revised], relationships: [] });
  expect(patch.diff.concepts.changed).toEqual(['index']);
  expect(patch.diff.relationships.changed).toEqual([]);
  expect(patch.model.concepts.find(item => item.id === 'index')).toMatchObject({
    term: revised.term, attributes: { evidenceClass: 'historicalDesignCandidate' },
  });
  expect(patch.model.relationships).toEqual(baseline.relationships);
  expect(() => verifyContract(emitContract(patch.model), patch.model)).not.toThrow();
  const reversed = buildOntologyPatch(baseline, {
    ...config, allowedExistingConceptIds: ['reverseValue'],
  }, { concepts: [{ id: 'reverseValue', kind: 'valueObject', context: 'library', term: 'Updated reverse value', attributes: [] }], relationships: [] });
  expect(reversed.diff.concepts.changed).toEqual(['reverseValue']);
});

test('rejects omitted, indirect, foreign-kind and changed-identity value objects', () => {
  expect(() => buildOntologyPatch(baseline, { ...config, allowedExistingConceptIds: [] }, {
    concepts: [revised], relationships: [],
  })).toThrow('Concept outside ontology patch scope');
  expect(() => validateOntologyPatchScope(baseline, { ...config, allowedExistingConceptIds: ['indirectValue'] }))
    .toThrow('directly linked value object');
  expect(() => buildOntologyPatch(baseline, { ...config, allowedExistingConceptIds: ['indirectValue'] }, {
    concepts: [{ id: 'indirectValue', kind: 'valueObject', context: 'library', term: 'Attempted shortcut', attributes: [] }],
    relationships: [{ id: 'ownerHasIndirectValue', from: 'owner', to: 'indirectValue', verb: 'new link', evidenceClass: null }],
  })).toThrow('directly linked value object');
  expect(() => validateOntologyPatchScope(baseline, { ...config, allowedExistingConceptIds: ['peer'] }))
    .toThrow('existing command or directly linked value object');
  expect(() => buildOntologyPatch(baseline, config, {
    concepts: [{ ...revised, context: 'other' }], relationships: [],
  })).toThrow('Cannot change concept identity or ownership');
  expect(() => buildOntologyPatch(baseline, config, {
    concepts: [{ ...revised, kind: 'entity' }], relationships: [],
  })).toThrow('Cannot change concept identity or ownership');
});

test('does not let an allowlisted value object anchor a third-party relationship', () => {
  expect(() => buildOntologyPatch(baseline, config, {
    concepts: [revised],
    relationships: [{ id: 'indexFeedsPeer', from: 'index', to: 'peer', verb: 'no longer feeds', evidenceClass: null }],
  })).toThrow('Relationship outside ontology patch scope');
  const ownEdge = buildOntologyPatch(baseline, config, {
    concepts: [], relationships: [{ id: 'ownerHasIndex', from: 'owner', to: 'index', verb: 'records old hypothesis', evidenceClass: null }],
  });
  expect(ownEdge.diff.relationships.changed).toEqual(['ownerHasIndex']);
});

test('preserves merge conflicts on the same value object and rebases unrelated edits', () => {
  const current = buildOntologyPatch(baseline, { ...config, nextVersion: 'scope/current' }, {
    concepts: [{ ...revised, term: 'Concurrent correction' }], relationships: [],
  }).model;
  const delta = { concepts: [revised], relationships: [] };
  expect(mergeOntologyPatch(baseline, config, delta, current, 'scope/merged')).toEqual({
    ok: false, conflicts: [{ kind: 'concept', id: 'index', reason: 'concurrent_change' }],
  });
  const unrelated = buildOntologyPatch(baseline, {
    ...config, entityId: 'peer', nextVersion: 'scope/peer', allowedExistingConceptIds: [],
  }, { concepts: [{ id: 'peer', kind: 'entity', context: 'library', term: 'Changed peer', attributes: [] }], relationships: [] }).model;
  const merged = mergeOntologyPatch(baseline, config, delta, unrelated, 'scope/merged');
  expect(merged.ok).toBe(true);
  if (!merged.ok) throw new Error(JSON.stringify(merged.conflicts));
  expect(merged.model.concepts.find(item => item.id === 'peer')?.term).toBe('Changed peer');
  expect(merged.model.concepts.find(item => item.id === 'index')?.term).toBe(revised.term);
});
