import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import { modelRelationships, readOntologyImport } from './ontology-imports';
import { projectJsonReferenceSchema, readVerifiedProjectJson } from './project-json';
import { verifyContract } from './tier0/contract-ast';
import { conceptKinds, fieldTypes } from './tier0/meta';
import { maxStringEnumerationValues, type DomainModel, type FieldType } from './tier0/v3';

const word = z.string().min(1).max(512).regex(/\S/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const field = z.union([
  z.enum(fieldTypes),
  z.strictObject({ type: z.literal('ref'), concept: word }),
  z.strictObject({
    type: z.literal('enum'),
    values: z.array(z.string().max(512)).min(1).max(maxStringEnumerationValues)
      .refine(values => new Set(values).size === values.length, 'Enum values must be unique'),
  }),
]);
const fieldMap = z.record(word, field).refine(fields => Object.keys(fields).length <= 64, 'Too many expected fields');
const match = z.enum(['subset', 'exact']).optional();
const pair = { from: word, to: word };
const guard = z.union([
  z.strictObject({ op: z.literal('always') }),
  z.strictObject({ op: z.enum(['eq', 'ne']), entityField: word, inputField: word }),
  z.strictObject({ op: z.enum(['eq', 'ne']), inputValue: z.boolean(), inputField: word }),
]);
const machineRule = z.strictObject({ id: word, ...pair, command: word, outcome: word, guard,
  sourceRefs: z.array(word).min(1).max(12).optional() });
const machineFields = z.record(word, z.enum(['string', 'number', 'boolean']))
  .refine(fields => Object.keys(fields).length <= 64, 'Too many machine fields');
const check = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('concept'), id: word, conceptKind: z.enum([...conceptKinds, 'function']) }),
  z.strictObject({ kind: z.literal('contextParent'), id: word, parent: word.nullable() }),
  z.strictObject({ kind: z.literal('contextOwner'), id: word, owner: word }),
  z.strictObject({ kind: z.literal('contextMember'), id: word, context: word }),
  z.strictObject({ kind: z.literal('relationship'), id: word, ...pair, evidenceClass: word.optional() }),
  z.strictObject({ kind: z.literal('forbiddenRelationship'), ...pair }),
  z.strictObject({
    kind: z.literal('command'), id: word, input: fieldMap.optional(), output: fieldMap.optional(),
    writes: z.array(word).max(64).refine(ids => new Set(ids).size === ids.length, 'Write IDs must be unique').optional(), match,
  }),
  z.strictObject({ kind: z.literal('event'), id: word, payload: fieldMap, match }),
  z.strictObject({ kind: z.literal('transition'), machine: word, id: word, ...pair, command: word, outcome: word, guard: guard.optional() }),
  z.strictObject({ kind: z.literal('machine'), id: word, aggregate: word,
    status: z.enum(['active', 'experimental', 'proposed', 'historical']).optional(), states: z.array(word).max(64),
    fields: machineFields, rules: z.array(machineRule).min(1).max(128) }),
]);

export const ontologyQualitySuiteSchema = z.strictObject({
  schema: z.literal('dog.ontology-quality/v1'),
  id: word,
  cases: z.array(z.strictObject({
    id: word,
    question: z.string().min(1).max(1000).regex(/\S/),
    sources: z.array(z.string().min(1).max(1000).regex(/\S/)).min(1).max(12),
    checks: z.array(check).min(1).max(64),
  })).min(1).max(100)
    .refine(cases => new Set(cases.map(item => item.id)).size === cases.length, 'Quality case IDs must be unique')
    .refine(cases => cases.reduce((sum, item) => sum + item.checks.length, 0) <= 400, 'Quality suite exceeds 400 checks'),
});

export const frozenOntologyQualitySchema = z.strictObject({
  source: projectJsonReferenceSchema,
  suite: ontologyQualitySuiteSchema,
});
type FrozenQuality = z.infer<typeof frozenOntologyQualitySchema>;
type Check = z.infer<typeof check>;

export const qualityReceiptSchema = z.strictObject({
  suiteId: word, suiteSha256: sha256,
  cases: z.number().int().positive(), checks: z.number().int().positive(),
});

export function readOntologyQualitySuite(root: string, reference: z.infer<typeof projectJsonReferenceSchema>): FrozenQuality {
  const source = projectJsonReferenceSchema.parse(reference);
  const suite = ontologyQualitySuiteSchema.parse(readVerifiedProjectJson(root, source, 128 * 1024, 'Quality suite'));
  return { source, suite };
}

function fieldsMatch(expected: z.infer<typeof fieldMap> | undefined,
  actual: Readonly<Record<string, FieldType>>, exact: boolean): boolean {
  if (expected === undefined) return true;
  if (exact && Object.keys(expected).length !== Object.keys(actual).length) return false;
  return Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && isDeepStrictEqual(value, actual[key]));
}

