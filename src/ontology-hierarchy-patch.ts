import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import { modelRelationships } from './ontology-imports';
import type { DomainModel } from './tier0/v3';

const id = z.string().regex(/\S/);
const ids = z.array(id).refine(items => new Set(items).size === items.length, 'Hierarchy scope IDs must be unique');

export const hierarchyScopeSchema = z.strictObject({ contextIds: ids, assignmentIds: ids, peopleIds: ids.optional() });
export const hierarchyDeltaSchema = z.strictObject({
  contexts: z.array(z.strictObject({
    id, parent: id.nullable().optional(), term: id.optional(),
    owner: id.nullable().optional(),
    attributes: z.array(z.strictObject({ key: id, value: z.string() })).optional(),
  })),
  assignments: z.array(z.strictObject({ id, context: id })),
  people: z.array(z.strictObject({
    id, term: id.optional(), attributes: z.array(z.strictObject({ key: id, value: z.string() })).optional(),
  })).optional(),
});

type Scope = z.infer<typeof hierarchyScopeSchema>;

export function validateHierarchyScope(base: DomainModel, focus: string, scope: Scope) {
  const concepts = new Map(base.concepts.map(item => [item.id, item]));
  const reserved = new Set([
    ...modelRelationships(base).map(item => item.id),
    ...base.machines.flatMap(item => [item.id, ...item.rules.map(rule => rule.id)]),
  ]);
  if (!scope.contextIds.includes(focus) && concepts.get(focus)?.kind !== 'context') {
    throw new Error(`Unknown hierarchy focus context: ${focus}`);
  }
  if (!scope.contextIds.length && !scope.assignmentIds.length && !scope.peopleIds?.length) {
    throw new Error('Empty context hierarchy scope');
  }
  const allIds = [...scope.contextIds, ...scope.assignmentIds, ...(scope.peopleIds ?? [])];
  if (new Set(allIds).size !== allIds.length) throw new Error('Overlapping hierarchy scope IDs');
  for (const id of scope.contextIds) {
    if (reserved.has(id) || (concepts.has(id) && concepts.get(id)?.kind !== 'context')) {
      throw new Error(`Hierarchy context ID collision: ${id}`);
    }
  }
  for (const id of scope.assignmentIds) {
    const item = concepts.get(id);
    if (!item || item.kind === 'context' || item.kind === 'people') {
      throw new Error(`Expected an existing concept with a context: ${id}`);
    }
  }
  for (const id of scope.peopleIds ?? []) {
    if (reserved.has(id) || (concepts.has(id) && concepts.get(id)?.kind !== 'people')) {
      throw new Error(`Hierarchy people ID collision: ${id}`);
    }
  }
  return concepts;
}

function requireExactIds(items: readonly { id: string }[], frozen: readonly string[], label: string) {
  const ids = new Set(items.map(item => item.id));
  if (items.length !== ids.size || ids.size !== frozen.length || frozen.some(id => !ids.has(id))) {
    throw new Error(`Hierarchy ${label} must match the frozen IDs exactly`);
  }
}

export function hierarchyReplacements(base: DomainModel, focus: string, scope: Scope, edits: z.infer<typeof hierarchyDeltaSchema>) {
  const concepts = validateHierarchyScope(base, focus, scope);
  requireExactIds(edits.contexts, scope.contextIds, 'contexts');
  requireExactIds(edits.assignments, scope.assignmentIds, 'assignments');
  requireExactIds(edits.people ?? [], scope.peopleIds ?? [], 'people');
  const people = (edits.people ?? []).map(({ id, term, attributes }) => {
    const original = concepts.get(id);
    const metadata = attributes === undefined ? undefined : Object.fromEntries(attributes.map(item => [item.key, item.value]));
    if (metadata && Object.keys(metadata).length !== attributes?.length) throw new Error(`Duplicate people attribute: ${id}`);
    if (original?.kind === 'people') {
      if (term === undefined && metadata === undefined) throw new Error(`Existing people concept is unchanged: ${id}`);
      const next = { ...original, ...(term !== undefined && { term }),
        ...(metadata !== undefined && { attributes: { ...original.attributes, ...metadata } }) };
      if (isDeepStrictEqual(next, original)) throw new Error(`Existing people concept is unchanged: ${id}`);
      return next;
    }
    if (!term) throw new Error(`A new people concept needs a term: ${id}`);
    return { id, kind: 'people' as const, term, ...(metadata !== undefined && { attributes: metadata }) };
  });
  const nodes = edits.contexts.map(({ id, parent, term, attributes, owner }) => {
    const original = concepts.get(id);
    if (original?.kind === 'context') {
      if (term !== undefined || attributes !== undefined) throw new Error(`Existing hierarchy context permits only a parent edit or owner edit: ${id}`);
      const next = { ...original, ...(parent !== undefined && { parent }) };
      if (owner === null) delete (next as { owner?: string }).owner;
      else if (owner !== undefined) (next as { owner?: string }).owner = owner;
      if (isDeepStrictEqual(next, original)) throw new Error(`Hierarchy context parent and owner are unchanged: ${id}`);
      return next;
    }
    if (!term) throw new Error(`A new context needs a term: ${id}`);
    if (parent === undefined) throw new Error(`A new context needs a parent: ${id}`);
    const metadata = Object.fromEntries((attributes ?? []).map(item => [item.key, item.value]));
    if (Object.keys(metadata).length !== (attributes?.length ?? 0)) throw new Error(`Duplicate context attribute: ${id}`);
    return { id, kind: 'context' as const, term, parent,
      ...(owner && { owner }), ...(attributes?.length && { attributes: metadata }) };
  });
  const members = edits.assignments.map(({ id, context }) => {
    const member = concepts.get(id)!;
    if (member.kind === 'context' || member.kind === 'people') throw new Error(`Hierarchy assignment is not a member: ${id}`);
    if (member.context === context) throw new Error(`Hierarchy concept context is unchanged: ${id}`);
    return { ...member, context };
  });
  return [...people, ...nodes, ...members];
}
