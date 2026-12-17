import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deliveryProvenance, deliverySummary } from '../src/delivery-provenance';

const hash = (digit: string) => digit.repeat(64);
const orderRef = { project: hash('a'), job: 'DEMO-001', revision: 1 };
type Ref = { project: string | null; job: string; revision: number };
const dogFile = {
  path: 'src/generated.ts', generatedSha256: hash('b'), deliveredSha256: hash('b'),
  integration: 'unchanged' as const,
  source: { ...orderRef, evidence: 'candidate SHA recorded' },
};
const hostPart = {
  description: 'Integrate the generated module', paths: ['src/integration.ts'],
  actor: 'host', evidence: 'integration review',
};
const provenance = (ref: Ref = orderRef) => ({
  format: 'dog.delivery-provenance/v1' as const,
  workOrder: { ...ref },
  dogGeneratedFiles: [{ ...dogFile, source: { ...ref, evidence: 'candidate SHA recorded' } }],
  hostImplementedParts: [{ ...hostPart, paths: [...hostPart.paths] }],
  acceptance: [{ actor: 'independent-reviewer', scope: 'delivery', evidence: 'acceptance record' }],
  relatedOrders: [{ ...ref, relationship: 'design' as const }],
  limitations: ['Evidence is declared by its submitter.'],
});
const accepts = (value: unknown) => deliveryProvenance.safeParse(value).success;

describe('delivery provenance public schema', () => {
  test('accepts hybrid, DOG-only and host-only declarations', () => {
    const p = provenance();
    expect(accepts(p)).toBe(true);
    expect(accepts({ ...p, hostImplementedParts: [] })).toBe(true);
    expect(accepts({ ...p, dogGeneratedFiles: [] })).toBe(true);
    expect(accepts({ ...p, dogGeneratedFiles: [], hostImplementedParts: [] })).toBe(false);
  });

  test('rejects unknown and malicious fields at every object boundary', () => {
    const p = provenance();
    const file = p.dogGeneratedFiles[0]!;
    const part = p.hostImplementedParts[0]!;
    for (const value of [
      { ...p, extra: true }, { ...p, workOrder: { ...p.workOrder, extra: true } },
      { ...p, dogGeneratedFiles: [{ ...file, extra: true }] },
      { ...p, dogGeneratedFiles: [{ ...file, source: { ...file.source, extra: true } }] },
      { ...p, hostImplementedParts: [{ ...part, extra: true }] },
      { ...p, acceptance: [{ ...p.acceptance[0]!, extra: true }] },
      { ...p, relatedOrders: [{ ...p.relatedOrders[0]!, extra: true }] },
      JSON.parse(JSON.stringify(p).replace('"format":', '"__proto__":{"polluted":true},"format":')),
    ]) expect(accepts(value)).toBe(false);
  });

  test('rejects blank required text and missing acceptance', () => {
    const p = provenance();
    const file = p.dogGeneratedFiles[0]!;
    const part = p.hostImplementedParts[0]!;
    for (const value of [
      { ...p, workOrder: { ...p.workOrder, job: '  ' } },
      { ...p, dogGeneratedFiles: [{ ...file, source: { ...file.source, evidence: '\t' } }] },
      { ...p, hostImplementedParts: [{ ...part, description: ' ' }] },
      { ...p, hostImplementedParts: [{ ...part, actor: ' ' }] },
      { ...p, hostImplementedParts: [{ ...part, evidence: ' ' }] },
      { ...p, hostImplementedParts: [{ ...part, paths: [] }] },
      { ...p, acceptance: [] },
      { ...p, acceptance: [{ actor: ' ', scope: 'delivery', evidence: 'record' }] },
      { ...p, acceptance: [{ actor: 'reviewer', scope: ' ', evidence: 'record' }] },
      { ...p, acceptance: [{ actor: 'reviewer', scope: 'delivery', evidence: ' ' }] },
      { ...p, relatedOrders: [{ ...p.relatedOrders[0]!, job: ' ' }] },
      { ...p, limitations: [' '] },
    ]) expect(accepts(value)).toBe(false);
  });

  test('requires safe project-relative paths and unique attribution', () => {
    const p = provenance();
    const file = p.dogGeneratedFiles[0]!;
    const part = p.hostImplementedParts[0]!;
    for (const path of ['', ' ', '/etc/passwd', 'C:/file.ts', 'C:\\file.ts', 'src\\file.ts', 'src//file.ts', './file.ts', 'src/./file.ts', '../file.ts', 'src/../file.ts', 'src/']) {
      expect(accepts({ ...p, dogGeneratedFiles: [{ ...file, path }] })).toBe(false);
      expect(accepts({ ...p, hostImplementedParts: [{ ...part, paths: [path] }] })).toBe(false);
    }
    expect(accepts({ ...p, dogGeneratedFiles: [file, file] })).toBe(false);
    expect(accepts({ ...p, hostImplementedParts: [{ ...part, paths: [part.paths[0]!, part.paths[0]!] }] })).toBe(false);
    expect(accepts({ ...p, hostImplementedParts: [part, part] })).toBe(false);
    expect(accepts({ ...p, hostImplementedParts: [{ ...part, paths: [file.path] }] })).toBe(false);
  });

  test('enforces hashes, revisions, project identifiers and integration claims', () => {
    const p = provenance();
    const file = p.dogGeneratedFiles[0]!;
    expect(accepts({ ...p, workOrder: { ...p.workOrder, project: null } })).toBe(true);
    for (const project of ['ABC', hash('A'), '', ' ']) expect(accepts({ ...p, workOrder: { ...p.workOrder, project } })).toBe(false);
    for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(accepts({ ...p, workOrder: { ...p.workOrder, revision } })).toBe(false);
    for (const sha of ['bad', hash('A'), hash('g'), hash('a').slice(1)]) {
      expect(accepts({ ...p, dogGeneratedFiles: [{ ...file, generatedSha256: sha }] })).toBe(false);
      expect(accepts({ ...p, dogGeneratedFiles: [{ ...file, deliveredSha256: sha }] })).toBe(false);
    }
    expect(accepts({ ...p, dogGeneratedFiles: [{ ...file, deliveredSha256: hash('c') }] })).toBe(false);
    expect(accepts({ ...p, dogGeneratedFiles: [{ ...file, integration: 'modified' }] })).toBe(false);
    expect(accepts({ ...p, dogGeneratedFiles: [{ ...file, integration: 'modified', deliveredSha256: hash('c') }] })).toBe(true);
  });
});

