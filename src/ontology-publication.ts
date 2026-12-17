import { Database } from "bun:sqlite";
import {
  constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { readOntologyImport, storeImportedOntologyBytes } from "./ontology-imports";
import { checkImportedOntologyQuality } from "./ontology-quality";
import { assertOntologyMachineEvidence, assertPublishedOntologySourceSetExtends,
  publishedOntologyEvidenceCatalog, verifyFrozenOntologySourceSet } from "./ontology-source-set";
import { canonicalRoot, loadJson, ontologyChangeArtifactDir, type FileRef } from "./project-artifacts";
import { assertProjectDataPath } from "./project-data-path";
import { projectJsonReferenceSchema, readVerifiedProjectText } from "./project-json";
import { digest } from "./work-orders";
import { MAX_ONTOLOGY_MODEL_BYTES } from "./ontology-model-capacity";

type Reference = z.infer<typeof projectJsonReferenceSchema>;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const number = z.number().int().nonnegative().safe();
const versionSchema = z.object({
  number, parent: number.nullable(), meaning: z.string(), model: z.string(), modelSha256: sha,
  importSha: sha, dogReceipt: z.string(), dogReceiptSha256: sha.optional(), changeId: z.string().optional(),
  evidence: z.string().optional(), evidenceSha256: sha.optional(),
  unknowns: number.optional(), unknownLedger: z.string().optional(), unknownLedgerSha256: sha.optional(), unknownCount: number.optional(),
  qualitySuite: z.string().optional(), qualitySuiteSha256: sha.optional(),
  sourceSet: projectJsonReferenceSchema.optional(), frozenSourceSet: projectJsonReferenceSchema.optional(),
}).passthrough();
type Version = z.infer<typeof versionSchema>;
const indexSchema = z.object({
  schema: z.string().refine(value => value === "dog.ontology-architecture-snapshots/v1" ||
    (/^[a-z][a-z0-9-]*\.ontology-architecture-snapshots\/v1$/.test(value) &&
      value === process.env.DOG_LEGACY_SNAPSHOT_SCHEMA), "Unknown architecture snapshot schema"),
  versions: z.array(versionSchema).min(1),
  diffs: z.array(z.object({from: number, to: number, path: z.string(), sha256: sha}).passthrough()),
}).passthrough();
type Index = z.infer<typeof indexSchema>;
const maxBytes = 2 * 1024 * 1024;
const maxIndexBytes = 32 * 1024 * 1024;
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

export interface ArchitecturePublication {
  changeId: string;
  parent: number;
  parentDigest?: string | null;
  baseImportSha: string;
  importSha: string;
  diff: FileRef;
  baseSourceSet?: FileRef;
  sourceSet?: FileRef;
  workOrders?: unknown;
  baseQualitySuite?: Reference;
  qualitySuite?: Reference;
  meaning?: string;
}

function directory(path: string, create: boolean) {
  if (create) mkdirSync(path, {recursive: true});
  const stat = lstatSync(path, {throwIfNoEntry: false});
  if (stat && (!stat.isDirectory() || realpathSync(path) !== path)) throw new Error("Invalid architecture snapshot directory");
  return !!stat;
}

function readText(path: string, limit: number) {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error("Invalid architecture snapshot file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid architecture snapshot file size");
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) throw new Error("Architecture snapshot file changed during read");
    return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
  } finally { closeSync(fd); }
}

