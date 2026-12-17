import { z } from 'zod/v4';
import { modelRelationships } from './ontology-imports';
import type { DomainModel } from './tier0/v3';

const stableId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/);
const maxUnknowns = 24;
export const requiredUnknownIdsSchema = z.array(stableId).max(maxUnknowns)
  .refine(ids => new Set(ids).size === ids.length, 'Required ontology unknown IDs must be unique');
const text = (max: number) => z.string().max(max).trim().min(1);

export const ontologyUnknownsSchema = z.array(z.strictObject({
  id: stableId,
  status: z.literal('unknown'),
  kind: z.enum(['concept', 'relationship', 'action', 'machine', 'transition']),
  objectId: z.string().max(512).regex(/\S/),
  machineId: z.string().max(512).regex(/\S/).optional(),
  aggregateId: z.string().max(512).regex(/\S/).optional(),
  field: text(160).nullable(),
  scope: text(160),
  reason: text(512),
  neededEvidence: text(512),
  sourceRefs: z.array(text(240)).max(12),
})).max(maxUnknowns);

export type OntologyUnknown = z.infer<typeof ontologyUnknownsSchema>[number];

export function assertRequiredOntologyUnknownIds(items: unknown, requiredIds: readonly string[] = []): void {
  if (!requiredIds.length) return;
  const ids = new Set(ontologyUnknownsSchema.parse(items === undefined ? [] : items).map(item => item.id));
  const missing = requiredIds.filter(id => !ids.has(id)).sort();
  if (missing.length) throw new Error('Missing required ontology unknown IDs: ' + missing.join(', '));
}

interface ValidationScope {
  entityId: string;
  base: DomainModel;
  model: DomainModel;
  affectedConceptIds: readonly string[];
  affectedRelationshipIds: readonly string[];
  affectedMachineIds?: readonly string[];
}

type Relationship = ReturnType<typeof modelRelationships>[number];

function touches(anchors: ReadonlySet<string>, link: Relationship): boolean {
  return anchors.has(link.from) || anchors.has(link.to);
}

function snapshotScope(model: DomainModel, entityId: string) {
  const concepts = new Map(model.concepts.map(concept => [concept.id, concept]));
  const links = modelRelationships(model);
  const entity = concepts.get(entityId);
  const anchors = new Set<string>();
  const values = new Set<string>();
  const ownedAggregates = new Set<string>();
  if (entity?.kind === 'entity') {
    anchors.add(entityId);
    const aggregates = new Set(model.concepts
      .filter(concept => concept.kind === 'aggregate' && concept.root === entityId && concept.context === entity.context)
      .map(concept => concept.id));
    for (const id of aggregates) anchors.add(id);
    for (const id of aggregates) ownedAggregates.add(id);
    for (const concept of model.concepts) {
      if ('aggregate' in concept && aggregates.has(concept.aggregate)) anchors.add(concept.id);
    }
    for (const link of links) {
      if (!touches(anchors, link)) continue;
      const other = concepts.get(anchors.has(link.from) ? link.to : link.from);
      if (other?.kind === 'valueObject' && other.context === entity.context) values.add(other.id);
    }
  }
  return {
    entity,
    concepts,
    relationships: new Map(links.map(link => [link.id, link])),
    machines: new Map(model.machines.map(machine => [machine.id, machine])),
    ownsMachine: (id: string) => model.machines.some(machine => machine.id === id && ownedAggregates.has(machine.aggregate)),
    ownsAggregate: (id: string) => ownedAggregates.has(id),
    ownsConcept: (id: string) => anchors.has(id) || values.has(id),
    ownsLink: (link: Relationship) => touches(anchors, link),
    reservedIds: new Set([...concepts.keys(), ...links.map(link => link.id),
      ...model.machines.flatMap(machine => [machine.id, ...machine.rules.map(rule => rule.id)])]),
  };
}

