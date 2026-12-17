// DOG Tier 0 version one.
import { isConceptKind, type ConceptKind } from './meta';

type LegacyConceptKind = Exclude<ConceptKind, 'people'>;
const isLegacyConceptKind = (value: unknown): value is LegacyConceptKind =>
  isConceptKind(value) && value !== 'people';

export interface Concept {
  id: string;
  kind: LegacyConceptKind;
  term: string;
  context?: string;
  aggregate?: string;
  root?: string;
  attributes?: { [key: string]: string };
  [key: string]: unknown;
}

export interface DomainModel {
  sdk: 'dog.tier0/v1';
  version: string;
  concepts: readonly Concept[];
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateModel(raw: unknown): DomainModel {
  if (!isRecord(raw) || raw.sdk !== 'dog.tier0/v1' ||
      typeof raw.version !== 'string' || !Array.isArray(raw.concepts)) {
    throw new Error('Invalid model structure');
  }

  const byId = new Map<string, Concept>();
  for (const value of raw.concepts) {
    if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0 ||
        !isLegacyConceptKind(value.kind) || typeof value.term !== 'string') {
      throw new Error('Invalid concept');
    }
    for (const key of ['context', 'aggregate', 'root']) {
      if (key in value && typeof value[key] !== 'string') throw new Error('Invalid reference');
    }
    if ('attributes' in value && (!isRecord(value.attributes) ||
        Object.keys(value.attributes).some(key => typeof (value.attributes as Record<string, unknown>)[key] !== 'string'))) {
      throw new Error('Invalid attributes');
    }
    if (byId.has(value.id)) throw new Error('Duplicate concept ID');
    byId.set(value.id, value as Concept);
  }

  for (const concept of byId.values()) {
    if (concept.kind !== 'context') {
      const context = concept.context === undefined ? undefined : byId.get(concept.context);
      if (!context || context.kind !== 'context') throw new Error('Invalid context reference');
    }
    if (concept.kind === 'aggregate') {
      const root = concept.root === undefined ? undefined : byId.get(concept.root);
      if (!root || root.kind !== 'entity' || root.context !== concept.context) {
        throw new Error('Invalid root reference');
      }
    }
    if (concept.kind === 'command' || concept.kind === 'event' || concept.kind === 'invariant') {
      const aggregate = concept.aggregate === undefined ? undefined : byId.get(concept.aggregate);
      if (!aggregate || aggregate.kind !== 'aggregate' || aggregate.context !== concept.context) {
        throw new Error('Invalid aggregate reference');
      }
    }
  }
  return raw as unknown as DomainModel;
}

function equalValues(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((value, index) => equalValues(value, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a).sort();
  const otherKeys = Object.keys(b).sort();
  return keys.length === otherKeys.length && keys.every((key, index) =>
    key === otherKeys[index] && equalValues(a[key], b[key]));
}

export function diffById<T extends { readonly id: string }>(previous: readonly T[], next: readonly T[]) {
  const oldById = new Map(previous.map(item => [item.id, item]));
  const newById = new Map(next.map(item => [item.id, item]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [id, concept] of newById) {
    if (!oldById.has(id)) added.push(id);
    else if (!equalValues(oldById.get(id), concept)) changed.push(id);
  }
  for (const id of oldById.keys()) if (!newById.has(id)) removed.push(id);
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

export function diffModels(previous: DomainModel, next: DomainModel) {
  const changes = diffById(previous.concepts, next.concepts);
  if (previous.version === next.version) {
    const { concepts: oldConcepts, ...oldMetadata } = previous;
    const { concepts: newConcepts, ...newMetadata } = next;
    if (changes.added.length || changes.changed.length || changes.removed.length || !equalValues(oldMetadata, newMetadata)) {
      throw new Error('Changed model requires a new version');
    }
  }
  return changes;
}
