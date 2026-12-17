/** Independent black-box suite. Frozen contract SHA-256:
 * 240f469688339ce168b637ab9f99b2f69806389213ae16d2be961f1a5127d4d4
 * Covers bounded queries and historical ledger reads.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { registerProject, registerOrder } from '../src/work-orders';
import { revisionDir, saveJson } from '../src/project-artifacts';
import { activeOntology, plan } from '../src/workflow';
import type { QueryResult, QueryInput, BodyRef } from '../public-query-contract';

type Obj = Record<string, any>;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const root = resolve(process.env.DDD_TEST_ROOT ?? process.cwd());
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dog-query-blackbox-')));
const previousLedger = process.env.DDD_ORDER_DB;
process.env.DDD_ORDER_DB = join(temp, 'orders.sqlite');
const projectRoots = [join(temp, 'p1'), join(temp, 'p2')];
projectRoots.forEach(p => mkdirSync(p));
const [p1, p2] = projectRoots.map(p => registerProject(p).id) as [string, string];
const db = new Database(process.env.DDD_ORDER_DB);
const architecture = { method: 'dog.architecture/v1', modules: [{ name: '查询', phase: '111', driver: 'code', reason: '规则确定', judge: '精确查询', writeBoundary: '只读' }] };
let queryOrders: (q: unknown) => QueryResult;
const scoped = (job: string, project = p1, revision = 1) => ({ project, job, revision });
const append = (job: string, kind: string, data: unknown = {}, options: {project?: string; revision?: number; at?: string; actor?: string} = {}) => {
  const project = options.project ?? p1, revision = options.revision ?? 1;
  const r = db.query('INSERT INTO order_events(id,revision,kind,actor,at,data) VALUES (?,?,?,?,?,?)')
    .run(`${project}:${job}`, revision, kind, options.actor ?? 'independent-fixture', options.at ?? '2026-01-02T03:04:05.000Z', JSON.stringify(data));
  return Number(r.lastInsertRowid);
};
function seed(job: string, opts: {project?: string; revision?: number; workflow?: boolean; prd?: string; status?: string; detail?: Obj; patch?: string; design?: Obj} = {}) {
  const project = opts.project ?? p1, revision = opts.revision ?? 1, id = `${project}:${job}`;
  const directory = revisionDir(id, revision);
  const inputBody = JSON.stringify({ prd: opts.prd ?? '独立查询验收', architecture, target: opts.patch ? 'patch' : 'design', ...(opts.patch ? {source:{path:'x.ts',content:'export const value = 0;'}} : {}) });
  const input = saveJson(directory, 'input', inputBody);
  const actual = registerOrder(id, JSON.stringify(input), 'ddd.prd-service/v1', 'independent-fixture', process.env.DDD_ORDER_DB,
    { kind: 'queued', data: {} }, false, revision - 1,
    opts.workflow === false ? undefined : { kind: 'workflow-opened', data: plan(activeOntology(), [], input.sha256) });
  expect(actual).toBe(revision);
  let candidateBody: string | undefined, candidate: ReturnType<typeof saveJson> | undefined;
  if (opts.design) append(job, 'design-ready', saveJson(directory, 'design', JSON.stringify(opts.design, null, 2)), { project, revision });
  if (opts.patch) {
    candidateBody = JSON.stringify({ path: 'x.ts', baseSha256: hash('export const value = 0;'), sha256: hash(opts.patch), content: opts.patch, edits: [] }, null, 2);
    candidate = saveJson(directory, 'candidate', candidateBody);
    append(job, 'candidate_ready', { candidate, gate: 'strict-typecheck', pending: 'external-behavior-acceptance' }, { project, revision });
  } else append(job, opts.status ?? 'succeeded', opts.detail ?? { artifact: null }, { project, revision });
  return { ...scoped(job, project, revision), directory, input, inputBody, candidate, candidateBody };
}
const q = (input: unknown) => {
  const output = queryOrders(input);
  expect(bytes(output)).toBeLessThanOrEqual((input as Obj).view === 'artifact' ? 65536 : 16384);
  expect(output.page.total).toBe('unknown');
  expect(output.page.complete).toBe(!output.page.hasMore);
  if (output.page.hasMore) { expect(output.items.length).toBeGreaterThan(0); expect(typeof output.page.nextCursor).toBe('string'); }
  else expect(output.page.nextCursor).toBeNull();
  if ((input as Obj).view !== 'artifact') expect(output.items.length).toBeLessThanOrEqual((input as Obj).limit ?? 20);
  unicode(output);
  return output as Omit<QueryResult, "items"> & {items: Obj[]};
};
function unicode(value: unknown): void {
  if (typeof value === 'string') {
    for (let i=0;i<value.length;i++) {
      const n=value.charCodeAt(i);
      if (n>=0xd800 && n<=0xdbff) { const low=value.charCodeAt(++i); expect(low>=0xdc00 && low<=0xdfff).toBe(true); }
      else expect(n>=0xdc00 && n<=0xdfff).toBe(false);
    }
  } else if (Array.isArray(value)) value.forEach(unicode);
  else if (value && typeof value === 'object') Object.values(value).forEach(unicode);
}
function failure(input: unknown, code: string) { expect(() => queryOrders(input)).toThrow(new RegExp(`^${code}(?:\\b|:)`)); }
function all(input: QueryInput) {
  const rows: Obj[] = []; let cursor: string | undefined; let snapshot: number | undefined;
  for(let n=0;n<1000;n++) {
    const page=q({...input,...(cursor?{cursor}:{})});
    snapshot ??= page.snapshot; expect(page.snapshot).toBe(snapshot); rows.push(...page.items);
    if(!page.page.hasMore) return rows;
    expect(page.page.nextCursor).not.toBe(cursor); cursor=page.page.nextCursor!;
  }
  throw Error('cursor did not terminate');
}
function body(scope: Obj, ref: BodyRef) {
  let cursor: string | undefined, offset=0, text='';
  for(let n=0;n<1000;n++) {
    const out=q({...scope,view:'artifact',ref:ref.ref,...(cursor?{cursor}:{})}); expect(out.items).toHaveLength(1);
    const item=out.items[0]!; expect(item.offset).toBe(offset); expect(item.sha256).toBe(ref.sha256); expect(item.bytes).toBe(ref.bytes);
    expect(item.ref).toBe(ref.ref); text+=item.text; offset+=Buffer.byteLength(item.text);
    if(!out.page.hasMore) { expect(item.nextOffset).toBeNull(); expect(offset).toBe(ref.bytes); expect(hash(text)).toBe(ref.sha256); return text; }
    expect(item.nextOffset).toBe(offset); cursor=out.page.nextCursor!;
  }
  throw Error('artifact did not terminate');
}
beforeAll(async () => {
  expect(hash(readFileSync(join(root,'public-query-contract.ts'),'utf8'))).toBe('240f469688339ce168b637ab9f99b2f69806389213ae16d2be961f1a5127d4d4');
  queryOrders = (await import(join(root,'src/bounded-query.ts'))).queryOrders;
});
afterAll(() => {
  db.close();
  if (previousLedger === undefined) delete process.env.DDD_ORDER_DB;
  else process.env.DDD_ORDER_DB = previousLedger;
  rmSync(temp,{recursive:true,force:true});
});

test('strict view matrix, types, dates, ranges, scope and non-coercion', () => {
  const f=seed('strict'); const base={...scoped(f.job),view:'events'};
  const malformed: unknown[]=[null,[],{},'x', {...base,foo:1},{...base,project:projectRoots[0]},{...base,project:p1.toUpperCase()}, {...base,job:'../x'}, {...base,job:'a'.repeat(101)},
    ...[0,-1,1.5,'1',null,Number.MAX_SAFE_INTEGER+1].map(revision=>({...base,revision})),
    ...[0,51,1.2,'2',null].map(limit=>({...base,limit})),
    ...['',null,1,'x'.repeat(8193)].map(cursor=>({...base,cursor})),
    {...base,view:'unknown'},{...base,filter:null},{...base,filter:[]},{...base,filter:{typo:'x'}},{...base,filter:{kind:[]}},
    ...['','x'.repeat(101)].map(kind=>({...base,filter:{kind}})),
    ...['2026-02-30T00:00:00Z','2026-13-01T00:00:00Z','2026-01-01','2026-01-01T00:00:00+00:00','2026-01-01T00:00:60Z','2026-01-01T24:00:00Z'].map(from=>({...base,filter:{from}})),
    {...base,filter:{from:'2026-01-02T00:00:00Z',to:'2026-01-01T00:00:00Z'}},
    {...base,view:'status',filter:{}},{...base,view:'status',limit:1},{...base,view:'status',cursor:'x'},
    {project:p1,job:f.job,view:'status'},{project:p1,view:'jobs',revision:1},{project:p1,view:'jobs',filter:{kind:'registered'}},
    {project:p1,view:'jobs',filter:{status:'not-a-status'}},{...base,ref:'x'},
    {...base,view:'artifact',ref:'x',limit:1},{...base,view:'artifact',ref:'x',filter:{}},{...base,view:'artifact'},
  ];
  for(const item of malformed) failure(item,'INVALID_QUERY');
  failure({...base,project:'f'.repeat(64)},'UNKNOWN_PROJECT');
  failure({...base,revision:99},'NOT_FOUND');
  failure({...base,job:'missing'},'NOT_FOUND');
  expect(q({...base,filter:{stage:'future-stage',role:'future-role',status:'future-status',kind:'future-kind'}}).items).toEqual([]);
  expect(q({...base,filter:{}}).items.length).toBeGreaterThan(0);
});

test('events use exact AND filters, inclusive normalized dates, and missing fields never match', () => {
  seed('filters'); const scope=scoped('filters');
  const at='2026-03-04T05:06:07.000Z';
  const wanted=append('filters','step-ended',{stage:'compile',role:'tester',outcome:'passed',x:1},{at});
  append('filters','step-ended',{stage:'compile',role:'author',outcome:'passed'},{at});
  append('filters','step-ended',{stage:'compile',role:'tester',status:'failed',outcome:'passed'},{at});
  append('filters','step-ended',{stage:'compile',role:'tester',outcome:'passed'},{at:'2026-03-04T05:06:07.001Z'});
  append('filters','step-ended',{stage:'compile',outcome:'passed'},{at});
  for(const view of ['events','telemetry']) {
    const out=q({...scope,view,filter:{kind:'step-ended',stage:'compile',role:'tester',status:'passed',from:'2026-03-04T05:06:07Z',to:at}});
    expect(out.items.map(e=>e.seq)).toEqual([wanted]);
    for(const kind of ['step-*','step','.*']) expect(q({...scope,view,filter:{kind}}).items).toEqual([]);
  }
});

test('telemetry is measured event projection, unknown metrics remain null and non-telemetry is excluded', () => {
  seed('metrics'); const scope=scoped('metrics');
  const a=append('metrics','turn-started',{turnId:1,stage:'design'});
  const b=append('metrics','turn-ended',{turnId:1,durationMs:0,usage:{inputTokens:12,outputTokens:0,decodeMs:2.5}});
  const c=append('metrics','step-ended',{durationMs:'40',usage:{inputTokens:null,outputTokens:'7',decodeMs:null}});
  append('metrics','unrelated',{durationMs:999,usage:{inputTokens:999}});
  const rows=all({...scope,view:'telemetry',limit:2}); expect(rows.map(x=>x.seq)).toEqual([a,b,c]);
  expect(rows[0]!.metrics).toEqual({durationMs:null,inputTokens:null,outputTokens:null,decodeMs:null});
  expect(rows[1]!.metrics).toEqual({durationMs:0,inputTokens:12,outputTokens:0,decodeMs:2.5});
  expect(rows[2]!.metrics).toEqual({durationMs:null,inputTokens:null,outputTokens:null,decodeMs:null});
});

test('event cursors freeze appended events and bind every scope/filter/limit dimension', () => {
  seed('snapshot'); seed('snapshot',{project:p2}); const scope=scoped('snapshot');
  for(let i=0;i<7;i++) append('snapshot','sample',{stage:'S1',i});
  const input={...scope,view:'events',limit:2,filter:{kind:'sample',from:'2026-01-02T03:04:05Z'}};
  const first=q(input), cursor=first.page.nextCursor!; const before=first.snapshot;
  const newSeq=append('snapshot','sample',{stage:'S1',i:999}); seed('snapshot',{revision:2});
  const remaining: Obj[]=[]; let next: string|null=cursor;
  while(next) { const part=q({...input,cursor:next,filter:{kind:'sample',from:'2026-01-02T03:04:05.000Z'}}); expect(part.snapshot).toBe(before); remaining.push(...part.items); next=part.page.nextCursor; }
  expect([...first.items,...remaining].map(x=>x.data.i)).toEqual([0,1,2,3,4,5,6]);
  expect(remaining.some(x=>x.seq===newSeq)).toBe(false);
  for(const change of [{project:p2},{project:'e'.repeat(64)},{job:'metrics'},{revision:2},{view:'telemetry'},{limit:3},{filter:{kind:'sample',stage:'S1',from:'2026-01-02T03:04:05Z'}}]) failure({...input,cursor,...change},'INVALID_CURSOR');
  failure({...input,cursor:cursor.slice(0,-1)+(cursor.endsWith('a')?'b':'a')},'INVALID_CURSOR');
  failure({...input,cursor:'not-a-token'},'INVALID_CURSOR');
});

test('jobs snapshot freezes latest revisions, status and ordered membership', () => {
  const project=registerProject((()=>{const p=join(temp,'jobs-project');mkdirSync(p);return p;})()).id;
  for(const job of ['C','A','B']) seed(job,{project,status:'failed'});
  const first=q({project,view:'jobs',limit:1,filter:{status:'failed'}}); expect(first.items.map(x=>x.id)).toEqual(['A']);
  seed('B',{project,revision:2,status:'succeeded'}); seed('AA',{project,status:'failed'}); append('C','succeeded',{}, {project});
  const rows=[...first.items]; let cursor=first.page.nextCursor;
  while(cursor) { const page=q({project,view:'jobs',limit:1,filter:{status:'failed'},cursor}); expect(page.snapshot).toBe(first.snapshot); rows.push(...page.items); cursor=page.page.nextCursor; }
  expect(rows.map(x=>[x.id,x.revision,x.status])).toEqual([['A',1,'failed'],['B',1,'failed'],['C',1,'failed']]);
  const fresh=q({project,view:'jobs',job:'B'}); expect(fresh.items[0]!.revision).toBe(2); expect(fresh.items[0]!.status).toBe('succeeded');
  expect(q({project,view:'jobs',filter:{from:'2026-01-02T03:04:05Z',to:'2026-01-02T03:04:05Z'}}).items.length).toBe(4);
});

test('large Unicode/escaped events fit budgets and artifact bytes reconstruct exactly', () => {
  seed('huge'); const scope=scoped('huge');
  const data={text:('🧪汉字\\\"\n\t'.repeat(16000)),tail:'END'};
  const seq=append('huge','payload',data);
  const rows=q({...scope,view:'events',filter:{kind:'payload'},limit:50}).items;
  expect(rows).toHaveLength(1); expect(rows[0]!.seq).toBe(seq); expect(rows[0]!.data).toBeUndefined();
  const ref=rows[0]!.dataSummary; expect(ref.truncated).toBe(true); expect(ref.bytes).toBe(Buffer.byteLength(JSON.stringify(data))); expect(ref.sha256).toBe(hash(JSON.stringify(data)));
  expect(body(scope,ref)).toBe(JSON.stringify(data));
  failure({...scoped('metrics'),view:'artifact',ref:ref.ref},'INVALID_REF');
  failure({...scope,project:'e'.repeat(64),view:'artifact',ref:ref.ref},'INVALID_REF');
  failure({...scope,view:'artifact',ref:ref.ref.slice(0,-1)+(ref.ref.endsWith('a')?'b':'a')},'INVALID_REF');
  failure({...scope,view:'artifact',ref:'/etc/passwd'},'INVALID_REF');
  const page=q({...scope,view:'artifact',ref:ref.ref}); expect(page.page.hasMore).toBe(true);
  const another=append('huge','payload',{other:'x'.repeat(80000)});
  const other=q({...scope,view:'events',filter:{kind:'payload'}}).items.find(x=>x.seq===another)!.dataSummary;
  failure({...scope,view:'artifact',ref:other.ref,cursor:page.page.nextCursor},'INVALID_CURSOR');
  const small=append('huge','small',{x:'ok'}); expect(q({...scope,view:'events',filter:{kind:'small'}}).items).toEqual([{seq:small,kind:'small',actor:'independent-fixture',at:'2026-01-02T03:04:05.000Z',data:{x:'ok'}}]);
});

test('oversized metadata stays bounded and preserves full body access', () => {
  seed('metadata'); const scope=scoped('metadata'); const actor='演🧪'.repeat(15000), kind='event🧪'.repeat(10000);
  append('metadata',kind,{secret:'original-data'},{actor});
  const rows=all({...scope,view:'events'}); const last=rows.at(-1)!;
  expect(last.actor.length).toBeLessThan(actor.length); expect(last.kind.length).toBeLessThan(kind.length);
  expect(last.dataSummary?.ref).toBeTruthy();
  // Contract permits an event envelope ref for oversized metadata, which must retain all originals.
  const restored=JSON.parse(body(scope,last.dataSummary)); expect(JSON.stringify(restored)).toContain(actor); expect(JSON.stringify(restored)).toContain(kind); expect(JSON.stringify(restored)).toContain('original-data');
});

test.each(['actor','kind','at'])('short NUL in event %s preserves the complete original envelope', (field) => {
  const job='nul-metadata-'+field; seed(job); const scope=scoped(job);
  const original: Obj={kind:'nul-event',actor:'fixture',at:'2026-01-02T03:04:05.000Z',data:{}};
  original[field]+='\u0000tail';
  original.seq=append(job,original.kind,original.data,{actor:original.actor,at:original.at});
  const item=all({...scope,view:'events'}).at(-1)!;
  if(item[field]!==original[field]) expect(item.dataSummary?.ref, 'short NUL metadata changed without a recovery reference').toBeTruthy();
  const recovered=item.dataSummary ? JSON.parse(body(scope,item.dataSummary)) : item;
  expect(recovered).toEqual(original);
});

test('status has exact blockers, fixed stale revision, no histories and canonical file refs', () => {
  const detail={questions:['问题一','问题二'],diagnostic:'秘密'.repeat(40000)};
  const f=seed('status',{status:'needs_decision',detail,prd:'PRD🧪'.repeat(20000),design:{title:'保留',body:'设计🧪'.repeat(20000)}});
  append(f.job,'node-rejected',{stage:'S0',role:'coordinator',problem:'test',rollbackIndex:0,investigation:false});
  append(f.job,'receipt-refused',{body:'receipt'.repeat(10000)}); append(f.job,'paused',{});
  const item=q({...scoped(f.job),view:'status'}).items[0]!;
  expect(Object.keys(item).sort()).toEqual(['blockers','job','refs','stale','workflow']);
  expect(item.blockers).toEqual({questions:2,rejections:1,receiptRefused:1,failed:false,paused:true,leased:false});
  expect(Object.keys(item.job).sort()).toEqual(['id','project','revision','seq','sha256','status','updatedAt']);
  expect(item.job.sha256).toBe(f.input.sha256); expect(item.workflow.nodes).toBeUndefined(); expect(item.workflow.machine).toBeUndefined();
  expect(body(scoped(f.job),item.refs.input)).toBe(f.inputBody); expect(JSON.parse(body(scoped(f.job),item.refs.detail))).toEqual(detail);
  expect(JSON.parse(body(scoped(f.job),item.refs.design)).title).toBe('保留');
  expect(item.refs.workflow).toBeDefined(); expect(JSON.parse(body(scoped(f.job),item.refs.workflow)).nodes.length).toBeGreaterThan(0);
  seed(f.job,{revision:2}); expect(q({...scoped(f.job),view:'status'}).items[0]!.stale).toBe(true);
  const empty=seed('no-workflow',{workflow:false,status:'interrupted'}); const e=q({...scoped(empty.job),view:'status'}).items[0]!;
  expect(e.workflow).toBeNull(); expect(e.blockers.failed).toBe(true); expect(e.refs.workflow).toBeUndefined();
});

test('file artifact rejects changed contents rather than silently returning new data', () => {
  const f=seed('tamper-file',{prd:'ORIGINAL'}); const item=q({...scoped(f.job),view:'status'}).items[0]!;
  writeFileSync(join(f.directory,f.input.file),'CHANGED'); failure({...scoped(f.job),view:'artifact',ref:item.refs.input.ref},'ARTIFACT_UNAVAILABLE');
});

test('summary source boundary does not return unrelated or large raw bodies through SQLite', () => {
  seed('source-target'); seed('source-noise',{project:p2});
  const marker='FORBIDDEN_SOURCE_BODY_'; const huge=marker+'🧪'.repeat(20000);
  for(let i=0;i<80;i++) append('source-noise','noise',{huge},{project:p2});
  for(let i=0;i<60;i++) append('source-target','noise',{huge});
  append('source-target','step-ended',{stage:'compile',role:'tester',status:'passed',durationMs:7,huge});
  append('source-target','step-ended',{stage:'malformed',durationMs:huge,usage:{inputTokens:{body:huge},outputTokens:[huge],decodeMs:huge}});
  append('source-target','step-ended',{stage:'malformed',durationMs:{body:huge},usage:{inputTokens:huge,outputTokens:huge,decodeMs:{body:huge}}});
  const returned: unknown[]=[];
  // Bun Statement methods are own properties, so instrument newly returned statements.
  const proto=Database.prototype as any;
  const originals=new Map<string,Function>(); const wrapped=new WeakSet<object>();
  function observe(statement: any) {
    if(wrapped.has(statement)) return statement; wrapped.add(statement);
    for(const name of ['all','get','values','iterate','raw']) {
      const original=statement[name]; if(typeof original!=='function') continue;
      statement[name]=function(...args: unknown[]) {
        const out=original.apply(this,args);
        if(name==='iterate') return (function*(){for(const row of out){returned.push(row);yield row;}})();
        returned.push(out); return out;
      };
    }
    return statement;
  }
  for(const name of ['query','prepare']) {
    const original=proto[name]; originals.set(name,original);
    proto[name]=function(...args: unknown[]) { return observe(original.apply(this,args)); };
  }
  try {
    q({...scoped('source-target'),view:'events',filter:{kind:'step-ended',stage:'compile',role:'tester',status:'passed'},limit:1});
    q({...scoped('source-target'),view:'telemetry',filter:{kind:'step-ended'},limit:1});
    q({...scoped('source-target'),view:'events',filter:{stage:'malformed'},limit:2});
    const malformed=q({...scoped('source-target'),view:'telemetry',filter:{stage:'malformed'},limit:2});
    expect(malformed.items).toHaveLength(2);
    for(const item of malformed.items) expect(item.metrics).toEqual({durationMs:null,inputTokens:null,outputTokens:null,decodeMs:null});
    q({...scoped('source-target'),view:'status'}); q({project:p1,view:'jobs',job:'source-target',limit:1});
  } finally { for(const [name,original] of originals) proto[name]=original; }
  expect(returned.length).toBeGreaterThan(0);
  // This assertion observes materialized SQL results, not query text or a duplicate query algorithm.
  // Binary chunks used for necessary hashing are outside the summary projection boundary.
  const projected=JSON.stringify(returned,(_key,value)=>ArrayBuffer.isView(value)?{binaryBytes:value.byteLength}:value);
  expect(projected.includes(marker), 'large source body leaked through a projected SQL value').toBe(false);
});

test('long workflow displays retain required bindings and original workflow artifact', () => {
  const f=seed('long-workflow'); const originalTask='任务🧪'.repeat(16000), originalCandidate='候选🧪'.repeat(16000);
  const opened=plan(activeOntology(),[],originalCandidate); opened.nodes[0]!.task=originalTask;
  db.query("UPDATE order_events SET data=? WHERE id=? AND revision=1 AND kind='workflow-opened'").run(JSON.stringify(opened),`${p1}:${f.job}`);
  const item=q({...scoped(f.job),view:'status'}).items[0]!;
  expect(item.workflow.next.task.length).toBeLessThan(originalTask.length);
  expect(item.workflow.candidate.length).toBeLessThan(originalCandidate.length);
  expect(item.workflow.candidateTruncated).toBe(true);
  for(const field of ['seq','paused','finished','lease','next','candidate','version','ontologySha']) expect(item.workflow[field]).toBeDefined();
  const full=JSON.parse(body(scoped(f.job),item.refs.workflow)); expect(full.nodes[0].task).toBe(originalTask); expect(full.candidate).toBe(originalCandidate);
});

test.each(['candidate','task'])('short NUL in workflow %s retains originals and marks any candidate truncation', (field) => {
  const f=seed('nul-workflow-'+field);
  const candidate=field==='candidate' ? 'candidate\u0000tail' : 'candidate';
  const task=field==='task' ? 'task\u0000tail' : 'task';
  const opened=plan(activeOntology(),[],candidate); opened.nodes[0]!.task=task;
  db.query("UPDATE order_events SET data=? WHERE id=? AND revision=1 AND kind='workflow-opened'").run(JSON.stringify(opened),`${p1}:${f.job}`);
  const item=q({...scoped(f.job),view:'status'}).items[0]!;
  if(item.workflow.candidate!==candidate) expect(item.workflow.candidateTruncated, 'short NUL candidate changed without an explicit display marker').toBe(true);
  const full=JSON.parse(body(scoped(f.job),item.refs.workflow));
  expect(full.candidate).toBe(candidate); expect(full.nodes[0].task).toBe(task); expect(full.next.task).toBe(task);
});
