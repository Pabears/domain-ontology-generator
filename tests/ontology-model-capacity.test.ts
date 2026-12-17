import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createHarnessMcp } from '../src/harness-mcp';

// Independent public MCP tests. No import/compiler/publication/ledger internals.
const OLD_MODEL_BYTES = 2 * 1024 * 1024;
const MODEL_BYTES = 16 * 1024 * 1024;
const PROPOSAL_BYTES = 2 * 1024 * 1024;
const hash = (x: string | Buffer) => createHash('sha256').update(x).digest('hex');
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
type Json = Record<string, any>;
const architecture = { method: 'dog.architecture/v1', modules: [{
  name: 'Capacity fixture', phase: '111', driver: 'code', reason: 'Bounded model documents',
  judge: 'Actual MCP import, frozen approval and archive round trip', writeBoundary: 'Synthetic project',
}] };
const prd = 'Rename the catalog while preserving the unchanged source note.';

function model(padding = '') {
  return { sdk: 'dog.tier0/v3', version: 'model-capacity/1', machines: [], relationships: [], concepts: [
    { id: 'library', kind: 'context', term: 'Library' },
    { id: 'catalog', kind: 'entity', term: 'Catalog', context: 'library' },
    { id: 'note', kind: 'valueObject', term: 'Unchanged source note', context: 'library',
      attributes: { definition: padding } },
  ] };
}
function delta(extra = '', term = 'Revised catalog') {
  return { concepts: [{ id: 'catalog', kind: 'entity', term, context: 'library',
    attributes: [{ key: 'definition', value: extra }] }], relationships: [], unknowns: [],
  acceptance: [{ id: 'R1', given: 'The frozen catalog', when: 'Its candidate is reviewed', then: prd }] };
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dog-model-capacity-')));
  const previous = [process.env.DDD_ORDER_DB, process.env.DOG_MCP_DB];
  process.env.DDD_ORDER_DB = join(root, 'orders.sqlite');
  process.env.DOG_MCP_DB = join(root, 'inbox.sqlite');
  const server = createHarnessMcp();
  const client = new Client({ name: 'independent-model-capacity', version: '1' });
  const [connection, transport] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    try { await client.close(); } finally {
      try { await server.close(); } finally {
        for (const [i, key] of ['DDD_ORDER_DB', 'DOG_MCP_DB'].entries()) {
          if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
        }
        await rm(root, { recursive: true, force: true });
      }
    }
  };
  try {
    await server.connect(transport);
    await client.connect(connection);
    // Resolve the real public schemas rather than inventing API setters or signatures.
    const listed = await client.listTools();
    for (const name of ['dog_import_ontology', 'dog_submit_ontology_candidate', 'dog_record_ontology_review',
      'dog_apply_ontology_patch', 'dog_recover_ontology_apply', 'dog_commit_ontology_proposal']) {
      expect(listed.tools.find(t => t.name === name)?.inputSchema.type).toBe('object');
    }
  } catch (error) { await close(); throw error; }
  const call = (name: string, args: Json) => client.callTool({ name, arguments: args });
  const tool = async (name: string, args: Json): Promise<Json> => {
    const result = await call(name, args);
    if (result.isError || !result.structuredContent) throw new Error(`${name}: ${JSON.stringify(result.content)}`);
    return result.structuredContent;
  };
  const file = async (path: string, value: unknown) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    await writeFile(join(root, path), text);
    return { path, sha256: hash(text) };
  };
  return { root, client, call, tool, file, close };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function rejected(f: Fixture, name: string, args: Json, reason?: RegExp) {
  const response = await f.call(name, args);
  expect(response.isError).toBe(true);
  if (reason) expect(JSON.stringify(response.content)).toMatch(reason);
}
async function imported(f: Fixture, value: unknown, path = 'model.json') {
  const ref = await f.file(path, value);
  return f.tool('dog_import_ontology', { root: f.root, modelPath: ref.path, expectedSha: ref.sha256 });
}
async function freeze(f: Fixture, base: Json, n = 1) {
  const round = { root: f.root, changeId: `MODEL-CAPACITY-${n}` };
  await f.tool('dog_open_ontology_proposal', { ...round, requirements: prd, baseImportSha: base.importSha });
  const version = `model-capacity/${n + 1}`;
  const frozen = await f.tool('dog_submit_ontology_patch', { ...round, id: `MODEL-CAPACITY-JOB-${n}`,
    prd, architecture, acceptanceChecklist: [{ id: 'R1', quote: prd }],
    ontologyPatch: { baseImportSha: base.importSha, entityId: 'catalog', nextVersion: version } });
  return { round, frozen, version };
}
function request(frozen: Json, ref: Json) {
  return { subscriptionId: frozen.subscriptionId, expectedSeq: frozen.seq, inputSha: frozen.inputSha,
    idempotencyKey: 'file-candidate', author: 'model-capacity-author', proposal: ref };
}

