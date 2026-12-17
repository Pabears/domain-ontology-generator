import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarnessMcp } from '../src/harness-mcp';
import { mergeOntologyPatch } from '../src/ontology-merge';
import { buildOntologyPatch, validateOntologyPatchScope } from '../src/ontology-patch';
import { type DomainModel } from '../src/tier0/v3';
import { digest } from '../src/work-orders';

const rootContext = 'platform';
const memberContext = 'directory';
const members = [
  { id: 'registry', kind: 'entity', context: memberContext, term: 'Registry' },
  { id: 'ops', kind: 'aggregate', context: memberContext, term: 'Operations', root: 'registry' },
  { id: 'read', kind: 'command', context: memberContext, term: 'Read', aggregate: 'ops', input: {}, output: {}, writes: ['ops'] },
  { id: 'opened', kind: 'event', context: memberContext, term: 'Opened', aggregate: 'ops', payload: {} },
  { id: 'match', kind: 'function', context: memberContext, term: 'Match', input: {}, output: {}, source: 'fixture.ts' },
  { id: 'valid', kind: 'invariant', context: memberContext, term: 'Valid', aggregate: 'ops', judge: 'match' },
  { id: 'address', kind: 'valueObject', context: memberContext, term: 'Address' },
] as const;
const flat = {
  sdk: 'dog.tier0/v3', version: 'fixture/0', machines: [], concepts: [
    { id: rootContext, kind: 'context', term: 'Platform' },
    { id: memberContext, kind: 'context', term: 'Directory', attributes: { definition: 'Directory capabilities' } },
    ...members,
  ],
  relationships: [{ id: 'offersRead', from: 'registry', to: 'read', verb: 'offers' }],
} as const satisfies DomainModel;
const baseConfig = { entityId: 'core', baseImportSha: 'a'.repeat(64), nextVersion: 'fixture/1' };
const config = {
  ...baseConfig,
  contextHierarchy: { contextIds: [rootContext, memberContext, 'core'], assignmentIds: members.map(item => item.id) },
};
const edits = {
  concepts: [],
  relationships: [],
  hierarchy: {
    contexts: [
      { id: rootContext, parent: null },
      { id: memberContext, parent: rootContext },
      { id: 'core', parent: memberContext, term: 'Core', attributes: [{ key: 'definition', value: 'Directory core' }] },
    ],
    assignments: members.map(item => ({ id: item.id, context: 'core' })),
  },
};

test('hierarchy patch adds contexts, attaches a legacy root and changes only the frozen member assignments', () => {
  validateOntologyPatchScope(flat, config);
  const result = buildOntologyPatch(flat, config, edits);
  expect(result.diff).toEqual({
    concepts: {
      added: ['core'],
      changed: [rootContext, memberContext, ...members.map(item => item.id)].sort(),
      removed: [],
    },
    relationships: { added: [], changed: [], removed: [] },
    machines: { added: [], changed: [], removed: [] },
  });
  expect(result.model).toEqual({
    ...flat,
    version: config.nextVersion,
    concepts: [
      { ...flat.concepts[0], parent: null },
      { ...flat.concepts[1], parent: rootContext },
      ...members.map(item => ({ ...item, context: 'core' })),
      { id: 'core', kind: 'context', term: 'Core', parent: memberContext, attributes: { definition: 'Directory core' } },
    ],
  });
  expect(() => buildOntologyPatch(flat, { ...config, allowedExistingConceptIds: [] }, edits)).toThrow('entity-specific');
  expect(() => buildOntologyPatch(flat, { ...baseConfig, entityId: 'registry' }, edits)).toThrow('frozen context hierarchy scope');
  expect(() => validateOntologyPatchScope(flat, {
    ...config, contextHierarchy: { ...config.contextHierarchy, contextIds: [rootContext, 'core', 'offersRead'] },
  })).toThrow('Hierarchy context ID collision');
  expect(() => buildOntologyPatch(flat, config, {
    ...edits, relationships: [{ id: 'offersRead', from: 'registry', to: 'read', verb: 'alters', evidenceClass: null }],
  })).toThrow('empty concept, relationship and machine upserts');
  expect(() => buildOntologyPatch(flat, config, {
    ...edits, hierarchy: { ...edits.hierarchy, assignments: edits.hierarchy.assignments.slice(1) },
  })).toThrow('Hierarchy assignments must match the frozen IDs exactly');
  expect(() => buildOntologyPatch(flat, config, {
    ...edits, hierarchy: {
      ...edits.hierarchy, contexts: [{ id: rootContext, parent: null, term: 'Altered' }, ...edits.hierarchy.contexts.slice(1)],
    },
  })).toThrow('permits only a parent edit');
  expect(() => buildOntologyPatch(flat, config, {
    ...edits, hierarchy: {
      ...edits.hierarchy, contexts: [{ id: rootContext, parent: 'core' }, ...edits.hierarchy.contexts.slice(1)],
    },
  })).toThrow('Context parent cycle');
  expect(() => buildOntologyPatch(flat, {
    ...config, contextHierarchy: { ...config.contextHierarchy, assignmentIds: ['registry'] },
  }, {
    ...edits, hierarchy: { ...edits.hierarchy, assignments: [{ id: 'registry', context: 'core' }] },
  })).toThrow('Invalid root reference');
});

