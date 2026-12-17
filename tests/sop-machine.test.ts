import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { advance, current, plan, state } from "../src/workflow";
import { registerOrder, readOrders } from "../src/work-orders";

test("SOP snapshot enforces typed gates, rewinds after rejection and escalates repeated problems",()=>{
  const dir=mkdtempSync(join(tmpdir(),"ddd-sop-"));
  const before=process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB=join(dir,"orders.sqlite");
  try {
    const p=plan("v2",["migration"],"abc");
    registerOrder("SOP","test",p.ontologySha,"host",undefined,{kind:"workflow-opened",data:p});
    let s=current("SOP",1);
    function submit(changes:Record<string,unknown>={}) {
      const next=s.next!;
      s=advance("SOP",1,s.seq,{stage:next.stage,role:next.role,actor:next.role,candidate:"abc",
        evidence:"unit fixture",outcome:"passed",artifacts:Object.fromEntries(s.gate!.requires.map(k=>[k,"fixture/"+k])),...changes});
    }
    expect(()=>submit({artifacts:{triage:" "}})).toThrow();
    expect(()=>submit({artifacts:{wrong:"text"}})).toThrow("triage");
    while(s.next!.stage!=="S9") submit();
    const seq=s.seq;
    expect(()=>submit({outcome:"rejected",reason:"nonsense"})).toThrow();
    expect(current("SOP",1).seq).toBe(seq);
    const rejection={outcome:"rejected",reason:"implementation",problem:"duplicate-booking"};
    submit(rejection);
    expect(s.next).toMatchObject({stage:"S8",role:"fixer"});
    while(s.next!.stage!=="S9") submit();
    submit(rejection);
    expect(s.next!.stage).toBe("S2");
    expect(state(readOrders("SOP")[0]!)).toEqual(s);
    expect(s.machine!.sha256).toBe(p.machine!.sha256);
    while(s.next!.role!=="migration-verifier") submit();
    expect(()=>submit({artifacts:{environmentEvidence:"fixture/env"}})).toThrow("migrationResult");
    submit();
    expect(()=>submit({destination:""})).toThrow("目的地");
    submit({destination:"fixture"});
    expect(s.finished).toBe(true);

    const {machine:_,...legacy}=p;
    registerOrder("legacy","old",p.ontologySha,"host",undefined,{kind:"workflow-opened",data:legacy});
    const old=current("legacy",1);
    expect(old.machine).toBeUndefined();
    expect(advance("legacy",1,old.seq,{stage:"S0",role:"coordinator",actor:"runner",candidate:"abc",
      evidence:"legacy evidence",outcome:"passed"}).next!.stage).toBe("S1");
  } finally {
    if(before===undefined) delete process.env.DDD_ORDER_DB;else process.env.DDD_ORDER_DB=before;
    rmSync(dir,{recursive:true,force:true});
  }
});