function readIndex(root: string): Index | undefined {
  const path = join(root, "snapshots");
  if (!directory(path, false) || !lstatSync(join(path, "index.json"), {throwIfNoEntry: false})) return;
  const index = indexSchema.parse(JSON.parse(readText(join(path, "index.json"), maxIndexBytes)));
  const changes = new Set<string>();
  for (const [n, entry] of index.versions.entries()) {
    if (entry.number !== n || entry.parent !== (n === 0 ? null : n - 1) ||
        entry.model !== n + "/model.json" || entry.dogReceipt !== n + "/dog-receipt.json" ||
        (!!entry.evidence !== !!entry.evidenceSha256) || (entry.evidence && entry.evidence !== n + "/evidence.json") ||
        (!!entry.unknownLedger !== !!entry.unknownLedgerSha256) ||
        (entry.unknownLedger && entry.unknownLedger !== n + "/unknowns.json") ||
        (!!entry.qualitySuite !== !!entry.qualitySuiteSha256) || (entry.qualitySuite && entry.qualitySuite !== n + "/quality.json") ||
        (entry.sourceSet && entry.sourceSet.path !== "snapshots/" + n + "/source-set.json") ||
        (entry.frozenSourceSet && entry.frozenSourceSet.path !== "snapshots/" + n + "/frozen-source-set.json") ||
        (entry.changeId && (n === 0 || changes.has(entry.changeId)))) throw new Error("Invalid architecture snapshot index ancestry or artifacts");
    if (entry.changeId) changes.add(entry.changeId);
  }
  if (index.diffs.length !== index.versions.length - 1 || index.diffs.some((d, i) =>
    d.from !== i || d.to !== i + 1 || d.path !== i + "-to-" + (i + 1) + ".diff.json")) {
    throw new Error("Invalid architecture snapshot diff ancestry");
  }
  return index;
}

function verified(root: string, path: string, sha256: string) {
  return readVerifiedProjectText(root, {path, sha256}, maxBytes, "Architecture snapshot");
}

function verifiedModel(root: string, path: string, sha256: string) {
  return readVerifiedProjectText(root, {path, sha256}, MAX_ONTOLOGY_MODEL_BYTES, "Architecture model");
}

function assertParentModel(root: string, parent: Version, importSha: string) {
  const archived = JSON.parse(verifiedModel(root, "snapshots/" + parent.model, parent.modelSha256));
  if (!isDeepStrictEqual(archived, readOntologyImport(root, importSha).model)) {
    throw new Error("ONTOLOGY_ARCHITECTURE_BASE_MISMATCH: The round must start at the indexed architecture model.");
  }
}

function archivedParent(root: string, parent: number) {
  const index = readIndex(root);
  if (!index && parent === 0) return;
  const entry = index?.versions[parent];
  if (!entry) throw new Error("ONTOLOGY_ARCHITECTURE_PARENT_CHANGED");
  return entry;
}

function verifiedParentDigest(root: string, entry: Version | undefined): string | null {
  if (!entry) return null;
  verifiedModel(root, "snapshots/" + entry.model, entry.modelSha256);
  const sources = snapshotSources(root, undefined, entry);
  if (sources.manifest && JSON.parse(sources.manifest).evidence.sha256 !== entry.evidenceSha256) {
    throw new Error("ONTOLOGY_ARCHITECTURE_BASE_SOURCES_MISMATCH");
  }
  if (entry.qualitySuite) verified(root, "snapshots/" + entry.qualitySuite, entry.qualitySuiteSha256!);
  if (entry.unknownLedger) verified(root, "snapshots/" + entry.unknownLedger, entry.unknownLedgerSha256!);
  const path = "snapshots/" + entry.dogReceipt;
  const receipt = entry.dogReceiptSha256 ? verified(root, path, entry.dogReceiptSha256) :
    readText(join(root, path), maxIndexBytes);
  const recorded = JSON.parse(receipt).import;
  if (recorded?.importSha !== entry.importSha || recorded?.source?.sha256 !== entry.modelSha256 ||
      recorded?.source?.path !== "snapshots/" + entry.model) throw new Error("ONTOLOGY_ARCHITECTURE_PARENT_RECEIPT_MISMATCH");
  return digest(json({entry, receiptSha256: digest(receipt)}));
}

export function architectureParentDigest(rootPath: string, parent: number): string | null {
  const root = canonicalRoot(rootPath);
  return verifiedParentDigest(root, archivedParent(root, parent));
}

export function architectureParentSourceSet(rootPath: string, parent: number): Reference | undefined {
  return archivedParent(canonicalRoot(rootPath), parent)?.sourceSet;
}

// importSha includes the checkout path. Compare the verified model, including its version, across checkouts.
export function checkArchitectureParent(rootPath: string, baseImportSha: string, newChangeId?: string) {
  const root = canonicalRoot(rootPath);
  const index = readIndex(root);
  if (!index) return 0;
  if (newChangeId && index.versions.some(item => item.changeId === newChangeId)) {
    throw new Error("ONTOLOGY_ARCHITECTURE_CHANGE_ALREADY_PUBLISHED");
  }
  const entry = index.versions.at(-1)!;
  assertParentModel(root, entry, baseImportSha);
  return entry.number;
}

