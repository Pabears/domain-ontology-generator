import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffOntology } from '../src/ontology-changes';
import { compileOntologyProposal } from '../src/ontology-candidate';
import { importOntology, readOntologyImport } from '../src/ontology-imports';
import { mergeOntologyPatch } from '../src/ontology-merge';
import { buildOntologyPatch, validateOntologyPatchScope } from '../src/ontology-patch';
import { evaluateOntologyQuality, ontologyQualitySuiteSchema } from '../src/ontology-quality';
import type { DomainModel } from '../src/tier0/v3';

const base = {
  sdk: 'dog.tier0/v3', version: 'delivery/0', machines: [], concepts: [
    { id: 'library', kind: 'context', term: 'Library', parent: null },
    { id: 'circulation', kind: 'context', term: 'Circulation', parent: 'library' },
    { id: 'loan', kind: 'entity', term: 'Loan', context: 'circulation' },
  ],
} as const satisfies DomainModel;
const config = {
  entityId: 'library', baseImportSha: 'a'.repeat(64), nextVersion: 'delivery/1',
  contextHierarchy: { contextIds: ['circulation'], assignmentIds: [], peopleIds: ['personA'] },
};
const delta = {
  concepts: [], relationships: [], hierarchy: {
    contexts: [{ id: 'circulation', parent: 'library', owner: 'personA' }],
    assignments: [], people: [{ id: 'personA', term: 'Person A' }],
  },
};

test('a frozen hierarchy order creates a person and assigns an existing Context delivery owner', () => {
  validateOntologyPatchScope(base, config);
  const { model, diff } = buildOntologyPatch(base, config, delta);
  expect(model.concepts).toEqual(expect.arrayContaining([
    { id: 'personA', kind: 'people', term: 'Person A' },
    { id: 'circulation', kind: 'context', term: 'Circulation', parent: 'library', owner: 'personA' },
  ]));
  expect(diff.concepts).toMatchObject({ added: ['personA'], changed: ['circulation'] });
  expect(() => buildOntologyPatch(base, config, {
    ...delta, hierarchy: { ...delta.hierarchy, contexts: [{ id: 'circulation', parent: 'library', owner: 'unknownPerson' }] },
  })).toThrow('Invalid owner reference');
  expect(() => validateOntologyPatchScope(base, {
    ...config, contextHierarchy: { contextIds: [], assignmentIds: ['personA'], peopleIds: [] },
  })).toThrow('Expected an existing concept with a context');
  expect(() => buildOntologyPatch(model, {
    ...config, nextVersion: 'delivery/2', contextHierarchy: { contextIds: ['circulation'], assignmentIds: [] },
  }, {
    concepts: [], relationships: [], hierarchy: {
      contexts: [{ id: 'circulation', parent: 'library', owner: 'personA' }], assignments: [],
    },
  })).toThrow('parent and owner are unchanged');

  const withDirectoryId = {
    ...model, version: 'delivery/1a', concepts: model.concepts.map(item => item.id === 'personA'
      ? { ...item, attributes: { directoryId: 'user-123' } } : item),
  };
  const augmented = buildOntologyPatch(withDirectoryId, {
    ...config, nextVersion: 'delivery/2',
    contextHierarchy: { contextIds: [], assignmentIds: [], peopleIds: ['personA'] },
  }, {
    concepts: [], relationships: [], hierarchy: {
      contexts: [], assignments: [], people: [{ id: 'personA', attributes: [{ key: 'sourceRefs', value: 'E1' }] }],
    },
  });
  expect(augmented.model.concepts.find(item => item.id === 'personA')).toMatchObject({
    attributes: { directoryId: 'user-123', sourceRefs: 'E1' },
  });
});

