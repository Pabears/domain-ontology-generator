import { z } from "zod/v4";
import { scopeOf } from "./project-artifacts";
import type { WorkOrder } from "./work-orders";

const word = z.string().trim().min(1);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.number().int().positive().refine(Number.isSafeInteger);
const identity = z.strictObject({ project: sha.nullable(), job: word, revision });
const path = word.refine(value =>
  !value.startsWith("/") && !value.includes("\\") && !/^[A-Za-z]:/.test(value) &&
  !value.split("/").some(part => !part || part === "." || part === ".."),
  "文件路径必须是安全的项目相对路径");

export const deliveryProvenance = z.strictObject({
  format: z.literal("dog.delivery-provenance/v1"),
  workOrder: identity,
  dogGeneratedFiles: z.array(z.strictObject({
    path, generatedSha256: sha, deliveredSha256: sha,
    integration: z.enum(["unchanged", "modified"]),
    source: identity.extend({ evidence: word }),
  })),
  hostImplementedParts: z.array(z.strictObject({
    description: word, paths: z.array(path).min(1), actor: word, evidence: word,
  })),
  acceptance: z.array(z.strictObject({ actor: word, scope: word, evidence: word })).min(1),
  relatedOrders: z.array(identity.extend({ relationship: z.enum(["design", "implementation", "integration"]) })),
  limitations: z.array(word),
}).superRefine((value, ctx) => {
  if (!value.dogGeneratedFiles.length && !value.hostImplementedParts.length)
    ctx.addIssue({ code: "custom", message: "至少需要一项交付贡献" });
  const paths = new Set<string>();
  for (const file of value.dogGeneratedFiles) {
    if (paths.has(file.path)) ctx.addIssue({ code: "custom", message: "文件路径重复" });
    paths.add(file.path);
    if ((file.integration === "unchanged") !== (file.generatedSha256 === file.deliveredSha256))
      ctx.addIssue({ code: "custom", message: "合入方式与摘要不一致" });
  }
  for (const part of value.hostImplementedParts) for (const item of part.paths) {
    if (paths.has(item)) ctx.addIssue({ code: "custom", message: "文件路径重复" });
    paths.add(item);
  }
});
export type DeliveryProvenance = z.infer<typeof deliveryProvenance>;

export function deliveryIdentity(order: WorkOrder) {
  const scope = scopeOf(order.id);
  return { project: scope?.project ?? null, job: scope?.job ?? order.id, revision: order.revision };
}

export function deliverySummary(order: WorkOrder) {
  const workOrder = deliveryIdentity(order);
  const delivered = order.events.findLast(e => {
    if (e.kind !== "delivered" || !e.data || typeof e.data !== "object") return false;
    const data = e.data as Record<string, unknown>;
    return data.stage === "S12" && data.outcome === "passed";
  });
  const base = {
    status: delivered ? "delivered" as const : "pending" as const,
    receiptSeq: delivered?.seq ?? null,
    destination: delivered && typeof (delivered.data as Record<string, unknown>).destination === "string"
      ? (delivered.data as { destination: string }).destination : null,
    workOrder,
  };
  if (!delivered || !Object.hasOwn(delivered.data as object, "provenance"))
    return { ...base, provenanceStatus: "unreported" as const, mode: "unreported" as const, provenance: null };
  const result = deliveryProvenance.safeParse((delivered.data as Record<string, unknown>).provenance);
  if (!result.success || result.data.workOrder.project !== workOrder.project ||
      result.data.workOrder.job !== workOrder.job || result.data.workOrder.revision !== workOrder.revision)
    return { ...base, provenanceStatus: "invalid" as const, mode: "unreported" as const, provenance: null };
  const dog = result.data.dogGeneratedFiles.length > 0;
  const host = result.data.hostImplementedParts.length > 0;
  return { ...base, provenanceStatus: "reported" as const,
    mode: dog && host ? "hybrid" as const : dog ? "dog_generated" as const : "host_only" as const,
    provenance: result.data };
}
