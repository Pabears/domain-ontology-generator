import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import { hierarchyDeltaSchema, hierarchyReplacements, hierarchyScopeSchema, validateHierarchyScope } from './ontology-hierarchy-patch';
import { modelRelationships } from './ontology-imports';
import { requiredUnknownIdsSchema } from './ontology-unknowns';
import { verifyContract } from './tier0/contract-ast';
import { diffById } from './tier0/v1';
import { emitContract, hasStringEnumerations, maxStringEnumerationValues, validateModel, type DomainModel } from './tier0/v3';

const text = z.string().regex(/\S/);
const actionId = z.string().max(512).regex(/^(?:[A-Za-z0-9_]|[^\u0000-\u007f\s])(?:[A-Za-z0-9._:/-]|[^\u0000-\u007f\s])*$/);
export const ontologyPatchConfig = z.strictObject({
  baseImportSha: z.string().regex(/^[a-f0-9]{64}$/),
  entityId: text,
  nextVersion: text,
  allowedExistingConceptIds: z.array(text).optional(),
  requiredDirectActionIds: z.array(actionId)
    .refine(ids => new Set(ids).size === ids.length, 'Required direct action IDs must be unique').optional(),
  requiredUnknownIds: requiredUnknownIdsSchema.optional(),
  allowStringEnums: z.literal(true).optional(),
  contextHierarchy: hierarchyScopeSchema.optional(),
  createEntity: z.strictObject({ context: text, term: text }).optional(),
});

const attributes = z.array(z.strictObject({ key: text, value: z.string() }));
const primitiveField = z.strictObject({ name: text, type: z.enum(['string', 'number', 'boolean']) });
const referenceField = z.strictObject({ name: text, type: z.literal('ref'), concept: text });
const enumField = z.strictObject({ name: text, type: z.literal('enum'), values: z.array(z.string())
  .min(1).max(maxStringEnumerationValues).refine(values => new Set(values).size === values.length, 'Enum values must be unique') });
const legacyField = z.union([primitiveField, referenceField]);
const finiteField = z.union([primitiveField, referenceField, enumField]);
const machineField = z.strictObject({ name: text, type: z.enum(['string', 'number', 'boolean']) });
const machineGuard = z.union([
  z.strictObject({ op: z.literal('always') }),
  z.strictObject({ op: z.enum(['eq', 'ne']), entityField: text, inputField: text }),
  z.strictObject({ op: z.enum(['eq', 'ne']), inputValue: z.boolean(), inputField: text }),
]);
const machineRule = z.strictObject({ id: text, from: text, command: text, guard: machineGuard, to: text, outcome: text,
  sourceRefs: z.array(text).min(1).max(12).refine(ids => new Set(ids).size === ids.length, 'Rule source references must be unique') });
const machine = z.strictObject({ id: text, aggregate: text,
  status: z.enum(['active', 'experimental', 'proposed', 'historical']),
  states: z.array(text), fields: z.array(machineField), rules: z.array(machineRule) });
const concept = { id: text, term: text, context: text, attributes };
const relationshipCore = { id: text, from: text, to: text, verb: text };
const relationshipMetadata = z.array(z.strictObject({ key: text, value: z.string() }));
const relationship = z.union([
  z.strictObject({ ...relationshipCore, evidenceClass: text.nullable() }),
  z.strictObject({ ...relationshipCore, evidenceClass: text.nullable(), metadata: relationshipMetadata }),
]);
const relationshipCoreKeys = new Set(['id', 'from', 'to', 'verb', 'evidenceClass']);

// Arrays keep every object closed in the model provider's structured output schema.
function deltaSchema<T extends typeof legacyField | typeof finiteField>(field: T) {
  const fields = z.array(field);
  return z.strictObject({
    concepts: z.array(z.discriminatedUnion('kind', [
      z.strictObject({ ...concept, kind: z.literal('entity') }),
      z.strictObject({ ...concept, kind: z.literal('valueObject') }),
      z.strictObject({ ...concept, kind: z.literal('aggregate'), root: text }),
      z.strictObject({ ...concept, kind: z.literal('command'), aggregate: text, input: fields, output: fields, writes: z.array(text) }),
      z.strictObject({ ...concept, kind: z.literal('event'), aggregate: text, payload: fields }),
      z.strictObject({ ...concept, kind: z.literal('invariant'), aggregate: text, judge: text.nullable() }),
    ])),
    relationships: z.array(relationship),
  });
}

