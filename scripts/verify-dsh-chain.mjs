/**
 * Node driver for the full DOG candidate chain through the built DSH bundle.
 *
 * This exercises the same tool bridge, node:sqlite shim, ledger transactions,
 * review/decision receipts, apply, snapshot publication and replay semantics
 * used by the DSH Host. The fixture mirrors tests/ontology-hierarchy-patch.test.ts.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const { apply } = await import(pathToFileURL(join(repository, 'plugins/dog-dsh/index.js')).href);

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
];
const flat = {
  sdk: 'dog.tier0/v3', version: 'fixture/0', machines: [], concepts: [
    { id: rootContext, kind: 'context', term: 'Platform' },
    { id: memberContext, kind: 'context', term: 'Directory', attributes: { definition: 'Directory capabilities' } },
    ...members,
  ],
  relationships: [{ id: 'offersRead', from: 'registry', to: 'read', verb: 'offers' }],
};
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
const requirements = 'Put directory capabilities under the platform and assign registry members to core.';

const tools = new Map();
const cleanups = [];
const ctx = {
  tools: {
    register(definition) {
      assert.equal(tools.has(definition.name), false, `duplicate tool ${definition.name}`);
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
  },
  skills: { registerProvider: () => () => {} },
  effect(execute) {
    cleanups.push(execute());
    return () => {};
  },
  logger: { warn: message => console.warn(message) },
};

const sha256 = text => createHash('sha256').update(text).digest('hex');
const signal = () => new AbortController().signal;
const call = async (name, args) => {
  const tool = tools.get(name);
  assert.ok(tool, `missing tool ${name}`);
  return await tool.execute(args, { signal: signal() });
};

const directory = await mkdtemp(join(tmpdir(), 'dog-dsh-chain-'));
try {
  await apply(ctx, {
    orderDb: join(directory, 'orders.sqlite'),
    mcpDb: join(directory, 'mcp.sqlite'),
  });
  assert.equal(tools.size, 26, 'expected 26 DOG tools');

  const baseText = JSON.stringify(flat);
  await writeFile(join(directory, 'base.json'), baseText);
  const imported = await call('dog_import_ontology', {
    root: directory, modelPath: 'base.json', expectedSha: sha256(baseText),
  });
  assert.match(imported.importSha, /^[a-f0-9]{64}$/u);

  const change = { root: directory, changeId: 'DSH-CHAIN' };
  await call('dog_open_ontology_proposal', {
    ...change, requirements, baseImportSha: imported.importSha,
  });
  const patch = await call('dog_submit_ontology_patch', {
    ...change, id: 'DSH-CHAIN-DIRECTORY', prd: requirements,
    ontologyPatch: { ...config, baseImportSha: imported.importSha },
  });
  assert.match(patch.inputSha, /^[a-f0-9]{64}$/u);

  const candidateText = JSON.stringify({ ...edits, unknowns: [] });
  await writeFile(join(directory, 'hierarchy.json'), candidateText);
  const proposal = { path: 'hierarchy.json', sha256: sha256(candidateText) };
  const submit = {
    subscriptionId: patch.subscriptionId, expectedSeq: patch.seq, inputSha: patch.inputSha,
    author: 'author', idempotencyKey: 'candidate', proposal,
  };
  await assert.rejects(
    () => call('dog_submit_ontology_candidate', { ...submit, proposal: { ...proposal, sha256: '0'.repeat(64) } }),
    /digest|sha|mismatch/iu,
  );
  const candidate = await call('dog_submit_ontology_candidate', submit);
  assert.equal(candidate.proposalSha256, proposal.sha256);

  const binding = {
    subscriptionId: patch.subscriptionId, candidateSha: candidate.candidateSha,
    candidateArtifactSha: candidate.candidateArtifactSha,
  };
  const review = {
    ...binding, expectedSeq: candidate.seq, idempotencyKey: 'review', reviewer: 'independent',
    verdict: 'ready_for_human_review',
    evidence: 'Approved candidate places core under directory and moves all registry members.',
  };
  await assert.rejects(() => call('dog_record_ontology_review', { ...review, reviewer: submit.author }), /author|reviewer/iu);
  const reviewed = await call('dog_record_ontology_review', review);
  const decision = await call('dog_decide', {
    ...binding, expectedSeq: reviewed.seq, reviewSeq: reviewed.seq, idempotencyKey: 'approve',
    reviewer: 'publisher', decision: 'approve', evidence: 'The independent fixture review passed.',
  });
  await assert.rejects(() => call('dog_commit_ontology_proposal', change));

  const applyInput = {
    subscriptionId: patch.subscriptionId, expectedSeq: decision.receiptSeq, idempotencyKey: 'apply',
    candidateSha: candidate.candidateSha, expectedHeadImportSha: imported.importSha, nextVersion: config.nextVersion,
  };
  const applied = await call('dog_apply_ontology_patch', applyInput);
  const recovered = await call('dog_recover_ontology_apply', applyInput);
  assert.equal(recovered.outcome, 'applied');
  assert.equal(recovered.receipt.seq, applied.seq);

  const committed = await call('dog_commit_ontology_proposal', change);
  assert.equal(committed.architectureSnapshot.number, 1);
  assert.equal(committed.architectureSnapshot.parent, 0);
  assert.equal(committed.change.state, 'committed');
  assert.equal(committed.head.importSha, applied.snapshot.importSha);
  const diff = await call('dog_diff_ontology', {
    root: directory, fromImportSha: imported.importSha, toImportSha: applied.snapshot.importSha,
  });
  assert.deepEqual(diff.counts.concepts, { added: 1, modified: members.length + 2, removed: 0 });

  const published = JSON.parse(await readFile(join(directory, 'snapshots/1/model.json'), 'utf8'));
  assert.equal(published.version, config.nextVersion);
  assert.equal(published.concepts.find(concept => concept.id === 'core')?.parent, memberContext);
  assert.equal(published.concepts.find(concept => concept.id === memberContext)?.parent, rootContext);

  const replay = await call('dog_commit_ontology_proposal', change);
  assert.deepEqual(replay, committed);
  console.log(`DSH chain OK: candidate ${candidate.candidateSha.slice(0, 12)} applied, snapshot 1 committed`);
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(directory, { recursive: true, force: true });
}