type Event = { seq: number; kind: string; actor: string; at: string; data: unknown };
const event = (seq: number, kind: string, data: unknown): Event => ({ seq, kind, actor: 'release', at: '2026-01-01T00:00:00.000Z', data });
const receipt = (extra: Record<string, unknown> = {}) => ({
  candidate: 'known', evidence: 'fixture evidence', actor: 'release', role: 'release-executor',
  stage: 'S12', outcome: 'passed', destination: '/tmp/isolated-destination',
  artifacts: { deliveryReceipt: 'fixture evidence' }, ...extra,
});
const order = (events: Event[] = [], ref: Ref = orderRef): Parameters<typeof deliverySummary>[0] => ({
  id: ref.project === null ? ref.job : `${ref.project}:${ref.job}`,
  revision: ref.revision, raw: 'fixture', sha256: hash('b'), ontology: 'fixture', events,
});

describe('delivery summary', () => {
  test('pending does not infer provenance and does not mutate the order', () => {
    const input = order([event(1, 'note', { actor: 'generator', text: 'generated files' })]);
    const before = structuredClone(input);
    expect(deliverySummary(input)).toEqual({ status: 'pending', provenanceStatus: 'unreported', mode: 'unreported', receiptSeq: null, destination: null, workOrder: orderRef, provenance: null });
    expect(input).toEqual(before);
  });

  test('projects legacy receipts and the last delivered receipt', () => {
    const input = order([event(1, 'delivered', receipt()), event(2, 'note', {}), event(3, 'delivered', receipt({ destination: '/tmp/second' }))]);
    const before = structuredClone(input);
    expect(deliverySummary(input)).toEqual({ status: 'delivered', provenanceStatus: 'unreported', mode: 'unreported', receiptSeq: 3, destination: '/tmp/second', workOrder: orderRef, provenance: null });
    expect(input).toEqual(before);
  });

  test('projects all three reported contribution modes without mutation', () => {
    const p = provenance();
    const variants: Array<{ mode: 'hybrid' | 'dog_generated' | 'host_only'; p: ReturnType<typeof provenance> }> = [
      { p, mode: 'hybrid' },
      { p: { ...p, hostImplementedParts: [] }, mode: 'dog_generated' },
      { p: { ...p, dogGeneratedFiles: [] }, mode: 'host_only' },
    ];
    for (const { p: value, mode } of variants) {
      const input = order([event(7, 'delivered', receipt({ provenance: value }))]);
      const before = structuredClone(input);
      expect(deliverySummary(input)).toEqual({ status: 'delivered', provenanceStatus: 'reported', mode, receiptSeq: 7, destination: '/tmp/isolated-destination', workOrder: orderRef, provenance: value });
      expect(input).toEqual(before);
    }
  });

  test('invalid historical annotations and binding drift do not break delivery', () => {
    const p = provenance();
    for (const value of [
      { ...p, unexpected: true },
      { ...p, workOrder: { ...p.workOrder, project: hash('c') } },
      { ...p, workOrder: { ...p.workOrder, job: 'OTHER' } },
      { ...p, workOrder: { ...p.workOrder, revision: 2 } },
    ]) {
      const input = order([event(4, 'delivered', receipt({ provenance: value }))]);
      const before = structuredClone(input);
      expect(deliverySummary(input)).toEqual({ status: 'delivered', provenanceStatus: 'invalid', mode: 'unreported', receiptSeq: 4, destination: '/tmp/isolated-destination', workOrder: orderRef, provenance: null });
      expect(input).toEqual(before);
    }
  });

  test('different revisions remain isolated', () => {
    const first = order([event(4, 'delivered', receipt({ provenance: provenance() }))]);
    const second = order([], { ...orderRef, revision: 2 });
    expect(deliverySummary(first).provenanceStatus).toBe('reported');
    expect(deliverySummary(second)).toMatchObject({ status: 'pending', provenanceStatus: 'unreported', workOrder: { ...orderRef, revision: 2 } });
  });
});

