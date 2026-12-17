import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.env.DDD_TEST_ROOT ?? join(import.meta.dir, ".."));
type State = { revision:number; seq:number; version:string; ontologySha:string; paused:boolean; finished:boolean;
  gate:{requires:string[]};
  next:{stage:string;role:string}|null; nodes:{stage:string;role:string}[] };
async function fixture(run:(cli:(...args:string[])=>Promise<{code:number,out:string}>, dir:string)=>Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(),"ddd-workflow-"));
  const env = {...process.env,DDD_ORDER_DB:join(dir,"orders.sqlite"),DDD_EVAL_DB:join(dir,"eval.sqlite")};
  try {
    await run(async (...args) => {
      const p=Bun.spawn([process.execPath,join(root,"src/cli.ts"),...args],{cwd:dir,env,stdout:"pipe",stderr:"pipe"});
      const [code,out,err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
      return { code,out:code===0?out:err };
    },dir);
  } finally { await rm(dir,{recursive:true,force:true}); }
}

test("pinned versions, complete role route, pause, concurrency, rejection and delivery",async()=>{
  await fixture(async(cli,dir)=>{
    const story=join(dir,"story");await writeFile(story,"keep these exact words\n");
    const exec=async(...args:string[]):Promise<State>=>{const r=await cli("workflow",...args);expect(r.code).toBe(0);return JSON.parse(r.out)};
    let s=await exec("open","A",story,"candidate-1","v1","mechanical","device");
    expect([...new Set(s.nodes.map(n=>n.stage))]).toEqual(Array.from({length:13},(_,i)=>"S"+i));
    for(const role of ["surveyor","contract-writer","fixer","blackbox-tester","lens-reviewer","harness-builder","s0-splitter","device-diagnostician"])expect(s.nodes.some(n=>n.role===role)).toBe(true);
    const receipt=join(dir,"receipt.json");
    async function submit(extra:Record<string,string>={},seq=s.seq) {
      await writeFile(receipt,JSON.stringify({stage:s.next!.stage,role:s.next!.role,candidate:"candidate-1",actor:"worker-"+s.next!.role,
        artifacts:Object.fromEntries(s.gate.requires.map(k=>[k,"fixture/"+k])),evidence:"fixture-only",outcome:"passed",...extra}));
      return cli("workflow","step","A","1",String(seq),receipt);
    }
    s=await exec("pause","A","1",String(s.seq));expect((await submit()).code).not.toBe(0);
    s=await exec("resume","A","1",String(s.seq));expect((await submit({candidate:"stale"})).code).not.toBe(0);
    expect((await submit({role:"other"})).code).not.toBe(0);
    const rejected=await submit({outcome:"rejected"}); expect(rejected.code).toBe(0);
    s=JSON.parse(rejected.out);expect(s.next?.stage).toBe("S0");
    await writeFile(receipt,JSON.stringify({stage:s.next!.stage,role:s.next!.role,candidate:"candidate-1",actor:"coordinator",evidence:"fixture",artifacts:{triage:"fixture/triage"},outcome:"passed"}));
    const argv=["workflow","step","A","1",String(s.seq),receipt];
    const race=await Promise.all([cli(...argv),cli(...argv)]);
    expect(race.map(r=>r.code).sort()).toEqual([0,1]);s=await exec("status","A","1");
    while(s.next){
      if(s.next.role==="blackbox-tester")expect((await submit({actor:"worker-fixer"})).code).not.toBe(0);
      if(s.next.stage==="S12")expect((await submit()).code).not.toBe(0);
      const r=await submit(s.next.stage==="S12"?{destination:"local-rehearsal"}:{});
      expect(r.code).toBe(0);s=JSON.parse(r.out);
    }
    expect(s.finished).toBe(true);
    const later=await exec("open","A",story,"candidate-2","v1");expect(later.revision).toBe(2);
    expect((await cli("workflow","pause","A","1",String(s.seq))).code).not.toBe(0);
    const [a,b]=JSON.parse((await cli("orders","A")).out);
    expect(a.raw).toBe(await readFile(story,"utf8"));expect(a.events.at(-1).kind).toBe("delivered");
    expect(b.events[0].kind).toBe("registered");expect(a.ontology).toBe(s.ontologySha);
  });
},30000);

test("v2 adds a required migration verifier while v1 orders replay unchanged",async()=>{
  await fixture(async(cli,dir)=>{
    const story=join(dir,"story");await writeFile(story,"升级已有数据库");
    const a=await cli("workflow","open","old",story,"a","v1");expect(a.code).toBe(0);
    expect((await cli("workflow","open","unsupported",story,"a","v1","migration")).code).toBe(1);
    const b=await cli("workflow","open","new",story,"a","v2","migration");
    expect(b.code).toBe(0);const next:State=JSON.parse(b.out);
    expect(next.nodes.filter(n=>n.role==="migration-verifier").map(n=>n.stage)).toEqual(["S11"]);
    const old:State=JSON.parse((await cli("workflow","status","old","1")).out);
    expect(old).toEqual(JSON.parse(a.out));expect(old.ontologySha).not.toBe(next.ontologySha);
    expect(JSON.parse((await cli("workflow","open","standard",story,"a")).out).version).toBe("v2");
  });
});
