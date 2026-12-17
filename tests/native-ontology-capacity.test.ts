import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createHarnessMcp } from '../src/harness-mcp';

// Independent public-API contract tests: no compiler, ledger, or artifact helpers.
const INPUT_LIMIT = 2 * 1024 * 1024;
const MODEL_LIMIT = 16 * 1024 * 1024;
const DERIVED_LIMIT = 16 * 1024 * 1024;
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
type Json = Record<string, any>;

function baseline(padding = '') {
  return {
    sdk: 'dog.tier0/v3', version: 'capacity/1', machines: [], relationships: [],
    concepts: [
      { id: 'library', kind: 'context', term: 'Library' },
      { id: 'bookCatalog', kind: 'entity', term: 'Book catalog', context: 'library' },
      { id: 'unchangedNotes', kind: 'valueObject', term: 'Unchanged source note', context: 'library',
        attributes: { definition: padding } },
    ],
  };
}
const proposal = {
  concepts: [{ id: 'bookCatalog', kind: 'entity', term: 'Revised book catalog', context: 'library', attributes: [] }],
  relationships: [], unknowns: [],
  acceptance: [{ id: 'R1', given: 'A fixed catalog snapshot', when: 'Review its registered name',
    then: 'The revised name is present and the source note is unchanged' }],
};
const architecture = { method: 'dog.architecture/v1', modules: [{
  name: 'Catalog ontology', phase: '111', driver: 'code', reason: 'Fixed single-entity scope',
  judge: 'Validate the frozen ontology delta', writeBoundary: 'Candidate artifact',
}] };

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dog-native-capacity-')));
  const client = new Client({ name: 'independent-capacity-test', version: '1' });
  const previous = [process.env.DDD_ORDER_DB, process.env.DOG_MCP_DB];
  process.env.DDD_ORDER_DB = join(root, 'orders.sqlite');
  process.env.DOG_MCP_DB = join(root, 'inbox.sqlite');
  // Public server setup copied from the existing MCP contract test fixture.
  const server = createHarnessMcp();
  const [connection, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.connect(connection);
  const call = (name: string, args: Json = {}) => client.callTool({ name, arguments: args });
  const tool = async (name: string, args: Json = {}): Promise<Json> => {
    const result = await call(name, args);
    if (result.isError || !result.structuredContent) {
      throw new Error(`${name}: ${JSON.stringify(result.content)}`);
    }
    return result.structuredContent;
  };
  const file = async (path: string, value: unknown) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    await writeFile(join(root, path), text);
    return { path, sha256: sha256(text) };
  };
  return { root, client, call, tool, file, async close() {
    await client.close();
    await server.close();
    for (const [i, key] of ['DDD_ORDER_DB', 'DOG_MCP_DB'].entries()) {
      if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
    }
    await rm(root, { recursive: true, force: true });
  } };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function freeze(f: Fixture, model = baseline()) {
  const source = await f.file('model.json', model);
  const imported = await f.tool('dog_import_ontology', { root: f.root, modelPath: source.path, expectedSha: source.sha256 });
  const round = { root: f.root, changeId: 'CAPACITY-CHANGE' };
  const prd = 'Rename the catalog and preserve the unchanged source note.';
  await f.tool('dog_open_ontology_proposal', { ...round, requirements: prd, baseImportSha: imported.importSha });
  const frozen = await f.tool('dog_submit_ontology_patch', {
    ...round, id: 'CAPACITY-NATIVE', prd, architecture, acceptanceChecklist: [{ id: 'R1', quote: prd }],
    ontologyPatch: { baseImportSha: imported.importSha, entityId: 'bookCatalog', nextVersion: 'capacity/2' },
  });
  return { imported, round, frozen };
}
function submission(frozen: Json, proposalRef: Json) {
  return { subscriptionId: frozen.subscriptionId, expectedSeq: frozen.seq, inputSha: frozen.inputSha,
    idempotencyKey: 'capacity-candidate', author: 'capacity-author', proposal: proposalRef };
}

async function artifactWithDigest(directory: string, digest: string, diagnostics: Json[]): Promise<{ path: string; bytes: Buffer } | undefined> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      const result = await artifactWithDigest(path, digest, diagnostics);
      if (result) return result;
    } else if (entry.isFile()) {
      const bytes = await readFile(path);
      const actualSha256 = sha256(bytes);
      diagnostics.push({ path, bytes: bytes.byteLength, sha256: actualSha256 });
      if (actualSha256 === digest) return { path, bytes };
    }
  }
}

async function assertError(f: Fixture, name: string, args: Json, message?: RegExp) {
  const result = await f.call(name, args);
  expect(result.isError).toBe(true);
  if (message) expect(JSON.stringify(result.content)).toMatch(message);
}

