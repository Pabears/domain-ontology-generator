import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideNativeOntology, prepareNativeOntology, recordNativeOntologyReview, submitNativeOntologyCandidate,
} from '../src/native-ontology';
import { applyOntologyPatch } from '../src/ontology-apply';
import { startOntologyChange } from '../src/ontology-changes';
import { importOntology } from '../src/ontology-imports';
import { checkImportedOntologyQuality, evaluateOntologyQuality, ontologyQualitySuiteSchema } from '../src/ontology-quality';
import type { DomainModel } from '../src/tier0/v3';
import { planApprovalModel } from '../src/plan-approval-model';
import { scopedJob } from '../src/project-artifacts';
import { digest, readOrders } from '../src/work-orders';

const sameScopeSuite = {
  schema: 'dog.ontology-quality/v1',
  id: 'registry-boundaries',
  cases: [{
    id: 'authority',
    question: 'May the partner write registry authority?',
    sources: ['Registry test fixture'],
    checks: [
      { kind: 'concept', id: 'partner', conceptKind: 'entity' },
      { kind: 'forbiddenRelationship', from: 'partner', to: 'registry' },
    ],
  }],
};

test('quality regates the merged model even when a parallel proposal did not cause a structural conflict', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dog-quality-merge-')));
  const previous = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = join(root, 'orders.sqlite');
  try {
    await Bun.write(join(root, 'base.json'), JSON.stringify({
      sdk: 'dog.tier0/v3', version: 'quality/1', machines: [], relationships: [],
      concepts: [
        { id: 'domain', kind: 'context', term: 'Domain' },
        { id: 'registry', kind: 'entity', context: 'domain', term: 'Registry' },
        { id: 'partner', kind: 'entity', context: 'domain', term: 'Partner' },
        { id: 'registryOps', kind: 'aggregate', context: 'domain', root: 'registry', term: 'Registry operations' },
      ],
    }));
    const base = importOntology(root, 'base.json');
    const changeId = 'REGISTRY-AUTHORITY';
    startOntologyChange({
      root, changeId, baseImportSha: base.importSha, requirements: 'Review registry and partner authority together.',
    });
    const suiteText = JSON.stringify(sameScopeSuite);
    const suite = { path: 'quality.json', sha256: digest(suiteText) };
    await Bun.write(join(root, suite.path), suiteText);
    const request = {
      id: 'REGISTRY-READ', changeId, prd: 'Registry owns authority and can read it.',
      ontologyPatch: { baseImportSha: base.importSha, entityId: 'registry', nextVersion: 'quality/3' },
    };
    const frozen = prepareNativeOntology(root, { ...request, qualitySuite: suite });
    expect(() => prepareNativeOntology(root, { ...request, baseRevision: frozen.revision, expectedSeq: frozen.seq }))
      .toThrow('must preserve the frozen quality suite checksum');
    const parallel = prepareNativeOntology(root, {
      id: 'PARTNER-MODEL', changeId, prd: 'Review the partner relationship.',
      ontologyPatch: { baseImportSha: base.importSha, entityId: 'partner', nextVersion: 'quality/2' },
    });

    function approve(prepared: typeof frozen, proposal: object) {
      const scope = { project: prepared.project, job: prepared.job, revision: prepared.revision };
      const candidate = submitNativeOntologyCandidate(scope, {
        expectedSeq: prepared.seq, inputSha: prepared.inputSha, idempotencyKey: `candidate-${prepared.job}`, author: 'author', proposal,
      });
      const bind = { candidateSha: candidate.candidateSha, candidateArtifactSha: candidate.candidateArtifactSha };
      const review = recordNativeOntologyReview(scope, {
        ...bind, expectedSeq: candidate.seq, idempotencyKey: `review-${prepared.job}`, reviewer: 'peer',
        verdict: 'ready_for_human_review', evidence: 'Reviewed fixture',
      });
      const decision = decideNativeOntology(scope, {
        ...bind, expectedSeq: review.seq, idempotencyKey: `decision-${prepared.job}`, reviewer: 'owner',
        reviewSeq: review.seq, decision: 'approve', evidence: 'Approved fixture',
      });
      return { candidate, decision, id: scopedJob(scope.project, scope.job) };
    }

    const registry = approve(frozen, {
      concepts: [{ id: 'readAuthority', kind: 'command', context: 'domain', aggregate: 'registryOps',
        term: 'Read authority', attributes: [], input: [], output: [{ name: 'authority', type: 'string' }], writes: [] }],
      relationships: [{ id: 'registryReadsAuthority', from: 'registry', to: 'readAuthority', verb: 'offers', evidenceClass: null }],
      unknowns: [],
    });
    expect(registry.candidate.quality).toMatchObject({ suiteSha256: suite.sha256, cases: 1, checks: 2 });
    const changedSuite = JSON.stringify({ ...sameScopeSuite, id: 'replaced' });
    await Bun.write(join(root, 'replaced.json'), changedSuite);
    expect(() => prepareNativeOntology(root, {
      ...request, baseRevision: frozen.revision, expectedSeq: registry.decision.receiptSeq,
      qualitySuite: { path: 'replaced.json', sha256: digest(changedSuite) },
    })).toThrow('must preserve the frozen quality suite checksum');
    const partner = approve(parallel, {
      concepts: [],
      relationships: [{ id: 'partnerWritesRegistry', from: 'partner', to: 'registry', verb: 'writes', evidenceClass: null }],
      unknowns: [],
    });
    const updated = applyOntologyPatch(partner.id, parallel.revision, {
      expectedSeq: partner.decision.receiptSeq, idempotencyKey: 'partner-apply', candidateSha: partner.candidate.candidateSha,
      expectedHeadImportSha: base.importSha, nextVersion: 'quality/2',
    });
    expect(() => applyOntologyPatch(registry.id, frozen.revision, {
      expectedSeq: registry.decision.receiptSeq, idempotencyKey: 'registry-apply', candidateSha: registry.candidate.candidateSha,
      expectedHeadImportSha: updated.snapshot.importSha, nextVersion: 'quality/3',
    })).toThrow('ONTOLOGY_QUALITY_FAILED: 1 cases; authority/forbiddenRelationshipPresent');
    expect(readOrders(registry.id)[0]?.events.some(event => event.kind === 'ontology-patch-applied')).toBe(false);
    expect(checkImportedOntologyQuality(root, updated.snapshot.importSha, suite)).toMatchObject({
      outcome: 'failed', cases: [{ id: 'authority', failures: [{ code: 'forbiddenRelationshipPresent' }] }],
    });
  } finally {
    if (previous === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('quality suites reject empty, duplicate or executable-shaped assertions', () => {
  const example = sameScopeSuite.cases[0]!;
  for (const cases of [
    [], [example, example],
    [{ ...example, checks: [{ kind: 'evaluate', source: 'return true' }] }],
  ]) {
    expect(ontologyQualitySuiteSchema.safeParse({ ...sameScopeSuite, cases }).success).toBe(false);
  }
});

test('quality pins the explicit root, immediate parent and direct member independently', () => {
  const check = (model: DomainModel) => evaluateOntologyQuality(model, {
    source: { path: 'quality.json', sha256: '0'.repeat(64) },
    suite: ontologyQualitySuiteSchema.parse({
      ...sameScopeSuite, cases: [{ ...sameScopeSuite.cases[0], checks: [
        { kind: 'contextParent', id: 'domain', parent: null },
        { kind: 'contextParent', id: 'registry', parent: 'domain' },
        { kind: 'contextMember', id: 'partner', context: 'registry' },
      ] }],
    }),
  }).cases[0]!;
  const model: DomainModel = {
    sdk: 'dog.tier0/v3', version: 'quality/1', machines: [],
    concepts: [
      { kind: 'context', id: 'domain', term: 'Domain', parent: null },
      { kind: 'context', id: 'registry', term: 'Registry', parent: 'domain' },
      { kind: 'entity', id: 'partner', term: 'Partner', context: 'registry' },
    ],
  };
  expect(check(model).outcome).toBe('passed');
  expect(check({ ...model, concepts: [
    { kind: 'context', id: 'domain', term: 'Domain' },
    { kind: 'context', id: 'registry', term: 'Registry' },
    { kind: 'entity', id: 'partner', term: 'Partner', context: 'domain' },
  ] }).failures.map(failure => failure.code)).toEqual([
    'contextParentMismatch', 'contextParentMismatch', 'contextMembershipMismatch',
  ]);
});

test('an exact machine contract detects extra states, rules, guards and source drift', () => {
  const machine = planApprovalModel.machines[0];
  const first = machine.rules[0]!;
  const frozen = { source: { path: 'quality.json', sha256: '0'.repeat(64) },
    suite: ontologyQualitySuiteSchema.parse({ schema: 'dog.ontology-quality/v1', id: 'machine-exact', cases: [{
      id: 'plan', question: 'Is the reviewed transition table complete?', sources: ['Fixed plan fixture'],
      checks: [{ kind: 'machine', id: machine.id, aggregate: machine.aggregate, states: machine.states,
        fields: machine.fields, rules: machine.rules }],
    }] }) };
  const check = (model: DomainModel) => evaluateOntologyQuality(model, frozen).cases[0]!;
  expect(check(planApprovalModel).outcome).toBe('passed');
  const variants: DomainModel['machines'][number][] = [
    { ...machine, states: [...machine.states, 'hidden'] },
    { ...machine, rules: [...machine.rules, { ...first, id: 'hidden.rule' }] },
    { ...machine, rules: [{ ...first, guard: { op: 'always' as const } }, ...machine.rules.slice(1)] },
    { ...machine, rules: [{ ...first, sourceRefs: ['unreviewed'] }, ...machine.rules.slice(1)] },
  ];
  for (const changed of variants) {
    expect(check({ ...planApprovalModel, machines: [changed] }).failures[0]?.code).toBe('machineContractMismatch');
  }
});