export function validateOntologyUnknowns(items: unknown, scope: ValidationScope): OntologyUnknown[] {
  const unknowns = ontologyUnknownsSchema.parse(items);
  if (!unknowns.length) return [];
  const entityId = scope.entityId;
  const before = snapshotScope(scope.base, entityId);
  const after = snapshotScope(scope.model, entityId);
  const affectedConcepts = new Set(scope.affectedConceptIds);
  const affectedLinks = new Set(scope.affectedRelationshipIds);
  const affectedMachines = new Set(scope.affectedMachineIds ?? []);
  if (after.entity?.kind !== 'entity' || (before.entity ? before.entity.kind !== 'entity' : !affectedConcepts.has(entityId))) {
    throw new Error(`Unknown ontology scope entity: ${entityId}`);
  }

  const ids = new Set<string>();
  const subjects = new Set<string>();
  for (const item of unknowns) {
    if (ids.has(item.id)) throw new Error(`Duplicate ontology unknown ID: ${item.id}`);
    ids.add(item.id);
    const { objectId, kind, field } = item;
    const subject = JSON.stringify([kind, item.machineId ?? null, item.aggregateId ?? null, objectId, field, item.scope]);
    if (subjects.has(subject)) throw new Error(`Duplicate ontology unknown subject: ${objectId}`);
    subjects.add(subject);

    if (kind === 'relationship') {
      if (item.machineId !== undefined || item.aggregateId !== undefined) {
        throw new Error(`Ontology unknown relationship cannot specify a machine: ${objectId}`);
      }
      const original = before.relationships.get(objectId);
      const link = after.relationships.get(objectId);
      if (!link && !original && stableId.safeParse(objectId).success &&
          !before.reservedIds.has(objectId) && !after.reservedIds.has(objectId)) {
        // An absent relationship is a pending ID in this entity's scope. It adds no graph edge.
        continue;
      }
      if (!link || !after.ownsLink(link) || (original ? !before.ownsLink(original) : !affectedLinks.has(objectId))) {
        throw new Error(`Ontology unknown relationship is outside ${entityId}: ${objectId}`);
      }
      continue;
    }

    if (kind === 'machine' || kind === 'transition') {
      if ((kind === 'machine' && item.machineId !== undefined) || (kind === 'transition' && !item.machineId)) {
        throw new Error(`Ontology unknown machine binding mismatch: ${objectId}`);
      }
      const machineId = kind === 'machine' ? objectId : item.machineId!;
      const machine = after.machines.get(machineId);
      const original = before.machines.get(machineId);
      const pendingMachine = !machine && item.aggregateId && after.ownsAggregate(item.aggregateId) &&
        stableId.safeParse(machineId).success && !before.reservedIds.has(machineId) && !after.reservedIds.has(machineId);
      const rulePresent = machine?.rules.some(rule => rule.id === objectId) ?? false;
      const pendingRule = kind === 'transition' && !rulePresent && stableId.safeParse(objectId).success &&
        !before.reservedIds.has(objectId) && !after.reservedIds.has(objectId);
      if ((!machine && !pendingMachine) || (machine && (!after.ownsMachine(machineId) ||
          (item.aggregateId !== undefined && item.aggregateId !== machine.aggregate) ||
          (original ? !before.ownsMachine(machineId) : !affectedMachines.has(machineId)))) ||
          (kind === 'transition' && !rulePresent && !pendingRule)) {
        throw new Error(`Ontology unknown machine is outside ${entityId}: ${machineId}/${objectId}`);
      }
      continue;
    }

    if (item.machineId !== undefined || item.aggregateId !== undefined) {
      throw new Error(`Ontology unknown concept cannot specify a machine: ${objectId}`);
    }

    const original = before.concepts.get(objectId);
    const concept = after.concepts.get(objectId);
    if (!concept || !after.ownsConcept(objectId) || (original ? !before.ownsConcept(objectId) : !affectedConcepts.has(objectId))) {
      throw new Error(`Ontology unknown concept is outside ${entityId}: ${objectId}`);
    }
    if ((kind === 'action') !== (concept.kind === 'command')) {
      throw new Error(`Ontology unknown kind does not match ${objectId}: ${kind}`);
    }
  }

  return unknowns.map(item => ({ ...item, sourceRefs: [...new Set(item.sourceRefs)].sort() }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
