import { z } from "zod/v4";
import { decideReview } from "./plan-approval-model";
import { PrdPlanSchema, validateProposal, type PrdPlan } from "./prd-plan-contract";
import { digest, readOrders, transition, type Entry, type WorkOrder } from "./work-orders";
import { loadJson, revisionDir, saveJson, scopeOf, type FileRef } from "./project-artifacts";

export class PlanError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.name = "PlanError";
    this.status = status;
  }
}

const nonempty = z.string().refine(value => value.trim().length > 0);
const reviewSchema = z.strictObject({
  expectedSeq: z.number().int().positive().safe(),
  proposalSha256: z.string().regex(/^[a-f0-9]{64}$/),
  idempotencyKey: nonempty.refine(value => value.length <= 128),
  reviewer: nonempty,
  authorization: z.strictObject({ delegation: nonempty, scope: nonempty }),
  decisions: z.array(z.strictObject({
    id: nonempty,
    decision: z.enum(["approve", "revise", "defer", "reject"]),
    reason: z.string().optional(),
  })).superRefine((decisions, ctx) => {
    for (const [index, decision] of decisions.entries()) {
      if ((decision.decision === "revise" || decision.decision === "reject") &&
          (!decision.reason || !decision.reason.trim())) {
        ctx.addIssue({ code: "custom", path: [index, "reason"], message: "Reason required" });
      }
    }
  }),
});
type ReviewBody = z.infer<typeof reviewSchema>;
type Binding = { project: string; job: string; revision: number; inputSha: string; proposalSha256: string };
type Blocked = { id: string; dependencies: string[] };
type Manifest = {
  format: "dog.prd-plan-approval/v1";
  binding: Binding;
  reviewer: string;
  authorization: ReviewBody["authorization"];
  decisions: ReviewBody["decisions"];
  approved: string[];
  blocked: Blocked[];
  frozenItems: Array<PrdPlan["items"][number] & { effectiveConstraints: PrdPlan["obligations"] }>;
};
type Context = { dir: string; plan: PrdPlan; binding: Binding; seq: number; generation: string | undefined };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object).sort().map(key => JSON.stringify(key) + ":" + canonical(object[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function context(order: WorkOrder): Context {
  const scope = scopeOf(order.id);
  if (!scope || order.ontology !== "ddd.prd-service/v1") throw new PlanError("plan not found", 404);
  try {
    const dir = revisionDir(order.id, order.revision);
    if (digest(order.raw) !== order.sha256) throw new Error("invalid input pointer");
    const inputRef = JSON.parse(order.raw) as FileRef;
    const input = loadJson(dir, "input", inputRef) as { target?: unknown; prd?: unknown; decisions?: unknown };
    if (!input || input.target !== "plan" || typeof input.prd !== "string") throw new Error("not a plan input");
    if (input.decisions !== undefined && (input.decisions === null || typeof input.decisions !== "object" || Array.isArray(input.decisions) || Object.values(input.decisions).some(value => typeof value !== "string"))) throw new Error("invalid decisions");
    const ready = [...order.events].reverse().find(event => event.kind === "design-ready");
    if (!ready) throw new Error("no ready plan");
    const ref = ready.data as FileRef;
    const plan = PrdPlanSchema.parse(loadJson(dir, "design", ref));
    if (plan.sourceSha256 !== digest(input.prd)) throw new Error("source mismatch");
    const { format, sourceSha256, pendingDecisions, ...proposal } = plan;
    validateProposal(proposal, input.prd, (input.decisions ?? {}) as Record<string, string>);
    const generation = [...order.events].reverse().find(event => ["queued", "executing", "succeeded", "candidate_ready", "needs_decision", "failed", "interrupted"].includes(event.kind))?.kind;
    const seq = order.events.at(-1)?.seq;
    if (!seq) throw new Error("missing sequence");
    return { dir, plan, binding: { ...scope, revision: order.revision, inputSha: inputRef.sha256, proposalSha256: ref.sha256 }, seq, generation };
  } catch (error) {
    if (error instanceof PlanError) throw error;
    throw new PlanError("plan not found", 404);
  }
}

function buildManifest(ctx: Context, body: ReviewBody): Manifest {
  const byId = new Map(ctx.plan.items.map(item => [item.id, item]));
  const decisions = new Map<string, ReviewBody["decisions"][number]>();
  for (const decision of body.decisions) {
    if (!byId.has(decision.id) || decisions.has(decision.id)) throw new PlanError("invalid decisions", 400);
    decisions.set(decision.id, decision);
  }
  if (decisions.size !== byId.size) throw new PlanError("invalid decisions", 400);
  const approved = ctx.plan.items.filter(item => decisions.get(item.id)?.decision === "approve").map(item => item.id);
  if (approved.length && ctx.plan.pendingDecisions.length) throw new PlanError("pending decisions");
  const approvedSet = new Set(approved);
  const blocked: Blocked[] = [];
  for (const id of approved) {
    const seen = new Set<string>();
    const missing = new Set<string>();
    const visit = (current: string) => {
      for (const dependency of byId.get(current)!.dependencies) {
        if (seen.has(dependency)) continue;
        seen.add(dependency);
        if (!approvedSet.has(dependency)) missing.add(dependency);
        visit(dependency);
      }
    };
    visit(id);
    if (missing.size) blocked.push({ id, dependencies: [...missing].sort() });
  }
  const effectiveConstraints = ctx.plan.obligations.filter(obligation => obligation.global);
  return {
    format: "dog.prd-plan-approval/v1", binding: ctx.binding, reviewer: body.reviewer,
    authorization: body.authorization, decisions: body.decisions, approved, blocked,
    frozenItems: ctx.plan.items.filter(item => approvedSet.has(item.id)).map(item => ({ ...item, effectiveConstraints })),
  };
}

function loadReview(ctx: Context, event: Entry): { ref: FileRef; manifest: Manifest; seq: number } {
  try {
    const data = event.data as { key: unknown; requestSha: unknown; ref: FileRef };
    if (!data || typeof data.key !== "string" || !data.key.trim() || data.key.length > 128 || typeof data.requestSha !== "string" || !/^[a-f0-9]{64}$/.test(data.requestSha)) throw new Error("invalid event");
    const manifest = loadJson(ctx.dir, "plan-review", data.ref) as Manifest;
    if (!manifest || manifest.format !== "dog.prd-plan-approval/v1" || canonical(manifest.binding) !== canonical(ctx.binding)) throw new Error("invalid binding");
    const body = reviewSchema.parse({ expectedSeq: 1, proposalSha256: ctx.binding.proposalSha256, idempotencyKey: data.key, reviewer: manifest.reviewer, authorization: manifest.authorization, decisions: manifest.decisions });
    if (canonical(buildManifest(ctx, body)) !== canonical(manifest)) throw new Error("invalid manifest");
    return { ref: data.ref, manifest, seq: event.seq };
  } catch {
    throw new PlanError("invalid review binding");
  }
}

function reviewEvent(order: WorkOrder): Entry | undefined {
  const events = order.events.filter(event => event.kind === "plan-reviewed");
  if (events.length > 1) throw new PlanError("invalid review state");
  return events[0];
}

function receipt(review: { ref: FileRef; manifest: Manifest; seq: number }) {
  return { ref: review.ref, approved: review.manifest.approved, blocked: review.manifest.blocked, seq: review.seq };
}

export function planView(order: WorkOrder, query?: { item?: string; offset?: number; limit?: number }): object {
  if (query !== undefined && (query === null || typeof query !== "object" || Array.isArray(query))) throw new PlanError("invalid query", 400);
  const q = query ?? {};
  if (Object.keys(q).some(key => !["item", "offset", "limit"].includes(key)) ||
      (q.item !== undefined && (typeof q.item !== "string" || !q.item.trim() || q.offset !== undefined || q.limit !== undefined)) ||
      (q.offset !== undefined && (!Number.isSafeInteger(q.offset) || q.offset < 0)) ||
      (q.limit !== undefined && (!Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > 100))) throw new PlanError("invalid query", 400);
  const ctx = context(order);
  const event = reviewEvent(order);
  const review = event ? loadReview(ctx, event) : undefined;
  const status = review ? "reviewed" : ctx.plan.pendingDecisions.length ? "needs_decision" : "awaiting_review";
  const binding = { ...ctx.binding, seq: ctx.seq };
  if (q.item !== undefined) {
    const item = ctx.plan.items.find(candidate => candidate.id === q.item);
    if (!item) throw new PlanError("item not found", 404);
    return { binding, status, item, effectiveConstraints: ctx.plan.obligations.filter(obligation => obligation.global) };
  }
  const offset = q.offset ?? 0;
  const limit = q.limit ?? 20;
  const decisions = new Map(review?.manifest.decisions.map(decision => [decision.id, decision.decision]) ?? []);
  const blocked = new Map(review?.manifest.blocked.map(entry => [entry.id, entry.dependencies]) ?? []);
  return {
    format: "dog.prd-plan-summary/v1", binding, status, title: ctx.plan.title.slice(0, 120),
    total: ctx.plan.items.length, offset, limit,
    items: ctx.plan.items.slice(offset, offset + limit).map(item => ({
      id: item.id, title: item.title.slice(0, 120), goal: item.goal.slice(0, 200),
      dependencies: item.dependencies, deliverable: item.deliverable,
      ...(decisions.has(item.id) ? { decision: decisions.get(item.id) } : {}),
      ...(blocked.has(item.id) ? { blockedBy: blocked.get(item.id) } : {}),
    })),
    pendingDecisions: ctx.plan.pendingDecisions,
    ...(review ? { review: { ref: review.ref, approved: review.manifest.approved, blocked: review.manifest.blocked } } : {}),
  };
}

export function reviewPlan(id: string, revision: number, body: unknown): object {
  const parsed = reviewSchema.safeParse(body);
  if (!parsed.success) throw new PlanError("invalid body", 400);
  const request = parsed.data;
  const requestSha = digest(canonical(request));
  const latest = readOrders(id).at(-1);
  if (!latest) throw new PlanError("stale revision");
  const existing = reviewEvent(latest);
  const phase = existing ? "reviewed" : latest.events.some(e => e.kind === "needs_decision") ? "needs_decision" : "awaiting_review";
  const decision = decideReview(phase, latest.revision, revision);
  if (decision.outcome === "stale_revision") throw new PlanError("stale revision");
  if (decision.outcome === "check_replay" && existing) {
    const data = existing.data as { key?: unknown; requestSha?: unknown };
    if (data?.key !== request.idempotencyKey || data.requestSha !== requestSha) throw new PlanError("review conflict");
    return receipt(loadReview(context(latest), existing));
  }
  if (decision.outcome !== "record_review" || decision.state !== "reviewed")
    throw new PlanError("unsupported review transition");
  const initial = context(latest);
  if (initial.seq !== request.expectedSeq || initial.binding.proposalSha256 !== request.proposalSha256 || !["succeeded", "needs_decision"].includes(initial.generation ?? "")) throw new PlanError("stale plan or state");
  buildManifest(initial, request);
  let seq: number;
  try {
    seq = transition(id, revision, request.expectedSeq, request.reviewer, order => {
      if (reviewEvent(order)) throw new PlanError("review conflict");
      const current = context(order);
      if (current.binding.proposalSha256 !== request.proposalSha256 || !["succeeded", "needs_decision"].includes(current.generation ?? "")) throw new PlanError("stale plan or state");
      const manifest = buildManifest(current, request);
      const ref = saveJson(current.dir, "plan-review", JSON.stringify(manifest, null, 2));
      return { kind: "plan-reviewed", data: { key: request.idempotencyKey, requestSha, ref } };
    });
  } catch (error) {
    if (error instanceof PlanError) throw error;
    // A concurrent identical request may have committed before this CAS.
    const current = readOrders(id).at(-1);
    if (current?.revision === revision) {
      const event = reviewEvent(current);
      const data = event?.data as { key?: unknown; requestSha?: unknown } | undefined;
      if (event && data?.key === request.idempotencyKey && data.requestSha === requestSha) return receipt(loadReview(context(current), event));
    }
    throw new PlanError("stale plan or state");
  }
  const current = readOrders(id).find(order => order.revision === revision);
  const event = current?.events.find(entry => entry.seq === seq && entry.kind === "plan-reviewed");
  if (!current || !event) throw new PlanError("review receipt unavailable");
  return receipt(loadReview(context(current), event));
}