async function publish(f: Fixture, base: Json, change: ReturnType<typeof delta>, n: number) {
  const { round, frozen, version } = await freeze(f, base, n);
  const ref = await f.file('proposal.json', change);
  expect(size(change)).toBeLessThan(PROPOSAL_BYTES);
  const submission = request(frozen, ref);
  await rejected(f, 'dog_submit_ontology_candidate', { ...submission, inputSha: '0'.repeat(64) });
  await rejected(f, 'dog_submit_ontology_candidate', { ...submission, expectedSeq: frozen.seq + 100 });
  await rejected(f, 'dog_submit_ontology_candidate', { ...submission, proposal: { ...ref, sha256: '0'.repeat(64) } });
  const candidate = await f.tool('dog_submit_ontology_candidate', submission);
  expect(candidate.proposalSha256).toBe(ref.sha256);
  expect(await f.tool('dog_submit_ontology_candidate', submission))
    .toMatchObject({ replayed: true, seq: candidate.seq, candidateSha: candidate.candidateSha });
  const binding = { subscriptionId: frozen.subscriptionId, candidateSha: candidate.candidateSha,
    candidateArtifactSha: candidate.candidateArtifactSha };
  const reviewRequest = { ...binding, expectedSeq: candidate.seq, idempotencyKey: 'independent-review',
    reviewer: 'model-capacity-reviewer', verdict: 'ready_for_human_review', evidence: 'Synthetic independent delta and preservation review.' };
  await rejected(f, 'dog_record_ontology_review', { ...reviewRequest, candidateArtifactSha: '0'.repeat(64) });
  await rejected(f, 'dog_record_ontology_review', { ...reviewRequest, reviewer: 'model-capacity-author' });
  const review = await f.tool('dog_record_ontology_review', reviewRequest);
  const decisionRequest = { ...binding, expectedSeq: review.seq, reviewSeq: review.seq,
    idempotencyKey: 'approve-model', reviewer: 'model-capacity-owner', decision: 'approve', evidence: 'Synthetic release authorization.' };
  await rejected(f, 'dog_decide', { ...decisionRequest, reviewSeq: candidate.seq });
  const decision = await f.tool('dog_decide', decisionRequest);
  expect(decision.outcome).toBe('passed');
  const apply = { subscriptionId: frozen.subscriptionId, candidateSha: candidate.candidateSha,
    expectedSeq: decision.receiptSeq, expectedHeadImportSha: base.importSha,
    nextVersion: version, idempotencyKey: 'apply-model' };
  await rejected(f, 'dog_apply_ontology_patch', { ...apply, nextVersion: 'unfrozen/version' });
  await rejected(f, 'dog_apply_ontology_patch', { ...apply, expectedHeadImportSha: '0'.repeat(64) });
  const applied = await f.tool('dog_apply_ontology_patch', apply);
  expect(applied.snapshot).toMatchObject({ baseImportSha: base.importSha, modelVersion: version });
  expect(await f.tool('dog_apply_ontology_patch', apply)).toMatchObject({ seq: applied.seq, replayed: true });
  expect(await f.tool('dog_recover_ontology_apply', apply)).toMatchObject({ outcome: 'applied', receipt: { seq: applied.seq } });
  const view = await f.tool('dog_open_imported_ontology', { root: f.root, importSha: applied.snapshot.importSha, view: 'model' });
  expect(hash(view.contractSource)).toBe(applied.snapshot.contractSha);
  const committed = await f.tool('dog_commit_ontology_proposal', round);
  expect(committed.change.state).toBe('committed');
  const indexBytes = await readFile(join(f.root, 'snapshots/index.json'));
  const index = JSON.parse(indexBytes.toString());
  for (const v of index.versions) {
    const bytes = await readFile(join(f.root, 'snapshots', v.model));
    expect(hash(bytes)).toBe(v.modelSha256);
  }
  expect(await f.tool('dog_commit_ontology_proposal', round)).toEqual(committed);
  expect(await readFile(join(f.root, 'snapshots/index.json'))).toEqual(indexBytes);
  return { applied, view, committed, index };
}

