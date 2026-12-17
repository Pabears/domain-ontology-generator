import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { architectureParentDigest, architectureParentSourceSet, checkArchitectureParent, prepareArchitecturePublication, publishArchitectureChange } from "../src/ontology-publication";
import { importOntology, readOntologyImport } from "../src/ontology-imports";
import { freezeOntologySourceSet } from "../src/ontology-source-set";
import { ontologyChangeArtifactDir, saveJson } from "../src/project-artifacts";
import { digest } from "../src/work-orders";

const roots: string[] = [];
function project() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "dog-publication-")));
  roots.push(path);
  return path;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true}); });

function jsonFile(root: string, path: string, value: unknown) {
  const text = JSON.stringify(value, null, 2) + "\n";
  writeFileSync(join(root, path), text);
  return {path, sha256: digest(text)};
}
function read(root: string, path: string) {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}
function model(root: string, n: number, registry = true) {
  const name = "model-" + n + ".json";
  jsonFile(root, name, {sdk: "dog.tier0/v3", version: "domain/" + n, machines: [], concepts: [
    {id: "ctx", kind: "context", term: "Domain"},
    ...(registry ? [{id: "registry", kind: "entity", context: "ctx", term: "Registry"}] : []),
  ]});
  return importOntology(root, name).importSha;
}
function publication(root: string, parent: number, baseImportSha: string, importSha: string, changeId = "change-" + (parent + 1)) {
  const diff = saveJson(ontologyChangeArtifactDir(root), "ontology-change-diff", JSON.stringify({
    schema: "dog.ontology-change-diff/v1", changeId, baseline: {importSha: baseImportSha}, result: {importSha},
    applications: [], concepts: {added: [], removed: [], modified: []},
  }));
  return {parent, baseImportSha, importSha, diff, changeId};
}
function sources(root: string) {
  const evidence = jsonFile(root, "evidence.json", {sources: {doc: {revision: "abc"}}, unknowns: {ownership: {}}});
  const ref = jsonFile(root, "input-set.json", {schema: "dog.ontology-source-set/v1", evidence, code: []});
  return freezeOntologySourceSet(root, ref);
}

test("bootstrap, inherit sources and verify quality, then replay an older release without moving the head", () => {
  const root = project(), a = model(root, 0), b = model(root, 1);
  const suite = jsonFile(root, "suite.json", {schema: "dog.ontology-quality/v1", id: "registry-exists", cases: [{
    id: "registry", question: "Is the registry identified?", sources: ["doc"],
    checks: [{kind: "concept", id: "registry", conceptKind: "entity"}],
  }]});
  const baselineSources = sources(root);
  const first = {...publication(root, 0, a, b), baseSourceSet: baselineSources, baseQualitySuite: suite};
  expect(checkArchitectureParent(root, a)).toBe(0);
  expect(architectureParentDigest(root, 0)).toBeNull();
  expect(prepareArchitecturePublication(root, first).number).toBe(1);
  expect(existsSync(join(root, "snapshots"))).toBe(false);
  publishArchitectureChange(root, first);
  const previous = read(root, "snapshots/index.json");
  expect(previous.versions.map((v: {parent: number}) => v.parent)).toEqual([null, 0]);
  expect(previous.versions[1].unknowns).toBe(1);
  expect(architectureParentSourceSet(root, 1)).toEqual(previous.versions[1].sourceSet);
  expect(architectureParentDigest(root, 1)).toHaveLength(64);
  const firstReceipt = read(root, "snapshots/1/dog-receipt.json");
  expect(firstReceipt.import.baseImportSha).toBe(previous.versions[0].importSha);
  expect(firstReceipt.quality.outcome).toBe("passed");
  expect(readOntologyImport(root, previous.versions[1].importSha).model.version).toBe("domain/1");
  const manifest = read(root, "snapshots/1/source-set.json");
  expect(manifest.evidence.path).toBe("snapshots/1/evidence.json");
  expect(digest(readFileSync(join(root, manifest.evidence.path)))).toBe(manifest.evidence.sha256);
  expect(digest(readFileSync(join(root, "snapshots/1/frozen-source-set.json")))).toBe(baselineSources.sha256);

  const c = model(root, 2);
  const second = publication(root, 1, b, c);
  publishArchitectureChange(root, second);
  expect(checkArchitectureParent(root, c)).toBe(2);
  expect(() => checkArchitectureParent(root, a, first.changeId)).toThrow("ONTOLOGY_ARCHITECTURE_CHANGE_ALREADY_PUBLISHED");
  expect(() => checkArchitectureParent(root, a)).toThrow("ONTOLOGY_ARCHITECTURE_BASE_MISMATCH");
  const beforeReplay = readFileSync(join(root, "snapshots/index.json"), "utf8");
  expect(publishArchitectureChange(root, first).number).toBe(1);
  expect(readFileSync(join(root, "snapshots/index.json"), "utf8")).toBe(beforeReplay);
  const broken = publication(root, 2, c, model(root, 3, false));
  expect(() => prepareArchitecturePublication(root, broken)).toThrow("ONTOLOGY_ARCHITECTURE_QUALITY_FAILED");
  expect(existsSync(join(root, "snapshots/3"))).toBe(false);
});

