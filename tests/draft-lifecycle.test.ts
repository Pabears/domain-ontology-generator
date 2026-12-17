import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Architecture } from '../src/architecture';
import type { DraftRef, ErrorCode, Result } from '../src/draft-lifecycle-contract';
import { createDraftLifecycleService } from '../src/draft-lifecycle';
import { prepareDraftSubmission, readDraft, saveDraft } from '../src/ontology-drafts';
import { planApprovalModel } from '../src/plan-approval-model';
import { revisionDir, saveJson, scopedJob } from '../src/project-artifacts';
import { emitContract } from '../src/tier0/v3';
import { digest, readOrders, record, registerOrder, registerProject } from '../src/work-orders';

const architecture: Architecture = {
  method: 'dog.architecture/v1',
  modules: [{ name: 'edit', phase: '111', driver: 'code', reason: 'exact', judge: 'types', writeBoundary: 'draft' }],
};
const payload = JSON.stringify({ prd: 'A deterministic PRD', architecture });
const otherPayload = JSON.stringify({ prd: 'A different PRD', architecture });

type Submit = (root: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function error<T>(result: Result<T>, code: ErrorCode): void {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('Expected an error');
  expect(result.error.code).toBe(code);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out waiting for test operation')), 3000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withFixture(run: (f: ReturnType<typeof makeFixture>) => Promise<void>): Promise<void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'draft-lifecycle-')));
  const previous = { order: process.env.DDD_ORDER_DB, mcp: process.env.DOG_MCP_DB, origin: process.env.DOG_MCP_ORIGIN };
  process.env.DDD_ORDER_DB = join(directory, 'orders.sqlite');
  process.env.DOG_MCP_DB = join(directory, 'mcp.sqlite');
  process.env.DOG_MCP_ORIGIN = 'http://127.0.0.1:1';
  try {
    await run(makeFixture(directory));
  } finally {
    for (const [name, prior] of [['DDD_ORDER_DB', previous.order], ['DOG_MCP_DB', previous.mcp], ['DOG_MCP_ORIGIN', previous.origin]] as const) {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

function makeFixture(directory: string) {
  let projectNumber = 0;
  function draft() {
    const root = join(directory, `project-${++projectNumber}`);
    mkdirSync(root);
    const project = registerProject(realpathSync(root));
    const job = 'SOURCE';
    const scoped = scopedJob(project.id, job);
    const revision = registerOrder(scoped, 'original source', 'ddd.prd-service/v1');
    const source = { project: project.id, job, revision };
    const model = structuredClone(planApprovalModel);
    const contractSource = emitContract(model);
    const contractSha = digest(contractSource);
    const design = saveJson(revisionDir(scoped, revision), 'design', JSON.stringify({
      domainModel: model,
      design: { contract: { source: contractSource, sha256: contractSha, language: 'typescript' } },
    }));
    record(scoped, revision, 'design-ready', 'test', design);
    record(scoped, revision, 'succeeded', 'test', {});
    const concept = model.concepts[0];
    if (!concept) throw new Error('Missing fixture concept');
    const saved = saveDraft({ source, baseSha: contractSha, selected: [{ kind: 'concept', id: concept.id }], comment: 'Review this ontology' });
    return { root: project.root, project, scoped, source, ...saved };
  }
  return { draft };
}

function successful(ref: DraftRef): Submit {
  return async (_root, input) => ({ id: input.id, project: ref.project, revision: 1, status: 'queued', subscriptionId: 'subscription-1' });
}

test('legacy drafts read as active; void is immutable and invalid requests leave no transition', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const service = createDraftLifecycleService(successful(d.ref));
    const before = value(await service.readDraft({ ref: d.ref }));
    expect(before.status).toBe('active');
    expect(before.content).toBe(JSON.stringify(d.draft));
    expect(before.creation.actor.trim()).not.toBe('');
    expect(before.creation.at).toBeTruthy();
    const eventsBefore = JSON.stringify(readOrders(d.scoped));
    error(await service.voidDraft({ ref: d.ref, actor: ' ', reason: 'reason' }), 'INVALID_REQUEST');
    error(await service.voidDraft({ ref: d.ref, actor: 'actor', reason: 'x'.repeat(4001) }), 'INVALID_REQUEST');
    const bad = await service.readDraft({ ref: { ...d.ref, sha256: '0'.repeat(64) } });
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(readOrders(d.scoped))).toBe(eventsBefore);
    const first = value(await service.voidDraft({ ref: d.ref, actor: ' reviewer ', reason: ' superseded ' }));
    expect(first.alreadyVoided).toBe(false);
    expect(first.draft.status).toBe('voided');
    expect(first.draft.voidRecord.actor).toBe('reviewer');
    expect(first.draft.voidRecord.reason).toBe('superseded');
    expect(first.acceptedSubmissions).toEqual([]);
    const again = value(await service.voidDraft({ ref: d.ref, actor: 'other', reason: 'other reason' }));
    expect(again.alreadyVoided).toBe(true);
    expect(again.draft).toEqual(first.draft);
    expect(value(await service.readDraft({ ref: d.ref }))).toEqual(first.draft);
    expect(first.draft.creation).toEqual(before.creation);
    expect(readDraft(d.ref)).toEqual(d.draft);
    const eventsAfter = JSON.stringify(readOrders(d.scoped));
    expect(eventsAfter.split('ontology-draft-voided').length - 1).toBe(1);
  });
});

