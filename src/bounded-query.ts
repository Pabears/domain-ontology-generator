import { Database } from 'bun:sqlite';
import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { digest, generationKinds as generations, ledgerPath, type WorkOrder } from './work-orders';
import { jobName } from './project-artifacts';
import { planView } from './plan-review';
import { ontologyUnknownsSchema } from './ontology-unknowns';
import { MAX_NATIVE_ONTOLOGY_CANDIDATE_BYTES } from './native-ontology-capacity';
import { reviewOutcome, reviewOutcomeKinds, reviewOutcomeSql } from './ontology-review-outcome';

const generationSql = generations.map(s => `'${s}'`).join(',');
const completedReview = reviewOutcomeKinds[0];
const reviewReportLimit = 128 * 1024;
const secret = randomBytes(32);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const word = z.string().min(1).max(100);
const positive = z.number().int().positive().safe();
const opaque = z.string().min(1).max(8192);
function utc(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) throw new Error('INVALID_QUERY: invalid UTC time');
  const date = new Date(value), normalized = value.includes('.') ? value : value.replace('Z','.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== normalized) throw new Error('INVALID_QUERY: invalid calendar date');
  return normalized;
}
const date = z.string().transform((value, ctx) => { try { return utc(value); } catch { ctx.addIssue({code:'custom',message:'invalid UTC calendar date'}); return z.NEVER; } });
const time = { from: date.optional(), to: date.optional() };
const eventFilter = z.strictObject({kind:word.optional(),stage:word.optional(),role:word.optional(),status:word.optional(),...time});
const sequenceEventFilter = eventFilter.extend({seq:positive.optional()});
const scope = { project:z.string().regex(/^[a-f0-9]{64}$/), job:z.string().regex(jobName), revision:positive };
const pageInput = { limit:z.number().int().min(1).max(50).default(20), cursor:opaque.optional() };
export const boundedQuerySchema = z.discriminatedUnion('view', [
  z.strictObject({project:scope.project,view:z.literal('jobs'),job:scope.job.optional(),filter:z.strictObject({status:z.enum([...generations,'unknown']).optional(),...time}).optional(),...pageInput}),
  z.strictObject({...scope,view:z.literal('status')}),
  z.strictObject({...scope,view:z.literal('events'),filter:sequenceEventFilter.optional(),...pageInput}),
  z.strictObject({...scope,view:z.literal('telemetry'),filter:eventFilter.optional(),...pageInput}),
  z.strictObject({...scope,view:z.literal('artifact'),ref:opaque,cursor:opaque.optional()}),
]);
// MCP SDK publishes only root object schemas. Keep typed fields visible there and
// enforce the same discriminated contract before the handler (and again in queryOrders).
export const mcpBoundedQuerySchema = z.strictObject({
  project:scope.project,view:z.enum(['jobs','status','events','telemetry','artifact']),job:scope.job.optional(),revision:positive.optional(),
  filter:sequenceEventFilter.optional(),limit:z.number().int().min(1).max(50).optional(),cursor:opaque.optional(),ref:opaque.optional(),
}).superRefine((input,ctx)=>{const checked=boundedQuerySchema.safeParse(input);if(!checked.success)ctx.addIssue({code:'custom',message:'INVALID_QUERY: fields are invalid for the selected view'});});
type Query = z.infer<typeof boundedQuerySchema>;
type Scope = {project:string;job:string;revision:number};
type QueryOptions = { ontologyOnly?: boolean };
type Row = {id:string;revision:number;raw:string;sha256:string;ontology:string};
type RevisionArtifact = 'input'|'design'|'candidate'|'candidate-review';
type RefToken = Scope & {type:'ref';snapshot:number;source:RevisionArtifact|'event'|'event-envelope'|'workflow';seq?:number;sha256:string};
type Descriptor = {ref:string;sha256:string;bytes:number};
function fail(code:string,message:string):never { throw new Error(`${code}: ${message}`); }
function sign(payload: unknown): string {
  const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return raw + '.' + createHmac('sha256',secret).update(raw).digest('base64url');
}
function verify(token:string,code:string): Record<string,any> {
  const [raw,mac,...extra]=token.split('.');
  if (!raw || !mac || extra.length) return fail(code,'malformed or expired token');
  const expected=createHmac('sha256',secret).update(raw).digest();
  const actual=Buffer.from(mac,'base64url');
  if (actual.toString('base64url')!==mac || Buffer.from(raw,'base64url').toString('base64url')!==raw || actual.length!==expected.length || !timingSafeEqual(actual,expected)) return fail(code,'malformed or expired token');
  try { return JSON.parse(Buffer.from(raw,'base64url').toString('utf8')); } catch { return fail(code,'malformed token'); }
}
function canonical(value:any):string {
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value && typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
function normalized(input:unknown): Query {
  const parsed=boundedQuerySchema.safeParse(input);
  if(!parsed.success) return fail('INVALID_QUERY','unsupported fields, scope or values');
  const q=parsed.data;
  if('filter' in q){
    const f=q.filter;
    if(f?.from && f.to && f.from>f.to)fail('INVALID_QUERY','from is later than to');
    q.filter=f??{};
  }
  return q;
}
function open():Database { try { const db=new Database(ledgerPath(),{readonly:true}); db.run('PRAGMA busy_timeout=10000'); return db; } catch { return fail('UNKNOWN_PROJECT','ledger unavailable'); } }
function all<T=any>(db:Database,sql:string,args:any[]=[]):T[] { return db.query(sql).all(...args) as T[]; }
function one<T=any>(db:Database,sql:string,args:any[]=[]):T|undefined { return db.query(sql).get(...args) as T|undefined; }
function id(s:Scope){return `${s.project}:${s.job}`;}
function requireProject(db:Database,project:string):string {
  if(!one(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'"))return fail('UNKNOWN_PROJECT','project is not registered');
  const p=one(db,'SELECT root FROM projects WHERE id=?',[project]);
  if(!p)return fail('UNKNOWN_PROJECT','project is not registered');
  return p.root;
}
function order(db:Database,s:Scope,snapshot:number):Row {
  const row=one<Row>(db,`SELECT o.* FROM orders o WHERE id=? AND revision=? AND EXISTS(SELECT 1 FROM order_events e WHERE e.id=o.id AND e.revision=o.revision AND e.seq<=?)`,[id(s),s.revision,snapshot]);
  if(!row)return fail('NOT_FOUND','fixed order revision does not exist');
  return row;
}
const nativeRevisionAt = (alias: string) =>
  `EXISTS(SELECT 1 FROM order_events native WHERE native.id=${alias}.id AND native.revision=${alias}.revision AND native.kind='awaiting_candidate' AND native.seq<=?)`;

function requireNativeRevision(db: Database, scope: Scope, snapshot: number) {
  const exists = one(db, `SELECT 1 FROM orders o WHERE o.id=? AND o.revision=? AND ${nativeRevisionAt('o')}`,
    [id(scope), scope.revision, snapshot]);
  if (!exists) fail('DOG_ONTOLOGY_REVISION_REQUIRED', 'only native ontology revisions are available here');
}

export function assertNativeOntologyRevision(scope: Scope) {
  const db = open();
  try { requireNativeRevision(db, scope, Number.MAX_SAFE_INTEGER); }
  finally { db.close(); }
}
const metaSelect = `SELECT o.id,o.revision,CASE WHEN json_valid(o.raw) THEN coalesce(json_extract(o.raw,'$.sha256'),o.sha256) ELSE o.sha256 END AS sha256,
 coalesce((SELECT kind FROM order_events e WHERE e.id=o.id AND e.revision=o.revision AND e.seq<=? AND kind IN (${generationSql}) ORDER BY seq DESC LIMIT 1),'unknown') AS status,
 (SELECT max(seq) FROM order_events e WHERE e.id=o.id AND e.revision=o.revision AND e.seq<=? AND e.kind NOT IN (${reviewOutcomeSql})) AS seq,
 coalesce((SELECT at FROM order_events e WHERE e.id=o.id AND e.revision=o.revision AND e.seq<=? AND kind IN (${generationSql}) ORDER BY seq DESC LIMIT 1),(SELECT at FROM order_events e WHERE e.id=o.id AND e.revision=o.revision AND e.seq<=? ORDER BY seq LIMIT 1)) AS updatedAt FROM orders o`;
function jobSummary(row:any,project:string){return {id:row.id.slice(project.length+1),project,revision:row.revision,status:row.status,sha256:row.sha256,seq:row.seq,updatedAt:row.updatedAt};}
function generation(db:Database,s:Scope,snapshot:number){return one(db,`SELECT seq,kind,json_array_length(data,'$.questions') AS questions,json_extract(data,'$.candidate') AS candidate FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind IN (${generationSql}) ORDER BY seq DESC LIMIT 1`,[id(s),s.revision,snapshot]);}
function workflow(db:Database,s:Scope,snapshot:number,full=false):any {
  const opened=one(db,"SELECT seq,json_type(data,'$.machine') AS machineType,json_extract(data,'$.machine.sha256') AS machineSha FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind='workflow-opened' ORDER BY seq LIMIT 1",[id(s),s.revision,snapshot]);
  if(!opened)return null;
  if(opened.machineType && hashProjection(db,"SELECT json_extract(data,'$.machine.rules') AS data FROM order_events WHERE seq=?",[opened.seq]).sha256!==opened.machineSha)fail('ARTIFACT_UNAVAILABLE','SOP snapshot digest mismatch');
  let index=0,paused=false,finished=false,lease:number|null=null;
  const statement=db.query(`SELECT seq,kind,json_extract(data,'$.rollbackIndex') AS rollbackIndex,json_extract(data,'$.stage') AS stage,json_extract(data,'$.role') AS role FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind IN ('node-started','node-rejected','node-completed','paused','resumed','delivered') ORDER BY seq`);
  for(const row of statement.iterate(id(s),s.revision,snapshot) as Iterable<any>){
    if(row.kind==='node-started')lease=row.seq;
    else if(row.kind==='node-rejected'){
      lease=null;
      if(opened.machineType){
        const expected=one(db,'SELECT json_extract(data,?) AS stage,json_extract(data,?) AS role FROM order_events WHERE seq=?',[`$.nodes[${index}].stage`,`$.nodes[${index}].role`,opened.seq]);
        if(!Number.isInteger(row.rollbackIndex)||row.rollbackIndex<0||row.rollbackIndex>index||expected.stage!==row.stage||expected.role!==row.role)fail('ARTIFACT_UNAVAILABLE','rejection does not match SOP snapshot');
        index=row.rollbackIndex;
      }
    }
    else if(row.kind==='node-completed'){index++;lease=null;}
    else if(row.kind==='paused'){paused=true;lease=null;}
    else if(row.kind==='resumed')paused=false;
    else if(row.kind==='delivered'){index++;finished=true;lease=null;}
  }
  const seq=one(db,`SELECT max(seq) AS seq FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind NOT IN (${reviewOutcomeSql})`,[id(s),s.revision,snapshot]).seq;
  const tree=one(db,"SELECT json_extract(data,'$.worktree.commit') AS commitSha FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind='candidate_ready' ORDER BY seq DESC LIMIT 1",[id(s),s.revision,snapshot]);
  if(full)return {
    sql: "SELECT json_set(data,'$.seq',?,'$.paused',json(?),'$.finished',json(?),'$.lease',?,'$.next',json_extract(data,?),'$.candidate',coalesce(?,json_extract(data,'$.candidate'))) AS data FROM order_events WHERE seq=?",
    args:[seq,JSON.stringify(paused),JSON.stringify(finished),lease,`$.nodes[${index}]`,tree?.commitSha??null,opened.seq],
  };
  const fields=one(db,`SELECT substr(json_extract(data,'$.version'),1,100) AS version,substr(json_extract(data,'$.ontologySha'),1,100) AS ontologySha,
    substr(coalesce(?,json_extract(data,'$.candidate')),1,256) AS candidate,
    length(CAST(coalesce(?,json_extract(data,'$.candidate')) AS BLOB))>length(CAST(substr(coalesce(?,json_extract(data,'$.candidate')),1,256) AS BLOB)) AS candidateTruncated,
    json_extract(data,?) AS stage,json_extract(data,?) AS role,substr(json_extract(data,?),1,256) AS task FROM order_events WHERE seq=?`,
    [tree?.commitSha??null,tree?.commitSha??null,tree?.commitSha??null,`$.nodes[${index}].stage`,`$.nodes[${index}].role`,`$.nodes[${index}].task`,opened.seq]);
  return {seq,paused,finished,lease,next:fields.stage?{stage:fields.stage,role:fields.role,task:fields.task}:null,candidate:fields.candidate??'',
    ...(fields.candidateTruncated?{candidateTruncated:true}:{}),version:fields.version,ontologySha:fields.ontologySha};
}
function pathFor(db:Database,s:Scope,kind:string,fileRef:any):string {
  try {
    if(!fileRef || !/^[a-f0-9]{64}$/.test(fileRef.sha256) || fileRef.file!==`${kind}-${fileRef.sha256}.json`)throw new Error();
    const root=requireProject(db,s.project);
    const dir=join(root,'.ddd_codegen','jobs',s.job+'-'+digest(s.job).slice(0,16),String(s.revision));
    const path=join(dir,fileRef.file);
    if(realpathSync(root)!==root || realpathSync(dir)!==dir || realpathSync(path)!==path || !lstatSync(path).isFile())throw new Error();
    return path;
  }catch{return fail('ARTIFACT_UNAVAILABLE','bound artifact is missing or unsafe');}
}
function fileRef(db:Database,s:Scope,snapshot:number,source:RevisionArtifact,seq?:number):any {
  if(source==='input'){try{return JSON.parse(order(db,s,snapshot).raw);}catch{return fail('ARTIFACT_UNAVAILABLE','invalid input pointer');}}
  if(source==='candidate'){const row=generation(db,s,snapshot);return row?.candidate?JSON.parse(row.candidate):undefined;}
  if(source==='candidate-review'){
    const row=one(db,`SELECT kind,data FROM order_events WHERE id=? AND revision=? AND seq=? AND seq<=?
      AND kind=? AND length(CAST(data AS BLOB))<=2048`,[id(s),s.revision,seq,snapshot,completedReview]);
    if(!row)return fail('ARTIFACT_UNAVAILABLE','bound review event is unavailable');
    let raw:unknown;
    try { raw=JSON.parse(row.data); } catch { return fail('ARTIFACT_UNAVAILABLE','invalid bound review receipt'); }
    const parsed=reviewOutcome.safeParse({kind:row.kind,data:raw});
    if(!parsed.success||parsed.data.kind!==completedReview)return fail('ARTIFACT_UNAVAILABLE','invalid bound review receipt');
    return parsed.data.data.report;
  }
  const row=one(db,"SELECT data FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind='design-ready' ORDER BY seq DESC LIMIT 1",[id(s),s.revision,snapshot]);
  return row?JSON.parse(row.data):undefined;
}
// Hash large projections through bounded SQLite BLOB chunks rather than retaining their body.
function hashProjection(db:Database,sql:string,args:any[]):{sha256:string;bytes:number}{
  const size=one(db,`SELECT length(CAST(data AS BLOB)) AS bytes FROM (${sql})`,args).bytes;
  const hash=createHash('sha256');
  for(let offset=0;offset<size;offset+=32768){
    hash.update(one(db,`SELECT substr(CAST(data AS BLOB),?,32768) AS chunk FROM (${sql})`,[offset+1,...args]).chunk);
  }
  return {sha256:hash.digest('hex'),bytes:size};
}
function eventProjection(s:Scope,seq:number,envelope:boolean,snapshot=Number.MAX_SAFE_INTEGER){
  const value=envelope?"json_object('seq',seq,'kind',kind,'actor',actor,'at',at,'data',json(data))":'data';
  return {sql:`SELECT ${value} AS data FROM order_events WHERE id=? AND revision=? AND seq=? AND seq<=?`,args:[id(s),s.revision,seq,snapshot]};
}
function eventHash(db:Database,s:Scope,seq:number,envelope=false):{sha256:string;bytes:number}{
  const projection=eventProjection(s,seq,envelope);
  if(!one(db,'SELECT 1 FROM order_events WHERE id=? AND revision=? AND seq=?',[id(s),s.revision,seq]))return fail('ARTIFACT_UNAVAILABLE','event unavailable');
  return hashProjection(db,projection.sql,projection.args);
}
function descriptor(db:Database,s:Scope,snapshot:number,source:RefToken['source'],seq?:number):Descriptor|undefined {
  let metadata:{sha256:string;bytes:number};
  if(source==='event'||source==='event-envelope')metadata=eventHash(db,s,seq!,source==='event-envelope');
  else if(source==='workflow'){const query=workflow(db,s,snapshot,true);metadata=hashProjection(db,query.sql,query.args);}
  else {
    const ref=fileRef(db,s,snapshot,source,seq);
    if(!ref)return;
    const size=lstatSync(pathFor(db,s,source,ref)).size;
    if(source==='candidate-review'&&(size<1||size>reviewReportLimit))return fail('ARTIFACT_UNAVAILABLE','bound review report exceeds its byte limit');
    metadata={sha256:ref.sha256,bytes:size};
  }
  const ref=sign({...s,type:'ref',snapshot,source,...(seq===undefined?{}:{seq}),sha256:metadata.sha256});
  return {...metadata,ref};
}
function statusItem(db:Database,s:Scope,snapshot:number){
  order(db,s,snapshot);
  const meta=one(db,metaSelect+' WHERE o.id=? AND o.revision=?',[snapshot,snapshot,snapshot,snapshot,id(s),s.revision]);
  const g=generation(db,s,snapshot), w=workflow(db,s,snapshot);
  const latest=one(db,'SELECT max(revision) AS revision FROM orders o WHERE id=? AND EXISTS(SELECT 1 FROM order_events e WHERE e.id=o.id AND e.revision=o.revision AND e.seq<=?)',[id(s),snapshot]).revision;
  const counts=one(db,"SELECT sum(kind='node-rejected') AS rejections,sum(kind='receipt-refused') AS receiptRefused FROM order_events WHERE id=? AND revision=? AND seq<=?",[id(s),s.revision,snapshot]);
  const refs:Record<string,Descriptor>={};
  for(const name of ['input','design','candidate'] as const){const d=descriptor(db,s,snapshot,name);if(d)refs[name]=d;}
  if(g)refs.detail=descriptor(db,s,snapshot,'event',g.seq)!;
  if(w)refs.workflow=descriptor(db,s,snapshot,'workflow')!;
  const applied=one(db,`SELECT seq,json_extract(data,'$.snapshot.importSha') AS importSha,
    json_extract(data,'$.snapshot.modelVersion') AS modelVersion FROM order_events
    WHERE id=? AND revision=? AND seq<=? AND kind='ontology-patch-applied' ORDER BY seq DESC LIMIT 1`,[id(s),s.revision,snapshot]);
  if(applied) refs.application=descriptor(db,s,snapshot,'event',applied.seq)!;
  // The core can remain pending while the already-started acceptance batches run.
  const segmented=one(db,`SELECT json_extract(data,'$.summary.segmented.status') AS status,
    json_array_length(data,'$.summary.segmented.segments') AS total,
    (SELECT count(*) FROM json_each(data,'$.summary.segmented.segments') WHERE json_extract(value,'$.status')='complete') AS completed,
    (SELECT json_extract(value,'$.id') FROM (
      SELECT value, key, max(CASE WHEN key>0 AND json_extract(value,'$.status')='complete' THEN 1 ELSE 0 END)
        OVER () AS child_completed
      FROM json_each(e.data,'$.summary.segmented.segments')
    ) WHERE json_extract(value,'$.status')!='complete'
      ORDER BY CASE
        WHEN json_extract(value,'$.status')='truncated' THEN 0
        WHEN json_extract(value,'$.status')='incomplete' THEN 1
        WHEN key=0 AND child_completed=1 THEN 3
        ELSE 2
      END, key LIMIT 1) AS nextSegment
    FROM order_events AS e WHERE id=? AND revision=? AND seq<=? AND kind='evaluation-snapshot'
    ORDER BY seq DESC LIMIT 1`,[id(s),s.revision,snapshot]);
  const native = one(db,`SELECT (SELECT max(seq) FROM order_events WHERE id=? AND revision=? AND seq<=?) AS seq
    FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind='awaiting_candidate' LIMIT 1`,
    [id(s),s.revision,snapshot,id(s),s.revision,snapshot]);
  return {job:jobSummary(meta,s.project),workflow:w,stale:latest!==s.revision,blockers:{questions:g?.questions??0,rejections:counts.rejections??0,receiptRefused:counts.receiptRefused??0,failed:['failed','interrupted'].includes(g?.kind),paused:w?.paused??false,leased:w?.lease!=null},refs,
    ...(native && {nativeOntology: {seq: native.seq}}),
    ...(segmented?.status && {segmented}),
    ...(applied && { ontologyPatchApplied: applied })};
}
function readReviewReport(path:string):string {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size<1||stat.size>reviewReportLimit)throw new Error('invalid report size');
    const buffer=Buffer.alloc(stat.size+1);
    let bytes=0;
    while(bytes<buffer.length){
      const count=readSync(fd,buffer,bytes,buffer.length-bytes,null);
      if(count===0)break;
      bytes+=count;
    }
    if(bytes!==stat.size)throw new Error('report size changed');
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buffer.subarray(0,bytes));
  }finally{closeSync(fd);}
}
function body(db:Database,token:RefToken):string {
  order(db,token,token.snapshot);
  let text:string;
  if(token.source==='event'||token.source==='event-envelope'){
    const projection=eventProjection(token,token.seq!,token.source==='event-envelope',token.snapshot);
    const e=one(db,projection.sql,projection.args);
    if(!e)return fail('ARTIFACT_UNAVAILABLE','event unavailable');text=e.data;
  }else if(token.source==='workflow'){const query=workflow(db,token,token.snapshot,true);text=one(db,query.sql,query.args).data;}
  else {
    const ref=fileRef(db,token,token.snapshot,token.source,token.seq);
    const path=pathFor(db,token,token.source,ref);
    try { text=token.source==='candidate-review'?readReviewReport(path):readFileSync(path,'utf8'); }
    catch { return fail('ARTIFACT_UNAVAILABLE','bound artifact could not be read'); }
  }
  if(digest(text)!==token.sha256)return fail('ARTIFACT_UNAVAILABLE','bound artifact digest changed');
  return text;
}
function validateRef(s:Scope,ref:string):RefToken {
  const token=verify(ref,'INVALID_REF') as RefToken;
  if(token.type!=='ref'||token.project!==s.project||token.job!==s.job||token.revision!==s.revision)fail('INVALID_REF','artifact scope mismatch');
  return token;
}
function readRef(db:Database,s:Scope,ref:string):{token:RefToken;text:string}{
  const token=validateRef(s,ref);
  return {token,text:body(db,token)};
}
function envelope(q:Query,snapshot:number,items:any[],cursor:string|null){return {project:q.project,view:q.view,...('job' in q&&q.job?{job:q.job}:{}),...('revision' in q?{revision:q.revision}:{}),snapshot,items,page:{hasMore:cursor!==null,nextCursor:cursor,complete:cursor===null,total:'unknown' as const}};}
function cursorFor(binding:string,snapshot:number,after:number|string){return sign({type:'cursor',binding,snapshot,after});}
function filtered(q:Extract<Query,{view:'events'|'telemetry'}>,snapshot:number,after:number){
  const parts=['id=?','revision=?','seq<=?','seq>?'],args:any[]=[id(q),q.revision,snapshot,after];
  if(q.view==='telemetry')parts.push("kind IN ('turn-started','turn-ended','step-started','step-ended')");
  for(const [key,value]of Object.entries(q.filter??{})){
    if(value===undefined)continue;
    if(key==='kind'||key==='seq'){parts.push(key+'=?');args.push(value);}
    else if(key==='from'||key==='to'){parts.push(`julianday(at)${key==='from'?'>=':'<='}julianday(?)`);args.push(value);}
    else {parts.push((key==='status'?"coalesce(json_extract(data,'$.status'),json_extract(data,'$.outcome'))":`json_extract(data,'$.${key}')`)+'=?');args.push(value);}
  }
  return {sql:parts.join(' AND '),args};
}
function queryWith(db:Database,q:Query,{ontologyOnly}:QueryOptions):any {
  const {cursor:ignored,...withoutCursor}=q as Query & {cursor?:string};
  const binding=digest(canonical(ontologyOnly ? {...withoutCursor, ontologyOnly} : withoutCursor));
  let snapshot=one(db,'SELECT coalesce(max(seq),0) AS seq FROM order_events').seq as number,after:number|string=q.view==='jobs'?'':0;
  if(ignored){const c=verify(ignored,'INVALID_CURSOR');if(c.type!=='cursor'||c.binding!==binding)fail('INVALID_CURSOR','query binding mismatch');snapshot=c.snapshot;after=c.after;}
  // Token scope is checked before looking up the requested project, including unregistered IDs.
  if(q.view==='artifact')validateRef(q,q.ref);
  requireProject(db,q.project);
  if(ontologyOnly && q.view!=='jobs') requireNativeRevision(db,q,snapshot);
  if(q.view==='status')return envelope(q,snapshot,[statusItem(db,q,snapshot)],null);
  if(q.view==='artifact'){
    const {token,text}=readRef(db,q,q.ref);
    if(ignored&&snapshot!==token.snapshot)fail('INVALID_CURSOR','snapshot mismatch');
    snapshot=token.snapshot;
    const ref=q.ref;
    const raw=Buffer.from(text),offset=Number(after);
    if(!Number.isSafeInteger(offset)||offset<0||offset>raw.length)fail('INVALID_CURSOR','invalid offset');
    let end=Math.min(raw.length,offset+45000);
    function response(){
      while(end>offset && end<raw.length && (raw[end]!&0xc0)===0x80)end--;
      const next=end<raw.length?cursorFor(binding,snapshot,end):null;
      return envelope(q,snapshot,[{ref,sha256:token.sha256,bytes:raw.length,offset,text:raw.subarray(offset,end).toString('utf8'),nextOffset:end<raw.length?end:null}],next);
    }
    let result=response();
    while(bytes(result)>65536){end=offset+Math.floor((end-offset)*0.75);result=response();}
    return result;
  }
  let rows:any[];
  if(q.view==='jobs'){
    const clauses=['o.id GLOB ?','o.id>?',"o.ontology='ddd.prd-service/v1'",'o.revision=(SELECT max(o2.revision) FROM orders o2 WHERE o2.id=o.id AND EXISTS(SELECT 1 FROM order_events e2 WHERE e2.id=o2.id AND e2.revision=o2.revision AND e2.seq<=?))'];
    const args:any[]=[snapshot,snapshot,snapshot,snapshot,q.project+':*',after,snapshot];
    if(ontologyOnly){clauses.push(nativeRevisionAt('o'));args.push(snapshot);}
    if(q.job){clauses.push('o.id=?');args.push(q.project+':'+q.job);}
    const outer:string[]=[];
    if(q.filter?.status){outer.push('status=?');args.push(q.filter.status);}
    if(q.filter?.from){outer.push('julianday(updatedAt)>=julianday(?)');args.push(q.filter.from);}
    if(q.filter?.to){outer.push('julianday(updatedAt)<=julianday(?)');args.push(q.filter.to);}
    rows=all(db,`SELECT * FROM (${metaSelect} WHERE ${clauses.join(' AND ')}) ${outer.length?'WHERE '+outer.join(' AND '):''} ORDER BY id LIMIT ?`,[...args,q.limit+1]);
  }else {
    order(db,q,snapshot);
    const where=filtered(q,snapshot,Number(after));
    const metricColumns=q.view==='telemetry'?Object.entries({durationMs:'$.durationMs',inputTokens:'$.usage.inputTokens',outputTokens:'$.usage.outputTokens',decodeMs:'$.usage.decodeMs'})
      .map(([name,path])=>`,CASE WHEN json_type(data,'${path}') IN ('integer','real') THEN json_extract(data,'${path}') ELSE NULL END AS ${name}`).join(''):'';
    rows=all(db,`SELECT seq,substr(kind,1,100) AS kind,substr(actor,1,256) AS actor,substr(at,1,64) AS at,
      (length(CAST(kind AS BLOB))>length(CAST(substr(kind,1,100) AS BLOB)) OR
       length(CAST(actor AS BLOB))>length(CAST(substr(actor,1,256) AS BLOB)) OR
       length(CAST(at AS BLOB))>length(CAST(substr(at,1,64) AS BLOB))) AS metadataTruncated,CASE WHEN length(CAST(data AS BLOB))<=2048 THEN data ELSE NULL END AS data
      ${metricColumns}
      FROM order_events WHERE ${where.sql} ORDER BY seq LIMIT ?`,[...where.args,q.limit+1]);
  }
  const items:any[]=[];let last=after;
  for(let i=0;i<rows.length&&i<q.limit;i++){
    const row=rows[i];let item:any;
    if(q.view==='jobs')item=jobSummary(row,q.project);
    else {
      item={seq:row.seq,kind:row.kind,actor:row.actor,at:row.at};
      if(row.metadataTruncated)item.dataSummary={truncated:true,...descriptor(db,q,snapshot,'event-envelope',row.seq)};
      else if(row.data!==null)item.data=JSON.parse(row.data);
      else item.dataSummary={truncated:true,...descriptor(db,q,snapshot,'event',row.seq)};
      if(row.kind===completedReview){
        try { item.report=descriptor(db,q,snapshot,'candidate-review',row.seq); }
        catch(error) {
          if(!(error instanceof Error)||!error.message.startsWith('ARTIFACT_UNAVAILABLE:'))throw error;
          item.reportUnavailable=true;
        }
      }
      if(q.view==='telemetry')item.metrics=Object.fromEntries(['durationMs','inputTokens','outputTokens','decodeMs'].map(k=>[k,typeof row[k]==='number'?row[k]:null]));
    }
    const next=q.view==='jobs'?row.id:row.seq;
    const more=i<rows.length-1;
    const proposed=envelope(q,snapshot,[...items,item],more?cursorFor(binding,snapshot,next):null);
    if(bytes(proposed)>16384){if(!items.length)fail('ARTIFACT_UNAVAILABLE','summary metadata exceeds budget');break;}
    items.push(item);last=next;
  }
  return envelope(q,snapshot,items,items.length<rows.length?cursorFor(binding,snapshot,last):null);
}
export function queryOrders(input:unknown,options:QueryOptions={}){
  const q=normalized(input),db=open();
  try {const result=db.transaction(()=>queryWith(db,q,options))();if(bytes(result)>(q.view==='artifact'?65536:16384))fail('ARTIFACT_UNAVAILABLE','summary metadata exceeds budget');return result;} finally{db.close();}
}
export function boundedStatus(scope:Scope,options:QueryOptions={}){
  const value=queryOrders({...scope,view:'status'},options);
  return {...value.items[0],snapshot:value.snapshot};
}

