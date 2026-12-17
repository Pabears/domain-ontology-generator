import { z } from "zod/v4";
import { isDeepStrictEqual } from "node:util";
import { loadJson, ontologyChangeArtifactDir, saveJson, type FileRef } from "./project-artifacts";
import { projectJsonReferenceSchema, readVerifiedProjectText } from "./project-json";
import type { DomainModel } from "./tier0/v3";

const gitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const repositoryUrl = z.url().pipe(z.string().refine(value => {
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "ssh:") && url.hostname && url.pathname !== "/" &&
    (!url.username || (url.protocol === "ssh:" && url.username === "git")) &&
    !url.password && !url.search && !url.hash;
}, "Use a repository URL without credentials, query or fragment"));
const repositoryPath = z.string().min(1).refine(value =>
  !/[\\\u0000-\u001f\u007f]/.test(value) && value.split("/").every(part => part && part !== "." && part !== ".."),
"Use a relative Git file path");
const codeFile = z.strictObject({
  path: repositoryPath,
  evidenceIds: z.array(z.string().min(1)).min(1),
  blobOid: gitOid.optional(),
  sha256: sha256.optional(),
}).refine(file => !!file.blobOid === !!file.sha256, "Provide both the blob OID and its byte digest");
const codeRevision = z.strictObject({
  repository: repositoryUrl,
  commit: gitOid,
  files: z.array(codeFile),
}).refine(revision => new Set(revision.files.map(file => file.path)).size === revision.files.length,
  "A file path must be unique within its repository revision");
const sourceSetSchema = z.strictObject({
  schema: z.literal("dog.ontology-source-set/v1"),
  evidence: projectJsonReferenceSchema,
  code: z.array(codeRevision),
}).refine(set => new Set(set.code.map(row => JSON.stringify([row.repository, row.commit]))).size === set.code.length,
  "A repository revision must be unique within a source set");
const evidenceIndexSchema = z.object({ sources: z.record(z.string(), z.unknown()) });

const maxSourceBytes = 2 * 1024 * 1024;

export function freezeOntologySourceSet(root: string, reference: z.infer<typeof projectJsonReferenceSchema>) {
  const text = readVerifiedProjectText(root, reference, maxSourceBytes, "Ontology source set");
  const manifest = sourceSetSchema.parse(JSON.parse(text));
  const evidence = readVerifiedProjectText(root, manifest.evidence, maxSourceBytes, "Ontology source evidence");
  const { sources } = evidenceIndexSchema.parse(JSON.parse(evidence));
  for (const revision of manifest.code) {
    for (const file of revision.files) {
      for (const id of file.evidenceIds) {
        if (!Object.hasOwn(sources, id)) throw new Error(`ONTOLOGY_SOURCE_EVIDENCE_ID_MISSING: ${id}`);
      }
    }
  }
  const directory = ontologyChangeArtifactDir(root);
  saveJson(directory, "ontology-source-evidence", evidence);
  return saveJson(directory, "ontology-source-set", text);
}

export function verifyFrozenOntologySourceSet(root: string, reference: FileRef | undefined) {
  if (!reference) return;
  const directory = ontologyChangeArtifactDir(root, false);
  const manifest = sourceSetSchema.parse(loadJson(directory, "ontology-source-set", reference));
  const { sha256 } = manifest.evidence;
  loadJson(directory, "ontology-source-evidence", { file: "ontology-source-evidence-" + sha256 + ".json", sha256 });
}

export interface OntologyEvidenceCatalog {
  ids: ReadonlySet<string>;
  fixedCodeIds: ReadonlySet<string>;
  sources: Readonly<Record<string, unknown>>;
  codeBindings: ReadonlyMap<string, readonly string[]>;
}