test('admission binds the immutable payload across keys and validates the deterministic callback input', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const calls: Array<{ root: string; input: Record<string, unknown> }> = [];
    const service = createDraftLifecycleService(async (root, input) => {
      calls.push({ root, input: structuredClone(input) });
      return successful(d.ref)(root, input);
    });
    const request = { ref: d.ref, idempotencyKey: 'key-1', payload };
    const first = value(await service.submit(request));
    expect(first.state).toBe('completed');
    if (first.state !== 'completed') throw new Error('Expected completion');
    expect(first.jobId).toBe(`MODEL-${d.ref.sha256.slice(0, 24)}`);
    const expected = prepareDraftSubmission(d.ref, 'A deterministic PRD', architecture);
    expect(calls[0]).toEqual(expected);
    const replay = value(await service.submit(request));
    expect(replay.submissionId).toBe(first.submissionId);
    error(await service.submit({ ...request, payload: otherPayload }), 'IDEMPOTENCY_CONFLICT');
    error(await service.submit({ ...request, idempotencyKey: 'key-2', payload: otherPayload }), 'IDEMPOTENCY_CONFLICT');
    const anotherKey = value(await service.submit({ ...request, idempotencyKey: 'key-2' }));
    expect(anotherKey.state).toBe('completed');
    expect(calls.every(call => JSON.stringify(call) === JSON.stringify(expected))).toBe(true);
    const voided = value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'done' }));
    expect(voided.acceptedSubmissions.some(item => item.submissionId === first.submissionId)).toBe(true);
    error(await service.submit(request), 'DRAFT_VOIDED');
    expect(value(await service.recoverSubmission({ submissionId: first.submissionId })).state).toBe('completed');
  });
});

test('void winning admission prevents callback, including for malformed or substituted references', async () => {
  await withFixture(async f => {
    const d = f.draft();
    let calls = 0;
    const service = createDraftLifecycleService(async (root, input) => { calls++; return successful(d.ref)(root, input); });
    await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' });
    error(await service.submit({ ref: d.ref, idempotencyKey: 'key', payload }), 'DRAFT_VOIDED');
    const bad = await service.submit({ ref: { ...d.ref, job: 'other' }, idempotencyKey: 'bad', payload });
    expect(bad.ok).toBe(false);
    error(await service.recoverSubmission({ submissionId: 'unknown-submission' }), 'NOT_FOUND');
    expect(calls).toBe(0);
  });
});

test('admission before void is disclosed and can finish after void', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const entered = deferred<void>();
    const release = deferred<void>();
    const service = createDraftLifecycleService(async (root, input) => {
      entered.resolve();
      await release.promise;
      return successful(d.ref)(root, input);
    });
    const request = { ref: d.ref, idempotencyKey: 'pending', payload };
    const pending = service.submit(request);
    try {
      await bounded(entered.promise);
      const other = createDraftLifecycleService(successful(d.ref));
      const voided = value(await bounded(other.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' })));
      expect(voided.acceptedSubmissions.some(item => item.idempotencyKey === request.idempotencyKey)).toBe(true);
      error(await other.submit(request), 'DRAFT_VOIDED');
    } finally {
      release.resolve();
    }
    const completed = value(await bounded(pending));
    expect(completed.state).toBe('completed');
    expect(value(await service.recoverSubmission({ submissionId: completed.submissionId })).state).toBe('completed');
  });
});