test("direct publication cannot redefine a source ID or introduce an unclassified machine", () => {
  const root = project(), a = model(root, 0), b = model(root, 1), c = model(root, 2);
  const baselineSources = sources(root);
  publishArchitectureChange(root, { ...publication(root, 0, a, b), baseSourceSet: baselineSources });
  const changedEvidence = jsonFile(root, "changed-evidence.json", { sources: { doc: { revision: "different" } } });
  const changedSet = freezeOntologySourceSet(root, jsonFile(root, "changed-set.json",
    { schema: "dog.ontology-source-set/v1", evidence: changedEvidence, code: [] }));
  expect(() => prepareArchitecturePublication(root, { ...publication(root, 1, b, c), sourceSet: changedSet }))
    .toThrow("ONTOLOGY_SOURCE_ID_REDEFINED: doc");

  jsonFile(root, "unclassified.json", { sdk: "dog.tier0/v3", version: "domain/3", concepts: [
    { id: "ctx", kind: "context", term: "Domain" },
    { id: "registry", kind: "entity", context: "ctx", term: "Registry" },
    { id: "registryOps", kind: "aggregate", context: "ctx", root: "registry", term: "Operations" },
    { id: "register", kind: "command", context: "ctx", aggregate: "registryOps", term: "Register", input: {}, output: {} },
  ], machines: [{ id: "registryLife", aggregate: "registryOps", states: ["absent", "ready"], fields: {},
    rules: [{ id: "register.ready", from: "absent", command: "register", guard: { op: "always" },
      to: "ready", outcome: "ready" }] }] });
  const unclassified = importOntology(root, "unclassified.json");
  expect(() => prepareArchitecturePublication(root, publication(root, 1, b, unclassified.importSha)))
    .toThrow("ONTOLOGY_NEW_MACHINE_STATUS_REQUIRED: registryLife");
});

test("import a historical architecture index in a second checkout and keep the existing versions intact", () => {
  const source = project(), first = publication(source, 0, model(source, 0), model(source, 1));
  publishArchitectureChange(source, first);
  const index = read(source, "snapshots/index.json");
  index.schema = "example.ontology-architecture-snapshots/v1";
  index.formalOntologyReference = {version: "independent/42"};
  delete index.versions[1].changeId;
  delete index.versions[1].dogReceiptSha256;
  jsonFile(source, "snapshots/index.json", index);
  const root = project();
  cpSync(join(source, "snapshots"), join(root, "snapshots"), {recursive: true});
  const base = importOntology(root, "snapshots/1/model.json");
  expect(base.importSha).not.toBe(index.versions[1].importSha);
  const previous = process.env.DOG_LEGACY_SNAPSHOT_SCHEMA;
  try {
    delete process.env.DOG_LEGACY_SNAPSHOT_SCHEMA;
    expect(() => checkArchitectureParent(root, base.importSha)).toThrow("Unknown architecture snapshot schema");
    process.env.DOG_LEGACY_SNAPSHOT_SCHEMA = index.schema;
    expect(checkArchitectureParent(root, base.importSha)).toBe(1);
    const otherModel = model(root, 101);
    expect(() => checkArchitectureParent(root, otherModel)).toThrow("ONTOLOGY_ARCHITECTURE_BASE_MISMATCH");
    publishArchitectureChange(root, publication(root, 1, base.importSha, model(root, 2)));
    const now = read(root, "snapshots/index.json");
    expect(now.versions.slice(0, 2)).toEqual(index.versions);
    expect(now.formalOntologyReference).toEqual(index.formalOntologyReference);
    expect(now.schema).toBe(index.schema);
    const receipt = read(root, "snapshots/2/dog-receipt.json");
    expect(readOntologyImport(root, receipt.import.baseImportSha).source.path).toBe("snapshots/1/model.json");
  } finally {
    if (previous === undefined) delete process.env.DOG_LEGACY_SNAPSHOT_SCHEMA;
    else process.env.DOG_LEGACY_SNAPSHOT_SCHEMA = previous;
  }
});