test('model capacity: compact growth crosses 2 MiB through approval/apply/recovery/archive and a fresh checkout publishes its next round', async () => {
  const f = await fixture();
  try {
    const initial = model('x'.repeat(OLD_MODEL_BYTES - 8192 - size(model())));
    expect(size(initial)).toBe(OLD_MODEL_BYTES - 8192);
    const base = await imported(f, initial);
    const first = await publish(f, base, delta('y'.repeat(24 * 1024)), 1);
    expect(size(first.view.model)).toBeGreaterThan(OLD_MODEL_BYTES);
    expect(size(first.view.model)).toBeLessThan(MODEL_BYTES);
    expect(first.view.model.concepts.find((c: Json) => c.id === 'note')).toEqual(initial.concepts[2]);
    expect(first.committed.architectureSnapshot).toMatchObject({ number: 1, parent: 0 });
    // A fresh private project and ledger must consume the actual archived bytes, not old imports/cache.
    const checkout = await fixture();
    try {
      await cp(join(f.root, 'snapshots'), join(checkout.root, 'snapshots'), { recursive: true });
      const last = first.index.versions.at(-1);
      const archiveBytes = await readFile(join(checkout.root, 'snapshots', last.model));
      expect(size(JSON.parse(archiveBytes.toString()))).toBeGreaterThan(OLD_MODEL_BYTES);
      const reopened = await checkout.tool('dog_import_ontology', { root: checkout.root,
        modelPath: join('snapshots', last.model), expectedSha: hash(archiveBytes) });
      const second = await publish(checkout, reopened, delta('z'.repeat(32 * 1024), 'Second revised catalog'), 2);
      expect(second.committed.architectureSnapshot).toMatchObject({ number: 2, parent: 1 });
      expect(second.index.versions.slice(0, 2)).toEqual(first.index.versions);
      expect(size(second.view.model)).toBeGreaterThan(OLD_MODEL_BYTES);
      expect(second.view.model.concepts.find((c: Json) => c.id === 'note')).toEqual(initial.concepts[2]);
      expect(second.view.model.concepts.find((c: Json) => c.id === 'catalog').term).toBe('Second revised catalog');
    } finally { await checkout.close(); }
  } finally { await f.close(); }
}, 60_000);

test('model capacity: direct compact model above 2 MiB remains readable', async () => {
  const f = await fixture();
  try {
    const value = model('界'.repeat(Math.ceil(OLD_MODEL_BYTES / 3)));
    expect(size(value)).toBeGreaterThan(OLD_MODEL_BYTES);
    const result = await imported(f, value);
    const opened = await f.tool('dog_open_imported_ontology', { root: f.root, importSha: result.importSha, view: 'model' });
    expect(opened.model).toEqual(value);
  } finally { await f.close(); }
}, 30_000);