export function assertArchitectureWithdrawalParent(
  root: string, baseImportSha: string, parent: number, parentDigest: string | null, changeId: string, newChangeId?: string,
) {
  withPublicationLock(root, parent, project => {
    const index = readIndex(project);
    if (index?.versions.some(entry => entry.changeId === changeId || (newChangeId && entry.changeId === newChangeId))) {
      throw new Error("ONTOLOGY_ARCHITECTURE_CHANGE_ALREADY_PUBLISHED");
    }
    const entry = index?.versions.at(-1);
    if ((entry?.number ?? 0) !== parent || verifiedParentDigest(project, entry) !== parentDigest) {
      throw new Error("ONTOLOGY_ARCHITECTURE_PARENT_CHANGED");
    }
    if (entry) assertParentModel(project, entry, baseImportSha);
    else readOntologyImport(project, baseImportSha);

    const next = parent + 1;
    const candidates = ["snapshots/" + next, "snapshots/" + parent + "-to-" + next + ".diff.json"];
    if (!index) candidates.push("snapshots/0");
    if (candidates.some(path => lstatSync(join(project, path), { throwIfNoEntry: false }))) {
      throw new Error("ONTOLOGY_PROPOSAL_COMMIT_IN_PROGRESS: retry the same commit.");
    }
  });
}

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeAtomic(path: string, content: string, mutable = false) {
  const exists = lstatSync(path, {throwIfNoEntry: false});
  if (exists && !mutable) {
    if (readText(path, maxIndexBytes) !== content) throw new Error("ONTOLOGY_ARCHITECTURE_ARTIFACT_CONFLICT: " + path);
    syncDirectory(dirname(path));
    return;
  }
  if (exists && (!exists.isFile() || realpathSync(path) !== path)) throw new Error("Invalid architecture publication destination");
  const temporary = path + ".pending-" + crypto.randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    if (mutable) renameSync(temporary, path);
    else linkSync(temporary, path);
    syncDirectory(dirname(path));
  } finally { if (lstatSync(temporary, {throwIfNoEntry: false})) unlinkSync(temporary); }
}

type Sources = { manifest?: string; evidence?: string; frozen?: string };
function snapshotSources(root: string, frozen?: FileRef, parent?: Version): Sources {
  if (frozen) {
    verifyFrozenOntologySourceSet(root, frozen);
    const prefix = ".ddd_codegen/ontology/changes/";
    const text = verified(root, prefix + frozen.file, frozen.sha256);
    const evidenceSha = projectJsonReferenceSchema.parse(JSON.parse(text).evidence).sha256;
    return {manifest: text, frozen: text, evidence: verified(root, prefix + "ontology-source-evidence-" + evidenceSha + ".json", evidenceSha)};
  }
  return {
    manifest: parent?.sourceSet && verified(root, parent.sourceSet.path, parent.sourceSet.sha256),
    evidence: parent?.evidence && verified(root, "snapshots/" + parent.evidence, parent.evidenceSha256!),
    frozen: parent?.frozenSourceSet && verified(root, parent.frozenSourceSet.path, parent.frozenSourceSet.sha256),
  };
}

function suiteReference(entry?: Version): Reference | undefined {
  if (entry?.qualitySuite) return {path: "snapshots/" + entry.qualitySuite, sha256: entry.qualitySuiteSha256!};
}

function prepareVersion(root: string, n: number, importSha: string, sources: Sources, suite?: Reference, unknowns?: string) {
  const source = readOntologyImport(root, importSha);
  assertOntologyMachineEvidence(source.model, publishedOntologyEvidenceCatalog(sources.manifest, sources.evidence));
  // The import contains the validated full model, even if the author's input file has since moved.
  const formatted = json(source.model);
  const model = Buffer.byteLength(formatted) <= MAX_ONTOLOGY_MODEL_BYTES ? formatted : JSON.stringify(source.model);
  const evidence = sources.evidence;
  const archivePath = "snapshots/" + n + "/";
  let manifest: string | undefined;
  if (sources.manifest) {
    const original = JSON.parse(sources.manifest);
    if (!evidence || original.evidence.sha256 !== digest(evidence)) throw new Error("Architecture evidence differs from the source set");
    const evidencePath = archivePath + "evidence.json";
    manifest = original.evidence.path === evidencePath ? sources.manifest :
      json({...original, evidence: {path: evidencePath, sha256: digest(evidence)}});
  }
  const quality = suite && verified(root, suite.path, suite.sha256);
  return {model, evidence, manifest, frozen: sources.frozen, quality, suite, unknowns};
}