test('unknown outcome survives a restart and recovery replays the exact accepted input', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const jobs = new Map<string, string>();
    const calls: string[] = [];
    let throwAfterWrite = true;
    const remote: Submit = async (root, input) => {
      const serialized = JSON.stringify({ root, input });
      calls.push(serialized);
      const id = String(input.id);
      const existing = jobs.get(id);
      if (existing !== undefined && existing !== serialized) throw new Error('remote conflict');
      jobs.set(id, serialized);
      if (throwAfterWrite) { throwAfterWrite = false; throw new Error('response lost'); }
      return successful(d.ref)(root, input);
    };
    const request = { ref: d.ref, idempotencyKey: 'lost-response', payload };
    const initial = await createDraftLifecycleService(remote).submit(request);
    if (initial.ok) expect(initial.value.state).toBe('outcome_unknown');
    registerOrder(d.scoped, 'new source revision', 'ddd.prd-service/v1');
    const fresh = createDraftLifecycleService(remote);
    const voided = value(await fresh.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'obsolete' }));
    expect(voided.acceptedSubmissions.some(item => item.idempotencyKey === request.idempotencyKey)).toBe(true);
    const recovered = value(await fresh.recoverSubmission({ ref: d.ref, idempotencyKey: request.idempotencyKey }));
    expect(recovered.state).toBe('completed');
    expect(jobs.size).toBe(1);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(calls).size).toBe(1);
    expect(value(await fresh.readDraft({ ref: d.ref })).status).toBe('voided');
  });
});

test('stale source cannot admit a new submission but remains readable and voidable', async () => {
  await withFixture(async f => {
    const d = f.draft();
    let calls = 0;
    const service = createDraftLifecycleService(async (root, input) => { calls++; return successful(d.ref)(root, input); });
    registerOrder(d.scoped, 'new revision', 'ddd.prd-service/v1');
    const result = await service.submit({ ref: d.ref, idempotencyKey: 'stale', payload });
    expect(result.ok).toBe(false);
    expect(calls).toBe(0);
    expect(value(await service.readDraft({ ref: d.ref })).content).toBe(JSON.stringify(d.draft));
    expect(value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'old' })).draft.status).toBe('voided');
    error(await service.recoverSubmission({ ref: d.ref, idempotencyKey: 'stale' }), 'NOT_FOUND');
  });
});

test('a late callback failure cannot downgrade a concurrent completion', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const entered = deferred<void>();
    const release = deferred<void>();
    const slow = createDraftLifecycleService(async () => {
      entered.resolve();
      await release.promise;
      throw new Error('late response failure');
    });
    const fast = createDraftLifecycleService(successful(d.ref));
    const request = { ref: d.ref, idempotencyKey: 'concurrent', payload };
    const pending = slow.submit(request);
    try {
      await bounded(entered.promise);
      const completed = value(await bounded(fast.recoverSubmission({ ref: d.ref, idempotencyKey: request.idempotencyKey })));
      expect(completed.state).toBe('completed');
    } finally {
      release.resolve();
    }
    await bounded(pending);
    const recovered = value(await fast.recoverSubmission({ ref: d.ref, idempotencyKey: request.idempotencyKey }));
    expect(recovered.state).toBe('completed');
  });
});

test('project identity is part of the immutable reference and submission scope', async () => {
  await withFixture(async f => {
    const a = f.draft();
    const b = f.draft();
    const service = createDraftLifecycleService(successful(a.ref));
    const substituted = { ...a.ref, project: b.ref.project };
    expect((await service.readDraft({ ref: substituted })).ok).toBe(false);
    expect((await service.voidDraft({ ref: substituted, actor: 'reviewer', reason: 'wrong project' })).ok).toBe(false);
    expect(value(await service.readDraft({ ref: a.ref })).status).toBe('active');
    expect(value(await service.readDraft({ ref: b.ref })).status).toBe('active');
  });
});

