/** Offline tour of DOG's MCP tools. Only the library and the three human roles are simulated. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDogRuntime, type DogRuntime } from '../src/dsh/runtime';

const requirement = 'Check whether a loan is registered by copy ID and member ID, without changing the loan.';
const entityId = 'loan-record';
const nextVersion = 'library/2';
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

// Extend the original seven checks before the simulated author submits anything.
const lookupCase = {
  id: 'readOnlyLookup', question: requirement, sources: ['R3'],
  checks: [
    { kind: 'relationship', id: 'offersLookup', from: entityId, to: 'checkLoan', evidenceClass: 'fixture' },
    { kind: 'command', id: 'checkLoan', match: 'exact',
      input: { copyId: 'string', memberId: 'string' }, output: { registered: 'boolean' }, writes: [] },
  ],
};

function proposal(writes: string[]) {
  return {
    concepts: [{
      id: 'checkLoan', kind: 'command', context: 'library', aggregate: 'loan', term: 'Check loan registration',
      attributes: [], writes,
      input: [{ name: 'copyId', type: 'string' }, { name: 'memberId', type: 'string' }],
      output: [{ name: 'registered', type: 'boolean' }],
    }],
    relationships: [{ id: 'offersLookup', from: entityId, to: 'checkLoan', verb: 'offers', evidenceClass: 'fixture' }],
    acceptance: [{ id: 'R3', given: 'A registered loan', when: 'Check the same copy and member',
      then: 'The result is true and the loan stays unchanged.' }],
    unknowns: [],
  };
}

async function run(root: string, runtime: DogRuntime) {
  async function call(name: string, args: Record<string, unknown>) {
    const result = await runtime.client.callTool({ name, arguments: args });
    if (result.isError || !result.structuredContent) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
    return result.structuredContent as Record<string, unknown>;
  }
  async function save(path: string, bytes: Buffer | string) {
    await writeFile(join(root, path), bytes);
    return { path, sha256: sha256(bytes) };
  }
  const copy = async (path: string) => save(path, await readFile(join(import.meta.dir, '../examples/library', path)));
  const json = (path: string, value: unknown) => save(path, JSON.stringify(value, null, 2));
  const model = await copy('model.v3.json');
  const suite = await copy('quality.json');
  const rules = await copy('README.md');
  const checks = JSON.parse(await readFile(join(root, suite.path), 'utf8'));

  console.log(`DOG ${runtime.version} | Offline library demo`);
  console.log('Synthetic data and simulated author, independent reviewer and approver. No model calls.\n');
  console.log(`Request: ${requirement}\n`);
  const base = await call('dog_import_ontology', { root, modelPath: model.path, expectedSha: model.sha256 });
  const baseline = await call('dog_check_ontology_quality', { root, importSha: base.importSha, suite });
  assert.equal(baseline.outcome, 'passed');
  assert.deepEqual(baseline.counts, { cases: 3, checks: 7, failedCases: 0 });
  console.log(`1. Imported ${base.modelVersion}. All 7 original checks passed.`);

  // The proposed registration machine cites R2 in the library fixture.
  const original = { R1: { ...rules, section: 'R1' }, R2: { ...rules, section: 'R2' } };
  async function sourcesFor(version: string, sources: object) {
    const evidence = await json(`${version}-evidence.json`, { sources });
    return json(`${version}-sources.json`, { schema: 'dog.ontology-source-set/v1', evidence, code: [] });
  }
  const round = { root, changeId: 'LIBRARY-LOOKUP' };
  await call('dog_open_ontology_proposal', {
    ...round, requirements: requirement, baseImportSha: base.importSha,
    baseSourceSet: await sourcesFor('original', original),
    sourceSet: await sourcesFor('lookup', { ...original, R3: { text: requirement } }),
  });
  const qualitySuite = await json('lookup-quality.json', {
    ...checks, id: 'library-lookup', cases: [...checks.cases, lookupCase],
  });
  const frozen = await call('dog_submit_ontology_patch', {
    ...round, id: 'ADD-LOOKUP', prd: requirement, qualitySuite, acceptanceChecklist: [{ id: 'R3', quote: requirement }],
    ontologyPatch: { entityId, nextVersion, baseImportSha: base.importSha, requiredDirectActionIds: ['checkLoan'] },
  });
  assert.equal(frozen.qualitySuiteSha256, qualitySuite.sha256);
  console.log(`2. Froze the requirement and 9 checks for ${entityId}.`);

  const { subscriptionId, inputSha } = frozen;
  const submit = (file: { path: string; sha256: string }) => call('dog_submit_ontology_candidate', {
    subscriptionId, inputSha, expectedSeq: frozen.seq, author: 'demo-author', proposal: file, idempotencyKey: file.path,
  });
  const incorrect = await json('incorrect.json', proposal(['loan']));
  await assert.rejects(() => submit(incorrect), /ONTOLOGY_QUALITY_FAILED.*readOnlyLookup\/commandWriteSetMismatch/);
  console.log('3. Rejected the first candidate. checkLoan declared a write to loan (commandWriteSetMismatch).');

  const corrected = await json('corrected.json', proposal([]));
  const candidate = await submit(corrected);
  assert.equal(candidate.proposalSha256, corrected.sha256);
  assert.deepEqual(candidate.quality, { suiteId: 'library-lookup', suiteSha256: qualitySuite.sha256, checks: 9, cases: 4 });
  console.log('4. Accepted the corrected candidate. checkLoan now declares no writes.');

  const { candidateSha, candidateArtifactSha } = candidate;
  const binding = { subscriptionId, candidateSha, candidateArtifactSha };
  const review = await call('dog_record_ontology_review', {
    ...binding, expectedSeq: candidate.seq, idempotencyKey: 'review', reviewer: 'demo-reviewer',
    verdict: 'ready_for_human_review', evidence: 'Simulated review of R3. The lookup declares no writes.',
  });
  const decision = await call('dog_decide', {
    ...binding, expectedSeq: review.seq, reviewSeq: review.seq, idempotencyKey: 'approve',
    decision: 'approve', reviewer: 'demo-approver', evidence: 'Simulated approval for the temporary library.',
  });
  assert.equal(review.candidateSha, candidateSha);
  assert.equal(decision.outcome, 'passed');
  console.log(`5. Recorded simulated independent review #${review.seq} and approval #${decision.receiptSeq}.`);

  const head = await call('dog_get_ontology_proposal', round);
  assert.equal(head.workingImportSha, base.importSha);
  const apply = { subscriptionId, candidateSha, expectedSeq: decision.receiptSeq, idempotencyKey: 'apply',
    expectedHeadImportSha: head.workingImportSha, nextVersion };
  const applied = await call('dog_apply_ontology_patch', apply);
  const recovered = await call('dog_recover_ontology_apply', apply);
  assert.equal(recovered.outcome, 'applied');
  assert.equal(applied.replayed, false);
  assert.deepEqual(recovered.receipt, { ...applied, replayed: true });
  console.log(`6. Applied ${nextVersion} and recovered receipt #${applied.seq}.`);

  await call('dog_commit_ontology_proposal', round);
  const archive = join(root, 'snapshots');
  const index = JSON.parse(await readFile(join(archive, 'index.json'), 'utf8'));
  const [before, after] = index.versions;
  const [diffFile] = index.diffs;
  assert.deepEqual([before.number, after.number, after.parent, diffFile.from, diffFile.to], [0, 1, 0, 0, 1]);
  assert.equal(sha256(await readFile(join(archive, after.model))), after.modelSha256);
  assert.equal(sha256(await readFile(join(archive, diffFile.path))), diffFile.sha256);
  const diff = await call('dog_diff_ontology', { root, fromImportSha: before.importSha, toImportSha: after.importSha });
  assert.deepEqual(diff.counts, {
    concepts: { added: 1, modified: 0, removed: 0 }, relationships: { added: 1, modified: 0, removed: 0 },
    machines: { added: 0, modified: 0, removed: 0 },
  });
  const final = await call('dog_check_ontology_quality', { root, importSha: after.importSha, suite: qualitySuite });
  assert.equal(final.modelVersion, nextVersion);
  assert.equal(final.outcome, 'passed');
  assert.deepEqual(final.counts, { cases: 4, checks: 9, failedCases: 0 });
  console.log('7. Published snapshot #1 from #0. All 9 checks passed.');
  console.log('   + checkLoan(copyId, memberId) -> registered (boolean)');
  console.log('   + loan-record offers checkLoan');
  console.log('   Existing commands, events and registration rules are unchanged.');
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'dog-library-')));
try {
  const runtime = await startDogRuntime({ ledger: join(root, 'orders.sqlite'), mcp: join(root, 'mcp.sqlite') });
  try {
    await run(root, runtime);
  } finally {
    await runtime.dispose();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log('\nDone. Removed the temporary project, snapshots and databases.');
