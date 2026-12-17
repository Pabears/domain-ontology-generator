import { isDeepStrictEqual } from "node:util";
import { validateArchitecture, type Architecture } from "./architecture";
import { loadJson, revisionDir, saveJson, scopedJob, scopeOf } from "./project-artifacts";
import { diffModels } from "./tier0";
import { verifyContract } from "./tier0/contract-ast";
import { emitContract, validateModel, type DomainModel } from "./tier0/v3";
import { digest, projectRoot, readOrders, transition, type WorkOrder } from "./work-orders";

export interface SourceRef {
  project: string;
  job: string;
  revision: number;
}

export interface Selection {
  kind: "concept" | "rule";
  id: string;
  machine?: string;
}

export interface DraftRef extends SourceRef {
  sha256: string;
}

export interface Draft {
  source: SourceRef;
  baseSha: string;
  selected: Selection[];
  comment: string;
  nextModel: DomainModel;
  diff: ReturnType<typeof diffModels>;
}

const shaPattern = /^[a-f0-9]{64}$/;
const statuses = new Set([
  "queued", "executing", "succeeded", "needs_decision", "failed",
  "interrupted", "candidate_ready",
]);
const draftKind = "model-draft";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function sourceRef(value: unknown): SourceRef {
  if (!record(value) || typeof value.project !== "string" || typeof value.job !== "string" ||
      typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1) {
    throw new Error("Invalid source reference");
  }
  const id = scopedJob(value.project, value.job);
  const scope = scopeOf(id);
  if (!scope || scope.project !== value.project || scope.job !== value.job) {
    throw new Error("Invalid source scope");
  }
  return { project: value.project, job: value.job, revision: value.revision };
}

function draftRef(value: unknown): DraftRef {
  if (!record(value) || !exactKeys(value, ["project", "job", "revision", "sha256"]) ||
      typeof value.sha256 !== "string" || !shaPattern.test(value.sha256)) {
    throw new Error("Invalid draft reference");
  }
  return { ...sourceRef(value), sha256: value.sha256 };
}

function orderId(source: SourceRef): string {
  return scopedJob(source.project, source.job);
}

function exactOrder(source: SourceRef): WorkOrder {
  const order = readOrders(orderId(source)).find(item => item.revision === source.revision);
  if (!order) throw new Error("Source revision not found");
  return order;
}

function currentOrder(source: SourceRef): WorkOrder {
  const orders = readOrders(orderId(source));
  const latest = orders.at(-1);
  if (!latest || latest.revision !== source.revision) throw new Error("Source revision is stale");
  return latest;
}

function statusOf(order: WorkOrder): string {
  return order.events.filter(event => statuses.has(event.kind)).at(-1)?.kind ?? "";
}

function requireSucceeded(order: WorkOrder): void {
  if (statusOf(order) !== "succeeded") throw new Error("Source generation has not succeeded");
}

function readOrderOntology(source: SourceRef, order: WorkOrder) {
  const ready = order.events.filter(event => event.kind === "design-ready").at(-1);
  if (!ready || !record(ready.data) || typeof ready.data.file !== "string" ||
      typeof ready.data.sha256 !== "string") throw new Error("Missing design reference");
  const bundle: unknown = loadJson(revisionDir(orderId(source), source.revision), "design", {
    file: ready.data.file,
    sha256: ready.data.sha256,
  });
  if (!record(bundle) || !record(bundle.design) || !record(bundle.design.contract)) {
    throw new Error("Invalid design bundle");
  }
  const model = validateModel(bundle.domainModel);
  const contract = bundle.design.contract;
  if (contract.language !== "typescript" || typeof contract.source !== "string" ||
      typeof contract.sha256 !== "string" || !shaPattern.test(contract.sha256) ||
      digest(contract.source) !== contract.sha256) {
    throw new Error("Invalid contract evidence");
  }
  verifyContract(contract.source, model);
  if (emitContract(model) !== contract.source) throw new Error("Contract does not match model");
  return { source, model, contractSha: contract.sha256, contractSource: contract.source, status: statusOf(order) };
}

export function readOntology(source: SourceRef) {
  const checked = sourceRef(source);
  return readOrderOntology(checked, exactOrder(checked));
}

function selections(value: unknown, model: DomainModel): Selection[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error("Select between 1 and 100 items");
  }
  const seen = new Set<string>();
  return value.map((item: unknown): Selection => {
    if (!record(item) || typeof item.id !== "string" || !item.id.trim()) {
      throw new Error("Invalid selection");
    }
    let selection: Selection;
    let key: string;
    if (item.kind === "concept" && exactKeys(item, ["kind", "id"])) {
      if (!model.concepts.some(concept => concept.id === item.id)) throw new Error("Unknown concept");
      selection = { kind: "concept", id: item.id };
      key = JSON.stringify(["concept", item.id]);
    } else if (item.kind === "rule" && exactKeys(item, ["kind", "id", "machine"]) &&
               typeof item.machine === "string" && item.machine.trim()) {
      const machine = model.machines.find(candidate => candidate.id === item.machine);
      if (!machine || !machine.rules.some(rule => rule.id === item.id)) throw new Error("Unknown rule");
      selection = { kind: "rule", id: item.id, machine: item.machine };
      key = JSON.stringify(["rule", item.machine, item.id]);
    } else {
      throw new Error("Invalid selection");
    }
    if (seen.has(key)) throw new Error("Duplicate selection");
    seen.add(key);
    return selection;
  });
}