export const ontologyDeltaSchema = deltaSchema(legacyField);
export const ontologyEnumDeltaSchema = deltaSchema(finiteField).extend({ machines: z.array(machine).optional() });
const hierarchy = { hierarchy: hierarchyDeltaSchema.optional() };
export const nativeOntologyDeltaSchema = ontologyEnumDeltaSchema.extend(hierarchy);
const nativeLegacyDeltaSchema = ontologyDeltaSchema.extend({ ...hierarchy, machines: z.array(machine).optional() });
type EnumOptIn = Pick<z.infer<typeof ontologyPatchConfig>, 'allowStringEnums'>;

export function ontologyDeltaSchemaFor(config: EnumOptIn) {
  return config.allowStringEnums ? nativeOntologyDeltaSchema : nativeLegacyDeltaSchema;
}

export function assertOntologyEnumBaseOptIn(base: DomainModel, config: EnumOptIn): void {
  if (!config.allowStringEnums && hasStringEnumerations(base)) {
    throw new Error('ONTOLOGY_ENUM_BASE_REQUIRES_OPT_IN');
  }
}

type Concept = DomainModel['concepts'][number];
type Proposal = z.infer<typeof ontologyEnumDeltaSchema>['concepts'][number];
type Relationship = ReturnType<typeof modelRelationships>[number];

function unique(values: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
}

type PatchConfig = z.infer<typeof ontologyPatchConfig>;

function parseScope(base: DomainModel, input: unknown) {
  const config = ontologyPatchConfig.parse(input);
  if (config.nextVersion === base.version) throw new Error('An ontology patch requires a new model version');
  if (config.contextHierarchy && (config.createEntity || config.allowedExistingConceptIds || config.requiredDirectActionIds || config.requiredUnknownIds)) {
    throw new Error('A hierarchy order cannot include entity-specific scope constraints');
  }
  return config;
}

function frozenScope(base: DomainModel, config: PatchConfig) {
  const concepts = new Map(base.concepts.map(item => [item.id, item]));
  let entity = concepts.get(config.entityId);
  if (config.createEntity) {
    if (entity) throw new Error(`New ontology entity ID already exists: ${config.entityId}`);
    if (concepts.get(config.createEntity.context)?.kind !== 'context') {
      throw new Error(`Unknown ontology context: ${config.createEntity.context}`);
    }
    entity = { id: config.entityId, kind: 'entity', ...config.createEntity };
    concepts.set(config.entityId, entity);
  }
  if (!entity || entity.kind !== 'entity') throw new Error(`Unknown ontology entity: ${config.entityId}`);
  const allowed = config.allowedExistingConceptIds ?? [];
  unique(allowed, 'allowed existing concept');
  const directLinks = modelRelationships(base);
  const allowedCommands: string[] = [];
  for (const id of allowed) {
    const item = concepts.get(id);
    if (item?.kind === 'command') {
      allowedCommands.push(id);
    } else if (item?.kind === 'valueObject' && directLinks.some(link =>
      (link.from === entity.id && link.to === id) || (link.from === id && link.to === entity.id))) {
      // An existing value object may be revised, but must not become a relationship anchor.
    } else {
      throw new Error(`Allowlist requires an existing command or directly linked value object: ${id}`);
    }
  }
  const aggregates = new Set(base.concepts.filter(item => item.kind === 'aggregate' && item.root === entity.id).map(item => item.id));
  const anchors = new Set([entity.id, ...allowedCommands, ...aggregates]);
  for (const item of base.concepts) {
    if ('aggregate' in item && aggregates.has(item.aggregate)) anchors.add(item.id);
  }
  return { config, concepts, entity, allowed: new Set(allowed), aggregates, anchors };
}

