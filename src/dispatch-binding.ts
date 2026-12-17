import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { digest, type WorkOrder } from "./work-orders";
import { loadJson, revisionDir, scopeOf, type FileRef } from "./project-artifacts";
import {validateModel} from "./tier0/v3";

export const dispatchMode = "contract-pair" as const;
export const event = (order: WorkOrder, kind: string) => order.events.findLast(e => e.kind === kind);
export const authorization = (order: WorkOrder) => order.events.findLast(e =>
  e.kind === "node-completed" && (e.data as {stage: string}).stage === "S4");

// Revisions opt in independently. A new S4 approval supersedes the previous dispatch.
export function dispatchStatus(order: WorkOrder) {
  if ((order.events.find(e => e.kind === "queued")?.data as {dispatch?: string} | undefined)?.dispatch !== dispatchMode) return;
  const approval = authorization(order);
  const last = approval && order.events.findLast(e => e.kind.startsWith("pair-") &&
    (e.data as {authorizationSeq?:number}).authorizationSeq === approval.seq);
  return { authorizationSeq: approval?.seq, status: last?.kind ?? "awaiting_authorization", detail: last?.data };
}

export function frozenInput(order: WorkOrder) {
  const scope = scopeOf(order.id)!;
  const dir = revisionDir(order.id,order.revision);
  const inputRef: FileRef = JSON.parse(order.raw);
  const input = loadJson(dir,"input",inputRef);
  const designRef = event(order,"design-ready")?.data as FileRef;
  const bundle = loadJson(dir,"design",designRef);
  if (input.dispatch !== dispatchMode || bundle.pendingDecisions.length || !event(order,"succeeded"))
    throw Error("需要已通过的 v3 双角色设计");
  const model = validateModel(input.domainModel);
  const contract = bundle.design.contract;
  if (!contract || digest(contract.source) !== contract.sha256) throw Error("契约摘要不匹配");
  const approved = authorization(order)!;
  const receipt = approved.data as {role:string;candidate:string;artifacts:{authorization:string}};
  const ref = JSON.parse(receipt.artifacts.authorization);
  const path = join(dir,"authorization-"+ref.sha256+".json");
  if (receipt.role !== "human" || receipt.candidate !== inputRef.sha256 ||
      !/^[a-f0-9]{64}$/.test(ref.sha256) || ref.path !== path || realpathSync(path) !== path) throw Error("无效授权引用");
  const raw = readFileSync(path,"utf8");
  if (digest(raw) !== ref.sha256) throw Error("授权摘要不匹配");
  const { binding: b, delegation, scope: authorizedScope } = JSON.parse(raw);
  const previous = order.events.findLast(e => e.seq < approved.seq);
  if (!delegation?.trim() || !authorizedScope?.trim() || b?.project !== scope.project || b.job !== scope.job ||
      b.revision !== order.revision || b.seq !== previous?.seq || b.inputSha !== inputRef.sha256 ||
      b.candidateSha !== digest(JSON.stringify(bundle))) throw Error("授权与工单设计不匹配");
  return {dir, model, source:contract.source as string, binding:{
    ...scope, revision:order.revision, inputSha:inputRef.sha256, contractSha:contract.sha256 as string, authorizationSeq:approved.seq,
  }};
}

// Validate the same S4 proof that the worker will reopen before consuming it.
export function checkDispatchApproval(order: WorkOrder, receipt: Record<string,unknown>) {
  if (!dispatchStatus(order) || receipt.stage!=="S4" || receipt.outcome!=="passed") return;
  const last = order.events.at(-1)!;
  frozenInput({...order,events:[...order.events,{...last,seq:last.seq+1,kind:"node-completed",data:receipt}]});
}
