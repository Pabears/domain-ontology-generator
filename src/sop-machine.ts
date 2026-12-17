import { z } from "zod/v4";
import definition from "../ontology/sop/v1.json";
import { digest } from "./work-orders";

const label = z.string().trim().min(1);
const stage = z.strictObject({ id: label, name: label, requires: z.array(label).min(1),
  returns: z.record(label, label) });
const spec = z.strictObject({ version: z.literal("sop/1"), reworkLimit: z.number().int().positive(),
  investigateAt: label, stages: z.array(stage).length(13), roleEvidence: z.record(label,label) });
export const pinnedMachine = z.object({ sha256: label, rules: spec });
export type Machine = z.infer<typeof pinnedMachine>;

export function pinMachine(): Machine {
  const rules = spec.parse(definition);
  for (const [i,s] of rules.stages.entries()) {
    if (s.id !== "S"+i || Object.values(s.returns).some(to => !rules.stages.slice(0,i+1).some(t=>t.id===to))) {
      throw new Error("SOP 阶段顺序或返修路径无效：" + s.id);
    }
  }
  if (!rules.stages.some(s=>s.id===rules.investigateAt)) throw new Error("缺少调查节点");
  return { sha256: digest(JSON.stringify(rules)), rules };
}

export function gateFor(machine: Machine, node: {stage:string;role:string}) {
  const rule = machine.rules.stages.find(s=>s.id===node.stage);
  if (!rule) throw new Error("快照缺少 SOP 阶段 "+node.stage);
  const extra = machine.rules.roleEvidence[node.role];
  return { ...rule, requires: extra ? [...rule.requires,extra] : rule.requires };
}