export const candidateUnknownsSummarySchema = z.strictObject({
  count: z.number().int().nonnegative().safe(),
  ids: z.array(z.string()).max(10).refine(ids => bytes(ids) <= 1024),
  candidateArtifactSha: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CandidateUnknownsSummary = z.infer<typeof candidateUnknownsSummarySchema>;

export function hasCandidateUnknowns(candidate: unknown): candidate is { unknowns: unknown } {
  return !!candidate && typeof candidate === 'object' && 'format' in candidate &&
    candidate.format === 'dog.ontology-patch/v1' && Object.hasOwn(candidate, 'unknowns');
}

function candidateUnknowns(candidate: unknown, candidateArtifactSha: string): CandidateUnknownsSummary | undefined {
  if (!hasCandidateUnknowns(candidate)) return;
  const parsed = ontologyUnknownsSchema.safeParse(candidate.unknowns);
  if (!parsed.success) return fail('ARTIFACT_UNAVAILABLE', 'candidate evidence unknowns are invalid');
  const ids: string[] = [];
  for (const { id } of parsed.data.slice(0, 10)) {
    if (bytes([...ids, id]) > 1024) break;
    ids.push(id);
  }
  return { count: parsed.data.length, ids, candidateArtifactSha };
}

// The summary is not approval authority: hash the exact candidate using the existing rules.
export function boundedReview(scope: Scope, delivered?: {notificationId: string; sourceSeq: number; committedAt: string}) {
  const db=open();
  try{return db.transaction(()=>{
    requireProject(db,scope.project);
    const snapshot = delivered?.sourceSeq ?? one(db,'SELECT coalesce(max(seq),0) AS seq FROM order_events').seq;
    if (delivered) {
      const event = one(db, "SELECT at FROM order_events WHERE id=? AND revision=? AND seq=? AND kind='candidate_ready'",
        [id(scope), scope.revision, snapshot]);
      if (event?.at !== delivered.committedAt) throw new Error('DOG_NOTIFICATION_SOURCE_MISMATCH');
    }
    const item=statusItem(db,scope,snapshot),row=order(db,scope,snapshot);
    let candidateSha:string;
    let proposalSha256: string | undefined;
    let unknowns: CandidateUnknownsSummary | undefined;
    if(item.job.status==='candidate_ready'){
      const ref=item.refs.candidate;if(!ref)throw new Error('generation state is not reviewable');
      const candidateEvent=one(db,`SELECT json_extract(data,'$.proposalSha256') AS proposalSha256
        FROM order_events WHERE id=? AND revision=? AND seq=? AND kind='candidate_ready'
        AND json_extract(data,'$.origin')='native-codex'`,[id(scope),scope.revision,item.job.seq]);
      if (delivered) {
        const input = item.refs.input;
        if (!input || input.sha256 !== item.job.sha256 || item.job.seq !== snapshot) {
          fail('ARTIFACT_UNAVAILABLE', 'candidate notification is missing its frozen input binding');
        }
        const candidateByteLimit = candidateEvent ? MAX_NATIVE_ONTOLOGY_CANDIDATE_BYTES : 2 * 1024 * 1024;
        if (input.bytes > 2 * 1024 * 1024 || ref.bytes > candidateByteLimit) {
          fail('ARTIFACT_UNAVAILABLE', 'candidate notification artifact exceeds its byte limit');
        }
        readRef(db, scope, input.ref);
      }
      const candidate=JSON.parse(readRef(db,scope,ref.ref).text);
      if(typeof candidate.content!=='string'||digest(candidate.content)!==candidate.sha256)throw new Error('candidate content digest mismatch');
      candidateSha=candidate.sha256;
      unknowns=candidateUnknowns(candidate,ref.sha256);
      const digestValue=candidateEvent?.proposalSha256;
      if(typeof digestValue==='string' && /^[a-f0-9]{64}$/.test(digestValue))proposalSha256=digestValue;
    }else if(item.job.status==='succeeded' && item.refs.design){
      let result=JSON.parse(readRef(db,scope,item.refs.design.ref).text);
      const input=item.refs.input?JSON.parse(readRef(db,scope,item.refs.input.ref).text):{};
      if(input.target==='plan'){
        if(one(db,"SELECT count(*) AS count FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind='plan-reviewed'",[id(scope),scope.revision,snapshot]).count>1)throw new Error('invalid review state');
        const relevant=all(db,`SELECT max(seq) AS seq FROM order_events WHERE id=? AND revision=? AND seq<=? AND kind IN ('design-ready','plan-reviewed') GROUP BY kind`,[id(scope),scope.revision,snapshot]).map(e=>e.seq);
        relevant.push(item.job.seq);
        const currentGeneration=generation(db,scope,snapshot);if(currentGeneration)relevant.push(currentGeneration.seq);
        const events=all(db,`SELECT seq,kind,actor,at,CASE WHEN kind IN ('design-ready','plan-reviewed') THEN data ELSE '{}' END AS data FROM order_events WHERE id=? AND revision=? AND seq IN (${relevant.map(()=>'?').join(',')}) ORDER BY seq`,[id(scope),scope.revision,...relevant]).map(e=>({...e,data:JSON.parse(e.data)}));
        result=planView({...row,events} as WorkOrder);
      }
      candidateSha=digest(JSON.stringify(result));
    }else throw new Error('generation state is not reviewable');
    const binding={...scope,inputSha:item.job.sha256,candidateSha,seq:item.job.seq};
    const result={...item,binding,expectedSeq:item.job.seq,candidateSha,snapshot,
      ...(delivered && { stale: false, notificationId: delivered.notificationId, readOnly: true as const }),
      ...(proposalSha256 && {proposalSha256}),
      ...(unknowns && {unknowns})};
    if(unknowns?.ids.length && bytes(result)>16384)unknowns.ids=[];
    if(bytes(result)>16384)fail('ARTIFACT_UNAVAILABLE','review metadata exceeds budget');
    return result;
  })();}finally{db.close();}
}