test('hierarchy rebase binds written IDs and both sets of parent paths, then validates the merged model', () => {
  const pendingVersion = 'fixture/pending';
  const currentVersion = 'fixture/current';
  const baseline = buildOntologyPatch(flat, config, edits).model;
  const move = {
    ...baseConfig, nextVersion: pendingVersion,
    contextHierarchy: { contextIds: ['core'], assignmentIds: [] },
  };
  const delta = { concepts: [], relationships: [], hierarchy: { contexts: [{ id: 'core', parent: rootContext }], assignments: [] } };
  const parentDelta = {
    concepts: [], relationships: [], hierarchy: { contexts: [{ id: memberContext, parent: null }], assignments: [] },
  };
  const concurrentMove = buildOntologyPatch(baseline, {
    ...move, entityId: memberContext, nextVersion: currentVersion,
    contextHierarchy: { contextIds: [memberContext], assignmentIds: [] },
  }, parentDelta).model;
  expect(mergeOntologyPatch(baseline, move, delta, concurrentMove, pendingVersion)).toEqual({
    ok: false, conflicts: [{ kind: 'concept', id: memberContext, reason: 'dependency_changed' }],
  });
  const concurrentReparent = buildOntologyPatch(baseline, { ...move, nextVersion: currentVersion }, {
    ...delta, hierarchy: { ...delta.hierarchy, contexts: [{ id: 'core', parent: null }] },
  }).model;
  expect(mergeOntologyPatch(baseline, move, delta, concurrentReparent, pendingVersion)).toEqual({
    ok: false, conflicts: [{ kind: 'concept', id: 'core', reason: 'concurrent_change' }],
  });
  const concurrentAddition = {
    ...baseline, version: currentVersion,
    concepts: [...baseline.concepts, { id: 'spare', kind: 'context', parent: null, term: 'Spare' } as const],
  };
  const rebased = mergeOntologyPatch(baseline, move, delta, concurrentAddition, pendingVersion);
  expect(rebased).toMatchObject({
    ok: true, model: { concepts: expect.arrayContaining([
      { id: 'core', kind: 'context', term: 'Core', parent: rootContext, attributes: { definition: 'Directory core' } },
      { id: 'spare', kind: 'context', term: 'Spare', parent: null },
    ]) },
  });
  const newContext = {
    ...move, entityId: 'branch', contextHierarchy: { contextIds: ['branch'], assignmentIds: [] },
  };
  const newConcept = {
    ...delta, hierarchy: { ...delta.hierarchy, contexts: [{ id: 'branch', parent: rootContext, term: 'Branch' }] },
  };
  expect(mergeOntologyPatch(baseline, newContext, newConcept, {
    ...baseline, version: currentVersion, relationships: [{ id: 'branch', from: 'registry', to: 'read', verb: 'offers' }],
  }, pendingVersion)).toEqual({ ok: false, conflicts: [{ kind: 'concept', id: 'branch', reason: 'id_collision' }] });

  const memberships = {
    ...move, contextHierarchy: { contextIds: [], assignmentIds: members.map(item => item.id) },
  };
  const regroup = {
    ...delta, hierarchy: { contexts: [], assignments: members.map(item => ({ id: item.id, context: memberContext })) },
  };
  expect(mergeOntologyPatch(baseline, memberships, regroup, {
    ...baseline, version: currentVersion,
    concepts: [...baseline.concepts, { id: 'otherOps', kind: 'aggregate', context: 'core', root: 'registry', term: 'Other ops' }],
  }, pendingVersion)).toEqual({ ok: false, conflicts: [
    { kind: 'model', id: 'core', reason: 'not_applicable', detail: 'Invalid root reference' },
  ] });
});