test('an owner-only edit preserves absent parent fields in a legacy flat model', () => {
  const flat = {
    sdk: 'dog.tier0/v3', version: 'legacy/0', machines: [], concepts: [
      { id: 'platform', kind: 'context', term: 'Platform' },
      { id: 'directory', kind: 'context', term: 'Directory' },
      { id: 'record', kind: 'entity', term: 'Record', context: 'directory' },
    ],
  } as const satisfies DomainModel;
  const flatConfig = {
    entityId: 'directory', baseImportSha: 'a'.repeat(64), nextVersion: 'legacy/1',
    contextHierarchy: { contextIds: ['directory'], assignmentIds: [], peopleIds: ['personA'] },
  };
  const flatDelta = {
    concepts: [], relationships: [], hierarchy: {
      contexts: [{ id: 'directory', owner: 'personA' }], assignments: [],
      people: [{ id: 'personA', term: 'Person A' }],
    },
  };
  const { model } = buildOntologyPatch(flat, flatConfig, flatDelta);
  expect(model.concepts.find(item => item.id === 'platform')).toEqual(flat.concepts[0]);
  expect(model.concepts.find(item => item.id === 'directory')).toEqual({ ...flat.concepts[1], owner: 'personA' });
  expect(model.concepts.filter(item => item.kind === 'context').every(item => !Object.hasOwn(item, 'parent'))).toBe(true);
  expect(() => buildOntologyPatch(flat, {
    ...flatConfig, contextHierarchy: { contextIds: ['newContext'], assignmentIds: [], peopleIds: [] },
  }, {
    concepts: [], relationships: [], hierarchy: {
      contexts: [{ id: 'newContext', term: 'New context' }], assignments: [],
    },
  })).toThrow('A new context needs a parent');
});

test('owner references take part in merge dependencies, readable diffs and quality checks', () => {
  const owned = buildOntologyPatch(base, config, delta).model;
  const withSuccessor = {
    ...owned, version: 'delivery/1a',
    concepts: [...owned.concepts, { id: 'personB', kind: 'people' as const, term: 'Person B' }],
  };
  const ownerChange = {
    ...config, nextVersion: 'delivery/2', contextHierarchy: { contextIds: ['circulation'], assignmentIds: [] },
  };
  const ownerDelta = {
    concepts: [], relationships: [], hierarchy: {
      contexts: [{ id: 'circulation', parent: 'library', owner: 'personB' }], assignments: [],
    },
  };
  const concurrent = {
    ...withSuccessor, version: 'delivery/concurrent',
    concepts: withSuccessor.concepts.map(item => item.id === 'personB' ? { ...item, term: 'Person B (renamed)' } : item),
  };
  expect(mergeOntologyPatch(withSuccessor, ownerChange, ownerDelta, concurrent, 'delivery/merged')).toMatchObject({
    ok: false, conflicts: expect.arrayContaining([{ kind: 'concept', id: 'personB', reason: 'dependency_changed' }]),
  });

  const suite = ontologyQualitySuiteSchema.parse({
    schema: 'dog.ontology-quality/v1', id: 'delivery-ownership', cases: [{
      id: 'circulation-owner', question: 'Who is accountable for delivering the circulation Context?',
      sources: ['delivery-roster-revision-1'], checks: [
        { kind: 'concept', id: 'personA', conceptKind: 'people' },
        { kind: 'contextOwner', id: 'circulation', owner: 'personA' },
      ],
    }],
  });
  const frozen = { source: { path: 'quality.json', sha256: 'b'.repeat(64) }, suite };
  expect(evaluateOntologyQuality(owned, frozen).counts.failedCases).toBe(0);
  expect(evaluateOntologyQuality(base, frozen).cases[0]?.failures).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'contextOwner', code: 'contextOwnerMismatch' }),
  ]));

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dog-owner-diff-')));
  try {
    writeFileSync(join(root, 'before.json'), JSON.stringify(base));
    writeFileSync(join(root, 'after.json'), JSON.stringify(owned));
    const before = importOntology(root, 'before.json');
    const compiled = compileOntologyProposal(readOntologyImport(root, before.importSha),
      { ...config, baseImportSha: before.importSha }, { ...delta, unknowns: [] });
    expect(compiled.model).toEqual(owned);
    expect(compiled.candidate.delta.hierarchy?.people).toEqual(delta.hierarchy.people);
    const after = importOntology(root, 'after.json', undefined, before.importSha);
    const result = diffOntology({ root, fromImportSha: before.importSha, toImportSha: after.importSha, offset: 0, limit: 20 });
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'personA', change: 'added', after: { kind: 'people', term: 'Person A' } }),
      expect.objectContaining({ id: 'circulation', change: 'modified', changedFields: ['owner'],
        after: { kind: 'context', term: 'Circulation', parent: 'library', owner: 'personA' } }),
    ]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