test('model capacity: inclusive 16 MiB raw-byte boundary and one additional byte reject', async () => {
  const f = await fixture();
  try {
    const compact = JSON.stringify(model());
    const atLimit = compact + ' '.repeat(MODEL_BYTES - Buffer.byteLength(compact));
    expect(Buffer.byteLength(atLimit)).toBe(MODEL_BYTES);
    const accepted = await imported(f, atLimit);
    const opened = await f.tool('dog_open_imported_ontology', { root: f.root, importSha: accepted.importSha, view: 'model' });
    expect(opened.model).toEqual(model());
    const ref = await f.file('one-over.json', atLimit + ' ');
    await rejected(f, 'dog_import_ontology', { root: f.root, modelPath: ref.path, expectedSha: ref.sha256 }, /size|large|limit|exceeds|MiB|bytes/i);
  } finally { await f.close(); }
}, 30_000);

test('model capacity: compact UTF-8 bytes over 16 MiB reject even when character count fits', async () => {
  const f = await fixture();
  try {
    const value = JSON.stringify(model('界'.repeat(Math.ceil(MODEL_BYTES / 3))));
    expect(value.length).toBeLessThan(MODEL_BYTES);
    expect(Buffer.byteLength(value)).toBeGreaterThan(MODEL_BYTES);
    const ref = await f.file('compact-over.json', value);
    await rejected(f, 'dog_import_ontology', { root: f.root, modelPath: ref.path, expectedSha: ref.sha256 }, /size|large|limit|exceeds|MiB|bytes/i);
  } finally { await f.close(); }
}, 30_000);

test('model capacity: SHA, path, regular-file/schema and proposal limits remain independent of model capacity', async () => {
  const f = await fixture();
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'dog-model-outside-')));
  try {
    const ref = await f.file('model.json', model());
    await rejected(f, 'dog_import_ontology', { root: f.root, modelPath: ref.path, expectedSha: '0'.repeat(64) });
    await writeFile(join(outside, 'model.json'), JSON.stringify(model()));
    await rejected(f, 'dog_import_ontology', { root: f.root, modelPath: `../${basename(outside)}/model.json` });
    await symlink(join(outside, 'model.json'), join(f.root, 'linked-model.json'));
    await rejected(f, 'dog_import_ontology', { root: f.root, modelPath: 'linked-model.json' });
    await rejected(f, 'dog_import_ontology', { root: f.root, modelPath: '.' });
    const malformed = await f.file('bad-schema.json', { ...model(), relationships: [{ id: 'dangling', from: 'catalog', to: 'missing', verb: 'invalid' }] });
    await rejected(f, 'dog_import_ontology', { root: f.root, modelPath: malformed.path, expectedSha: malformed.sha256 });
    const base = await imported(f, model());
    const { frozen } = await freeze(f, base);
    const text = JSON.stringify(delta());
    const oversized = text + ' '.repeat(PROPOSAL_BYTES + 1 - Buffer.byteLength(text));
    const huge = await f.file('oversized-proposal.json', oversized);
    await rejected(f, 'dog_submit_ontology_candidate', request(frozen, huge), /size|large|limit|exceeds|MiB|bytes/i);
    const valid = await f.file('proposal.json', delta());
    await symlink(join(f.root, 'proposal.json'), join(f.root, 'linked-proposal.json'));
    await rejected(f, 'dog_submit_ontology_candidate', request(frozen, { ...valid, path: 'linked-proposal.json' }));
    const candidate = await f.tool('dog_submit_ontology_candidate', request(frozen, valid));
    expect(candidate.proposalSha256).toBe(valid.sha256);
  } finally { await rm(outside, { recursive: true, force: true }); await f.close(); }
}, 30_000);

