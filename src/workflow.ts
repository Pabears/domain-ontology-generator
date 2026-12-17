import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { z } from "zod/v4";
import { digest, readOrders, record, registerOrder, transition, transitionOnce, type WorkOrder } from "./work-orders";
import { treeReceipt } from "./git-worktree";
import { gateFor, pinnedMachine, pinMachine } from "./sop-machine";
import { deliveryIdentity, deliveryProvenance, deliverySummary } from "./delivery-provenance";
import { checkDispatchApproval } from "./dispatch-binding";

const word = z.string().min(1);
const node = z.object({ stage: word, role: word, task: word });
const ontology = z.strictObject({
  version: word, roles: z.record(word,word),
  stages: z.array(z.strictObject({ id: word, nodes: z.array(word).min(1) })),
  optional: z.array(z.strictObject({ when: word, at: word, role: word })),
});
const opened = z.object({ nodes: z.array(node).min(1), ontologySha: word, version: word, candidate: word,
  machine: pinnedMachine.optional() });
const developmentDir = fileURLToPath(new URL("../ontology/development/", import.meta.url));
export const activeOntology = () => "v" + JSON.parse(readFileSync(join(developmentDir, "active.json"), "utf8")).version;

export function plan(version: string, tags: string[], candidate: string) {
  if (!/^v[1-9][0-9]*$/.test(version)) throw new Error("未知本体版本 " + version);
  const raw = readFileSync(join(developmentDir, version + ".json"), "utf8");
  const o = ontology.parse(JSON.parse(raw));
  if ("v" + o.version !== version || o.stages.length !== 13 ||
      o.stages.some((s,i) => s.id !== "S" + i)) throw new Error("本体阶段与 S0–S12 不一致");
  const known = new Set(Object.keys(o.roles));
  for (const opt of o.optional) {
    if (!o.stages.some(s => s.id === opt.at) || !known.has(opt.role)) throw new Error("本体扩展引用无效");
  }
  for (const tag of tags) if (!o.optional.some(o => o.when === tag)) throw new Error("本体不支持标记 " + tag);
  const nodes = o.stages.flatMap(stage => {
    const roles = [...stage.nodes, ...o.optional.filter(opt => opt.at === stage.id && tags.includes(opt.when)).map(o => o.role)];
    return [...new Set(roles)].map(role => {
      if (!known.has(role)) throw new Error("未知角色 " + role);
      return {stage:stage.id, role, task:o.roles[role]!};
    });
  });
  return opened.parse({ nodes, version, ontologySha: digest(raw), candidate, machine:pinMachine() });
}

export function state(order: WorkOrder) {
  const start = order.events.find(e => e.kind === "workflow-opened");
  if (!start) throw new Error("该工单没有已开启的工作流");
  const p = opened.parse(start.data);
  if (p.machine && digest(JSON.stringify(p.machine.rules)) !== p.machine.sha256) throw new Error("SOP 快照摘要不匹配");
  let index = 0, paused = false, finished = false, lease: number | null = null;
  const failures = new Map<string,number>();
  for (const e of order.events) {
    if (e.kind === "node-started") lease = e.seq;
    else if (e.kind === "node-rejected") {
      lease = null;
      if (p.machine) {
        const { stage, role, problem, rollbackIndex, investigation } = e.data as {
          stage:string; role:string; problem:string; rollbackIndex:number; investigation:boolean };
        if (!Number.isInteger(rollbackIndex) || rollbackIndex<0 || rollbackIndex>index ||
          p.nodes[index]?.stage!==stage || p.nodes[index]?.role!==role) throw new Error("返修记录与 SOP 快照不一致");
        const key=JSON.stringify([stage,role,problem]);
        failures.set(key,investigation ? 0 : (failures.get(key)??0)+1);
        index=rollbackIndex;
      }
    }
    else if (e.kind === "node-completed") { index++; lease = null; }
    else if (e.kind === "paused") { paused = true; lease = null; }
    else if (e.kind === "resumed") paused = false;
    else if (e.kind === "delivered") { index++; finished = true; lease = null; }
  }
  return {id:order.id, revision:order.revision, version:p.version, ontologySha:p.ontologySha, candidate:treeReceipt(order)?.commit ?? p.candidate,
    machine:p.machine,gate:p.machine && p.nodes[index] ? gateFor(p.machine,p.nodes[index]!) : undefined,
    failures:Object.fromEntries(failures),
    seq:order.events.at(-1)!.seq, paused, finished, lease, next:p.nodes[index] ?? null, nodes:p.nodes,
    delivery:deliverySummary(order)};
}
export function current(id: string, rev: number) {
  const order = readOrders(id).find(o => o.revision === rev);
  if (!order) throw new Error("未知工单版本");
  return state(order);
}
export const receiptSchema = z.strictObject({ candidate: word, evidence: word, actor: word, role: word, stage: word,
  outcome:z.enum(["passed","rejected"]), destination:z.string().optional(),
  artifacts:z.record(word,z.string().trim().min(1)).optional(),
  reason:z.string().trim().min(1).optional(), problem:z.string().trim().min(1).optional(),
  provenance:deliveryProvenance.optional() });