function catalog(manifestText: string | undefined, evidenceText: string | undefined): OntologyEvidenceCatalog {
  if (!manifestText || !evidenceText) return { ids: new Set(), fixedCodeIds: new Set(), sources: {}, codeBindings: new Map() };
  const manifest = sourceSetSchema.parse(JSON.parse(manifestText));
  const { sources } = evidenceIndexSchema.parse(JSON.parse(evidenceText));
  const codeBindings = new Map<string, string[]>();
  const fixedCodeIds = new Set<string>();
  for (const revision of manifest.code) for (const file of revision.files) for (const id of file.evidenceIds) {
    const bindings = codeBindings.get(id) ?? [];
    bindings.push(JSON.stringify([revision.repository, revision.commit, file.path, file.blobOid, file.sha256]));
    codeBindings.set(id, bindings);
    const source = sources[id];
    if (file.blobOid && file.sha256 && source && typeof source === 'object' && !Array.isArray(source) &&
        'kind' in source && source.kind === 'fixedRepositoryFile' &&
        'commit' in source && source.commit === revision.commit &&
        'path' in source && source.path === file.path) fixedCodeIds.add(id);
  }
  return { ids: new Set(Object.keys(sources)), fixedCodeIds, sources, codeBindings };
}

export function frozenOntologyEvidenceCatalog(root: string, reference: FileRef | undefined): OntologyEvidenceCatalog {
  if (!reference) return catalog(undefined, undefined);
  const directory = ontologyChangeArtifactDir(root, false);
  const manifest = sourceSetSchema.parse(loadJson(directory, "ontology-source-set", reference));
  const { sha256 } = manifest.evidence;
  const evidence = loadJson(directory, "ontology-source-evidence",
    { file: "ontology-source-evidence-" + sha256 + ".json", sha256 });
  return catalog(JSON.stringify(manifest), JSON.stringify(evidence));
}

export function assertOntologySourceSetExtends(root: string, previous: FileRef | undefined, next: FileRef | undefined): void {
  if (!previous) return;
  const before = frozenOntologyEvidenceCatalog(root, previous);
  const after = frozenOntologyEvidenceCatalog(root, next);
  for (const id of before.ids) {
    if (!isDeepStrictEqual(before.sources[id], after.sources[id]) ||
        !isDeepStrictEqual([...(before.codeBindings.get(id) ?? [])].sort(), [...(after.codeBindings.get(id) ?? [])].sort())) {
      throw new Error(`ONTOLOGY_SOURCE_ID_REDEFINED: ${id}`);
    }
  }
}

export function assertPublishedOntologySourceSetExtends(
  previousManifest: string | undefined, previousEvidence: string | undefined,
  nextManifest: string | undefined, nextEvidence: string | undefined,
): void {
  const before = catalog(previousManifest, previousEvidence);
  const after = catalog(nextManifest, nextEvidence);
  for (const id of before.ids) {
    if (!isDeepStrictEqual(before.sources[id], after.sources[id]) ||
        !isDeepStrictEqual([...(before.codeBindings.get(id) ?? [])].sort(), [...(after.codeBindings.get(id) ?? [])].sort())) {
      throw new Error(`ONTOLOGY_SOURCE_ID_REDEFINED: ${id}`);
    }
  }
}

export function assertOntologyMachineEvidence(model: DomainModel, evidence: OntologyEvidenceCatalog): void {
  for (const machine of model.machines) for (const rule of machine.rules) {
    const refs = rule.sourceRefs ?? [];
    if (machine.status !== undefined && !refs.length) throw new Error(`ONTOLOGY_MACHINE_SOURCE_REQUIRED: ${machine.id}/${rule.id}`);
    for (const id of refs) if (!evidence.ids.has(id)) {
      throw new Error(`ONTOLOGY_MACHINE_SOURCE_ID_MISSING: ${machine.id}/${rule.id}/${id}`);
    }
    if (machine.status === 'active' && !refs.some(id => evidence.fixedCodeIds.has(id))) {
      throw new Error(`ONTOLOGY_ACTIVE_MACHINE_FIXED_CODE_REQUIRED: ${machine.id}/${rule.id}`);
    }
  }
}

export function publishedOntologyEvidenceCatalog(manifestText: string | undefined, evidenceText: string | undefined): OntologyEvidenceCatalog {
  return catalog(manifestText, evidenceText);
}
