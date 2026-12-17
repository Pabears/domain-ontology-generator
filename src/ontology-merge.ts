import { isDeepStrictEqual } from 'node:util';
import { modelRelationships } from './ontology-imports';
import { assertOntologyEnumBaseOptIn, buildOntologyPatch, directRelationshipsByTarget, ontologyDeltaSchemaFor, ontologyPatchConfig } from './ontology-patch';
import { validateModel, type DomainModel } from './tier0/v3';

export interface OntologyMergeConflict {
  kind: 'concept' | 'relationship' | 'machine' | 'model';
  id: string;
  reason: 'concurrent_change' | 'id_collision' | 'dependency_changed' | 'not_applicable';
  detail?: string;
}

type MergeResult = ({ ok: true } & ReturnType<typeof buildOntologyPatch>) |
  { ok: false; conflicts: OntologyMergeConflict[] };

type Concept = DomainModel['concepts'][number];

function index(model: DomainModel) {
  const relationships = modelRelationships(model);
  const idCounts = new Map<string, number>();
  const ids = [
    ...model.concepts.map(item => item.id),
    ...relationships.map(item => item.id),
    ...model.machines.flatMap(machine => [machine.id, ...machine.rules.map(rule => rule.id)]),
  ];
  for (const id of ids) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  return {
    concepts: new Map(model.concepts.map(item => [item.id, item])),
    relationships: new Map(relationships.map(item => [item.id, item])),
    machines: new Map(model.machines.map(item => [item.id, item])),
    idCounts,
  };
}

function referencedConcepts(item: Concept | undefined): string[] {
  if (!item) return [];
  const concept = item as Readonly<Record<string, unknown>>;
  const refs: string[] = [];
  if (item.kind === 'context' && typeof item.parent === 'string') refs.push(item.parent);
  for (const key of ['context', 'aggregate', 'root', 'judge', 'owner']) {
    const id = concept[key];
    if (typeof id === 'string') refs.push(id);
  }
  if (Array.isArray(concept.writes)) refs.push(...concept.writes.filter((id): id is string => typeof id === 'string'));
  for (const key of ['input', 'output', 'payload']) {
    const fields = concept[key];
    if (!fields || typeof fields !== 'object') continue;
    for (const field of Object.values(fields)) {
      if (field && typeof field === 'object' && field.type === 'ref' && typeof field.concept === 'string') {
        refs.push(field.concept);
      }
    }
  }
  return refs;
}

function commandSignature(item: Concept | undefined) {
  if (item?.kind !== 'command') return;
  return { input: item.input, output: item.output, writes: 'writes' in item ? item.writes : [] };
}

export function mergeOntologyPatch(
  approvedBase: DomainModel,
  patchConfig: unknown,
  patchDelta: unknown,
  currentModel: DomainModel,
  nextVersion: string,
): MergeResult {
  const base = validateModel(approvedBase);
  const current = validateModel(currentModel);
  const config = ontologyPatchConfig.parse(patchConfig);
  // Only the frozen base carries the admission requirement. A current head may gain enums concurrently.
  assertOntologyEnumBaseOptIn(base, config);
  const delta = ontologyDeltaSchemaFor(config).parse(patchDelta);
  const nextConfig = ontologyPatchConfig.parse({ ...config, nextVersion });
  if (nextVersion === base.version || nextVersion === current.version) {
    throw new Error('An ontology merge requires a fresh model version');
  }

  // Compare the approved intent against its own base before using the current head.
  const approved = buildOntologyPatch(base, config, delta);
  const before = index(base);
  const after = index(approved.model);
  const active = index(current);
  const conflicts: OntologyMergeConflict[] = [];
  const conceptEdits = delta.hierarchy
    ? [...(delta.hierarchy.people ?? []), ...delta.hierarchy.contexts, ...delta.hierarchy.assignments]
    : delta.concepts;
  const touched = new Set(conceptEdits.map(item => item.id));
  const requiredActions = config.requiredDirectActionIds ?? [];

  const upserts = [
    ['concept', conceptEdits, before.concepts, active.concepts],
    ['relationship', delta.relationships, before.relationships, active.relationships],
    ['machine', delta.machines ?? [], before.machines, active.machines],
  ] as const;
  for (const [kind, entries, original, currentEntries] of upserts) {
    for (const { id } of entries) {
      if (original.has(id)) {
        if (!isDeepStrictEqual(original.get(id), currentEntries.get(id))) {
          conflicts.push({ kind, id, reason: 'concurrent_change' });
        }
      } else if (active.idCounts.has(id) || (after.idCounts.get(id) ?? 0) > 1) {
        conflicts.push({ kind, id, reason: 'id_collision' });
      }
    }
  }

  const roots = new Set([config.entityId, ...requiredActions, ...touched, ...delta.relationships.flatMap(link => [link.from, link.to]),
    ...(delta.machines ?? []).flatMap(machine => [machine.aggregate, ...machine.rules.map(rule => rule.command)])]);
  for (const id of config.allowedExistingConceptIds ?? []) {
    if (active.concepts.get(id)?.kind !== 'command') roots.add(id);
  }
  // Walk both sets of references: an approved removal of a field must still be
  // based on the dependency the reviewer saw, and new references must still exist.
  for (const id of roots) {
    const original = before.concepts.get(id);
    if (original && !touched.has(id) && !isDeepStrictEqual(original, active.concepts.get(id))) {
      conflicts.push({ kind: 'concept', id, reason: 'dependency_changed' });
    }
    for (const ref of [...referencedConcepts(original), ...referencedConcepts(after.concepts.get(id))]) roots.add(ref);
  }

  if (requiredActions.length) {
    const approvedLinks = directRelationshipsByTarget(after.relationships.values(), config.entityId);
    const writtenLinks = new Set(delta.relationships.map(link => link.id));
    for (const actionId of requiredActions) {
      const links = approvedLinks.get(actionId)!;
      // Upserts above bind written links. For reused links keep at least one witness the reviewer saw.
      const hasWitness = links.some(link => writtenLinks.has(link.id) || isDeepStrictEqual(link, active.relationships.get(link.id)));
      if (!hasWitness) {
        for (const { id } of links) conflicts.push({ kind: 'relationship', id, reason: 'dependency_changed' });
      }
    }
  }

  const changedCommands = new Set(approved.diff.concepts.changed.filter(id =>
    !isDeepStrictEqual(commandSignature(before.concepts.get(id)), commandSignature(after.concepts.get(id)))));
  for (const machine of current.machines) {
    const rule = machine.rules.find(item => changedCommands.has(item.command));
    if (rule) conflicts.push({ kind: 'machine', id: machine.id, reason: 'not_applicable', detail: `Preserve the command contract for ${rule.command}` });
  }
  if (conflicts.length) {
    conflicts.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
    return { ok: false, conflicts };
  }

  try {
    return { ok: true, ...buildOntologyPatch(current, nextConfig, delta) };
  } catch (error) {
    return { ok: false, conflicts: [{
      kind: 'model', id: config.entityId, reason: 'not_applicable', detail: error instanceof Error ? error.message : String(error),
    }] };
  }
}
