import type { Database } from "bun:sqlite";
import { frozenOntologyQualitySchema, requireOntologyQuality } from "./ontology-quality";
import { existingRevisionDir, loadJson, scopedJob } from "./project-artifacts";
import type { DomainModel } from "./tier0/v3";

/** Recheck each applied order's frozen assertions against the single model about to be published. */
export function verifyProposalQuality(
  db: Database, root: string, project: string, model: DomainModel,
  applications: readonly { job: string; revision: number }[],
) {
  const inputFor = db.query<{ raw: string }, [string, number]>("SELECT raw FROM orders WHERE id=? AND revision=?");
  const checked = new Set<string>();
  for (const { job, revision } of applications) {
    const id = scopedJob(project, job);
    const order = inputFor.get(id, revision);
    if (!order) throw new Error(`ONTOLOGY_CHANGE_INPUT_MISSING: ${job}/${revision}`);
    const input = loadJson(existingRevisionDir(root, id, revision), "input", JSON.parse(order.raw));
    const quality = frozenOntologyQualitySchema.optional().parse(input.qualitySuite);
    if (quality && !checked.has(quality.source.sha256)) {
      try { requireOntologyQuality(model, quality); }
      catch (error) {
        throw new Error(`Proposal quality failed for ${job}/${revision}: ${error instanceof Error ? error.message : error}`, { cause: error });
      }
      checked.add(quality.source.sha256);
    }
  }
}