test("a crash before index publication can replay immutable files and a conflicting file stays intact", () => {
  const root = project(), first = publication(root, 0, model(root, 0), model(root, 1));
  publishArchitectureChange(root, first);
  const saved = readFileSync(join(root, "snapshots/index.json"), "utf8");
  rmSync(join(root, "snapshots/index.json"));
  publishArchitectureChange(root, first);
  expect(readFileSync(join(root, "snapshots/index.json"), "utf8")).toBe(saved);
  rmSync(join(root, "snapshots/index.json"));
  writeFileSync(join(root, "snapshots/1/model.json"), "old conflict");
  expect(() => publishArchitectureChange(root, first)).toThrow("ONTOLOGY_ARCHITECTURE_ARTIFACT_CONFLICT");
  expect(readFileSync(join(root, "snapshots/1/model.json"), "utf8")).toBe("old conflict");
  expect(existsSync(join(root, "snapshots/index.json"))).toBe(false);
});

test("publication refuses symlinked historical or destination paths", () => {
  const root = project(), external = project();
  const first = publication(root, 0, model(root, 0), model(root, 1));
  symlinkSync(external, join(root, "snapshots"));
  expect(() => publishArchitectureChange(root, first)).toThrow("Invalid architecture snapshot directory");
  rmSync(join(root, "snapshots"));
  mkdirSync(join(root, "snapshots"));
  symlinkSync(external, join(root, "snapshots/0"));
  expect(() => prepareArchitecturePublication(root, first)).toThrow("Invalid architecture snapshot directory");
  expect(existsSync(join(external, "model.json"))).toBe(false);
});

test("independent writers can only advance a shared architecture head once", async () => {
  const root = project(), a = model(root, 0), b = model(root, 1);
  const options = ["first", "competitor"].map(id => publication(root, 0, a, b, id));
  const module = new URL("../src/ontology-publication.ts", import.meta.url).href;
  const program = `import { publishArchitectureChange } from ${JSON.stringify(module)};
    publishArchitectureChange(process.argv[1], JSON.parse(process.argv[2]));`;
  const processes = options.map(binding => Bun.spawn([process.execPath, "--eval", program, root, JSON.stringify(binding)], {
    stdout: "ignore", stderr: "pipe",
  }));
  const outcomes = await Promise.all(processes.map(child => child.exited));
  expect(outcomes.sort()).toEqual([0, 1]);
  const index = read(root, "snapshots/index.json");
  expect(index.versions).toHaveLength(2);
  expect(["first", "competitor"]).toContain(index.versions[1].changeId);
});

test("a bound parent rejects a reindexed evidence replacement even when the model is identical", () => {
  const root = project(), a = model(root, 0), b = model(root, 1);
  const first = {...publication(root, 0, a, b), parentDigest: null, baseSourceSet: sources(root)};
  publishArchitectureChange(root, first);
  expect(publishArchitectureChange(root, first).number).toBe(1);
  const second = {...publication(root, 1, b, model(root, 2)), parentDigest: architectureParentDigest(root, 1)};
  expect(prepareArchitecturePublication(root, second).number).toBe(2);
  const index = read(root, "snapshots/index.json");
  const changed = jsonFile(root, "snapshots/1/evidence.json", {sources: {another: {revision: "replaced"}}});
  const manifest = read(root, "snapshots/1/source-set.json");
  manifest.evidence = changed;
  index.versions[1].sourceSet = jsonFile(root, "snapshots/1/source-set.json", manifest);
  index.versions[1].evidenceSha256 = changed.sha256;
  jsonFile(root, "snapshots/index.json", index);
  expect(() => publishArchitectureChange(root, second)).toThrow("ONTOLOGY_ARCHITECTURE_PARENT_CHANGED");
  expect(existsSync(join(root, "snapshots/2"))).toBe(false);
});
