import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Architecture } from '../src/architecture';
import type { Result } from '../src/draft-lifecycle-contract';
import { createDraftLifecycleService } from '../src/draft-lifecycle';
import { prepareDraftSubmission, saveDraft } from '../src/ontology-drafts';
import { planApprovalModel } from '../src/plan-approval-model';
import { revisionDir, saveJson, scopedJob } from '../src/project-artifacts';
import { emitContract } from '../src/tier0/v3';
import { digest, readOrders, record, registerOrder, registerProject } from '../src/work-orders';

const ontology = 'ddd.prd-service/v1';
const architecture: Architecture = {
  method: 'dog.architecture/v1',
  modules: [{ name: 'edit', phase: '111', driver: 'code', reason: 'exact', judge: 'types', writeBoundary: 'draft' }],
};
const payload = JSON.stringify({ prd: 'A deterministic PRD', architecture });

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out')), 3000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>): Promise<void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'draft-admission-')));
  const previous = { order: process.env.DDD_ORDER_DB, mcp: process.env.DOG_MCP_DB, origin: process.env.DOG_MCP_ORIGIN };
  process.env.DDD_ORDER_DB = join(directory, 'orders.sqlite');
  process.env.DOG_MCP_DB = join(directory, 'mcp.sqlite');
  process.env.DOG_MCP_ORIGIN = 'http://127.0.0.1:1';
  try {
    await run(fixture(directory));
  } finally {
    for (const [name, prior] of [['DDD_ORDER_DB', previous.order], ['DOG_MCP_DB', previous.mcp], ['DOG_MCP_ORIGIN', previous.origin]] as const) {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

function fixture(directory: string) {
  let number = 0;
  function project() {
    const root = join(directory, `project-${++number}`);
    mkdirSync(root);
    return registerProject(realpathSync(root));
  }
  function draft() {
    const p = project();
    const scoped = scopedJob(p.id, 'SOURCE');
    const revision = registerOrder(scoped, 'original source', ontology);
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
    const saved = saveDraft({ source: { project: p.id, job: 'SOURCE', revision }, baseSha: contractSha, selected: [{ kind: 'concept', id: concept.id }], comment: 'Review this ontology' });
    const prepared = prepareDraftSubmission(saved.ref, 'A deterministic PRD', architecture);
    const { id: job, ...input } = prepared.input;
    const child = scopedJob(p.id, job);
    return { ...saved, project: p, job, input, child };
  }
  function raw(id: string, input: Record<string, unknown>): string {
    return JSON.stringify(saveJson(revisionDir(id, 1), 'input', JSON.stringify(input)));
  }
  return { project, draft, raw };
}

test('void blocks a legacy first creation without changing orders or events', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const raw = f.raw(d.child, d.input);
    const service = createDraftLifecycleService(async () => { throw new Error('Unexpected model call'); });
    value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' }));
    const before = readOrders();
    expect(() => registerOrder(d.child, raw, ontology)).toThrow('DRAFT_VOIDED');
    expect(readOrders()).toEqual(before);
    expect(readOrders(d.child)).toEqual([]);
  });
});

test('legacy creation before void is disclosed, and replay and later revisions remain available', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const raw = f.raw(d.child, d.input);
    expect(registerOrder(d.child, raw, ontology)).toBe(1);
    const service = createDraftLifecycleService(async () => { throw new Error('Unexpected model call'); });
    const voided = value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' }));
    expect(voided.acceptedSubmissions.some(receipt => receipt.jobId === d.job)).toBe(true);
    const beforeReplay = readOrders(d.child);
    expect(registerOrder(d.child, raw, ontology, 'host', undefined, undefined, true)).toBe(1);
    expect(readOrders(d.child)).toEqual(beforeReplay);
    expect(registerOrder(d.child, raw, ontology)).toBe(2);
    expect(readOrders(d.child).map(order => order.revision)).toEqual([1, 2]);
  });
});

test('a prior admitted intent permits its canonical input after void but rejects different input', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const entered = deferred<void>();
    const release = deferred<void>();
    const service = createDraftLifecycleService(async (_root, input) => {
      entered.resolve();
      await release.promise;
      return { id: input.id, project: d.ref.project, revision: 1, status: 'queued', subscriptionId: 'test' };
    });
    const pending = service.submit({ ref: d.ref, idempotencyKey: 'pending', payload });
    try {
      await bounded(entered.promise);
      const voided = value(await bounded(service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' })));
      expect(voided.acceptedSubmissions.some(receipt => receipt.idempotencyKey === 'pending')).toBe(true);
      const mismatch = f.raw(d.child, { ...d.input, prd: 'different PRD' });
      const before = readOrders();
      expect(() => registerOrder(d.child, mismatch, ontology)).toThrow('DRAFT_VOIDED');
      expect(readOrders()).toEqual(before);
      const reordered: Record<string, unknown> = Object.fromEntries(Object.entries(d.input).reverse());
      const matching = f.raw(d.child, reordered);
      expect(registerOrder(d.child, matching, ontology)).toBe(1);
    } finally {
      release.resolve();
      await bounded(pending);
    }
  });
});

test('void is scoped to the exact project and deterministic MODEL child', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const other = f.project();
    const service = createDraftLifecycleService(async () => { throw new Error('Unexpected model call'); });
    value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' }));
    const otherProjectChild = scopedJob(other.id, d.job);
    expect(registerOrder(otherProjectChild, f.raw(otherProjectChild, d.input), ontology)).toBe(1);
    const ordinary = scopedJob(d.ref.project, 'ordinary-job');
    expect(registerOrder(ordinary, f.raw(ordinary, d.input), ontology)).toBe(1);
    const otherOntology = scopedJob(d.ref.project, d.job);
    expect(registerOrder(otherOntology, f.raw(otherOntology, d.input), 'other/v1')).toBe(1);
  });
});

test('invalid input evidence cannot authorize a voided first creation', async () => {
  await withFixture(async f => {
    const d = f.draft();
    const service = createDraftLifecycleService(async (_root, input) => ({
      id: input.id, project: d.ref.project, revision: 1, status: 'queued', subscriptionId: 'test',
    }));
    value(await service.submit({ ref: d.ref, idempotencyKey: 'accepted', payload }));
    value(await service.voidDraft({ ref: d.ref, actor: 'reviewer', reason: 'withdrawn' }));
    const ref = saveJson(revisionDir(d.child, 1), 'input', JSON.stringify(d.input));
    rmSync(join(revisionDir(d.child, 1), ref.file));
    const before = readOrders();
    expect(() => registerOrder(d.child, JSON.stringify(ref), ontology)).toThrow();
    expect(readOrders()).toEqual(before);
  });
});
