import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOntology, saveDraft, readDraft, prepareDraftSubmission } from '../src/ontology-drafts';
import type { SourceRef, Selection } from '../src/ontology-drafts';
import type { Architecture } from '../src/architecture';
import { emitContract } from '../src/tier0/v3';
import { planApprovalModel } from '../src/plan-approval-model';
import { digest, registerOrder, registerProject, record, readOrders } from '../src/work-orders';
import { revisionDir, saveJson, scopedJob } from '../src/project-artifacts';

test('ontology drafts validate their immutable source, changes, and provenance', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ontology-drafts-')));
  const previousDb = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = join(root, 'orders.sqlite');
  try {
    const project = registerProject(root);
    const job = 'ontology-source';
    const scoped = scopedJob(project.id, job);
    const originalPrd = 'First line\n\nSecond line with spaces  \n';
    const revision = registerOrder(scoped, originalPrd, 'ddd.prd-service/v1');
    const source: SourceRef = { project: project.id, job, revision };
    const model = structuredClone(planApprovalModel);
    const contractSource = emitContract(model);
    const contractSha = digest(contractSource);
    const designRef = saveJson(revisionDir(scoped, revision), 'design', JSON.stringify({
      domainModel: model,
      design: { contract: { source: contractSource, sha256: contractSha, language: 'typescript' } },
    }));
    record(scoped, revision, 'design-ready', 'test', designRef);
    record(scoped, revision, 'succeeded', 'test', {});

    const baseline = readOntology(source);
    expect(baseline.source).toEqual(source);
    expect(baseline.model).toEqual(model);
    expect(baseline.contractSource).toBe(contractSource);
    expect(baseline.contractSha).toBe(contractSha);
    expect(baseline.status).toBe('succeeded');
    const baselineBytes = JSON.stringify(baseline.model);
    const concept = model.concepts[0];
    const machine = model.machines[0];
    if (!concept || !machine) throw new Error('fixture is missing a concept or machine');
    const rule = machine.rules[0];
    if (!rule) throw new Error('fixture is missing a rule');
    const selected: Selection[] = [
      { kind: 'concept', id: concept.id },
      { kind: 'rule', id: rule.id, machine: machine.id },
    ];
    const input = { source, baseSha: contractSha, selected, comment: 'Review this ontology' };
    const saved = saveDraft(input);
    expect(saved.ref.project).toBe(source.project);
    expect(saved.ref.job).toBe(source.job);
    expect(saved.ref.revision).toBe(source.revision);
    expect(saved.draft.source).toEqual(source);
    expect(saved.draft.nextModel).toEqual(model);
    expect(saved.draft.baseSha).toBe(contractSha);
    expect(saved.draft.selected).toEqual(selected);
    expect(saved.draft.comment).toBe(input.comment);
    expect(readDraft(saved.ref)).toEqual(saved.draft);
    expect(saveDraft(input).ref).toEqual(saved.ref);
    const events = JSON.stringify(readOrders(scoped));
    expect(events.split('ontology-draft-created').length - 1).toBe(1);

    expect(() => saveDraft({ ...input, baseSha: 'wrong' })).toThrow();
    expect(() => saveDraft({ ...input, comment: '  ' })).toThrow();
    expect(() => saveDraft({ ...input, comment: 'x'.repeat(4001) })).toThrow();
    expect(() => saveDraft({ ...input, selected: [] })).toThrow();
    expect(() => saveDraft({ ...input, selected: [selected[0]!, selected[0]!] })).toThrow();
    expect(() => saveDraft({ ...input, selected: [{ kind: 'concept', id: 'unknown' }] })).toThrow();
    expect(() => saveDraft({ ...input, selected: [{ kind: 'rule', id: rule.id }] })).toThrow();
    expect(() => saveDraft({ ...input, selected: [{ kind: 'rule', id: rule.id, machine: 'unknown' }] })).toThrow();
    expect(() => readDraft({ ...saved.ref, sha256: '0'.repeat(64) })).toThrow();
    expect(() => readDraft({ ...saved.ref, job: 'another-job' })).toThrow();

    const changedConcept = structuredClone(model);
    const changedFirstConcept = changedConcept.concepts[0];
    if (!changedFirstConcept) throw new Error('missing concept');
    Object.assign(changedFirstConcept, { term: `${changedFirstConcept.term} revised` });
    expect(() => saveDraft({ ...input, nextModel: changedConcept })).toThrow();
    Object.assign(changedConcept, { version: `${model.version}-draft` });
    const conceptDraft = saveDraft({ ...input, nextModel: changedConcept });
    expect(conceptDraft.draft.nextModel).toEqual(changedConcept);
    expect(JSON.stringify(conceptDraft.draft.diff)).toContain(concept.id);

    const changedRule = structuredClone(model);
    const changedMachine = changedRule.machines[0];
    const changedFirstRule = changedMachine?.rules[0];
    if (!changedFirstRule) throw new Error('missing rule');
    Object.assign(changedFirstRule, { outcome: `${changedFirstRule.outcome} revised` });
    expect(() => saveDraft({ ...input, nextModel: changedRule })).toThrow();
    Object.assign(changedRule, { version: `${model.version}-rule-draft` });
    const ruleDraft = saveDraft({ ...input, nextModel: changedRule });
    expect(ruleDraft.draft.nextModel).toEqual(changedRule);
    expect('rules' in ruleDraft.draft.diff).toBe(true);
    if (!('rules' in ruleDraft.draft.diff)) throw new Error('expected rule diff');
    expect(JSON.stringify(ruleDraft.draft.diff.rules)).toContain(rule.id);

    const invalidState = structuredClone(changedRule);
    const invalidStateRule = invalidState.machines[0]?.rules[0];
    if (!invalidStateRule) throw new Error('missing rule');
    Object.assign(invalidStateRule, { to: '__missing_state__' });
    expect(() => saveDraft({ ...input, nextModel: invalidState })).toThrow();
    const invalidAggregate = structuredClone(changedRule);
    const command = invalidAggregate.concepts.find(item => item.kind === 'command');
    if (!command) throw new Error('missing command concept');
    Object.assign(command, { aggregate: '__missing_aggregate__' });
    expect(() => saveDraft({ ...input, nextModel: invalidAggregate })).toThrow();

    const architecture: Architecture = { method: 'dog.architecture/v1', modules: [{ name: 'edit', phase: '111', driver: 'code', reason: 'exact', judge: 'types', writeBoundary: 'draft' }] };
    const prepared = prepareDraftSubmission(saved.ref, originalPrd, architecture);
    expect(prepared.root).toBe(project.root);
    expect(prepared.input.id).toBe(`MODEL-${saved.ref.sha256.slice(0, 24)}`);
    expect(prepared.input.target).toBe('design');
    expect(prepared.input.domainModel).toEqual(model);
    expect(prepared.input.architecture).toEqual(architecture);
    expect(prepared.input.prd.startsWith(`DOG ontology draft ${JSON.stringify(saved.ref)}\n\n${originalPrd}`)).toBe(true);
    expect(prepared.input.prd).toContain(input.comment);
    for (const selection of selected) expect(prepared.input.prd).toContain(selection.id);
    expect(prepareDraftSubmission(saved.ref, originalPrd, architecture)).toEqual(prepared);
    expect(prepareDraftSubmission(ruleDraft.ref, originalPrd, architecture).input.domainModel).toEqual(changedRule);
    expect(() => prepareDraftSubmission(saved.ref, ' ', architecture)).toThrow();
    expect(() => prepareDraftSubmission(saved.ref, originalPrd, {})).toThrow();

    const directory = revisionDir(scoped, revision);
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? files(path) : [path];
    });
    const artifact = files(directory).find(path => {
      try { return digest(readFileSync(path, 'utf8')) === saved.ref.sha256; } catch { return false; }
    });
    if (!artifact) throw new Error('saved draft artifact not found');
    const bytes = readFileSync(artifact);
    try {
      writeFileSync(artifact, `${bytes.toString('utf8')} `);
      expect(() => readDraft(saved.ref)).toThrow();
      expect(() => prepareDraftSubmission(saved.ref, originalPrd, architecture)).toThrow();
    } finally {
      writeFileSync(artifact, bytes);
    }
    expect(readDraft(saved.ref)).toEqual(saved.draft);
    expect(JSON.stringify(readOntology(source).model)).toBe(baselineBytes);

    const nextRevision = registerOrder(scoped, 'New revision', 'ddd.prd-service/v1');
    expect(nextRevision).not.toBe(revision);
    expect(readDraft(saved.ref)).toEqual(saved.draft);
    expect(readOntology(source).contractSha).toBe(contractSha);
    expect(() => saveDraft(input)).toThrow();
    expect(() => prepareDraftSubmission(saved.ref, originalPrd, architecture)).toThrow();
  } finally {
    if (previousDb === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = previousDb;
    rmSync(root, { recursive: true, force: true });
  }
});