type Json = Record<string, any>;
const root = resolve(process.env.DDD_TEST_ROOT ?? process.cwd());
const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

async function request(origin: string, path: string, init?: RequestInit): Promise<Json> {
  const response = await fetch(`${origin}${path}`, init);
  const text = await response.text();
  let body: Json;
  try { body = JSON.parse(text) as Json; } catch { throw new Error(`${response.status} ${path}: ${text}`); }
  if (!response.ok) throw new Error(`${response.status} ${path}: ${text}`);
  return body;
}
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function waitUntil<T>(fn: () => Promise<T | undefined>, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result !== undefined) return result;
    await sleep(100);
  }
  throw new Error('Timed out waiting for explicit successful state');
}

describe('workflow provenance validation', () => {
  test('rejects binding drift and disallowed stages without appending delivery; accepts valid and legacy S12', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dog-delivery-workflow-'));
    const previous = process.env.DDD_ORDER_DB;
    process.env.DDD_ORDER_DB = join(dir, 'orders.sqlite');
    try {
      const orders = await import('../src/work-orders');
      const workflow = await import('../src/workflow');
      const project = hash('a');
      const makeFixture = async (job: string, stage = 'S12') => {
        const id = `${project}:${job}`;
        await orders.registerOrder(id, 'fixture', 'fixture');
        const initial = await orders.readOrders();
        const current = initial.find((item: { id: string; revision: number }) => item.id === id && item.revision === 1);
        expect(current).toBeDefined();
        await orders.record(id, 1, 'workflow-opened', 'fixture', {
          nodes: [{ stage, role: 'release-executor', task: 'deliver' }], ontologySha: 'sha', version: 'fixture', candidate: 'known',
        });
        const snapshot = (await orders.readOrders()).find((item: { id: string; revision: number }) => item.id === id && item.revision === 1)!;
        return { id, seq: snapshot.events.at(-1)?.seq ?? 0 };
      };
      const deliveredCount = async (id: string) => (await orders.readOrders()).find((item: { id: string; revision: number }) => item.id === id && item.revision === 1)!.events.filter((item: { kind: string }) => item.kind === 'delivered').length;
      for (const [index, drift] of [
        { project: hash('c') }, { job: 'another-job' }, { revision: 2 },
      ].entries()) {
        const job = `drift-${index}`;
        const fixture = await makeFixture(job);
        const p = provenance({ project, job, revision: 1 });
        expect(() => workflow.advance(fixture.id, 1, fixture.seq, receipt({ provenance: { ...p, workOrder: { ...p.workOrder, ...drift } } }))).toThrow();
        expect(await deliveredCount(fixture.id)).toBe(0);
      }
      for (const [job, stage, outcome] of [['wrong-stage', 'S11', 'passed'], ['rejected', 'S12', 'rejected']] as const) {
        const fixture = await makeFixture(job, stage);
        expect(() => workflow.advance(fixture.id, 1, fixture.seq, receipt({ stage, outcome, provenance: provenance({ project, job, revision: 1 }) }))).toThrow();
        expect(await deliveredCount(fixture.id)).toBe(0);
      }
      for (const reported of [true, false]) {
        const job = reported ? 'reported' : 'legacy';
        const fixture = await makeFixture(job);
        const p = provenance({ project, job, revision: 1 });
        workflow.advance(fixture.id, 1, fixture.seq, receipt(reported ? { provenance: p } : {}));
        expect(await deliveredCount(fixture.id)).toBe(1);
        const saved = (await orders.readOrders()).find((item: { id: string; revision: number }) => item.id === fixture.id && item.revision === 1)!;
        expect(deliverySummary(saved)).toMatchObject({ status: 'delivered', provenanceStatus: reported ? 'reported' : 'unreported', mode: reported ? 'hybrid' : 'unreported', provenance: reported ? p : null });
      }
    } finally {
      if (previous === undefined) delete process.env.DDD_ORDER_DB; else process.env.DDD_ORDER_DB = previous;
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});