test('model capacity: compact merged model above 16 MiB cannot obtain an approvable file candidate or advance publication', async () => {
  const f = await fixture();
  try {
    const initial = model('x'.repeat(MODEL_BYTES - 512 * 1024 - size(model())));
    expect(size(initial)).toBeLessThan(MODEL_BYTES);
    const base = await imported(f, initial);
    const { round, frozen } = await freeze(f, base);
    const change = delta('y'.repeat(1024 * 1024));
    expect(size(change)).toBeLessThan(PROPOSAL_BYTES);
    const merged = { ...initial, version: 'model-capacity/2', concepts: initial.concepts.map(c =>
      c.id === 'catalog' ? { ...c, attributes: { definition: 'y'.repeat(1024 * 1024) } } : c) };
    expect(size(merged)).toBeGreaterThan(MODEL_BYTES);
    const proposal = await f.file('overflow-proposal.json', change);
    // The unchanged derived-envelope limit may reject before apply; no approval/apply success is claimed.
    await rejected(f, 'dog_submit_ontology_candidate', request(frozen, proposal), /size|large|limit|exceeds|MiB|bytes/i);
    await rejected(f, 'dog_commit_ontology_proposal', round);
    expect(await Bun.file(join(f.root, 'snapshots/index.json')).exists()).toBe(false);
  } finally { await f.close(); }
}, 60_000);

test('model capacity: exponent expansion must fit the compact limit before import issues a receipt', async () => {
  const f = await fixture();
  try {
    const extended = (padding: string) => ({ ...model(padding), numericExtension: 1e20 });
    const input = (compactBytes: number) => {
      const value = extended('x'.repeat(compactBytes - size(extended(''))));
      const text = JSON.stringify(value).replace(String(1e20), '1e20');
      expect(Buffer.byteLength(text)).toBe(compactBytes - 17);
      expect(Buffer.byteLength(text)).toBeLessThan(MODEL_BYTES);
      expect(size(JSON.parse(text))).toBe(compactBytes);
      return text;
    };
    const ref = await f.file('expanded-over.json', input(MODEL_BYTES + 1));
    const over = await f.call('dog_import_ontology', { root: f.root, modelPath: ref.path, expectedSha: ref.sha256 });
    expect(over.isError).toBe(true);
    expect(over.structuredContent).toBeUndefined();
    expect(JSON.stringify(over.content)).toMatch(/size|large|limit|exceeds|MiB|bytes/i);

    const exact = input(MODEL_BYTES);
    const accepted = await imported(f, exact, 'expanded-limit.json');
    expect(accepted.source.sha256).toBe(hash(exact));
    const opened = await f.tool('dog_open_imported_ontology', { root: f.root, importSha: accepted.importSha, view: 'model' });
    expect(opened.model).toEqual(JSON.parse(exact));
  } finally { await f.close(); }
}, 60_000);

test('model capacity: a compact 16 MiB baseline publishes and reopens even when formatting overflows', async () => {
  const f = await fixture();
  try {
    const baseline = (definition: string) => {
      const value: Json = model();
      value.concepts[1] = { ...value.concepts[1], attributes: { definition } };
      return value;
    };
    const initial = baseline('x'.repeat(MODEL_BYTES - size(baseline(''))));
    expect(size(initial)).toBe(MODEL_BYTES);
    expect(Buffer.byteLength(JSON.stringify(initial, null, 2))).toBeGreaterThan(MODEL_BYTES);
    const base = await imported(f, initial);
    const { index, committed, view } = await publish(f, base, delta('small successor'), 1);
    expect(committed.architectureSnapshot).toMatchObject({ number: 1, parent: 0 });
    expect(size(view.model)).toBeLessThan(OLD_MODEL_BYTES);
    const archive = await readFile(join(f.root, 'snapshots', '0', 'model.json'));
    expect(archive.length).toBe(MODEL_BYTES);
    expect(index.versions[0]).toMatchObject({ model: '0/model.json', modelSha256: hash(archive) });
    expect(JSON.parse(archive.toString())).toEqual(initial);
    const checkout = await fixture();
    try {
      const reopened = await imported(checkout, archive.toString());
      const read = await checkout.tool('dog_open_imported_ontology', { root: checkout.root, importSha: reopened.importSha, view: 'summary' });
      expect(read.modelVersion).toBe(initial.version);
    } finally { await checkout.close(); }
  } finally { await f.close(); }
}, 60_000);