export class MissingStageEvidence extends Error {}
export function advance(id: string, revision: number, seq: number, input: unknown, lease: number|null = null) {
  const r = receiptSchema.parse(input);
  transition(id,revision,seq,r.actor,order => receiptEvent(order,r,lease));
  return current(id,revision);
}
export function advanceOnce(id:string,revision:number,seq:number,key:string,input:unknown) {
  const r=receiptSchema.parse(input);
  if(r.stage==='S4')throw Error('USE_DOG_DECIDE');
  return transitionOnce(id,revision,seq,r.actor,key,{operation:'receipt',receipt:r},order=>receiptEvent(order,r,null));
}
function receiptEvent(order:WorkOrder,r:z.infer<typeof receiptSchema>,lease:number|null) {
    const s = state(order);
    if (r.provenance !== undefined) {
      const expected = deliveryIdentity(order), actual = r.provenance.workOrder;
      if (r.stage !== "S12" || r.outcome !== "passed" || actual.project !== expected.project ||
          actual.job !== expected.job || actual.revision !== expected.revision)
        throw new Error("交付来源与阶段或工单版本不一致");
    }
    if (s.paused || !s.next || s.finished) throw new Error("工单已暂停或终止");
    if (s.lease !== lease) throw new Error("节点租约不匹配");
    if (s.next.role !== r.role || s.next.stage !== r.stage || r.candidate !== s.candidate)
      throw new Error("回执与阶段、角色或候选不一致");
    if (["blackbox-tester","lens-reviewer","release-executor"].includes(r.role) &&
        order.events.some(e => e.kind === "node-completed" && e.actor === r.actor &&
          (e.data as {role:string}).role === "fixer")) throw new Error("该节点需要区别于实现者的执行身份");
    if (r.outcome === "rejected") {
      if (!s.machine || !s.gate) return {kind:"node-rejected",data:r};
      const problem=r.problem ?? r.evidence.trim();
      if (!problem) throw new Error("拒绝须指定失败问题");
      const reason=r.reason??"retry";
      if (reason!=="retry" && !Object.hasOwn(s.gate.returns,reason)) throw new Error("该阶段不允许此返修原因");
      const count=(s.failures[JSON.stringify([r.stage,r.role,problem])]??0)+1;
      const investigation=count>=s.machine.rules.reworkLimit;
      const index=s.nodes.findIndex(n=>n.stage===r.stage && n.role===r.role);
      const target=investigation ? s.machine.rules.investigateAt : s.gate.returns[reason];
      const rollbackIndex=target ? Math.min(index,s.nodes.findIndex(n=>n.stage===target)) : index;
      return {kind:"node-rejected",data:{...r,problem,reason,investigation,rollbackIndex}};
    }
    if (s.gate) for(const name of s.gate.requires){
      if(!r.artifacts || !Object.hasOwn(r.artifacts,name)) throw new MissingStageEvidence("缺少阶段证据："+name);
    }
    if (r.stage === "S12" && !r.destination?.trim()) throw new Error("缺少交付目的地");
    if (r.stage === "S4") checkDispatchApproval(order,r);
    return {kind:r.stage === "S12" ? "delivered" : "node-completed", data:r};
}
export const workflowUsage = [
  "orders [id] | workflow open <id> <story-file> <candidate> [vN] [tag ...]",
  "workflow status <id> <rev> | workflow step <id> <rev> <seq> <receipt.json>",
  "workflow pause|resume <id> <rev> <seq>",
];
export async function workflowCommand(args: string[]) {
  const [command,id,revision,sequence,arg,...tags] = args;
  if (command === "open" && id && revision && sequence) {
    const raw = await readFile(revision, "utf8");
    const version = arg ?? activeOntology();
    const p = plan(version,tags,sequence);
    const rev = registerOrder(id,raw,p.ontologySha,"host",undefined,{kind:"workflow-opened", data:p});
    return current(id,rev);
  }
  const rev = Number(revision), seq = Number(sequence);
  if (!id || !Number.isSafeInteger(rev) || rev < 1) throw new Error(workflowUsage.join("\n"));
  if (command === "status" && args.length === 3) return current(id,rev);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("缺少有效状态序号");
  if (command === "step" && arg && args.length === 5) return advance(id,rev,seq,JSON.parse(await readFile(arg, "utf8")));
  if ((command === "pause" || command === "resume") && args.length === 4) {
    transition(id,rev,seq,"host",order => {
      const s = state(order);
      if (s.finished || (command === "pause") === s.paused) throw new Error("当前状态无法执行此操作");
      return {kind:command === "pause" ? "paused" : "resumed",data:{}};
    });
    return current(id,rev);
  }
  throw new Error(workflowUsage.join("\n"));
}