function validateDraft(value: unknown, source: SourceRef, model: DomainModel, contractSha: string): Draft {
  if (!record(value) || !exactKeys(value, ["source", "baseSha", "selected", "comment", "nextModel", "diff"]) ||
      !record(value.source) || !exactKeys(value.source, ["project", "job", "revision"]) ||
      !isDeepStrictEqual(sourceRef(value.source), source) || value.baseSha !== contractSha ||
      typeof value.comment !== "string" || !value.comment.trim() || value.comment.length > 4000 ||
      value.comment !== value.comment.trim()) {
    throw new Error("Invalid draft contents");
  }
  const selected = selections(value.selected, model);
  const nextModel = validateModel(value.nextModel);
  const before = emitContract({ ...model, version: model.version });
  const after = emitContract({ ...nextModel, version: model.version });
  if (before !== after && nextModel.version === model.version) {
    throw new Error("Changed model requires a new version");
  }
  const diff = diffModels(model, nextModel);
  if (!isDeepStrictEqual(value.diff, diff)) throw new Error("Invalid draft diff");
  return { source, baseSha: contractSha, selected, comment: value.comment, nextModel, diff };
}

function hasDraftEvent(order: WorkOrder, ref: DraftRef): boolean {
  return order.events.some(event => event.kind === "ontology-draft-created" &&
    record(event.data) && exactKeys(event.data, ["ref"]) &&
    isDeepStrictEqual(event.data.ref, ref));
}

export function saveDraft(input: {
  source: SourceRef;
  baseSha: string;
  selected: Selection[];
  comment: string;
  nextModel?: unknown;
}): { ref: DraftRef; draft: Draft } {
  if (!record(input) || !record(input.source) ||
      !exactKeys(input.source, ["project", "job", "revision"])) throw new Error("Invalid source reference");
  const source = sourceRef(input.source);
  let order = currentOrder(source);
  requireSucceeded(order);
  const ontology = readOrderOntology(source, order);
  if (typeof input.baseSha !== "string" || input.baseSha !== ontology.contractSha) {
    throw new Error("Source contract has changed");
  }
  if (typeof input.comment !== "string" || !input.comment.trim() || input.comment.trim().length > 4000) {
    throw new Error("Invalid comment");
  }
  const nextModel = input.nextModel === undefined ? ontology.model : validateModel(input.nextModel);
  const draft = validateDraft({
    source,
    baseSha: ontology.contractSha,
    selected: selections(input.selected, ontology.model),
    comment: input.comment.trim(),
    nextModel,
    diff: diffModels(ontology.model, nextModel),
  }, source, ontology.model, ontology.contractSha);
  const text = JSON.stringify(draft);
  const file = saveJson(revisionDir(orderId(source), source.revision), draftKind, text);
  const ref: DraftRef = { ...source, sha256: file.sha256 };

  // A competing append may change the last sequence; retry only after re-reading
  // and rechecking the current revision, status, and immutable design evidence.
  for (;;) {
    order = currentOrder(source);
    requireSucceeded(order);
    const current = readOrderOntology(source, order);
    if (current.contractSha !== draft.baseSha) throw new Error("Source contract has changed");
    if (hasDraftEvent(order, ref)) return { ref, draft };
    const last = order.events.at(-1);
    if (!last) throw new Error("Source has no event history");
    try {
      transition(orderId(source), source.revision, last.seq, "dog-ontology-editor", actual => {
        requireSucceeded(actual);
        const verified = readOrderOntology(source, actual);
        if (verified.contractSha !== draft.baseSha) throw new Error("Source contract has changed");
        return { kind: "ontology-draft-created", data: { ref } };
      });
      return { ref, draft };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "工单状态已变更") throw error;
    }
  }
}

export function readDraft(input: DraftRef): Draft {
  const ref = draftRef(input);
  const source: SourceRef = { project: ref.project, job: ref.job, revision: ref.revision };
  const order = exactOrder(source);
  if (!hasDraftEvent(order, ref)) throw new Error("Draft event not found");
  const ontology = readOrderOntology(source, order);
  const value: unknown = loadJson(revisionDir(orderId(source), source.revision), draftKind, {
    file: `model-draft-${ref.sha256}.json`,
    sha256: ref.sha256,
  });
  return validateDraft(value, source, ontology.model, ontology.contractSha);
}

export function prepareDraftSubmission(ref: DraftRef, prd: string, architecture: unknown): {
  root: string;
  input: { id: string; prd: string; target: "design"; domainModel: DomainModel; architecture: Architecture };
} {
  const checked = draftRef(ref);
  const draft = readDraft(checked);
  const order = currentOrder(draft.source);
  requireSucceeded(order);
  const ontology = readOrderOntology(draft.source, order);
  if (ontology.contractSha !== draft.baseSha) throw new Error("Source contract has changed");
  if (typeof prd !== "string" || !prd.trim()) throw new Error("PRD is required");
  const validatedArchitecture = validateArchitecture(architecture);
  const root = projectRoot(draft.source.project);
  if (!root) throw new Error("Project not found");
  const provenance = JSON.stringify({ comment: draft.comment, selected: draft.selected });
  return {
    root,
    input: {
      id: "MODEL-" + checked.sha256.slice(0, 24),
      prd: "DOG ontology draft " + JSON.stringify(checked) + "\n\n" + prd +
        "\n\nDOG ontology draft provenance " + provenance,
      target: "design",
      domainModel: draft.nextModel,
      architecture: validatedArchitecture,
    },
  };
}