export function validateOntologyPatchScope(base: DomainModel, config: unknown): void {
  const model = validateModel(base);
  const scope = parseScope(model, config);
  if (scope.contextHierarchy) validateHierarchyScope(model, scope.entityId, scope.contextHierarchy);
  else frozenScope(model, scope);
  assertOntologyEnumBaseOptIn(model, scope);
}

function applyUpserts<T extends { readonly id: string }, U extends { readonly id: string }>(base: readonly T[], added: readonly U[]) {
  const upserts = new Map(added.map(item => [item.id, item]));
  const ids = new Set(base.map(item => item.id));
  const insertions = added.filter(item => !ids.has(item.id)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return [...base.map(item => upserts.get(item.id) ?? item), ...insertions];
}

function fieldMap(entries: z.infer<typeof finiteField>[], label: string) {
  unique(entries.map(item => item.name), label);
  return Object.fromEntries(entries.map(({ name, ...field }) => [name,
    field.type === 'ref' || field.type === 'enum' ? field : field.type]));
}

function modelConcept(proposal: Proposal, original?: Concept) {
  const { attributes, ...body } = proposal;
  const result = { ...original, ...body } as { id: string } & Record<string, unknown>;
  unique(attributes.map(item => item.key), `${proposal.id} attribute`);
  if (attributes.length) result.attributes = { ...original?.attributes, ...Object.fromEntries(attributes.map(item => [item.key, item.value])) };
  if (proposal.kind === 'command') {
    result.input = fieldMap(proposal.input, `${proposal.id} input field`);
    result.output = fieldMap(proposal.output, `${proposal.id} output field`);
    if (!proposal.writes.length && (!original || !('writes' in original))) delete result.writes;
  }
  if (proposal.kind === 'event') result.payload = fieldMap(proposal.payload, `${proposal.id} payload field`);
  if (proposal.kind === 'invariant' && proposal.judge === null) delete result.judge;
  return result;
}

function touches(anchors: ReadonlySet<string>, link: Relationship): boolean {
  return anchors.has(link.from) || anchors.has(link.to);
}

export function directRelationshipsByTarget(links: Iterable<Relationship>, entityId: string) {
  const byTarget = new Map<string, Relationship[]>();
  for (const link of links) {
    if (link.from !== entityId && link.to !== entityId) continue;
    const target = link.from === entityId ? link.to : link.from;
    const related = byTarget.get(target);
    if (related) related.push(link);
    else byTarget.set(target, [link]);
  }
  return byTarget;
}

function assertRequiredDirectActions(
  model: DomainModel, links: readonly Relationship[], entityId: string,
  aggregates: ReadonlySet<string>, ids: readonly string[],
): void {
  if (!ids.length) return;
  const concepts = new Map(model.concepts.map(item => [item.id, item]));
  const related = directRelationshipsByTarget(links, entityId);
  const failures: string[] = [];
  for (const id of ids) {
    const action = concepts.get(id);
    if (!action) failures.push(`${id}: missing command`);
    else if (action.kind !== 'command') failures.push(`${id}: expected command, found ${action.kind}`);
    else if (!aggregates.has(action.aggregate)) failures.push(`${id}: command is outside ${entityId} ownership`);
    else if (!related.has(id)) failures.push(`${id}: missing direct relationship to ${entityId}`);
  }
  if (failures.length) throw new Error(`Required direct actions not satisfied: ${failures.join('; ')}`);
}

export function buildOntologyPatch(baseModel: DomainModel, config: unknown, delta: unknown) {
  const base = validateModel(baseModel);
  const baseLinks = modelRelationships(base);
  const patch = parseScope(base, config);
  const proposal = ontologyDeltaSchemaFor(patch).parse(delta);
  if (patch.contextHierarchy) {
    if (!proposal.hierarchy || proposal.concepts.length || proposal.relationships.length || proposal.machines?.length) {
      throw new Error('A hierarchy order requires a hierarchy delta and empty concept, relationship and machine upserts');
    }
    const replacements = hierarchyReplacements(base, patch.entityId, patch.contextHierarchy, proposal.hierarchy);
    const model = validateModel({ ...base, version: patch.nextVersion, concepts: applyUpserts(base.concepts, replacements) });
    return finalizePatch(base, model, baseLinks, modelRelationships(model));
  }
  if (proposal.hierarchy) throw new Error('A hierarchy delta requires a frozen context hierarchy scope');
  const scope = frozenScope(base, patch);
  unique(proposal.concepts.map(item => item.id), 'ontology concept upsert');
  unique(proposal.relationships.map(item => item.id), 'ontology relationship upsert');
  unique((proposal.machines ?? []).map(item => item.id), 'ontology machine upsert');
  if (scope.config.createEntity && !proposal.concepts.some(item => item.id === scope.entity.id)) {
    throw new Error(`New ontology entity must be declared in the candidate: ${scope.entity.id}`);
  }

  const aggregates = new Set(scope.aggregates);
  for (const item of proposal.concepts) {
    if (item.kind === 'aggregate' && !scope.concepts.has(item.id) && item.root === scope.entity.id && item.context === scope.entity.context) {
      aggregates.add(item.id);
    }
  }
  const anchors = new Set(scope.anchors);
  const values: string[] = [];
  const machineCommands = new Set(base.machines.flatMap(machine => machine.rules.map(rule => rule.command)));
  const replacements = proposal.concepts.map(item => {
    const original = scope.concepts.get(item.id);
    if (original) {
      if (item.id !== scope.entity.id && !scope.allowed.has(item.id)) throw new Error(`Concept outside ontology patch scope: ${item.id}`);
      if (item.kind !== original.kind || item.context !== original.context ||
          (scope.config.createEntity && item.id === scope.entity.id && item.term !== scope.config.createEntity.term) ||
          (item.kind === 'command' && (original.kind !== 'command' || item.aggregate !== original.aggregate))) {
        throw new Error(`Cannot change concept identity or ownership: ${item.id}`);
      }
    } else {
      if (item.context !== scope.entity.context || item.kind === 'entity' ||
          (item.kind === 'aggregate' && !aggregates.has(item.id)) ||
          ('aggregate' in item && !aggregates.has(item.aggregate))) {
        throw new Error(`Concept outside ontology patch scope: ${item.id}`);
      }
      if (item.kind === 'valueObject') values.push(item.id);
      else anchors.add(item.id);
    }

    const replacement = modelConcept(item, original);
    if (item.kind === 'command') {
      const originalWrites = original && 'writes' in original && Array.isArray(original.writes) ? original.writes : [];
      if (item.writes.some(id => !aggregates.has(id) && !originalWrites.includes(id))) {
        throw new Error(`Command writes outside ontology patch scope: ${item.id}`);
      }
      if (original?.kind === 'command' && machineCommands.has(item.id) &&
          (!isDeepStrictEqual(original.input, replacement.input) || !isDeepStrictEqual(original.output, replacement.output) ||
           !isDeepStrictEqual(originalWrites, item.writes))) {
        throw new Error(`Cannot change a state machine command contract: ${item.id}`);
      }
    }
    return replacement;
  });

  const originalLinks = new Map(baseLinks.map(link => [link.id, link]));
  const touchedValues = new Set<string>();
  const linkReplacements = proposal.relationships.map(proposed => {
    const { id, from, to, verb, evidenceClass } = proposed;
    const link = { id, from, to, verb };
    const metadata = 'metadata' in proposed ? proposed.metadata : undefined;
    const original = originalLinks.get(link.id);
    if (!touches(anchors, link) || (original && !touches(scope.anchors, original))) {
      throw new Error(`Relationship outside ontology patch scope: ${link.id}`);
    }
    if (original && (original.from !== link.from || original.to !== link.to)) {
      throw new Error(`Cannot change relationship endpoints: ${link.id}`);
    }
    touchedValues.add(link.from);
    touchedValues.add(link.to);
    if (original && metadata === undefined && Object.keys(original).some(key => !relationshipCoreKeys.has(key))) {
      throw new Error(`Relationship metadata replacement required: ${link.id}`);
    }
    if (metadata !== undefined) {
      unique(metadata.map(item => item.key), `${link.id} relationship metadata`);
      for (const { key } of metadata) {
        if (relationshipCoreKeys.has(key)) throw new Error(`Relationship metadata cannot override core field: ${link.id}.${key}`);
      }
      return { ...link, ...(evidenceClass === null ? {} : { evidenceClass }),
        ...Object.fromEntries(metadata.map(({ key, value }) => [key, value])) };
    }
    return { ...original, ...link, ...(evidenceClass === null ? {} : { evidenceClass }) };
  });
  for (const id of values) {
    if (!touchedValues.has(id)) throw new Error(`Value object must link to the entity scope: ${id}`);
  }

  const originalMachines = new Map(base.machines.map(item => [item.id, item]));
  const ruleOwner = new Map(base.machines.flatMap(item => item.rules.map(rule => [rule.id, item.id] as const)));
  const reserved = new Set([
    ...base.concepts.map(item => item.id), ...baseLinks.map(item => item.id),
    ...proposal.concepts.map(item => item.id), ...proposal.relationships.map(item => item.id),
  ]);
  for (const item of base.machines) {
    if (!(proposal.machines ?? []).some(proposed => proposed.id === item.id)) {
      reserved.add(item.id);
      for (const rule of item.rules) reserved.add(rule.id);
    }
  }
  const machineIds = new Set<string>();
  const ruleIds = new Set<string>();
  const machineReplacements = (proposal.machines ?? []).map(item => {
    const original = originalMachines.get(item.id);
    if (!aggregates.has(item.aggregate) || (original && original.aggregate !== item.aggregate)) {
      throw new Error(`Machine outside ontology patch scope: ${item.id}`);
    }
    if (reserved.has(item.id) || ruleIds.has(item.id)) throw new Error(`Ontology machine ID collision: ${item.id}`);
    machineIds.add(item.id);
    unique(item.fields.map(field => field.name), `${item.id} machine field`);
    unique(item.rules.map(rule => rule.id), `${item.id} machine rule`);
    for (const rule of item.rules) {
      if (reserved.has(rule.id) || machineIds.has(rule.id) || ruleIds.has(rule.id) ||
          (ruleOwner.has(rule.id) && ruleOwner.get(rule.id) !== item.id)) {
        throw new Error(`Ontology rule ID collision: ${rule.id}`);
      }
      ruleIds.add(rule.id);
    }
    return { id: item.id, aggregate: item.aggregate, status: item.status, states: item.states,
      fields: Object.fromEntries(item.fields.map(field => [field.name, field.type])), rules: item.rules };
  });
  for (const id of machineIds) if (ruleIds.has(id)) throw new Error(`Ontology machine ID collision: ${id}`);

  const model = validateModel({
    ...base,
    version: scope.config.nextVersion,
    concepts: applyUpserts(base.concepts, replacements),
    ...(linkReplacements.length ? { relationships: applyUpserts(baseLinks, linkReplacements) } : {}),
    machines: applyUpserts(base.machines, machineReplacements),
  });
  const links = modelRelationships(model);
  assertRequiredDirectActions(model, links, scope.entity.id, aggregates, scope.config.requiredDirectActionIds ?? []);
  return finalizePatch(base, model, baseLinks, links);
}

function finalizePatch(base: DomainModel, model: DomainModel, baseLinks: readonly Relationship[], links: readonly Relationship[]) {
  const diff = { concepts: diffById(base.concepts, model.concepts), relationships: diffById(baseLinks, links),
    machines: diffById(base.machines, model.machines) };
  if (![diff.concepts, diff.relationships, diff.machines].some(change => change.added.length || change.changed.length)) {
    throw new Error('Ontology patch contains no concept, relationship or machine changes');
  }
  const source = emitContract(model);
  verifyContract(source, model);
  return { model, source, diff };
}
