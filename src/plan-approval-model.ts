import type { DomainModel } from "./tier0/v3";
import { decide, type Rule } from "./tier0/machine";

const states = ["awaiting_review", "needs_decision", "reviewed"] as const;
export type ReviewState = (typeof states)[number];

// Each review request names a revision. The host checks its authorization,
// decisions and idempotency key before committing the selected transition.
function revisionRules(from: ReviewState): Rule[] {
  const fields = { entityField: "revision", inputField: "requestedRevision" };
  const replay = from === "reviewed";
  return [
    { id: from + ".stale", from, command: "submitReview", guard: { op: "ne", ...fields },
      to: from, outcome: "stale_revision" },
    { id: from + ".current", from, command: "submitReview", guard: { op: "eq", ...fields },
      to: "reviewed", outcome: replay ? "check_replay" : "record_review" },
  ];
}

export const planApprovalModel = {
  sdk: "dog.tier0/v3", version: "plan-approval/1",
  concepts: [
    { id: "planning", kind: "context", term: "计划审批" },
    { id: "plan", kind: "entity", context: "planning", term: "修订计划" },
    { id: "planReview", kind: "aggregate", context: "planning", root: "plan", term: "计划审批聚合" },
    { id: "submitReview", kind: "command", context: "planning", aggregate: "planReview",
      term: "提交修订审批", input: { requestedRevision: "number" }, output: { outcome: "string" } },
  ],
  machines: [{
    id: "approval", aggregate: "planReview", states, fields: { revision: "number" },
    rules: states.flatMap(revisionRules),
  }],
} as const satisfies DomainModel;

export function decideReview(state: ReviewState, revision: number, requestedRevision: number) {
  return decide(planApprovalModel.machines[0], { state, fields: { revision } }, "submitReview", { requestedRevision });
}