function planVersion(root: string, n: number, files: ReturnType<typeof prepareVersion>, meaning: string,
  outputs: Map<string,string>, parentImportSha?: string, publication?: ArchitecturePublication, inheritedSuite?: Reference,
  parentEntryDigest?: string): Version {
  const rel = n + "/", prefix = "snapshots/" + rel;
  const artifacts = [["model.json", files.model], ["evidence.json", files.evidence], ["quality.json", files.quality],
    ["source-set.json", files.manifest], ["frozen-source-set.json", files.frozen], ["unknowns.json", files.unknowns]] as const;
  for (const [file, content] of artifacts) if (content !== undefined) outputs.set(prefix + file, content);
  const imported = storeImportedOntologyBytes(root, prefix + "model.json", Buffer.from(files.model), undefined, parentImportSha);
  const quality = files.suite && checkImportedOntologyQuality(root, imported.importSha, files.suite);
  const inheritedQuality = inheritedSuite && inheritedSuite.sha256 !== files.suite?.sha256
    ? checkImportedOntologyQuality(root, imported.importSha, inheritedSuite) : undefined;
  if (quality?.outcome === "failed" || inheritedQuality?.outcome === "failed") {
    throw new Error("ONTOLOGY_ARCHITECTURE_QUALITY_FAILED");
  }
  const receipt = json({import: imported, ...(quality && {quality}), ...(inheritedQuality && {inheritedQuality}), ...(publication && {
    changeId: publication.changeId, parent: publication.parent, parentEntryDigest, baseImportSha: publication.baseImportSha,
    appliedImportSha: publication.importSha, changeDiffSha256: publication.diff.sha256, workOrders: publication.workOrders,
  })});
  outputs.set(prefix + "dog-receipt.json", receipt);
  const legacyUnknowns: unknown = files.evidence && JSON.parse(files.evidence).unknowns;
  const unknownRows: unknown = files.unknowns && JSON.parse(files.unknowns).entries;
  return {
    number: n, parent: n ? n - 1 : null, meaning, model: rel + "model.json", modelSha256: digest(files.model),
    dogReceipt: rel + "dog-receipt.json", dogReceiptSha256: digest(receipt), importSha: imported.importSha,
    entities: imported.entityCount, relationships: imported.relationshipCount,
    ...(legacyUnknowns && typeof legacyUnknowns === "object" ? {unknowns: Object.keys(legacyUnknowns).length} : {}),
    ...(Array.isArray(unknownRows) ? {unknownCount: unknownRows.reduce((count, row) => count + (Array.isArray(row.items) ? row.items.length : 0), 0)} : {}),
    ...(files.unknowns && {unknownLedger: rel + "unknowns.json", unknownLedgerSha256: digest(files.unknowns)}),
    ...(files.evidence && {evidence: rel + "evidence.json", evidenceSha256: digest(files.evidence)}),
    ...(files.quality && {qualitySuite: rel + "quality.json", qualitySuiteSha256: digest(files.quality)}),
    ...(files.manifest && {sourceSet: {path: prefix + "source-set.json", sha256: digest(files.manifest)}}),
    ...(files.frozen && {frozenSourceSet: {path: prefix + "frozen-source-set.json", sha256: digest(files.frozen)}}),
    ...(publication && {changeId: publication.changeId}),
  };
}

function parentArchiveImport(root: string, versions: Version[], n: number) {
  let previous: string | undefined;
  for (const entry of versions.slice(0, n + 1)) {
    const path = "snapshots/" + entry.model;
    const model = verifiedModel(root, path, entry.modelSha256);
    previous = storeImportedOntologyBytes(root, path, Buffer.from(model), entry.modelSha256, previous).importSha;
  }
  return previous!;
}