test('DOG MCP freezes, reviews, applies and commits the exact hierarchy candidate', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dog-hierarchy-patch-')));
  const originalOrderDb = process.env.DDD_ORDER_DB;
  const originalMcpDb = process.env.DOG_MCP_DB;
  process.env.DDD_ORDER_DB = join(root, 'orders.sqlite');
  process.env.DOG_MCP_DB = join(root, 'mcp.sqlite');
  const server = createHarnessMcp();
  const client = new Client({ name: 'hierarchy-test', version: '1' });
  try {
    const [connection, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(transport);
    await client.connect(connection);
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const tool = async (name: string, args: Record<string, unknown>) => {
      const result = await call(name, args);
      if (result.isError || !result.structuredContent) throw new Error(`${name}: ${JSON.stringify(result.content)}`);
      return result.structuredContent as Record<string, unknown>;
    };

    const modelPath = 'base.json';
    writeFileSync(join(root, modelPath), JSON.stringify(flat));
    const { importSha: baseImportSha } = await tool('dog_import_ontology', { root, modelPath });
    const change = { root, changeId: 'HIERARCHY' };
    const requirements = 'Put directory capabilities under the platform and assign registry members to core.';
    await tool('dog_open_ontology_proposal', { ...change, requirements, baseImportSha });
    const { subscriptionId, seq, inputSha } = await tool('dog_submit_ontology_patch', {
      ...change, id: 'DIRECTORY-HIERARCHY', prd: requirements, ontologyPatch: { ...config, baseImportSha },
    });
    const candidatePath = 'hierarchy.json';
    const candidateText = JSON.stringify({ ...edits, unknowns: [] });
    writeFileSync(join(root, candidatePath), candidateText);
    const proposal = { path: candidatePath, sha256: digest(candidateText) };
    const submit = { subscriptionId, expectedSeq: seq, inputSha, author: 'author', idempotencyKey: 'candidate', proposal };
    expect(await call('dog_submit_ontology_candidate', { ...submit, proposal: { ...proposal, sha256: '0'.repeat(64) } }))
      .toMatchObject({ isError: true });
    const candidate = await tool('dog_submit_ontology_candidate', submit);
    expect(candidate).toMatchObject({ proposalSha256: proposal.sha256 });
    expect(await tool('dog_review', { subscriptionId })).toMatchObject({ candidate: { unknownCount: 0 } });

    const { candidateSha, candidateArtifactSha } = candidate;
    const binding = { subscriptionId, candidateSha, candidateArtifactSha };
    const review = {
      ...binding, expectedSeq: candidate.seq, idempotencyKey: 'review', reviewer: 'independent',
      verdict: 'ready_for_human_review', evidence: 'Approved candidate places core under directory and moves all registry members.',
    };
    expect(await call('dog_record_ontology_review', { ...review, reviewer: submit.author })).toMatchObject({ isError: true });
    const reviewed = await tool('dog_record_ontology_review', review);
    const decision = await tool('dog_decide', {
      ...binding, expectedSeq: reviewed.seq, reviewSeq: reviewed.seq, idempotencyKey: 'approve',
      reviewer: 'publisher', decision: 'approve', evidence: 'The independent fixture review passed.',
    });
    expect(await call('dog_commit_ontology_proposal', change)).toMatchObject({ isError: true });
    const apply = {
      subscriptionId, expectedSeq: decision.receiptSeq, idempotencyKey: 'apply', candidateSha,
      expectedHeadImportSha: baseImportSha, nextVersion: config.nextVersion,
    };
    const applied = await tool('dog_apply_ontology_patch', apply);
    const snapshot = applied.snapshot as { importSha: string };
    expect(await tool('dog_recover_ontology_apply', apply)).toMatchObject({ outcome: 'applied', receipt: { seq: applied.seq } });
    const committed = await tool('dog_commit_ontology_proposal', change);
    expect(committed).toMatchObject({
      architectureSnapshot: { number: 1, parent: 0 }, head: { importSha: snapshot.importSha }, change: { state: 'committed' },
    });
    expect(await tool('dog_diff_ontology', { root, fromImportSha: baseImportSha, toImportSha: snapshot.importSha }))
      .toMatchObject({
        counts: { concepts: { added: 1, modified: members.length + 2, removed: 0 } },
        items: expect.arrayContaining([
          expect.objectContaining({ id: 'core', after: { kind: 'context', term: 'Core', parent: memberContext } }),
          expect.objectContaining({ id: memberContext, changedFields: ['parent'],
            after: { kind: 'context', term: 'Directory', parent: rootContext } }),
        ]),
      });
    expect(JSON.parse(readFileSync(join(root, 'snapshots/0/model.json'), 'utf8'))).toEqual(flat);
    expect(JSON.parse(readFileSync(join(root, 'snapshots/1/model.json'), 'utf8')))
      .toEqual(buildOntologyPatch(flat, config, edits).model);
    expect(await tool('dog_commit_ontology_proposal', change)).toEqual(committed);
  } finally {
    await client.close();
    await server.close();
    if (originalOrderDb === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = originalOrderDb;
    if (originalMcpDb === undefined) delete process.env.DOG_MCP_DB;
    else process.env.DOG_MCP_DB = originalMcpDb;
    rmSync(root, { recursive: true, force: true });
  }
});