export function evaluateOntologyQuality(model: DomainModel, frozen: FrozenQuality) {
  const concepts = new Map(model.concepts.map(concept => [concept.id, concept]));
  const links = modelRelationships(model);
  const relationships = new Map(links.map(link => [link.id, link]));
  const outgoing = new Map<string, Set<string>>();
  for (const link of links) {
    const targets = outgoing.get(link.from) ?? new Set<string>();
    targets.add(link.to);
    outgoing.set(link.from, targets);
  }
  const machines = new Map(model.machines.map(machine => [machine.id, machine]));

  function issue(expected: Check): string | undefined {
    switch (expected.kind) {
      case 'concept':
        if (concepts.get(expected.id)?.kind !== expected.conceptKind) return 'missingConceptOrWrongKind';
        return;
      case 'contextParent': {
        const node = concepts.get(expected.id);
        if (node?.kind !== 'context' || node.parent !== expected.parent) return 'contextParentMismatch';
        return;
      }
      case 'contextOwner': {
        const node = concepts.get(expected.id);
        if (node?.kind !== 'context' || node.owner !== expected.owner) return 'contextOwnerMismatch';
        return;
      }
      case 'contextMember': {
        const node = concepts.get(expected.id);
        if (!node || node.kind === 'context' || node.kind === 'people' || node.context !== expected.context) {
          return 'contextMembershipMismatch';
        }
        return;
      }
      case 'relationship': {
        const link = relationships.get(expected.id);
        if (!link) return 'missingRelationship';
        if (link.from !== expected.from || link.to !== expected.to) return 'wrongDirectionOrEndpoint';
        if (expected.evidenceClass !== undefined && (!('evidenceClass' in link) || link.evidenceClass !== expected.evidenceClass)) {
          return 'wrongEvidenceClass';
        }
        return;
      }
      case 'forbiddenRelationship':
        if (!concepts.has(expected.from) || !concepts.has(expected.to)) return 'missingForbiddenRelationshipEndpoint';
        if (outgoing.get(expected.from)?.has(expected.to)) return 'forbiddenRelationshipPresent';
        return;
      case 'command': {
        const command = concepts.get(expected.id);
        if (command?.kind !== 'command') return 'missingCommand';
        const exact = expected.match === 'exact';
        if (!fieldsMatch(expected.input, command.input, exact)) return 'commandInputMismatch';
        if (!fieldsMatch(expected.output, command.output, exact)) return 'commandOutputMismatch';
        if (expected.writes && !isDeepStrictEqual([...expected.writes].sort(), [...(command.writes ?? [])].sort())) {
          return 'commandWriteSetMismatch';
        }
        return;
      }
      case 'event': {
        const event = concepts.get(expected.id);
        if (event?.kind !== 'event') return 'missingEvent';
        if (!fieldsMatch(expected.payload, event.payload, expected.match === 'exact')) return 'eventPayloadMismatch';
        return;
      }
      case 'transition': {
        const rule = machines.get(expected.machine)?.rules.find(({ id }) => id === expected.id);
        if (!rule) return 'missingMachineRule';
        if (rule.from !== expected.from || rule.to !== expected.to ||
            rule.command !== expected.command || rule.outcome !== expected.outcome) return 'machineRuleMismatch';
        if (expected.guard && !isDeepStrictEqual(rule.guard, expected.guard)) return 'machineGuardMismatch';
        return;
      }
      case 'machine': {
        const machine = machines.get(expected.id);
        if (!machine) return 'missingMachine';
        if (machine.aggregate !== expected.aggregate || machine.status !== expected.status ||
            !isDeepStrictEqual(machine.states, expected.states) ||
            !isDeepStrictEqual(machine.fields, expected.fields) || !isDeepStrictEqual(machine.rules, expected.rules)) {
          return 'machineContractMismatch';
        }
        return;
      }
    }
  }

  const cases = frozen.suite.cases.map(({ id, checks }) => {
    const failures = checks.flatMap((expected, index) => {
      const code = issue(expected);
      return code ? [{ index, kind: expected.kind, subject: 'id' in expected ? expected.id : `${expected.from} → ${expected.to}`, code }] : [];
    });
    return {
      id, outcome: failures.length ? 'failed' as const : 'passed' as const,
      checks: checks.length, failedChecks: failures.length, failures: failures.slice(0, 12),
    };
  });
  const failedCases = cases.filter(item => item.outcome === 'failed').length;
  return {
    suiteId: frozen.suite.id, suiteSha256: frozen.source.sha256,
    outcome: failedCases ? 'failed' as const : 'passed' as const,
    counts: { cases: cases.length, checks: cases.reduce((sum, item) => sum + item.checks, 0), failedCases },
    cases,
  };
}

export function requireOntologyQuality(model: DomainModel, frozen: FrozenQuality) {
  const report = evaluateOntologyQuality(model, frozen);
  if (report.outcome === 'failed') {
    const issues = report.cases.filter(item => item.outcome === 'failed').slice(0, 3)
      .map(({ id, failures }) => `${id}/${failures[0]!.code}`).join(', ');
    throw new Error(`ONTOLOGY_QUALITY_FAILED: ${report.counts.failedCases} cases; ${issues}`);
  }
  return {
    suiteId: report.suiteId, suiteSha256: report.suiteSha256,
    cases: report.counts.cases, checks: report.counts.checks,
  };
}

export function checkImportedOntologyQuality(root: string, importSha: string, reference: z.infer<typeof projectJsonReferenceSchema>) {
  const { model, contractSource, contractSha, project, source } = readOntologyImport(root, importSha);
  verifyContract(contractSource, model);
  const report = evaluateOntologyQuality(model, readOntologyQualitySuite(root, reference));
  return {
    project, importSha, modelSha256: source.sha256, modelVersion: model.version, contractSha,
    scope: 'staticOntologyContract', businessEvidence: 'independentReviewRequired',
    ...report,
  };
}