function planPublication(root: string, options: ArchitecturePublication) {
  const outputs = new Map<string, string>();
  const index = readIndex(root);
  const n = options.parent + 1;
  const parent = index?.versions[options.parent];
  const archived = index?.versions.find(entry => entry.changeId === options.changeId);
  const response = {number: n, parent: options.parent, indexPath: "snapshots/index.json",
    modelPath: "snapshots/" + n + "/model.json", diffPath: "snapshots/" + options.parent + "-to-" + n + ".diff.json"};
  const currentParentDigest = verifiedParentDigest(root, parent);
  const replayOfBootstrap = archived?.number === 1 && options.parent === 0 && options.parentDigest === null;
  if (options.parentDigest !== undefined && !replayOfBootstrap && currentParentDigest !== options.parentDigest) {
    throw new Error("ONTOLOGY_ARCHITECTURE_PARENT_CHANGED");
  }
  if (parent) assertParentModel(root, parent, options.baseImportSha);
  if (archived) {
    if (!parent || archived.number !== n) throw new Error("ONTOLOGY_ARCHITECTURE_PARENT_CHANGED");
    assertParentModel(root, archived, options.importSha);
    const receipt = JSON.parse(verified(root, "snapshots/" + archived.dogReceipt, archived.dogReceiptSha256!));
    if (receipt.parentEntryDigest !== currentParentDigest || receipt.import?.importSha !== archived.importSha || receipt.import?.source?.sha256 !== archived.modelSha256 ||
        receipt.changeId !== options.changeId || receipt.parent !== options.parent ||
        (options.meaning && archived.meaning !== options.meaning) ||
        (options.qualitySuite && archived.qualitySuiteSha256 !== options.qualitySuite.sha256) ||
        (options.sourceSet && archived.frozenSourceSet?.sha256 !== options.sourceSet.sha256)) {
      throw new Error("ONTOLOGY_ARCHITECTURE_REPLAY_MISMATCH");
    }
    snapshotSources(root, undefined, archived);
    if (archived.unknownLedger) verified(root, "snapshots/" + archived.unknownLedger, archived.unknownLedgerSha256!);
    if (archived.qualitySuite) verified(root, "snapshots/" + archived.qualitySuite, archived.qualitySuiteSha256!);
    const diff = index!.diffs[options.parent]!;
    if (receipt.changeDiffSha256 !== options.diff.sha256 || diff.sha256 !== options.diff.sha256 ||
        digest(readText(join(root, response.diffPath), maxIndexBytes)) !== diff.sha256) {
      throw new Error("ONTOLOGY_ARCHITECTURE_REPLAY_MISMATCH");
    }
    return {response, outputs, nextIndex: undefined};
  }
  if ((index && parent !== index.versions.at(-1)) || (!index && options.parent !== 0)) {
    throw new Error("ONTOLOGY_ARCHITECTURE_PARENT_CHANGED");
  }
  const diff = loadJson(ontologyChangeArtifactDir(root, false), "ontology-change-diff", options.diff);
  if (diff.schema !== "dog.ontology-change-diff/v1" || diff.changeId !== options.changeId ||
      diff.baseline?.importSha !== options.baseImportSha || diff.result?.importSha !== options.importSha) {
    throw new Error("ONTOLOGY_ARCHITECTURE_DIFF_MISMATCH");
  }
  const diffText = readText(join(ontologyChangeArtifactDir(root, false), options.diff.file), maxIndexBytes);
  if (digest(diffText) !== options.diff.sha256) throw new Error("ONTOLOGY_ARCHITECTURE_DIFF_MISMATCH");
  const beforeModel = readOntologyImport(root, options.baseImportSha).model;
  const afterModel = readOntologyImport(root, options.importSha).model;
  const originalMachines = new Map(beforeModel.machines.map(machine => [machine.id, machine]));
  for (const machine of afterModel.machines) {
    if (!isDeepStrictEqual(originalMachines.get(machine.id), machine) && machine.status === undefined) {
      throw new Error("ONTOLOGY_NEW_MACHINE_STATUS_REQUIRED: " + machine.id);
    }
  }
  const reviewedUnknowns = Array.isArray(diff.reviewedUnknowns) ? diff.reviewedUnknowns : [];
  const unknowns = reviewedUnknowns.some((entry: { items?: unknown[] }) => entry.items?.length)
    ? json({schema: "dog.ontology-unknown-ledger/v1", changeId: options.changeId, entries: reviewedUnknowns}) : undefined;
  if (parent?.sourceSet && options.baseSourceSet &&
      options.baseSourceSet.sha256 !== parent.sourceSet.sha256 && options.baseSourceSet.sha256 !== parent.frozenSourceSet?.sha256) {
    throw new Error("ONTOLOGY_ARCHITECTURE_BASE_SOURCES_MISMATCH");
  }
  const baseSources = !parent ? snapshotSources(root, options.baseSourceSet) : undefined;
  const baseline = !parent ? prepareVersion(root, 0, options.baseImportSha, baseSources!, options.baseQualitySuite) : undefined;
  const sources = options.sourceSet || parent ? snapshotSources(root, options.sourceSet, parent) : baseSources!;
  const previousSources = parent ? snapshotSources(root, undefined, parent) : baseSources!;
  assertPublishedOntologySourceSetExtends(previousSources.manifest, previousSources.evidence,
    sources.manifest, sources.evidence);
  const result = prepareVersion(root, n, options.importSha, sources,
    options.qualitySuite ?? suiteReference(parent) ?? options.baseQualitySuite, unknowns);
  const initial = baseline && planVersion(root, 0, baseline, "baseline", outputs);
  const localParentImport = index ? parentArchiveImport(root, index.versions, options.parent) : initial!.importSha;
  const parentEntryDigest = currentParentDigest ??
    digest(json({entry: versionSchema.parse(initial!), receiptSha256: initial!.dogReceiptSha256}));
  const entry = planVersion(root, n, result, options.meaning ?? options.changeId, outputs, localParentImport,
    options, suiteReference(parent) ?? options.baseQualitySuite, parentEntryDigest);
  outputs.set(response.diffPath, diffText);
  const current = index ?? {schema: "dog.ontology-architecture-snapshots/v1", versions: [initial!], diffs: []};
  const next = {...current, versions: [...current.versions, entry], diffs: [...current.diffs, {
    from: options.parent, to: n, path: options.parent + "-to-" + n + ".diff.json", sha256: options.diff.sha256,
  }]};
  for (const [relative, expected] of outputs) {
    const path = join(root, relative);
    const dir = dirname(path);
    if (directory(dir, false) && lstatSync(path, {throwIfNoEntry: false}) && readText(path, maxIndexBytes) !== expected) {
      throw new Error("ONTOLOGY_ARCHITECTURE_ARTIFACT_CONFLICT: " + path);
    }
  }
  return {response, outputs, nextIndex: json(next)};
}

