import { z } from "zod/v4";
import { sha } from "./backend-contract";
import type { readOntologyImport } from "./ontology-imports";
import { assertOntologyEnumBaseOptIn, buildOntologyPatch, nativeOntologyDeltaSchema, ontologyDeltaSchemaFor, ontologyPatchConfig } from "./ontology-patch";
import { assertRequiredOntologyUnknownIds, ontologyUnknownsSchema, validateOntologyUnknowns } from "./ontology-unknowns";
import type { DomainModel } from "./tier0/v3";
import { assertOntologyMachineEvidence, type OntologyEvidenceCatalog } from "./ontology-source-set";
import { digest } from "./work-orders";

export type OntologyPatchConfig = z.infer<typeof ontologyPatchConfig>;
export const ontologyProposalSchema = nativeOntologyDeltaSchema.extend({ unknowns: ontologyUnknownsSchema });

export const ontologyCandidateSchema = z.strictObject({
  format: z.literal("dog.ontology-patch/v1"),
  path: z.literal("contract.ts"),
  baseImportSha: sha,
  baseSha256: sha,
  sha256: sha,
  content: z.string(),
  delta: nativeOntologyDeltaSchema,
  diff: z.unknown(),
  unknowns: ontologyUnknownsSchema.optional(),
});

export function checkOntologyCandidateUnknowns(unknowns: unknown, patch: OntologyPatchConfig, base: DomainModel, built: ReturnType<typeof buildOntologyPatch>) {
  if (patch.contextHierarchy) {
    const items = ontologyUnknownsSchema.parse(unknowns);
    if (items.length) throw new Error("Hierarchy candidates must use an empty unknowns list");
    return items;
  }
  const { model, diff } = built;
  return validateOntologyUnknowns(unknowns, {
    entityId: patch.entityId, base, model,
    affectedConceptIds: [...diff.concepts.added, ...diff.concepts.changed],
    affectedRelationshipIds: [...diff.relationships.added, ...diff.relationships.changed],
    affectedMachineIds: [...diff.machines.added, ...diff.machines.changed],
  });
}

/** Compile a proposal once, with its model available for static quality checks. */
export function compileOntologyProposal(base: ReturnType<typeof readOntologyImport>, patch: OntologyPatchConfig, proposal: unknown,
  evidence?: OntologyEvidenceCatalog) {
  assertOntologyEnumBaseOptIn(base.model, patch);
  const { unknowns, ...delta } = ontologyDeltaSchemaFor(patch).extend({ unknowns: ontologyUnknownsSchema }).parse(proposal);
  if (delta.machines?.length) {
    if (!evidence?.ids.size) throw new Error('ONTOLOGY_MACHINE_SOURCE_SET_REQUIRED');
  }
  if (unknowns.some(item => item.kind === 'machine' || item.kind === 'transition') && !evidence?.ids.size) {
    throw new Error('ONTOLOGY_MACHINE_UNKNOWN_SOURCE_SET_REQUIRED');
  }
  assertRequiredOntologyUnknownIds(unknowns, patch.requiredUnknownIds);
  const built = buildOntologyPatch(base.model, patch, delta);
  if (delta.machines?.length) assertOntologyMachineEvidence(built.model, evidence!);
  for (const item of unknowns) for (const id of item.sourceRefs) {
    if (evidence && !evidence.ids.has(id)) throw new Error(`ONTOLOGY_UNKNOWN_SOURCE_ID_MISSING: ${item.id}/${id}`);
  }
  const candidate = ontologyCandidateSchema.parse({
    format: "dog.ontology-patch/v1", path: "contract.ts", baseImportSha: base.importSha,
    baseSha256: base.contractSha, sha256: digest(built.source), content: built.source,
    delta, diff: built.diff, unknowns: checkOntologyCandidateUnknowns(unknowns, patch, base.model, built),
  });
  return { candidate, model: built.model };
}

export function buildOntologyCandidate(base: ReturnType<typeof readOntologyImport>, patch: OntologyPatchConfig, proposal: unknown) {
  return compileOntologyProposal(base, patch, proposal).candidate;
}
