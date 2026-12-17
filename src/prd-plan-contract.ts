import { z } from "zod/v4";
import { isArchitectureMethod, validateArchitecture } from "./architecture";
import { CandidateError } from "./candidate-error";

const text = z.string().refine(value => value.trim().length > 0, "Expected non-empty text");
const id = z.string().trim().min(1).max(64);
const architectureSchema = z.strictObject({
  method: z.string().refine(isArchitectureMethod, "Unknown architecture method"),
  modules: z.array(z.strictObject({
    name: text,
    phase: z.enum(["111", "101", "100", "000"]),
    driver: z.enum(["code", "llm", "agent", "explore"]),
    reason: text,
    judge: text,
    writeBoundary: text,
  })).min(1),
}).superRefine((value, ctx) => {
  try {
    validateArchitecture(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: String(error) });
  }
});

export const PlanProposalSchema = z.strictObject({
  title: text,
  obligations: z.array(z.strictObject({
    id,
    quote: text,
    promise: text,
    global: z.boolean(),
  })).min(1).max(256),
  items: z.array(z.strictObject({
    id,
    title: text,
    goal: text,
    prd: text,
    requirementIds: z.array(id).min(1),
    dependencies: z.array(id),
    deliverable: z.enum(["design", "code", "verification"]),
    acceptance: z.array(text).min(1),
    exclusions: z.array(text),
    writeScope: z.array(text),
    budget: z.strictObject({
      maxCalls: z.number().int().positive(),
      maxWallMs: z.number().int().positive(),
    }),
    architecture: architectureSchema,
  })).min(1).max(32),
  businessQuestions: z.array(text),
});

export type PlanProposal = z.infer<typeof PlanProposalSchema>;

export const PrdPlanSchema = PlanProposalSchema.extend({
  format: z.literal("dog.prd-plan/v1"),
  sourceSha256: z.string().length(64).regex(/^[0-9a-f]{64}$/),
  pendingDecisions: z.array(text),
});
export type PrdPlan = z.infer<typeof PrdPlanSchema>;

export function validateProposal(
  value: unknown,
  source: string,
  decisions: Record<string, string> = {},
): PlanProposal {
  const proposal = PlanProposalSchema.parse(value);
  const obligationIds = new Set<string>();
  const itemIds = new Set<string>();
  const quoteSources = [source, ...Object.values(decisions)];

  for (const obligation of proposal.obligations) {
    if (obligationIds.has(obligation.id)) throw new CandidateError(`Duplicate obligation ID: ${obligation.id}`);
    obligationIds.add(obligation.id);
    if (!quoteSources.some(value => value.includes(obligation.quote))) {
      throw new CandidateError(`Obligation ${obligation.id} quote is not in the source or human decisions`);
    }
  }
  for (const item of proposal.items) {
    if (itemIds.has(item.id)) throw new CandidateError(`Duplicate item ID: ${item.id}`);
    itemIds.add(item.id);
  }

  const covered = new Set(proposal.obligations.filter(obligation => obligation.global).map(obligation => obligation.id));
  for (const item of proposal.items) {
    if (new Set(item.requirementIds).size !== item.requirementIds.length) {
      throw new CandidateError(`Duplicate requirement reference in ${item.id}`);
    }
    if (new Set(item.dependencies).size !== item.dependencies.length) {
      throw new CandidateError(`Duplicate dependency in ${item.id}`);
    }
    for (const requirementId of item.requirementIds) {
      if (!obligationIds.has(requirementId)) throw new CandidateError(`Unknown obligation ${requirementId} in ${item.id}`);
      covered.add(requirementId);
    }
    for (const dependency of item.dependencies) {
      if (dependency === item.id) throw new CandidateError(`Item ${item.id} depends on itself`);
      if (!itemIds.has(dependency)) throw new CandidateError(`Unknown dependency ${dependency} in ${item.id}`);
    }
  }
  for (const obligationId of obligationIds) {
    if (!covered.has(obligationId)) throw new CandidateError(`Uncovered obligation: ${obligationId}`);
  }

  const items = new Map(proposal.items.map(item => [item.id, item]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(itemId: string): void {
    if (visiting.has(itemId)) throw new CandidateError(`Dependency cycle involving ${itemId}`);
    if (visited.has(itemId)) return;
    visiting.add(itemId);
    for (const dependency of items.get(itemId)!.dependencies) visit(dependency);
    visiting.delete(itemId);
    visited.add(itemId);
  }
  for (const itemId of itemIds) visit(itemId);
  return proposal;
}

export const PlanReviewFindingSchema = z.strictObject({ evidence: text, issue: text });