function withPublicationLock<T>(rootPath: string, parent: number, action: (root: string) => T): T {
  const root = canonicalRoot(rootPath);
  number.parse(parent);
  assertProjectDataPath(root);
  // Independent order ledgers can point at the same checkout. SQLite releases this write lock on process exit.
  const lockPath = join(ontologyChangeArtifactDir(root), "architecture-publication.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const path = lockPath + suffix;
    const stat = lstatSync(path, {throwIfNoEntry: false});
    if (stat && (!stat.isFile() || realpathSync(path) !== path || stat.nlink !== 1)) throw new Error("Invalid architecture publication lock");
  }
  const lock = new Database(lockPath, {create: true});
  try {
    lock.run("PRAGMA busy_timeout=5000");
    return lock.transaction(() => action(root)).immediate();
  } finally { lock.close(); }
}

export function prepareArchitecturePublication(root: string, options: ArchitecturePublication) {
  return withPublicationLock(root, options.parent, project => planPublication(project, options).response);
}

export function publishArchitectureChange(root: string, options: ArchitecturePublication) {
  return withPublicationLock(root, options.parent, project => {
    const {response, outputs, nextIndex} = planPublication(project, options);
    if (nextIndex) {
      directory(join(project, "snapshots"), true);
      for (const [relative, content] of outputs) {
        const path = join(project, relative);
        directory(dirname(path), true);
        writeAtomic(path, content);
      }
      writeAtomic(join(project, response.indexPath), nextIndex, true);
    } else {
      syncDirectory(join(project, "snapshots"));
    }
    syncDirectory(project);
    return response;
  });
}