test('native capacity: escaped derived candidate above 2 MiB survives review, notification, approval, apply replay and publication', async () => {
  const f = await fixture();
  try {
    // One unchanged attribute amplifies contract-source JSON escaping; the actual entity delta stays tiny.
    const padding = '"\\'.repeat(300_000);
    const model = baseline(padding);
    expect(Buffer.byteLength(JSON.stringify(model))).toBeLessThan(INPUT_LIMIT);
    const { imported, round, frozen } = await freeze(f, model);
    const proposalRef = await f.file('proposal.json', proposal);
    expect(Buffer.byteLength(JSON.stringify(proposal))).toBeLessThan(4096);
    const request = submission(frozen, proposalRef);
    await assertError(f, 'dog_submit_ontology_candidate', {
      ...request, proposal: { ...proposalRef, sha256: '0'.repeat(64) },
    }, /SHA|DIGEST|digest|sha|mismatch/i);
    const candidate = await f.tool('dog_submit_ontology_candidate', request);
    expect(candidate.proposalSha256).toBe(proposalRef.sha256);
    for (const field of ['candidateSha', 'candidateArtifactSha']) {
      expect(typeof candidate[field]).toBe('string');
      expect(candidate[field]).toMatch(/^[0-9a-f]{64}$/);
    }

    const artifactDiagnostics: Json[] = [];
    const artifact = await artifactWithDigest(join(f.root, '.ddd_codegen'), candidate.candidateArtifactSha, artifactDiagnostics);
    if (!artifact) throw new Error('The public candidate raw-byte digest did not identify a project artifact: ' +
      JSON.stringify({ expected: candidate.candidateArtifactSha, artifacts: artifactDiagnostics }));
    expect(artifact.bytes.byteLength).toBeGreaterThan(INPUT_LIMIT);
    expect(artifact.bytes.byteLength).toBeLessThanOrEqual(DERIVED_LIMIT);
    expect(sha256(artifact.bytes)).toBe(candidate.candidateArtifactSha);
    const sourceView = await f.tool('dog_open_imported_ontology', { root: f.root, importSha: imported.importSha, view: 'model' });
    expect(sourceView.model).toEqual(model);
    expect(sha256(sourceView.contractSource)).toBe(imported.contractSha);

    const current = await f.tool('dog_review', { subscriptionId: frozen.subscriptionId });
    expect(current).toMatchObject({ candidate: { candidateSha: candidate.candidateSha,
      proposalSha256: proposalRef.sha256 } });
    expect(await f.tool('dog_submit_ontology_candidate', request)).toMatchObject({
      candidateSha: candidate.candidateSha, seq: candidate.seq, replayed: true,
    });
    const { project, job, revision, subscriptionId } = frozen;
    expect(await f.tool('dog_query', { project, job, revision, view: 'events', filter: { kind: 'candidate_ready' } }))
      .toMatchObject({ items: [{ kind: 'candidate_ready' }] });
    const resource = (await f.client.readResource({ uri: frozen.notificationUri })).contents[0];
    if (!resource || !('text' in resource)) throw new Error('Missing candidate notification');
    const { notification } = JSON.parse(resource.text);
    expect(notification).toMatchObject({ subscriptionId, kind: 'candidate_ready' });
    expect(await f.tool('dog_review', { subscriptionId, notificationId: notification.notificationId })).toMatchObject({
      candidateSha: candidate.candidateSha, proposalSha256: proposalRef.sha256, readOnly: true,
    });
    await f.tool('dog_ack', { subscriptionId, notificationId: notification.notificationId });

    // Equal parsed JSON with different raw bytes still violates the immutable artifact digest.
    await writeFile(artifact.path, Buffer.concat([artifact.bytes, Buffer.from('\n')]));
    try { await assertError(f, 'dog_review', { subscriptionId, notificationId: notification.notificationId }); }
    finally { await writeFile(artifact.path, artifact.bytes); }
    expect(await f.tool('dog_review', { subscriptionId, notificationId: notification.notificationId }))
      .toMatchObject({ candidateSha: candidate.candidateSha, readOnly: true });

    const binding = { subscriptionId, candidateSha: candidate.candidateSha, candidateArtifactSha: candidate.candidateArtifactSha };
    const reviewRequest = { ...binding, expectedSeq: candidate.seq, idempotencyKey: 'capacity-review',
      reviewer: 'independent-capacity-reviewer', verdict: 'ready_for_human_review',
      evidence: 'Synthetic independent review: one renamed entity and identical unchanged note.' };
    await assertError(f, 'dog_record_ontology_review', { ...reviewRequest, candidateArtifactSha: '0'.repeat(64) });
    const review = await f.tool('dog_record_ontology_review', reviewRequest);
    const decisionRequest = { ...binding, expectedSeq: review.seq, reviewSeq: review.seq, idempotencyKey: 'capacity-approve',
      decision: 'approve', reviewer: 'capacity-release-owner', evidence: 'Fixture release authorization.' };
    await assertError(f, 'dog_decide', { ...decisionRequest, reviewSeq: candidate.seq });
    const decision = await f.tool('dog_decide', decisionRequest);
    expect(decision.outcome).toBe('passed');
    const applyRequest = { subscriptionId, candidateSha: candidate.candidateSha, expectedSeq: decision.receiptSeq,
      idempotencyKey: 'capacity-apply', expectedHeadImportSha: imported.importSha, nextVersion: 'capacity/2' };
    await assertError(f, 'dog_apply_ontology_patch', { ...applyRequest, expectedHeadImportSha: '0'.repeat(64) });
    const applied = await f.tool('dog_apply_ontology_patch', applyRequest);
    expect(applied).toMatchObject({ snapshot: { baseImportSha: imported.importSha, modelVersion: 'capacity/2' } });
    expect(await f.tool('dog_apply_ontology_patch', applyRequest)).toMatchObject({ seq: applied.seq, replayed: true });
    expect(await f.tool('dog_recover_ontology_apply', applyRequest)).toMatchObject({ outcome: 'applied', receipt: { seq: applied.seq } });
    const merged = await f.tool('dog_open_imported_ontology', { root: f.root, importSha: applied.snapshot.importSha, view: 'model' });
    expect(merged.model.concepts).toContainEqual(model.concepts[2]);
    expect(merged.model.concepts.find((item: Json) => item.id === 'bookCatalog')).toMatchObject({ term: 'Revised book catalog' });
    const committed = await f.tool('dog_commit_ontology_proposal', round);
    expect(committed).toMatchObject({ architectureSnapshot: { number: 1, parent: 0 },
      head: { version: 1, importSha: applied.snapshot.importSha }, change: { state: 'committed' } });
    const indexBytes = await readFile(join(f.root, 'snapshots/index.json'));
    const index = JSON.parse(indexBytes.toString());
    expect(index.versions).toHaveLength(2);
    for (const entry of index.versions) {
      const bytes = await readFile(join(f.root, 'snapshots', entry.model));
      expect(sha256(bytes)).toBe(entry.modelSha256);
      const publishedModel = JSON.parse(bytes.toString());
      expect(publishedModel.concepts).toContainEqual(model.concepts[2]);
    }
    expect(await f.tool('dog_commit_ontology_proposal', round)).toEqual(committed);
    expect(await readFile(join(f.root, 'snapshots/index.json'))).toEqual(indexBytes);
    expect(await f.tool('dog_review', { subscriptionId })).toMatchObject({
      candidate: { candidateSha: candidate.candidateSha }, application: { seq: applied.seq },
    });
  } finally { await f.close(); }
}, 30_000);