test('void discloses legacy MODEL jobs only when their original provenance matches, without creating admissions', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const other = f.draft();
    const prepared = prepareDraftSubmission(d.ref, 'A deterministic PRD', architecture);
    const wrong = prepareDraftSubmission(other.ref, 'A deterministic PRD', architecture);
    const { id: job, ...legacyInput } = prepared.input;
    const legacyScoped = scopedJob(d.ref.project, job);
    const legacyFile = saveJson(revisionDir(legacyScoped, 1), 'input', JSON.stringify(legacyInput));
    const legacyRevision = registerOrder(legacyScoped, JSON.stringify(legacyFile), 'ddd.prd-service/v1');
    const { id: _wrongId, ...wrongInput } = wrong.input;
    const wrongScoped = scopedJob(d.ref.project, 'MODEL-WRONG');
    const wrongFile = saveJson(revisionDir(wrongScoped, 1), 'input', JSON.stringify(wrongInput));
    registerOrder(wrongScoped, JSON.stringify(wrongFile), 'ddd.prd-service/v1');
    let calls = 0;
    const service = createDraftLifecycleService(async (root, input) => { calls++; return successful(d.ref)(root, input); });
    const first = value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' }));
    expect(first.acceptedSubmissions).toHaveLength(1);
    const receipt = first.acceptedSubmissions[0];
    if (!receipt) throw new Error('Missing legacy receipt');
    expect(receipt.jobId).toBe(job);
    expect(receipt.submissionId).toBeTruthy();
    expect(receipt.idempotencyKey).toBeTruthy();
    expect(legacyRevision).toBe(1);
    const repeated = value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'again' }));
    expect(repeated.acceptedSubmissions).toEqual(first.acceptedSubmissions);
    error(await service.recoverSubmission({ submissionId: receipt.submissionId }), 'NOT_FOUND');
    error(await service.recoverSubmission({ ref: d.ref, idempotencyKey: receipt.idempotencyKey }), 'NOT_FOUND');
    expect(calls).toBe(0);
  });
});

test('a legacy MODEL order with a missing input artifact is not disclosed', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const prepared = prepareDraftSubmission(d.ref, 'A deterministic PRD', architecture);
    const { id: job, ...legacyInput } = prepared.input;
    const scoped = scopedJob(d.ref.project, job);
    const file = saveJson(revisionDir(scoped, 1), 'input', JSON.stringify(legacyInput));
    registerOrder(scoped, JSON.stringify(file), 'ddd.prd-service/v1');
    rmSync(join(revisionDir(scoped, 1), file.file));
    let calls = 0;
    const service = createDraftLifecycleService(async (root, input) => { calls++; return successful(d.ref)(root, input); });
    const voided = value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' }));
    expect(voided.acceptedSubmissions).toEqual([]);
    expect(calls).toBe(0);
  });
});

test('concurrent successful responses preserve the first completion when only ephemeral fields differ', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const entered = deferred<void>();
    const release = deferred<void>();
    const slow = createDraftLifecycleService(async (_root, input) => {
      entered.resolve();
      await release.promise;
      return { id: input.id, project: d.ref.project, revision: 1, status: 'executing', subscriptionId: 'later-subscription' };
    });
    const fast = createDraftLifecycleService(async (_root, input) => ({
      id: input.id, project: d.ref.project, revision: 1, status: 'queued', subscriptionId: 'first-subscription',
    }));
    const request = { ref: d.ref, idempotencyKey: 'same-stable-result', payload };
    const pending = slow.submit(request);
    let first: Awaited<ReturnType<typeof fast.recoverSubmission>> | undefined;
    try {
      await bounded(entered.promise);
      first = await bounded(fast.recoverSubmission({ ref: d.ref, idempotencyKey: request.idempotencyKey }));
      expect(value(first).state).toBe('completed');
    } finally {
      release.resolve();
    }
    if (!first) throw new Error('Missing first completion');
    const late = await bounded(pending);
    expect(late.ok).toBe(true);
    expect(value(late)).toEqual(value(first));
    expect(value(await fast.recoverSubmission({ ref: d.ref, idempotencyKey: request.idempotencyKey }))).toEqual(value(first));
  });
});

test('concurrent successful responses with different stable revisions conflict without replacing the first completion', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const entered = deferred<void>();
    const release = deferred<void>();
    const slow = createDraftLifecycleService(async (_root, input) => {
      entered.resolve();
      await release.promise;
      return { id: input.id, project: d.ref.project, revision: 2, status: 'queued', subscriptionId: 'second' };
    });
    const fast = createDraftLifecycleService(successful(d.ref));
    const request = { ref: d.ref, idempotencyKey: 'different-revision', payload };
    const pending = slow.submit(request);
    let first: Awaited<ReturnType<typeof fast.recoverSubmission>> | undefined;
    try {
      await bounded(entered.promise);
      first = await bounded(fast.recoverSubmission({ ref: d.ref, idempotencyKey: request.idempotencyKey }));
      expect(value(first).state).toBe('completed');
    } finally {
      release.resolve();
    }
    if (!first) throw new Error('Missing first completion');
    const late = await bounded(pending);
    expect(late.ok).toBe(false);
    expect(value(await fast.recoverSubmission({ ref: d.ref, idempotencyKey: request.idempotencyKey }))).toEqual(value(first));
  });
});