test('native capacity: raw model limit is 16 MiB, proposal remains 2 MiB and raw SHA-256 is mandatory', async () => {
  const f = await fixture();
  try {
    const modelText = JSON.stringify(baseline());
    await f.file('bad-model-digest.json', modelText);
    await assertError(f, 'dog_import_ontology', { root: f.root, modelPath: 'bad-model-digest.json', expectedSha: '0'.repeat(64) });
    const oversizedModel = modelText + ' '.repeat(MODEL_LIMIT + 1 - Buffer.byteLength(modelText));
    const modelRef = await f.file('oversized-model.json', oversizedModel);
    expect(Buffer.byteLength(oversizedModel)).toBe(MODEL_LIMIT + 1);
    await assertError(f, 'dog_import_ontology', { root: f.root, modelPath: modelRef.path, expectedSha: modelRef.sha256 }, /size|large|limit|maximum|exceeds|MiB|fit.*bytes/i);
    const { frozen } = await freeze(f);
    const proposalText = JSON.stringify(proposal);
    const oversizedProposal = proposalText + ' '.repeat(INPUT_LIMIT + 1 - Buffer.byteLength(proposalText));
    const oversizedRef = await f.file('oversized-proposal.json', oversizedProposal);
    expect(Buffer.byteLength(oversizedProposal)).toBe(INPUT_LIMIT + 1);
    await assertError(f, 'dog_submit_ontology_candidate', submission(frozen, oversizedRef), /size|large|limit|maximum|exceeds|MiB|fit.*bytes/i);
    const validRef = await f.file('proposal.json', proposalText);
    await assertError(f, 'dog_submit_ontology_candidate', submission(frozen, { ...validRef, sha256: '0'.repeat(64) }));
    const valid = await f.tool('dog_submit_ontology_candidate', submission(frozen, validRef));
    expect(valid.proposalSha256).toBe(sha256(proposalText));
    expect(await f.tool('dog_status', { subscriptionId: frozen.subscriptionId }))
      .toMatchObject({ job: { status: 'candidate_ready' } });
  } finally { await f.close(); }
}, 15_000);
